import type ExcelJS from "exceljs";
import { loadImageBuffer } from "../pdf/common.js";

/** Product photos for the proforma invoice. */
export type Photo = { buffer: Buffer; extension: "png" | "jpeg"; width: number; height: number };

/** Size of a JPG or PNG. Anything else cannot be placed on the sheet. */
export function readPhoto(buffer: Buffer): Photo | null {
  if (buffer.length > 24 && buffer.readUInt32BE(0) === 0x89504e47) {
    return { buffer, extension: "png", width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  if (buffer.length < 4 || buffer.readUInt16BE(0) !== 0xffd8) return null;
  let at = 2;
  while (at + 9 < buffer.length) {
    if (buffer[at] !== 0xff) return null;
    const marker = buffer[at + 1];
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { buffer, extension: "jpeg", width: buffer.readUInt16BE(at + 7), height: buffer.readUInt16BE(at + 5) };
    }
    at += 2 + buffer.readUInt16BE(at + 2);
  }
  return null;
}

/** Photos by address. The same product often appears once per container, so each one is read once. */
export async function loadPhotos(items: any[] = []): Promise<Map<string, Photo>> {
  const urls = [...new Set(items.map((it) => String(it?.image_url ?? "").trim()))].filter((u) => /^(\/uploads\/|https?:\/\/)/.test(u));
  const loaded = await Promise.all(urls.map(async (url) => [url, await loadImageBuffer(url)] as const));
  const out = new Map<string, Photo>();
  for (const [url, buffer] of loaded) {
    const photo = buffer && readPhoto(buffer);
    if (photo && photo.width && photo.height) out.set(url, photo);
  }
  return out;
}

/** Text where some words are bold, such as "IFSC CODE: ICIC0000000" with a bold code. */
export function setRuns(cell: ExcelJS.Cell, runs: [text: string, bold?: boolean][]) {
  const font = { name: cell.font?.name, size: cell.font?.size };
  cell.value = { richText: runs.filter(([t]) => t).map(([text, bold]) => ({ text, font: { ...font, bold: Boolean(bold) } })) };
}
