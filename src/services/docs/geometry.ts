import type ExcelJS from "exceljs";
import type { Region } from "./workbook.js";

/** Works out where everything on a sheet sits, in points. The PDF and the on-screen editor both draw from this. */

export const PAD = 2.5;
const LINE: Record<string, number> = { hair: 0.3, thin: 0.6, medium: 1.2, thick: 1.8, double: 1.2 };
export const colNo = (letters: string) => [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
const colWidth = (w?: number) => Math.trunc((w || 8) * 7 + 5) * 0.75;
export const parseRef = (ref: string) => {
  const m = /^([A-Z]+)(\d+)$/.exec(ref)!;
  return { col: colNo(m[1]), row: Number(m[2]) };
};

export function plain(value: any): string | number {
  if (value == null) return "";
  if (typeof value === "number") return value;
  if (value instanceof Date) return value.toISOString().slice(0, 10).split("-").reverse().join(".");
  if (typeof value === "object") {
    if ("formula" in value || "sharedFormula" in value) return plain(value.result);
    if ("richText" in value) return value.richText.map((r: any) => r.text).join("");
    if ("text" in value) return plain(value.text);
    return "";
  }
  return String(value);
}

export function display(cell: ExcelJS.Cell) {
  const v = plain(cell.value);
  if (typeof v !== "number") return v.replace(/\u00a0/g, " ").trimEnd();
  const fmt = /^0(?:\.(0+))?(?:_.)?$/.exec(cell.numFmt || "");
  if (fmt) return v.toFixed(fmt[1]?.length ?? 0);
  return String(Number(v.toFixed(3)));
}

export type Box = {
  row: number;
  col: number;
  lastRow: number;
  lastCol: number;
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  align: "left" | "center" | "right";
  valign: "top" | "middle" | "bottom";
  wrap: boolean;
  font: { name: string; size: number; bold: boolean; underline: boolean };
  color: string;
  fill?: string;
  /** Width of the cell itself, without the neighbours its text runs over. */
  fillW: number;
  /** Pieces of the text when only some words are bold. */
  runs?: { text: string; bold: boolean }[];
};
export type Rule = { row: number; x1: number; y1: number; x2: number; y2: number; w: number };
export type Picture = { row: number; x: number; y: number; w: number; h: number; id: string };
export type Geometry = { width: number; height: number; first: number; last: number; rowTop: (row: number) => number; boxes: Box[]; rules: Rule[]; pictures: Picture[] };

export function geometry(ws: ExcelJS.Worksheet, region: Region): Geometry {
  const c1 = colNo(region.from);
  const c2 = colNo(region.to);
  const first = region.firstRow ?? 1;
  const last = region.lastRow;
  const xs = [0];
  for (let c = c1; c <= c2; c++) xs.push(xs[xs.length - 1] + colWidth(ws.getColumn(c).width));
  const ys = [0];
  for (let r = first; r <= last; r++) ys.push(ys[ys.length - 1] + (ws.getRow(r).height || 15));
  const left = (c: number) => xs[c - c1];
  const top = (r: number) => ys[r - first];
  const width = xs[xs.length - 1];

  const merges = new Map<string, { top: number; left: number; bottom: number; right: number }>();
  for (const ref of ((ws.model as any).merges ?? []) as string[]) {
    const [a, b] = ref.split(":").map(parseRef);
    if (!b) continue;
    const box = { left: a.col, top: a.row, right: b.col, bottom: b.row };
    for (let r = box.top; r <= box.bottom; r++) for (let c = box.left; c <= box.right; c++) merges.set(`${r}:${c}`, box);
  }

  const boxes: Box[] = [];
  const rules = new Map<string, Rule>();
  for (let r = first; r <= last; r++) {
    for (let c = c1; c <= c2; c++) {
      const cell = ws.getRow(r).getCell(c);
      const merge = merges.get(`${r}:${c}`);
      const edges: [string, boolean, number, number, number, number][] = [
        ["left", !merge || c === merge.left, left(c), top(r), left(c), top(r + 1)],
        ["right", !merge || c === merge.right, left(c + 1), top(r), left(c + 1), top(r + 1)],
        ["top", !merge || r === merge.top, left(c), top(r), left(c + 1), top(r)],
        ["bottom", !merge || r === merge.bottom, left(c), top(r + 1), left(c + 1), top(r + 1)],
      ];
      for (const [side, outer, x1, y1, x2, y2] of edges) {
        const style = (cell.style?.border as any)?.[side]?.style;
        if (!style || !outer) continue;
        const key = [x1, y1, x2, y2].map((n) => n.toFixed(2)).join();
        const w = LINE[style] ?? 0.6;
        if (w > (rules.get(key)?.w ?? 0)) rules.set(key, { row: r, x1, y1, x2, y2, w });
      }
      if (merge && (merge.top !== r || merge.left !== c)) continue;

      const text = display(cell);
      const rich = (cell.value as any)?.richText as any[] | undefined;
      const align = cell.alignment ?? {};
      const numeric = typeof plain(cell.value) === "number";
      const horizontal = align.horizontal === "center" || align.horizontal === "right" ? align.horizontal : align.horizontal || !numeric ? "left" : "right";
      const valign = align.vertical === "top" ? "top" : align.vertical === "middle" || (align.vertical as string) === "center" ? "middle" : "bottom";
      const lastRow = Math.min(merge?.bottom ?? r, last);
      const ownCol = Math.min(merge?.right ?? c, c2);
      let lastCol = ownCol;
      // Like Excel, left-aligned text may run over the empty cells beside it.
      if (text && !merge && horizontal === "left" && !align.wrapText) {
        while (lastCol < c2 && !merges.has(`${r}:${lastCol + 1}`) && plain(ws.getRow(r).getCell(lastCol + 1).value) === "") lastCol++;
      }
      const fill = cell.style?.fill as any;
      const argb = fill?.type === "pattern" && fill.pattern === "solid" ? String(fill.fgColor?.argb ?? "") : "";
      const colour = argb && !/ffffff$/i.test(argb) ? `#${argb.slice(-6)}` : undefined;
      const rgb = (cell.font?.color as any)?.argb;
      boxes.push({
        row: r,
        col: c,
        lastRow,
        lastCol: ownCol,
        x: left(c),
        y: top(r),
        w: left(lastCol + 1) - left(c),
        h: top(lastRow + 1) - top(r),
        text,
        align: horizontal as Box["align"],
        valign,
        wrap: Boolean(align.wrapText) || text.includes("\n"),
        font: { name: cell.font?.name || "Arial", size: cell.font?.size || 10, bold: Boolean(cell.font?.bold), underline: Boolean(cell.font?.underline) },
        color: rgb ? `#${String(rgb).slice(-6)}` : "#000000",
        fill: colour,
        fillW: left(ownCol + 1) - left(c),
        runs: rich && rich.length > 1 && new Set(rich.map((r) => Boolean(r.font?.bold))).size > 1 ? rich.map((r) => ({ text: r.text, bold: Boolean(r.font?.bold) })) : undefined,
      });
    }
  }

  const pictures: Picture[] = [];
  for (const img of ws.getImages()) {
    const tl = img.range.tl as any;
    const row = tl.nativeRow + 1;
    const col = tl.nativeCol + 1;
    const ext = (img.range as any).ext;
    if (!ext || row < first || row > last || col < c1 || col > c2) continue;
    let w = ext.width * 0.75;
    let x = left(col) + tl.nativeColOff / 12700;
    if (w > width * 0.8) {
      x = 0;
      w = width;
    } else x = Math.max(0, Math.min(x, width - w));
    pictures.push({ row, x, y: top(row) + tl.nativeRowOff / 12700, w, h: ext.height * 0.75, id: String(img.imageId) });
  }
  return { width, height: ys[ys.length - 1], first, last, rowTop: top, boxes, rules: [...rules.values()], pictures };
}
