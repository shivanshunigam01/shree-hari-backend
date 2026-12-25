import { sheetPdf, type SheetKind } from "../docs/index.js";

export type PdfKind = SheetKind;

/** Every document follows the company's own sheets. */
export function generateExportPdf(app: any, kind: PdfKind, opts: { containerIndex?: number } = {}): Promise<Buffer> {
  return sheetPdf(app, kind, opts);
}
