import { companyProfile } from "../pdf/common.js";
import { buildWorkbook, SHEETS } from "./workbook.js";
import { renderRegions } from "./sheet-pdf.js";
import { colNo, geometry, parseRef } from "./geometry.js";

export type SheetKind = "proforma" | "invoice" | "inr_invoice" | "packing_list" | "annexure" | "vgm";
export const SHEET_KINDS: SheetKind[] = ["proforma", "invoice", "inr_invoice", "packing_list", "annexure", "vgm"];
export const isSheetKind = (kind: string): kind is SheetKind => (SHEET_KINDS as string[]).includes(kind);

export async function sheetPdf(app: any, kind: SheetKind, opts: { containerIndex?: number } = {}): Promise<Buffer> {
  const { workbook, regions } = await buildWorkbook(app, await companyProfile(), false, kind === "proforma");
  if (kind === "vgm") return renderRegions(workbook, opts.containerIndex == null ? regions.vgm : [regions.vgm[opts.containerIndex] ?? regions.vgm[0]]);
  if (kind === "packing_list") return renderRegions(workbook, [regions.packing_list, ...(regions.packing_breakdown ? [regions.packing_breakdown] : [])]);
  return renderRegions(workbook, [regions[kind]]);
}

/** The Excel file: the shipping papers of an application, or a proforma on its own. */
export async function exportWorkbook(app: any, proforma = false): Promise<Buffer> {
  const { workbook } = await buildWorkbook(app, await companyProfile(), false, proforma);
  for (const ws of [...workbook.worksheets]) if ((ws.name === SHEETS.proforma) !== proforma) workbook.removeWorksheet(ws.id);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

/** The sheet as positions, text and editable fields, for the on-screen editor. */
export async function sheetLayout(app: any, kind: SheetKind, withImages: boolean) {
  const { workbook, regions, fields, listRows, totals } = await buildWorkbook(app, await companyProfile(), true);
  const wanted =
    kind === "vgm" ? regions.vgm : kind === "packing_list" ? [regions.packing_list, ...(regions.packing_breakdown ? [regions.packing_breakdown] : [])] : [regions[kind]];
  const media: Record<string, string> = {};
  const pages = wanted.map((region) => {
    const ws = workbook.getWorksheet(region.sheet)!;
    const geo = geometry(ws, region);
    const [c1, c2] = [colNo(region.from), colNo(region.to)];
    const inside = (row: number, col: number) => row >= geo.first && row <= geo.last && col >= c1 && col <= c2;
    const hidden = new Set<unknown>();
    const cells = fields
      .filter((f) => f.sheet === region.sheet)
      .flatMap((f) => {
        const at = parseRef(f.ref);
        const box = geo.boxes.find((b) => b.row === at.row && b.col === at.col);
        if (!box || !inside(at.row, at.col)) return [];
        const end = f.to ? parseRef(f.to) : { row: box.lastRow, col: box.lastCol };
        const covered = geo.boxes.filter((b) => b.row >= at.row && b.row <= end.row && b.col >= at.col && b.col <= Math.max(end.col, box.lastCol));
        covered.forEach((b) => hidden.add(b));
        const last = covered[covered.length - 1];
        let right = Math.max(...covered.map((b) => b.x + b.w));
        // An empty single cell gets the same room its text would have: the blank, borderless cells to its right.
        if (!f.to && box.align === "left" && box.lastCol === box.col) {
          for (let col = box.col + 1; col <= c2; col++) {
            const next = geo.boxes.find((b) => b.row === box.row && b.col === col);
            const bordered = geo.rules.some((l) => l.row === box.row && l.x1 === l.x2 && Math.abs(l.x1 - (next?.x ?? 0)) < 0.01);
            if (!next || next.text || bordered || next.lastRow !== next.row) break;
            right = Math.max(right, next.x + next.fillW);
          }
        }
        return [
          {
            path: f.path,
            label: f.label,
            kind: f.kind,
            pick: f.pick,
            parts: f.parts,
            text: covered.map((b) => b.text).filter(Boolean).join("\n"),
            x: box.x,
            y: box.y,
            w: right - box.x,
            h: last.y + last.h - box.y,
            align: box.align,
            valign: box.valign,
            wrap: box.wrap,
            font: box.font,
            color: box.color,
            fill: box.fill,
          },
        ];
      });
    if (withImages) {
      for (const p of geo.pictures) {
        const img = workbook.getImage(Number(p.id));
        if (img?.buffer) media[p.id] = `data:image/${img.extension};base64,${Buffer.from(img.buffer as any).toString("base64")}`;
      }
    }
    return {
      width: geo.width,
      height: geo.height,
      cells,
      labels: geo.boxes.filter((b) => (b.text || b.fill) && !hidden.has(b)).map(({ row, col, lastRow, lastCol, ...b }) => b),
      rules: geo.rules.map(({ row, ...l }) => l),
      pictures: geo.pictures.map(({ row, ...p }) => p),
      rows: listRows
        .filter((l) => l.sheet === region.sheet && l.row >= geo.first && l.row <= geo.last && (l.list === "packing_lines") === (region === regions.packing_breakdown))
        .map((l) => ({ list: l.list, index: l.index, y: geo.rowTop(l.row), h: geo.rowTop(l.row + 1) - geo.rowTop(l.row) })),
    };
  });
  return { pages, totals, media: withImages ? media : undefined };
}
