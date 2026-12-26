import type ExcelJS from "exceljs";
import PDFDocument from "pdfkit";
import type { Region } from "./workbook.js";
import { geometry, PAD, type Box } from "./geometry.js";

/** Draws regions of an ExcelJS sheet onto A4 PDF pages. */

const MARGIN = 20;
const MIN_SCALE = 0.55;

function fontFor(font: Box["font"]) {
  const serif = /bookman|antiqua|times|georgia/i.test(font.name);
  if (serif) return font.bold ? "Times-Bold" : "Times-Roman";
  return font.bold ? "Helvetica-Bold" : "Helvetica";
}

/** One line where only some words are bold. */
function drawRuns(doc: PDFKit.PDFDocument, box: Box) {
  const fonts = box.runs!.map((r) => fontFor({ ...box.font, bold: r.bold }));
  let size = box.font.size;
  const width = () => box.runs!.reduce((s, r, i) => s + doc.font(fonts[i]).fontSize(size).widthOfString(r.text), 0);
  while (width() > box.w - PAD * 2 && size > 5) size -= 0.25;
  let x = box.x + PAD;
  doc.fillColor(box.color);
  box.runs!.forEach((r, i) => {
    doc.font(fonts[i]).fontSize(size);
    const h = doc.currentLineHeight();
    const y = box.valign === "middle" ? box.y + (box.h - h) / 2 : box.valign === "top" ? box.y + 1 : box.y + box.h - h - 0.5;
    doc.text(r.text, x, y, { lineBreak: false });
    x += doc.widthOfString(r.text);
  });
}

function drawText(doc: PDFKit.PDFDocument, box: Box) {
  if (box.runs && box.align === "left" && !box.wrap) return drawRuns(doc, box);
  const { text } = box;
  const x = box.x + PAD;
  const w = box.w - PAD * 2;
  doc.font(fontFor(box.font));
  let size = box.font.size;
  const fits = () =>
    box.wrap
      ? doc.heightOfString(text, { width: w }) <= box.h + 1 && text.split(/\s+/).every((word) => doc.widthOfString(word) <= w)
      : doc.widthOfString(text) <= w;
  doc.fontSize(size);
  while (!fits() && size > 5) doc.fontSize((size -= 0.25));
  const lineBreak = box.wrap || !fits();
  const th = lineBreak ? doc.heightOfString(text, { width: w }) : doc.currentLineHeight();
  const y = box.valign === "middle" ? box.y + (box.h - th) / 2 : box.valign === "top" ? box.y + 1 : box.y + box.h - th - 0.5;
  doc.fillColor(box.color);
  doc.text(text, x, Math.max(box.y, y), { width: w + 0.5, align: box.align, lineBreak, underline: box.font.underline });
}

function drawRegion(doc: PDFKit.PDFDocument, ws: ExcelJS.Worksheet, region: Region) {
  const geo = geometry(ws, region);
  const pageW = 595.28 - MARGIN * 2;
  const pageH = 841.89 - MARGIN * 2;
  const byWidth = Math.min(1, pageW / geo.width);
  const scale = Math.max(Math.min(byWidth, pageH / geo.height), Math.min(byWidth, MIN_SCALE));

  // Split long documents between rows, never through a merged block.
  const pages: [number, number][] = [];
  let start = geo.first;
  for (let r = geo.first; r <= geo.last; r++) {
    if ((geo.rowTop(r + 1) - geo.rowTop(start)) * scale <= pageH + 0.5) continue;
    let cut = r - 1;
    while (cut > start && geo.boxes.some((b) => b.row <= cut && b.lastRow > cut)) cut--;
    pages.push([start, cut]);
    start = cut + 1;
  }
  pages.push([start, geo.last]);

  for (const [first, last] of pages) {
    const here = <T extends { row: number }>(list: T[]) => list.filter((b) => b.row >= first && b.row <= last);
    doc.addPage({ size: "A4", margin: 0 });
    // Positions are in sheet points, which go past the paper's own height before scaling. Without this the library
    // takes that for a full page and puts each further line on a page of its own.
    doc.page.maxY = () => Infinity;
    doc.save();
    doc.translate(MARGIN + (pageW - geo.width * scale) / 2, MARGIN).scale(scale);
    doc.translate(0, -geo.rowTop(first));
    for (const b of here(geo.boxes)) if (b.fill) doc.rect(b.x, b.y, b.fillW, b.h).fill(b.fill);
    for (const p of here(geo.pictures)) {
      const media = ws.workbook.getImage(Number(p.id));
      if (media?.buffer) doc.image(Buffer.from(media.buffer as any), p.x, p.y, { width: p.w, height: p.h });
    }
    for (const l of here(geo.rules)) doc.moveTo(l.x1, l.y1).lineTo(l.x2, l.y2).lineWidth(l.w).strokeColor("#000").stroke();
    for (const b of here(geo.boxes)) if (b.text.trim()) drawText(doc, b);
    doc.restore();
  }
}

export function renderRegions(workbook: ExcelJS.Workbook, regions: Region[]): Promise<Buffer> {
  const doc = new PDFDocument({ autoFirstPage: false, margin: 0, info: { Author: "Shree Hari Export House", Creator: "EAMS" } });
  const done = new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on("data", (d) => chunks.push(d));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
  for (const region of regions) drawRegion(doc, workbook.getWorksheet(region.sheet)!, region);
  doc.end();
  return done;
}
