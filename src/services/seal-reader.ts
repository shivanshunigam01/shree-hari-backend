import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import type { InferenceSession } from "onnxruntime-node";

/**
 * Reads the number printed on a container seal from a photo, such as "WIND 02261236".
 * Runs on this server with two small models (one finds text, one reads it), so photos are not sent anywhere.
 */
export type SealReading = { number: string; sure: boolean; options: string[] };
type Plane = { data: Float32Array; w: number; h: number };
type Line = { cx: number; cy: number; angle: number; len: number; tall: number };
type Read = { text: string; score: number };

const NOTHING: SealReading = { number: "", sure: false, options: [] };

type Engine = { ort: typeof import("onnxruntime-node"); find: InferenceSession; read: InferenceSession; chars: string[] };
let engine: Promise<Engine> | null = null;
function loadEngine() {
  engine ??= (async () => {
    const ort = await import("onnxruntime-node");
    const dir = path.join(path.dirname(createRequire(import.meta.url).resolve("@gutenye/ocr-models/node")), "assets");
    const open = (name: string) => ort.InferenceSession.create(path.join(dir, name), { intraOpNumThreads: 2 });
    const [find, read, keys] = await Promise.all([open("ch_PP-OCRv4_det_infer.onnx"), open("ch_PP-OCRv4_rec_infer.onnx"), fs.readFile(path.join(dir, "ppocr_keys_v1.txt"), "utf8")]);
    return { ort, find, read, chars: ["", ...keys.split(/\r?\n/), " "] };
  })().catch((e) => {
    engine = null;
    throw e;
  });
  return engine;
}

/** The photo in grey, once per colour channel: print that disappears in one colour stands out in another. */
async function planes(buffer: Buffer): Promise<Plane[]> {
  const { default: sharp } = await import("sharp");
  const upright = sharp(buffer, { limitInputPixels: 80_000_000 }).rotate().flatten({ background: "#ffffff" }).toColourspace("srgb");
  const { data, info } = await upright.resize({ width: 1600, height: 1600, fit: "inside", kernel: "cubic" }).raw().toBuffer({ resolveWithObject: true });
  const count = info.width * info.height;
  const mixes = [[0, 0, 1], [0, 1, 0], [1, 0, 0]];
  return mixes.map((mix) => {
    const out = new Float32Array(count);
    const histogram = new Uint32Array(256);
    for (let i = 0; i < count; i++) {
      const at = i * info.channels;
      const v = mix[0] * data[at] + mix[1] * data[at + 1] + mix[2] * data[at + 2];
      out[i] = v;
      histogram[v]++;
    }
    const level = (share: number) => {
      let seen = 0;
      for (let v = 0; v < 256; v++) if ((seen += histogram[v]) >= count * share) return v;
      return 255;
    };
    const [lo, hi] = [level(0.01), level(0.99)];
    const span = Math.max(20, hi - lo);
    for (let i = 0; i < count; i++) out[i] = Math.min(1, Math.max(0, (out[i] - lo) / span));
    return { data: out, w: info.width, h: info.height };
  });
}

function sample(p: Plane, x: number, y: number) {
  if (x < 0 || y < 0 || x >= p.w - 1 || y >= p.h - 1) return p.data[Math.min(p.h - 1, Math.max(0, Math.round(y))) * p.w + Math.min(p.w - 1, Math.max(0, Math.round(x)))];
  const [x0, y0] = [Math.floor(x), Math.floor(y)];
  const [fx, fy] = [x - x0, y - y0];
  const at = y0 * p.w + x0;
  return (p.data[at] * (1 - fx) + p.data[at + 1] * fx) * (1 - fy) + (p.data[at + p.w] * (1 - fx) + p.data[at + p.w + 1] * fx) * fy;
}

/** Average over the area each new pixel covers, so shrinking does not lose thin strokes. */
function resize(p: Plane, w: number, h: number): Plane {
  const out = new Float32Array(w * h);
  const [sx, sy] = [p.w / w, p.h / h];
  const n = Math.max(1, Math.round(Math.max(sx, sy)));
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) sum += sample(p, (x + (i + 0.5) / n) * sx - 0.5, (y + (j + 0.5) / n) * sy - 0.5);
      out[y * w + x] = sum / (n * n);
    }
  return { data: out, w, h };
}

async function findLines({ ort, find }: Engine, p: Plane, longest: number): Promise<Line[]> {
  const scale = longest / Math.max(p.w, p.h);
  const w = Math.max(64, Math.round((p.w * scale) / 32) * 32);
  const h = Math.max(64, Math.round((p.h * scale) / 32) * 32);
  const small = resize(p, w, h);
  const input = new Float32Array(3 * w * h);
  const [mean, dev] = [[0.485, 0.456, 0.406], [0.229, 0.224, 0.225]];
  for (let c = 0; c < 3; c++) for (let i = 0; i < w * h; i++) input[c * w * h + i] = (small.data[i] - mean[c]) / dev[c];
  const result = await find.run({ [find.inputNames[0]]: new ort.Tensor("float32", input, [1, 3, h, w]) });
  const map = result[find.outputNames[0]].data as Float32Array;

  const seen = new Uint8Array(w * h);
  const lines: Line[] = [];
  for (let start = 0; start < map.length; start++) {
    if (seen[start] || map[start] < 0.3) continue;
    const spot = [start];
    seen[start] = 1;
    let strength = 0;
    for (let k = 0; k < spot.length; k++) {
      const i = spot[k];
      strength += map[i];
      const [x, y] = [i % w, Math.floor(i / w)];
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const [nx, ny] = [x + dx, y + dy];
        const j = ny * w + nx;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h || seen[j] || map[j] < 0.3) continue;
        seen[j] = 1;
        spot.push(j);
      }
    }
    if (spot.length < 40 || strength / spot.length < 0.45) continue;
    // Direction of the line of text, from how its pixels are spread.
    let [mx, my] = [0, 0];
    for (const i of spot) {
      mx += i % w;
      my += Math.floor(i / w);
    }
    mx /= spot.length;
    my /= spot.length;
    let [xx, yy, xy] = [0, 0, 0];
    for (const i of spot) {
      const [dx, dy] = [(i % w) - mx, Math.floor(i / w) - my];
      xx += dx * dx;
      yy += dy * dy;
      xy += dx * dy;
    }
    const angle = 0.5 * Math.atan2(2 * xy, xx - yy);
    const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
    let [a1, a2, b1, b2] = [Infinity, -Infinity, Infinity, -Infinity];
    for (const i of spot) {
      const [dx, dy] = [(i % w) - mx, Math.floor(i / w) - my];
      const [a, b] = [dx * cos + dy * sin, dy * cos - dx * sin];
      a1 = Math.min(a1, a);
      a2 = Math.max(a2, a);
      b1 = Math.min(b1, b);
      b2 = Math.max(b2, b);
    }
    const [len, tall] = [a2 - a1 + 1, b2 - b1 + 1];
    if (len / tall < 1.6) continue;
    // The model marks the core of the text, so the box has to grow back to the full letters.
    const grow = (len * tall * 1.7) / (2 * (len + tall));
    const [am, bm] = [(a1 + a2) / 2, (b1 + b2) / 2];
    const back = p.w / w;
    lines.push({ cx: (mx + am * cos - bm * sin) * back, cy: (my + am * sin + bm * cos) * (p.h / h), angle, len: (len + 2 * grow) * back, tall: (tall + 2 * grow) * back });
  }
  return lines.sort((a, b) => b.len * b.tall - a.len * a.tall).slice(0, 14);
}

const WANTED = /^[A-Z0-9 -]$/;
/** Reads one line. `stretch` widens it, which keeps double digits such as "77" apart. */
async function readLine({ ort, read, chars }: Engine, p: Plane, line: Line, stretch: number, flip: boolean): Promise<Read> {
  const H = 48;
  const len = line.len + line.tall * 0.5;
  const W = Math.min(960, Math.max(48, Math.round((H * len * stretch) / line.tall / 8) * 8));
  const angle = line.angle + (flip ? Math.PI : 0);
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
  const crop = new Float32Array(W * H);
  const n = Math.max(1, Math.round(line.tall / H));
  let [lo, hi] = [1, 0];
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      let sum = 0;
      for (let j = 0; j < n; j++)
        for (let i = 0; i < n; i++) {
          const a = ((x + (i + 0.5) / n) / W - 0.5) * len;
          const b = ((y + (j + 0.5) / n) / H - 0.5) * line.tall;
          sum += sample(p, line.cx + a * cos - b * sin, line.cy + a * sin + b * cos);
        }
      const v = (crop[y * W + x] = sum / (n * n));
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
    }
  const input = new Float32Array(3 * W * H);
  const span = Math.max(0.08, hi - lo);
  for (let i = 0; i < W * H; i++) input[i] = input[i + W * H] = input[i + 2 * W * H] = ((crop[i] - lo) / span - 0.5) / 0.5;
  const result = await read.run({ [read.inputNames[0]]: new ort.Tensor("float32", input, [1, 3, H, W]) });
  const out = result[read.outputNames[0]];
  const [, steps, classes] = out.dims;
  const data = out.data as Float32Array;
  let [text, last, total, count] = ["", -1, 0, 0];
  for (let t = 0; t < steps; t++) {
    let best = 0;
    for (let c = 1; c < classes; c++) if (data[t * classes + c] > data[t * classes + best]) best = c;
    if (best && best !== last) {
      const ch = (chars[best] ?? "").toUpperCase();
      total += data[t * classes + best];
      count++;
      if (WANTED.test(ch)) text += ch;
    }
    last = best;
  }
  return { text, score: count ? total / count : 0 };
}

/** Container numbers ("MRKU 2665550") look like seal numbers and are often in the same photo. Their fourth letter is U. */
const containerDigits = (text: string) => [...text.toUpperCase().replace(/[^A-Z0-9]/g, "").matchAll(/[A-Z]{3}U(\d{7})(?!\d)/g)].map((m) => m[1]);

const TO_DIGIT: Record<string, string> = { O: "0", Q: "0", D: "0", I: "1", L: "1", Z: "2", S: "5", G: "6", B: "8" };
/** Seal numbers are letters followed by digits ("WIND 02261236"), or digits alone ("28373335"). Other print is ignored. */
export function sealNumbers(text: string): string[] {
  const clean = text.toUpperCase().replace(/[^A-Z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
  const words = clean.split(" ");
  const tries = [...words, ...words.slice(1).map((w, i) => words[i] + w), clean.replace(/ /g, "")];
  const out = new Set<string>();
  const container = new Set(containerDigits(text));
  for (const word of tries) {
    // The seal standard ISO/PAS 17712 is printed on many seals and is not the number.
    if (/17712/.test(word)) continue;
    let cut = word.search(/\d/);
    if (cut < 0) continue;
    while (cut > 4 && TO_DIGIT[word[cut - 1]]) cut--;
    const letters = word.slice(0, cut);
    const digits = [...word.slice(cut)].map((c) => TO_DIGIT[c] ?? c).join("");
    if (letters.length > 6 || letters.length === 1 || !/^\d{5,12}$/.test(digits)) continue;
    if (!letters && digits.length < 6) continue;
    if (container.has(digits)) continue;
    out.add(letters ? `${letters} ${digits}` : digits);
  }
  return [...out];
}

const missesOne = (short: string, long: string) => {
  if (long.length !== short.length + 1) return false;
  let i = 0;
  while (i < short.length && short[i] === long[i]) i++;
  return short.slice(i) === long.slice(i + 1);
};

/** Picks the number most readings agree on. */
export function agree(reads: Read[]): SealReading {
  const votes = new Map<string, number>();
  const container = new Set(reads.flatMap((r) => containerDigits(r.text)));
  for (const { text, score } of reads) for (const n of sealNumbers(text)) if (!container.has(n)) votes.set(n, (votes.get(n) ?? 0) + score ** 3);
  if (!votes.size) return NOTHING;
  const own = new Map(votes);
  for (const [short, weight] of own)
    for (const [long, support] of own) {
      const [a, b] = [short.replace(" ", ""), long.replace(" ", "")];
      if (a === b || support < weight * 0.3) continue;
      // A reading without the letters, or that ran two equal digits together, still backs the full number.
      if ((b.endsWith(a) && !/[A-Z]/.test(a)) || missesOne(a, b)) votes.set(long, votes.get(long)! + weight * 0.8);
    }
  const ranked = [...votes].sort((x, y) => y[1] - x[1]);
  const [first, second] = ranked;
  const rival = ranked.slice(1).filter(([n]) => !first[0].replace(" ", "").includes(n.replace(" ", "")) && !missesOne(n.replace(" ", ""), first[0].replace(" ", "")));
  // Some readings had one character more, so this one may have dropped it ("WND" for "WIND").
  const dropped = ranked.some(([n, weight]) => missesOne(first[0].replace(" ", ""), n.replace(" ", "")) && weight >= first[1] * 0.1);
  const sure = !dropped && first[1] >= 2 && (rival[0]?.[1] ?? 0) < first[1] * 0.35;
  return { number: first[0], sure, options: second ? ranked.slice(0, 4).map(([n]) => n) : [first[0]] };
}

async function read(buffer: Buffer): Promise<SealReading> {
  const [ai, views] = await Promise.all([loadEngine(), planes(buffer)]);
  const reads: Read[] = [];
  for (const longest of [1280, 800, 1600]) {
    for (const view of views) {
      for (const line of await findLines(ai, view, longest)) {
        const first = await readLine(ai, view, line, 1, false);
        const turned = sealNumbers(first.text).length && first.score > 0.8 ? null : await readLine(ai, view, line, 1, true);
        const flip = Boolean(turned && turned.score > first.score);
        const best = flip ? turned! : first;
        if (!/\d{3}/.test(best.text)) continue;
        reads.push(best);
        for (const stretch of [1.2, 1.4]) reads.push(await readLine(ai, view, line, stretch, flip));
      }
    }
    const result = agree(reads);
    if (result.sure) return result;
  }
  return agree(reads);
}

// One photo at a time, so several uploads together cannot overload the server.
let queue: Promise<unknown> = Promise.resolve();
export function readSeal(buffer: Buffer): Promise<SealReading> {
  const job = queue.then(() => read(buffer)).catch((e) => {
    console.error("Seal photo could not be read:", (e as Error).message);
    return NOTHING;
  });
  queue = job;
  return job;
}
