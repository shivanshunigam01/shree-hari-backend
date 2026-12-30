import path from "node:path";
import { fileURLToPath } from "node:url";
import ExcelJS from "exceljs";
import { COMPANY_DEFAULTS } from "../../constants/company.js";
import { destIsNepalBhutan, indianMoneyWords } from "../../lib/export-rules.js";
import { moneyWords } from "../pdf/common.js";
import { containerLoads, containerVgm, invoiceCalc, packingLine, round, proformaCif } from "./calc.js";
import { loadPhotos, setRuns } from "./proforma.js";

/**
 * Builds the company's export workbook (USD + INR invoice, packing list, annexure, VGM, proforma) for one application.
 * Layout, borders, fonts and images come from assets/templates/export-documents.xlsx, and the two invoices' from
 * invoice.xlsx, which follows the company's EXP 131. Rows that repeat
 * (items, containers, bills) are copied as often as needed, and the formulas are written to match.
 */
const TEMPLATES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../assets/templates");

export const SHEETS = { invoice: "INVOICE ", packing: "PACKING LIST ", annexure: "ANNEXURE", vgm: "VGM", proforma: "PI" } as const;
export type Region = { sheet: string; from: string; to: string; firstRow?: number; lastRow: number };

/** Which form field a cell shows, so the on-screen sheet can be typed into. */
export type FieldKind = "text" | "area" | "number" | "packages" | "date" | "photo";
export type FieldPart = { path: string; label: string; kind: FieldKind; pick?: string; text?: string; bold?: boolean };
export type Field = Partial<FieldPart> & { sheet: string; ref: string; to?: string; parts?: (string | FieldPart)[] };
export type ListRow = { sheet: string; row: number; list: string; index: number };
export type BuiltWorkbook = {
  workbook: ExcelJS.Workbook;
  regions: { proforma: Region; invoice: Region; inr_invoice: Region; packing_list: Region; packing_breakdown?: Region; annexure: Region; vgm: Region[] };
  fields: Field[];
  listRows: ListRow[];
  totals: { usd: number; inr: number; packages: number; net: number; gross: number; cif: ReturnType<typeof proformaCif> };
};

const templates = new Map<string, Promise<ExcelJS.Workbook>>();
function template(file: string) {
  let loading = templates.get(file);
  if (!loading) {
    loading = new ExcelJS.Workbook().xlsx.readFile(path.join(TEMPLATES, file)).catch((e) => {
      templates.delete(file);
      throw e;
    });
    templates.set(file, loading);
  }
  return loading;
}

const num = (v: unknown) => Number(v) || 0;
const str = (v: unknown) => String(v ?? "").trim();
const range = (a: number, b: number) => Array.from({ length: Math.max(0, b - a + 1) }, (_, i) => a + i);
const times = (row: number, n: number) => Array.from({ length: n }, () => row);
const colNo = (letters: string) => [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
const splitRef = (ref: string) => {
  const m = /^([A-Z]+)(\d+)$/.exec(ref)!;
  return { col: m[1], row: Number(m[2]) };
};
const quote = (s: string) => `"${s.replace(/"/g, '""')}"`;

export function docDate(v: unknown) {
  const s = str(v);
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  return iso ? `${iso[3]}.${iso[2]}.${iso[1]}` : s;
}

/** Break text over a fixed number of rows. Line breaks typed by the user win; the last row takes any overflow. */
export function splitLines(text: unknown, maxChars: number, rows: number): string[] {
  const out: string[] = [];
  for (const part of str(text).split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
    let line = "";
    for (const word of part.split(/\s+/)) {
      if (line && `${line} ${word}`.length > maxChars) {
        out.push(line);
        line = word;
      } else line = line ? `${line} ${word}` : word;
    }
    if (line) out.push(line);
  }
  if (out.length > rows) out.splice(rows - 1, out.length, out.slice(rows - 1).join(" "));
  return out;
}

function words(total: number, currency: string) {
  const whole = Math.floor(total + 1e-6);
  const cents = Math.round((total - whole) * 100);
  const say = (n: number) => moneyWords(n, currency === "INR" ? "USD" : currency).replace(/^.*?:-\s*/, "");
  return [say(whole), cents ? `AND CENTS ${say(cents)}` : ""].filter(Boolean).join(" ");
}

/** Rupees the Indian way: "TWO LAKH FIVE THOUSAND AND PAISE FIFTY ONLY". */
function rupeeWords(total: number) {
  const whole = Math.floor(total + 1e-6);
  const paise = Math.round((total - whole) * 100);
  const say = (n: number) => indianMoneyWords(n).replace(/^INR :-\s*/, "").replace(/\s*ONLY$/, "");
  return [say(whole), paise ? `AND PAISE ${say(paise)}` : "", "ONLY"].filter(Boolean).join(" ");
}

class SheetCopy {
  ws: ExcelJS.Worksheet;
  fields: Field[] = [];
  listRows: ListRow[] = [];
  constructor(wb: ExcelJS.Workbook, private images: Map<string, number>, private src: ExcelJS.Worksheet, name: string, private plan: number[], lastCol: number, pictureSrc = src) {
    this.ws = wb.addWorksheet(name, {
      pageSetup: { paperSize: 9, orientation: "portrait", fitToPage: true, fitToWidth: 1, fitToHeight: 0, horizontalCentered: true, margins: { left: 0.3, right: 0.3, top: 0.3, bottom: 0.3, header: 0, footer: 0 } },
      views: [{ showGridLines: false }],
    });
    for (let c = 1; c <= lastCol; c++) this.ws.getColumn(c).width = src.getColumn(c).width ?? 8;
    plan.forEach((from, i) => {
      const a = src.getRow(from);
      const b = this.ws.getRow(i + 1);
      b.height = a.height || 15;
      for (let c = 1; c <= lastCol; c++) {
        const cell = a.getCell(c);
        const to = b.getCell(c);
        to.style = structuredClone(cell.style);
        if (cell.master === cell && cell.value != null) to.value = cell.value;
      }
    });
    for (const ref of (src.model as any).merges as string[]) {
      const [a, b] = ref.split(":").map(splitRef);
      if (colNo(a.col) > lastCol) continue;
      const span = b.row - a.row;
      plan.forEach((from, i) => {
        if (from !== a.row || plan[i + span] !== b.row) return;
        (this.ws as any).mergeCellsWithoutStyle(`${a.col}${i + 1}:${b.col}${i + 1 + span}`);
      });
    }
    const pictures = pictureSrc.getImages();
    const letterheads = new Set(pictures.filter((p) => (p.range.tl as any).nativeRow === 0).map((p) => p.imageId));
    for (const img of pictures) {
      const tl = img.range.tl as any;
      if (tl.nativeCol >= lastCol) continue;
      // The template repeats the letterhead under the INR invoice. The strip under the USD invoice belongs there.
      const repeated = tl.nativeRow > 0 && letterheads.has(img.imageId);
      const picture = repeated ? pictures.find((p) => (p.range.tl as any).nativeRow === tl.nativeRow && !letterheads.has(p.imageId)) : img;
      if (!picture) continue;
      const at = plan.indexOf(tl.nativeRow + 1);
      const media = pictureSrc.workbook.getImage(Number(picture.imageId));
      if (at < 0 || !media) continue;
      const key = String(picture.imageId);
      if (!this.images.has(key)) this.images.set(key, wb.addImage({ buffer: media.buffer as any, extension: media.extension }));
      const id = this.images.get(key)!;
      this.ws.addImage(id, { tl: { nativeCol: tl.nativeCol, nativeColOff: tl.nativeColOff, nativeRow: at, nativeRowOff: tl.nativeRowOff } as any, ext: (img.range as any).ext });
    }
  }
  /** Output row for the nth copy of a template row. */
  row(tpl: number, nth = 0) {
    let seen = -1;
    const i = this.plan.findIndex((r) => r === tpl && ++seen === nth);
    if (i < 0) throw new Error(`Template row ${tpl} (${nth}) is not on sheet ${this.ws.name}`);
    return i + 1;
  }
  set(ref: string, value: string | number | null | undefined, numFmt?: string) {
    const cell = this.ws.getCell(ref);
    cell.value = value === "" || value == null ? null : value;
    if (numFmt) cell.numFmt = numFmt;
    if (typeof value === "string" && !cell.alignment?.wrapText) cell.alignment = { ...cell.alignment, shrinkToFit: true };
  }
  formula(ref: string, formula: string, result: string | number, numFmt?: string) {
    const cell = this.ws.getCell(ref);
    cell.value = { formula, result: result as any, date1904: false } as any;
    if (numFmt) cell.numFmt = numFmt;
    if (typeof result === "string" && !cell.alignment?.wrapText) cell.alignment = { ...cell.alignment, shrinkToFit: true };
  }
  bind(ref: string, path: string, label: string, kind: FieldKind = "text", pick?: string, to?: string) {
    this.fields.push({ sheet: this.ws.name, ref, to, path, label, kind, pick });
  }
  bindParts(ref: string, parts: (string | FieldPart)[]) {
    this.fields.push({ sheet: this.ws.name, ref, parts });
  }
  listRow(row: number, list: string, index: number) {
    if (this.listRows.some((l) => l.row === row && l.list === list)) return;
    this.listRows.push({ sheet: this.ws.name, row, list, index });
  }
  remerge(from: string, to: string) {
    this.ws.unMergeCells(from);
    (this.ws as any).mergeCellsWithoutStyle(to);
  }
}

/** With `editing`, unfinished rows and unused charges stay visible so they can be typed into. */
export async function buildWorkbook(raw: any, settings: Record<string, any>, editing = false, withPhotos = false): Promise<BuiltWorkbook> {
  const company: Record<string, any> = { ...COMPANY_DEFAULTS, ...settings };
  const [tpl, invTpl] = await Promise.all([template("export-documents.xlsx"), template("invoice.xlsx")]);
  const app = raw ?? {};
  const wb = new ExcelJS.Workbook();
  wb.creator = str(company.companyName);
  wb.calcProperties.fullCalcOnLoad = true;
  const images = new Map<string, number>();

  const calc = invoiceCalc(app);
  const items = calc.items.filter((it) => editing || str(it.description) || num(it.quantity) || num(it.amount));
  const inrRows = calc.inrRows.filter((_, i) => items.includes(calc.items[i]));
  const containers: any[] = app.containers?.length ? app.containers : [{}];
  const bills: any[] = (app.gst_bills ?? []).filter((b: any) => editing || str(b?.bill_no) || str(b?.company_name) || str(b?.gst_no));
  // The weight calculation is for the staff. It is saved and shown on screen, but never printed or exported.
  const lines: any[] = editing ? (app.packing_lines ?? []).map(packingLine) : [];
  const nepal = destIsNepalBhutan(app.final_destination_text);

  const exporter = str(app.exporter_name) || str(company.companyName);
  const exporterAddress = str(app.exporter_address) || str(company.exporterAddress);
  const ids = {
    iec: str(app.iec_no) || str(company.iec),
    gst: str(app.gst_no) || str(company.gstin),
    bin: str(app.bin_no) || str(company.bin),
    aeo: str(app.aeo_no) || str(company.aeo),
    lut: str(app.lut_no) || str(company.lutNo),
  };
  const currency = str(app.invoice_currency).toUpperCase() || "USD";
  const curLabel = currency === "USD" ? "US $ :-" : `${currency} :-`;
  const consignee = [str(app.consignee_name) || "TO ORDER", ...splitLines([app.consignee_address, app.consignee_phone && `TEL: ${app.consignee_phone}`, app.consignee_email && `EMAIL: ${app.consignee_email}`, app.consignee_tax_id && `TAX ID: ${app.consignee_tax_id}`].filter(Boolean).join("\n"), 46, 2)];
  const notify = [str(app.notify_name), ...splitLines([app.notify_address, app.notify_phone && `TEL: ${app.notify_phone}`, app.notify_party].filter(Boolean).join("\n"), 52, 2)].filter(Boolean);
  // Further consignees and notify parties get two rows each: the name, then the address and phone.
  const parties = (list: any): any[] => (Array.isArray(list) ? list : []).filter((p) => editing || str(p?.name));
  const moreConsignees = parties(app.other_consignees);
  const moreNotify = parties(app.other_notify);
  const partyAddress = (p: any) => [str(p?.address).replace(/\s*,?\s*\n\s*/g, ", "), str(p?.phone) && `TEL: ${str(p.phone)}`].filter(Boolean).join(", ");
  // Each further buyer stands under its own heading. An address row is only there when it is needed.
  const ORDINALS = ["SECOND", "THIRD", "FOURTH", "FIFTH", "SIXTH"];
  type BuyerRow = { text: string; heading?: boolean; list?: number; part?: "name" | "address" };
  const secondNotify = str(app.second_notify);
  const buyerRows: BuyerRow[] = [];
  const buyerHeading = () => buyerRows.push({ text: `${ORDINALS[buyerRows.filter((r) => r.heading).length] ?? "OTHER"} BUYER :-`, heading: true });
  if (secondNotify) {
    buyerHeading();
    buyerRows.push({ text: secondNotify });
  }
  moreNotify.forEach((p, i) => {
    buyerHeading();
    buyerRows.push({ text: str(p?.name), list: i, part: "name" });
    if (editing || partyAddress(p)) buyerRows.push({ text: partyAddress(p), list: i, part: "address" });
  });
  const partyRows = Math.max(2 * moreConsignees.length, buyerRows.length);
  const noteLines = (note: unknown) => {
    const lines = splitLines(note, 118, 6);
    return editing ? [...lines, ...Array(Math.max(0, 2 - lines.length)).fill("")] : lines;
  };
  const invoiceNote = noteLines(app.invoice_note);
  const packingNote = noteLines(app.packing_note);
  /** The "NOTE" heading takes a row of its own. */
  const noteRows = (lines: string[]) => (lines.length ? lines.length + 1 : 0);
  const hsn = str(app.hsn_codes) || [...new Set(items.flatMap((it) => str(it.hsn_code).split(",")).map((c) => c.trim()).filter(Boolean))].join(", ");
  const products = str(app.products_desc);
  const invNo = str(app.invoice_no);
  const invDate = docDate(app.invoice_date);
  const declaration = splitLines(str(app.declaration) || str(company.declaration), 64, 2);
  const rodtep = splitLines(str(app.rodtep_text) || COMPANY_DEFAULTS.rodtepText, 115, 2);
  const igst = nepal ? "" : str(app.igst_bond_text) || str(company.igstBondText);
  const origin = str(app.state_of_origin) || str(company.stateOfOrigin);

  /* ---------------------------------------------------------------- INVOICE */
  const N = items.length;
  const C = containers.length;
  // The products of a container stand together, followed by a row with that container's total and an empty row.
  const { loads, loose } = containerLoads(items, C);
  type GoodsRow = { item: number } | { load: (typeof loads)[number] } | null;
  const goodsRows: GoodsRow[] = [...loads.flatMap((load): GoodsRow[] => [...load.rows.map((item) => ({ item })), { load }, null]), ...loose.map((item) => ({ item }))];
  if (goodsRows.length && !goodsRows[goodsRows.length - 1]) goodsRows.pop();
  const itemOrder = goodsRows.flatMap((r) => (r && "item" in r ? [r.item] : []));
  const charges = editing ? calc.allCharges.filter((c) => c.usd || c.inrUsd || c.included || (/^(loading|other)_charge$/.test(c.key) ? c.usdOn || c.inrOn : nepal)) : calc.charges;
  // Copies of a product row: one for the rupee value and one for the tax on it.
  const igstRows = calc.igst || calc.inrIgst ? 2 : 0;
  const showIncluded = calc.included > 0 || editing;
  // Empty rows keep the table of a short invoice at its usual height.
  const pad = Math.max(0, 8 - goodsRows.length - (showIncluded ? 1 : 0) - charges.length - igstRows);
  const goodsPlan = goodsRows.map((r) => (!r ? 26 : "load" in r ? 24 : 23));
  const rodtepRows = (first: number) => range(first, first + rodtep.length - 1);
  const invPlan = [...range(1, 12), ...times(12, partyRows), ...range(13, 18), ...times(19, C), 20, 21, 22, ...goodsPlan, ...times(25, pad), ...(showIncluded ? [27] : []), ...times(30, charges.length), ...times(23, igstRows), 31, 32, ...times(35, noteRows(invoiceNote)), ...rodtepRows(33), ...range(35, 47)];
  const inv = new SheetCopy(wb, images, invTpl.getWorksheet(SHEETS.invoice)!, SHEETS.invoice, invPlan, 23, tpl.getWorksheet(SHEETS.invoice)!);
  const rateFmt = (n: number) => (Number.isInteger(n) ? "0" : Math.abs(n * 100 - Math.round(n * 100)) > 1e-6 ? "0.000" : "0.00");
  const cents = Math.abs(calc.usdTotal - Math.round(calc.usdTotal)) > 0.004 || items.some((it) => !Number.isInteger(it.amount));
  const money = cents ? "0.00" : "0";

  splitLines(exporterAddress, 46, 5).forEach((line, i) => {
    inv.set(`A${5 + i}`, line);
    inv.set(`L${5 + i}`, line);
  });
  for (const c of ["A", "L"]) inv.set(`${c}4`, exporter);
  inv.set("I4", invNo);
  inv.set("I5", invDate);
  const sameInrNumber = company.inrNumberMode === "same";
  const inrNo = str(app.inr_invoice_no);
  const inrDate = docDate(app.inr_invoice_date);
  if (inrNo && inrNo !== invNo) inv.set("T4", inrNo);
  else if (inrNo || sameInrNumber) inv.formula("T4", 'IF(I4="","",I4)', invNo);
  if (inrDate && inrDate !== invDate) inv.set("T5", inrDate);
  else if (inrDate || sameInrNumber) inv.formula("T5", 'IF(I5="","",I5)', invDate);
  for (const c of ["I", "T"]) {
    inv.set(`${c}6`, ids.iec);
    inv.set(`${c}7`, ids.gst);
    inv.set(`${c}8`, ids.aeo);
    inv.set(`${c}9`, ids.bin);
  }
  consignee.forEach((line, i) => {
    inv.set(`A${11 + i}`, line);
    inv.set(`L${11 + i}`, line);
  });
  [0, 1, 2].forEach((i) => {
    inv.set(`F${11 + i}`, notify[i]);
    inv.formula(`Q${11 + i}`, `IF(F${11 + i}="","",F${11 + i})`, notify[i] ?? "");
  });
  /** Rows below the consignee move down when there are more parties. */
  const low = (ref: string) => ref.replace(/\d+$/, (r) => String(Number(r) + partyRows));
  const link = (to: string, from: string, value: string) => inv.formula(to, `IF(${from}="","",${from})`, value);
  inv.set(low("A15"), str(app.port_loading_text));
  link(low("L15"), low("A15"), str(app.port_loading_text));
  inv.set(low("C15"), str(app.port_discharge_text));
  link(low("N15"), low("C15"), str(app.port_discharge_text));
  inv.set(low("H14"), str(app.payment_terms));
  inv.set(low("S14"), str(app.inr_payment_terms) || str(app.payment_terms));
  inv.set(low("H15"), str(app.export_terms));
  link(low("S15"), low("H15"), str(app.export_terms));
  inv.set(low("A17"), str(app.country_origin) || "INDIA");
  link(low("L17"), low("A17"), str(app.country_origin) || "INDIA");
  inv.set(low("C17"), str(app.final_destination_text));
  link(low("N17"), low("C17"), str(app.final_destination_text));
  inv.set(low("H16"), hsn);
  link(low("S16"), low("H16"), hsn);
  inv.set(low("H17"), products);
  link(low("S17"), low("H17"), products);
  containers.forEach((c, i) => {
    const r = inv.row(19, i);
    if (i) inv.ws.getRow(r).height = 24;
    const vals: [string, string, string][] = [
      ["A", "L", str(c.container_no)],
      ["C", "N", str(c.line_seal_no)],
      ["E", "P", str(c.electronic_seal_no)],
      ["H", "S", str(c.quantity).toUpperCase() || str(c.size)],
    ];
    for (const [a, b, v] of vals) {
      inv.set(`${a}${r}`, v);
      link(`${b}${r}`, `${a}${r}`, v);
    }
  });
  const head = inv.row(21);
  inv.set(`C${head}`, products.toUpperCase());
  inv.set(`N${head}`, products.toUpperCase());
  inv.set(`J${head}`, `(in ${currency})`);
  inv.set(`W${head}`, `(in ${currency})`);
  inv.set(`T${head - 1}`, currency);

  const sumFrom = head + 2;
  const totalRow = inv.row(32);
  const chargeAt = (i: number) => inv.row(30, i);
  const includedRefs = charges.flatMap((c, i) => (c.included && calc.included ? [`$W$${chargeAt(i)}`] : []));
  const invRow = (i: number) => inv.row(23, itemOrder.indexOf(i));
  const invLoadRow = (container: number) => inv.row(24, loads.findIndex((l) => l.container === container));
  const itemRef = (col: string, i: number) => `${col}${invRow(i)}`;
  const goodsRef = N ? `SUM($J$${inv.row(23, 0)}:$J$${inv.row(23, N - 1)})` : "0";
  const amountFmt = (n: number) => (Math.abs(n - Math.round(n)) > 0.004 ? "0.00" : "0");
  items.forEach((it, i) => {
    const r = invRow(i);
    const row = inrRows[i];
    const desc = [str(it.description), str(it.brand_name) && `BRAND: ${str(it.brand_name)}`, str(it.dimensions).replace(/\s*\n\s*/g, " ")].filter(Boolean).join(" - ");
    inv.set(`C${r}`, desc);
    link(`N${r}`, `C${r}`, desc);
    const qty = num(it.quantity);
    inv.set(`G${r}`, qty || null);
    if (qty) inv.formula(`R${r}`, `G${r}`, qty);
    inv.set(`H${r}`, str(it.unit));
    link(`S${r}`, `H${r}`, str(it.unit));
    if (num(it.pcs_per_unit) && qty) {
      inv.formula(`B${r}`, `G${r}*${num(it.pcs_per_unit)}`, it.packages);
      inv.formula(`M${r}`, `R${r}*${num(it.pcs_per_unit)}`, it.packages);
    } else if (it.packages) {
      inv.set(`B${r}`, it.packages);
      inv.formula(`M${r}`, `B${r}`, it.packages);
    }
    const rate = num(it.rate);
    if (qty && rate) {
      inv.set(`I${r}`, rate, rateFmt(rate));
      inv.formula(`J${r}`, `I${r}*G${r}`, it.amount, money);
    } else inv.set(`J${r}`, it.amount || null, money);

    if (calc.ex) inv.set(`L${r}`, calc.ex);
    if (row.byQty) {
      if (row.manual) inv.set(`T${r}`, row.usdRate);
      else if (includedRefs.length) inv.formula(`T${r}`, `ROUNDDOWN(I${r}*(${goodsRef}-${includedRefs.join("-")})/${goodsRef},3)`, row.usdRate);
      else inv.formula(`T${r}`, `I${r}`, row.usdRate);
      inv.formula(`W${r}`, `T${r}*R${r}`, row.usdAmount);
      if (calc.ex) {
        inv.formula(`U${r}`, `T${r}*L${r}`, row.inrRate);
        inv.formula(`V${r}`, `U${r}*R${r}`, row.inrAmount);
      }
    } else if (row.usdAmount) {
      inv.set(`W${r}`, row.usdAmount);
      if (calc.ex) inv.formula(`V${r}`, `W${r}*L${r}`, row.inrAmount);
    }
    inv.ws.getCell(`T${r}`).numFmt = rateFmt(row.usdRate);
    inv.ws.getCell(`U${r}`).numFmt = Math.abs(row.inrRate * 10 - Math.round(row.inrRate * 10)) > 1e-6 ? "0.00" : "0.0";
    inv.ws.getCell(`W${r}`).numFmt = amountFmt(row.usdAmount);
  });
  for (const load of loads) {
    const r = invLoadRow(load.container);
    const no = str(containers[load.container]?.container_no);
    inv.formula(`B${r}`, `SUM(B${r - load.rows.length}:B${r - 1})`, load.packages);
    for (const c of ["C", "N"]) {
      if (no) link(`${c}${r}`, `A${inv.row(19, load.container)}`, no);
      else inv.set(`${c}${r}`, `CONTAINER ${load.container + 1}`);
    }
  }
  if (calc.included) {
    const text = calc.charges.filter((c) => c.included).map((c) => `${c.label}: ${c.usd} ${currency}`).join(", ");
    inv.set(`C${inv.row(27)}`, `THIS VALUE ALREADY ADD IN PRODUCTS ${str(app.export_terms) || "CIF"} PRICE\n${text}`);
  }
  charges.forEach((c, i) => {
    const r = chargeAt(i);
    if (!c.included && (c.usd || (editing && c.usdOn))) {
      inv.set(`C${r}`, c.label);
      inv.set(`J${r}`, c.usd || null, Number.isInteger(c.usd) ? money : "0.00");
    }
    if (c.inrUsd || (editing && c.inrOn)) inv.set(`U${r}`, c.label);
    if (c.included || c.inrKey) inv.set(`W${r}`, c.inrUsd || null, Number.isInteger(c.inrUsd) ? undefined : "0.00");
    else if (c.inrUsd) inv.formula(`W${r}`, `J${r}`, c.inrUsd);
    if (calc.ex && N && c.inrUsd) inv.formula(`V${r}`, `W${r}*${itemRef("$L$", 0)}`, c.inrUsd * calc.ex);
  });
  const pcsRow = inv.row(31);
  // Adds the container totals, so that nothing is counted twice.
  inv.formula(`B${pcsRow}`, loads.length ? [...loads.map((l) => `B${invLoadRow(l.container)}`), ...loose.map((i) => itemRef("B", i))].join("+") : `SUM(B${sumFrom}:B${pcsRow - 1})`, calc.packages);
  inv.formula(`M${pcsRow}`, `SUM(M${sumFrom}:M${pcsRow - 1})`, calc.packages);
  const quantity = items.reduce((s, it) => s + num(it.quantity), 0);
  if (quantity) inv.formula(`R${pcsRow}`, `SUM(R${sumFrom}:R${pcsRow - 1})`, quantity);
  if (igstRows) {
    const first = inv.row(23, N);
    const rate = N ? itemRef("$L$", 0) : String(calc.ex);
    const lines = (col: string, igst: typeof calc.igst, usdRef: string, inrRef: string, usd: number) => {
      if (!igst) return;
      if (currency !== "INR") inv.formula(`${col}${first}`, `ROUND(${usdRef},3)&" ${currency} X "&${rate}&" = "&ROUND(${inrRef},2)&" INR"`, `${round(usd, 3)} ${currency} X ${calc.ex} = ${igst.base} INR`);
      inv.formula(`${col}${first + 1}`, `ROUND(${inrRef},2)&" INR X ${igst.percent}% IGST = "&ROUND(ROUND(${inrRef},2)*${igst.percent}/100,2)&" INR IGST"`, `${igst.base} INR X ${igst.percent}% IGST = ${igst.tax} INR IGST`);
      for (const r of [first, first + 1]) {
        const cell = inv.ws.getCell(`${col}${r}`);
        cell.font = { ...cell.font, size: 10, bold: true };
      }
    };
    const inrGoods = `SUM(V${sumFrom}:V${pcsRow - 1})`;
    lines("C", calc.igst, `J${totalRow}`, `J${totalRow}*${rate}`, calc.usdTotal);
    lines("N", calc.inrIgst, `W${totalRow}`, inrGoods, calc.inrUsdTotal);
    if (calc.inrIgst) {
      // Sits inside the range of the rupee total, so the total includes the tax.
      inv.set(`U${pcsRow}`, "IGST");
      inv.formula(`V${pcsRow}`, `ROUND(ROUND(${inrGoods},2)*${calc.inrIgst.percent}/100,2)`, calc.inrIgst.tax, "0.00");
      for (const c of ["U", "V"]) {
        const cell = inv.ws.getCell(`${c}${pcsRow}`);
        cell.font = { ...cell.font, bold: c === "U" };
        cell.alignment = { ...cell.alignment, horizontal: "center" };
      }
    }
  }
  inv.formula(`J${totalRow}`, `SUM(J${sumFrom}:J${totalRow - 1})`, calc.usdTotal, money);
  inv.formula(`V${totalRow}`, `SUM(V${sumFrom}:V${totalRow - 1})`, calc.inrGrandTotal);
  inv.formula(`W${totalRow}`, `SUM(W${sumFrom}:W${totalRow - 1})`, calc.inrUsdTotal, amountFmt(calc.inrUsdTotal));
  const inWords = str(app.amount_in_words) || (currency === "INR" ? rupeeWords(calc.usdTotal) : words(calc.usdTotal, currency));
  inv.set(`A${totalRow}`, curLabel);
  inv.set(`L${totalRow}`, curLabel);
  inv.set(`I${totalRow}`, currency);
  inv.set(`B${totalRow}`, inWords);
  // With its own charges or typed rates the INR invoice has another total, so its words cannot follow the USD invoice.
  const ownTotal = calc.charges.some((c) => c.inrUsd !== c.usd) || inrRows.some((r) => r.manual);
  const shown = Math.round(calc.inrUsdTotal);
  if (ownTotal && !str(app.amount_in_words)) inv.set(`N${totalRow}`, currency === "INR" ? rupeeWords(shown) : words(shown, currency));
  else link(`N${totalRow}`, `B${totalRow}`, inWords);

  const setParties = (s: SheetCopy, first: number, buyers: string[]) => {
    moreConsignees.forEach((p, i) => buyers.forEach((c) => {
      s.set(`${c}${first + 2 * i}`, str(p?.name));
      s.set(`${c}${first + 2 * i + 1}`, partyAddress(p));
    }));
  };
  const setNote = (s: SheetCopy, first: number, cols: string[], lines: string[]) => {
    if (!lines.length) return;
    for (const c of cols)
      ["NOTE :-", ...lines].forEach((line, i) => {
        const ref = `${c}${first + i}`;
        s.set(ref, line);
        const cell = s.ws.getCell(ref);
        cell.font = { ...cell.font, bold: i === 0 };
        cell.alignment = { ...cell.alignment, horizontal: "left", vertical: "middle", wrapText: false, shrinkToFit: true };
      });
  };
  setParties(inv, 14, ["A", "L"]);
  const boldHeading = (s: SheetCopy, ref: string, row: BuyerRow) => {
    const cell = s.ws.getCell(ref);
    if (row.heading) cell.font = { ...cell.font, bold: true };
  };
  buyerRows.forEach((row, n) => {
    const r = 14 + n;
    inv.set(`F${r}`, row.text);
    link(`Q${r}`, `F${r}`, row.text);
    for (const c of ["F", "Q"]) boldHeading(inv, `${c}${r}`, row);
  });
  setNote(inv, totalRow + 1, ["A", "L"], invoiceNote);

  // `notes` is the number of note rows above, which are copies of the same template row as the bond line.
  const closing = (s: SheetCopy, cols: string[], first: number, sellerCol: Record<string, string>, notes: number, lut: Record<string, boolean>) => {
    for (const c of cols) {
      rodtep.forEach((line, i) => s.set(`${c}${s.row(first + i)}`, line));
      s.set(`${c}${s.row(first + 2, notes)}`, igst);
      s.set(`${c}${s.row(first + 3)}`, lut[c] && ids.lut ? `LUT NO :${ids.lut}` : null);
      s.set(`${sellerCol[c]}${s.row(first + 3)}`, exporter);
      s.set(`${c}${s.row(first + 5)}`, `State of Origin ${origin}`);
      [0, 1].forEach((i) => s.set(`${c}${s.row(first + 7 + i)}`, declaration[i]));
    }
  };
  // The LUT is for export without paying IGST, so an invoice that charges IGST does not name it.
  const lutOn = { A: !calc.igst, L: !calc.inrIgst };
  closing(inv, ["A", "L"], 33, { A: "G", L: "R" }, noteRows(invoiceNote), lutOn);
  inv.ws.pageSetup.printArea = `A1:J${invPlan.length}&&L1:W${invPlan.length}`;

  const bindHeader = (s: SheetCopy, c: { seller: string; buyer: string; value: string; discharge: string; terms: string; first: number; aeo?: boolean; inr?: boolean }) => {
    const r = c.first;
    s.bind(`${c.seller}4`, "exporter_name", "Exporter name");
    s.bind(`${c.seller}5`, "exporter_address", "Exporter address", "area", undefined, `${c.seller}${c.aeo ? 9 : 8}`);
    s.bind(`${c.value}4`, c.inr ? "inr_invoice_no" : "invoice_no", c.inr ? "INR invoice number" : "Invoice number");
    s.bind(`${c.value}5`, c.inr ? "inr_invoice_date" : "invoice_date", c.inr ? "INR invoice date" : "Invoice date", "date");
    s.bind(`${c.value}6`, "iec_no", "IEC number");
    s.bind(`${c.value}7`, "gst_no", "GST number");
    s.bind(`${c.value}${c.aeo ? 9 : 8}`, "bin_no", "BIN number");
    if (c.aeo) s.bind(`${c.value}8`, "aeo_no", "AEO number");
    s.bind(`${c.seller}${r}`, "consignee_name", "Consignee", "text", "consignee");
    s.bind(`${c.seller}${r + 1}`, "consignee_address", "Consignee address", "area", undefined, `${c.seller}${r + 2}`);
    s.bind(`${c.buyer}${r}`, "notify_name", "Notify buyer", "text", "notify");
    s.bind(`${c.buyer}${r + 1}`, "notify_address", "Notify buyer address", "area", undefined, `${c.buyer}${r + 2}`);
    const partyParts = (list: string, i: number, p: any, label: string): (string | FieldPart)[] => [
      { path: `${list}.${i}.address`, label: `${label} address`, kind: "text", text: str(p?.address).replace(/\s*,?\s*\n\s*/g, ", ") },
      "  TEL: ",
      { path: `${list}.${i}.phone`, label: `${label} phone`, kind: "text", text: str(p?.phone) },
    ];
    moreConsignees.forEach((p, i) => {
      const at = r + 3 + 2 * i;
      s.listRow(at, "other_consignees", i);
      s.bind(`${c.seller}${at}`, `other_consignees.${i}.name`, "Other consignee", "text", "other_consignees");
      s.bindParts(`${c.seller}${at + 1}`, partyParts("other_consignees", i, p, "Other consignee"));
    });
    buyerRows.forEach((row, n) => {
      const at = r + 3 + n;
      if (row.heading) return;
      if (row.list == null) return s.bind(`${c.buyer}${at}`, "second_notify", "Second notify party");
      if (row.part === "address") return s.bindParts(`${c.buyer}${at}`, partyParts("other_notify", row.list, moreNotify[row.list], "Other notify party"));
      s.listRow(at, "other_notify", row.list);
      s.bind(`${c.buyer}${at}`, `other_notify.${row.list}.name`, "Other notify party", "text", "other_notify");
    });
    const d = r + partyRows;
    s.bind(`${c.terms}${d + 3}`, c.inr ? "inr_payment_terms" : "payment_terms", c.inr ? "Payment terms for the INR invoice" : "Payment terms");
    s.bind(`${c.terms}${d + 4}`, "export_terms", "Export terms", "text", "export_terms");
    s.bind(`${c.terms}${d + 5}`, "hsn_codes", "HSN codes", "text", "hsn");
    s.bind(`${c.terms}${d + 6}`, "products_desc", "Product headings", "text", "header");
    s.bind(`${c.seller}${d + 4}`, "port_loading_text", "Port of loading", "text", "port_loading");
    s.bind(`${c.discharge}${d + 4}`, "port_discharge_text", "Port of discharge", "text", "port_discharge");
    s.bind(`${c.seller}${d + 6}`, "country_origin", "Country of origin");
    s.bind(`${c.discharge}${d + 6}`, "final_destination_text", "Final destination", "text", "country");
  };
  const bindClosing = (s: SheetCopy, col: string, first: number, notes: number, lut: boolean) => {
    if (!nepal) s.bind(`${col}${s.row(first + 2, notes)}`, "igst_bond_text", "IGST bond text");
    if (lut) s.bindParts(`${col}${s.row(first + 3)}`, ["LUT NO :", { path: "lut_no", label: "LUT number", kind: "text", text: ids.lut }]);
    s.bindParts(`${col}${s.row(first + 5)}`, ["State of Origin ", { path: "state_of_origin", label: "State of origin and district", kind: "text", text: origin }]);
    s.bind(`${col}${s.row(first + 7)}`, "declaration", "Declaration", "area", undefined, `${col}${s.row(first + 8)}`);
  };
  const bindNote = (s: SheetCopy, col: string, first: number, lines: string[], path: string, label: string) => {
    if (lines.length) s.bind(`${col}${first + 1}`, path, label, "area", path, `${col}${first + lines.length}`);
  };
  const bindContainers = (s: SheetCopy, tplRow: number, cols: string[]) =>
    containers.forEach((_, i) => {
      const r = s.row(tplRow, i);
      s.listRow(r, "containers", i);
      s.bind(`${cols[0]}${r}`, `containers.${i}.container_no`, "Container number");
      s.bind(`${cols[1]}${r}`, `containers.${i}.line_seal_no`, "Line seal number");
      s.bind(`${cols[2]}${r}`, `containers.${i}.electronic_seal_no`, "Electronic seal number");
      if (cols[3]) s.bind(`${cols[3]}${r}`, `containers.${i}.quantity`, "Container quantity", "text", "container_quantity");
    });
  const bindItem = (s: SheetCopy, r: number, i: number, cols: string[]) => {
    s.bind(`${cols[0]}${r}`, `items.${i}.packages`, "Packages", "packages");
    s.bind(`${cols[1]}${r}`, `items.${i}.description`, "Description of goods", "text", "product");
    s.bind(`${cols[2]}${r}`, `items.${i}.quantity`, "Quantity", "number");
    s.bind(`${cols[3]}${r}`, `items.${i}.unit`, "SET or PCS", "text", "unit");
  };
  bindHeader(inv, { seller: "A", buyer: "F", value: "I", discharge: "C", terms: "H", first: 11, aeo: true });
  bindHeader(inv, { seller: "L", buyer: "Q", value: "T", discharge: "N", terms: "S", first: 11, aeo: true, inr: true });
  bindContainers(inv, 19, ["A", "C", "E", "H"]);
  bindContainers(inv, 19, ["L", "N", "P", "S"]);
  items.forEach((_, i) => {
    const r = invRow(i);
    inv.listRow(r, "items", i);
    bindItem(inv, r, i, ["B", "C", "G", "H"]);
    bindItem(inv, r, i, ["M", "N", "R", "S"]);
    inv.bind(`I${r}`, `items.${i}.rate`, "Rate", "number");
    inv.bind(`L${r}`, "exchange_rate", "Exchange rate", "number");
    inv.bind(`T${r}`, `items.${i}.inr_rate`, "Rate on the INR invoice (leave empty to calculate)", "number");
  });
  if (editing) {
    const part = (path: string, label: string, usd: number): FieldPart => ({ path, label, kind: "number", text: usd ? String(usd) : "" });
    inv.bindParts(`C${inv.row(27)}`, [
      `THIS VALUE ALREADY ADD IN PRODUCTS ${str(app.export_terms) || "CIF"} PRICE\nINSURANCE: `,
      part("cif_insurance", "Insurance included in the price", num(app.cif_insurance)),
      ` ${currency}, FREIGHT: `,
      part("cif_freight", "Freight included in the price", num(app.cif_freight)),
      ` ${currency}`,
    ]);
  }
  charges.forEach((c, i) => {
    if (c.included || c.usdOn) inv.bind(`${c.included ? "W" : "J"}${chargeAt(i)}`, c.key, `${c.label.toLowerCase()}${c.included ? " included in the price" : ""}`, "number");
    if (c.inrKey && c.inrOn) inv.bind(`W${chargeAt(i)}`, c.inrKey, `${c.label.toLowerCase()} on the INR invoice`, "number");
  });
  inv.bind(`I${totalRow}`, "invoice_currency", "Currency", "text", "currency");
  for (const c of ["B", "N"]) inv.bind(`${c}${totalRow}`, "amount_in_words", "Amount in words (leave empty to write it automatically)");
  for (const c of ["A", "L"]) bindNote(inv, c, totalRow + 1, invoiceNote, "invoice_note", "Note on the invoices");
  for (const c of ["A", "L"] as const) bindClosing(inv, c, 33, noteRows(invoiceNote), lutOn[c]);

  const INV = `'${SHEETS.invoice}'!`;
  const fromInv = (s: SheetCopy, to: string, from: string, value: string | number) => s.formula(to, `IF(${INV}${from}="","",${INV}${from})`, value);

  /* ----------------------------------------------------------- PACKING LIST */
  const slots = Math.max(6, goodsRows.length + 1, lines.length);
  const packPlan = [...range(1, 11), ...times(11, partyRows), ...range(12, 17), ...times(18, C), 19, 20, 21, ...times(22, goodsRows.length), ...times(24, slots - goodsRows.length - 1), 27, 28, ...times(31, noteRows(packingNote)), ...rodtepRows(29), ...range(31, 43)];
  const pack = new SheetCopy(wb, images, tpl.getWorksheet(SHEETS.packing)!, SHEETS.packing, packPlan, editing ? 21 : 10);
  const firstSlot = pack.row(21);
  const itemRow = (i: number) => pack.row(22, goodsRows.findIndex((r) => r && "item" in r && r.item === i));
  const loadRow = (container: number) => {
    const at = goodsRows.findIndex((r) => r && "load" in r && r.load.container === container);
    return at < 0 ? null : pack.row(22, at);
  };
  pack.set("A4", exporter);
  splitLines(exporterAddress, 46, 4).forEach((line, i) => pack.set(`A${5 + i}`, line));
  fromInv(pack, "H4", "I4", invNo);
  fromInv(pack, "H5", "I5", invDate);
  pack.set("H6", ids.iec);
  pack.set("H7", ids.gst);
  pack.set("H8", ids.bin);
  consignee.forEach((line, i) => pack.set(`A${10 + i}`, line));
  [0, 1, 2].forEach((i) => fromInv(pack, `F${10 + i}`, `F${11 + i}`, notify[i] ?? ""));
  fromInv(pack, low("A14"), low("A15"), str(app.port_loading_text));
  fromInv(pack, low("C14"), low("C15"), str(app.port_discharge_text));
  fromInv(pack, low("H13"), low("H14"), str(app.payment_terms));
  fromInv(pack, low("H14"), low("H15"), str(app.export_terms));
  fromInv(pack, low("A16"), low("A17"), str(app.country_origin) || "INDIA");
  fromInv(pack, low("C16"), low("C17"), str(app.final_destination_text));
  fromInv(pack, low("H15"), low("H16"), hsn);
  fromInv(pack, low("H16"), low("H17"), products);
  containers.forEach((c, i) => {
    const r = pack.row(18, i);
    const s = inv.row(19, i);
    fromInv(pack, `A${r}`, `A${s}`, str(c.container_no));
    fromInv(pack, `C${r}`, `C${s}`, str(c.line_seal_no));
    fromInv(pack, `E${r}`, `E${s}`, str(c.electronic_seal_no));
    fromInv(pack, `H${r}`, `H${s}`, str(c.quantity).toUpperCase() || str(c.size));
  });
  pack.set(`E${pack.row(20)}`, products.toUpperCase());
  items.forEach((it, i) => {
    const r = itemRow(i);
    const s = invRow(i);
    const v = (ref: string) => inv.ws.getCell(ref).value as any;
    const plain = (x: any) => (x && typeof x === "object" && "result" in x ? x.result : x);
    if (it.packages) pack.formula(`B${r}`, `${INV}B${s}`, it.packages);
    pack.formula(`C${r}`, `${INV}C${s}`, plain(v(`C${s}`)) ?? "");
    if (num(it.quantity)) pack.formula(`G${r}`, `${INV}G${s}`, num(it.quantity));
    fromInv(pack, `H${r}`, `H${s}`, str(it.unit));
    const kg = (x: number) => (Number.isInteger(x) ? "0" : "0.00");
    pack.set(`I${r}`, num(it.net_weight) || null, kg(num(it.net_weight)));
    pack.set(`J${r}`, num(it.gross_weight) || null, kg(num(it.gross_weight)));
  });
  const kgFmt = (x: number) => (Number.isInteger(x) ? "0" : "0.00");
  for (const load of loads) {
    const r = loadRow(load.container)!;
    const from = r - load.rows.length;
    const s = inv.row(19, load.container);
    const no = str(containers[load.container]?.container_no);
    pack.set(`A${r}`, "TOTAL PCS");
    pack.formula(`B${r}`, `SUM(B${from}:B${r - 1})`, load.packages);
    if (no) fromInv(pack, `C${r}`, `A${s}`, no);
    else pack.set(`C${r}`, `CONTAINER ${load.container + 1}`);
    pack.formula(`I${r}`, `SUM(I${from}:I${r - 1})`, load.net, kgFmt(load.net));
    pack.formula(`J${r}`, `SUM(J${from}:J${r - 1})`, load.gross, kgFmt(load.gross));
    for (const c of ["A", "B", "C", "I", "J"]) {
      const cell = pack.ws.getCell(`${c}${r}`);
      cell.font = { ...cell.font, bold: true };
      cell.alignment = { ...cell.alignment, horizontal: "center" };
    }
  }
  /** Adds the container totals, so that nothing is counted twice. */
  const packSum = (col: string, to: number) =>
    loads.length ? [...loads.map((l) => `${col}${loadRow(l.container)}`), ...loose.map((i) => `${col}${itemRow(i)}`)].join("+") : `SUM(${col}${firstSlot}:${col}${to})`;
  const breakdownStyle = tpl.getWorksheet(SHEETS.packing)!.getRow(24);
  for (let i = 0; editing && i < slots; i++) {
    const r = firstSlot + i;
    for (let c = colNo("L"); c <= colNo("U"); c++) pack.ws.getRow(r).getCell(c).style = structuredClone(breakdownStyle.getCell(c).style);
    if (!pack.ws.getCell(`N${r}`).isMerged) (pack.ws as any).mergeCellsWithoutStyle(`N${r}:Q${r}`);
    const p = lines[i];
    if (!p) continue;
    pack.set(`L${r}`, str(p.serial_no) || i + 1);
    pack.set(`N${r}`, str(p.description));
    pack.set(`M${r}`, num(p.pcs) || null);
    for (const [per, col, out, total] of [["per_pcs_net", "R", "T", "net_weight"], ["per_pcs_gross", "S", "U", "gross_weight"]] as const) {
      if (num(p[per])) pack.set(`${col}${r}`, num(p[per]));
      if (num(p[per]) && num(p.pcs)) pack.formula(`${out}${r}`, `M${r}*${col}${r}`, p[total]);
      else pack.set(`${out}${r}`, p[total] || null);
    }
  }
  const packPcs = pack.row(27);
  const packKg = pack.row(28);
  pack.formula(`B${packPcs}`, packSum("B", packPcs - 1), calc.packages);
  pack.formula(`I${packKg}`, packSum("I", packKg - 1), calc.net, kgFmt(calc.net));
  pack.formula(`J${packKg}`, packSum("J", packKg - 1), calc.gross, kgFmt(calc.gross));
  if (lines.length) {
    for (const [col, key] of [["T", "net_weight"], ["U", "gross_weight"]] as const) {
      pack.ws.getCell(`${col}${packKg}`).style = structuredClone(pack.ws.getCell(`${col}${firstSlot}`).style);
      pack.formula(`${col}${packKg}`, `SUM(${col}${firstSlot}:${col}${packKg - 1})`, lines.reduce((s, p) => s + p[key], 0));
    }
  }
  setParties(pack, 13, ["A"]);
  buyerRows.forEach((row, n) => {
    fromInv(pack, `F${13 + n}`, `F${14 + n}`, row.text);
    boldHeading(pack, `F${13 + n}`, row);
  });
  setNote(pack, packKg + 1, ["A"], packingNote);
  const packLut = !calc.igst && !calc.inrIgst;
  closing(pack, ["A"], 29, { A: "G" }, noteRows(packingNote), { A: packLut });
  pack.ws.pageSetup.printArea = `A1:J${packPlan.length}`;
  bindHeader(pack, { seller: "A", buyer: "F", value: "H", discharge: "C", terms: "H", first: 10 });
  bindContainers(pack, 18, ["A", "C", "E", "H"]);
  items.forEach((_, i) => {
    const r = itemRow(i);
    if (editing && C > 1) {
      // Only on screen: which container the product goes in.
      const at = num(items[i].container_row);
      pack.set(`A${r}`, at >= 1 && at <= C ? `CONT. ${at}` : null);
      pack.bind(`A${r}`, `items.${i}.container_row`, "Container of this product", "text", "item_container");
    }
    pack.listRow(r, "items", i);
    bindItem(pack, r, i, ["B", "C", "G", "H"]);
    pack.bind(`I${r}`, `items.${i}.net_weight`, "Net weight in kg", "number");
    pack.bind(`J${r}`, `items.${i}.gross_weight`, "Gross weight in kg", "number");
  });
  lines.forEach((_, i) => {
    const r = firstSlot + i;
    const path = `packing_lines.${i}`;
    pack.listRow(r, "packing_lines", i);
    pack.bind(`L${r}`, `${path}.serial_no`, "Serial number");
    pack.bind(`M${r}`, `${path}.pcs`, "Pieces", "number");
    pack.bind(`N${r}`, `${path}.description`, "Description of goods", "text", "packing_product");
    pack.bind(`R${r}`, `${path}.per_pcs_net`, "Net kg per piece", "number");
    pack.bind(`S${r}`, `${path}.per_pcs_gross`, "Gross kg per piece", "number");
  });
  bindNote(pack, "A", packKg + 1, packingNote, "packing_note", "Note on the packing list");
  bindClosing(pack, "A", 29, noteRows(packingNote), packLut);
  const PACK = `'${SHEETS.packing}'!`;

  /* --------------------------------------------------------------- ANNEXURE */
  const billRows = Math.max(2, bills.length);
  const annPlan = [...range(1, 40), ...times(41, C), 42, 43, ...times(44, billRows), ...range(46, 57)];
  const ann = new SheetCopy(wb, images, tpl.getWorksheet(SHEETS.annexure)!, SHEETS.annexure, annPlan, 10);
  const jurisdiction = (str(app.commissionerate) || str(company.commissionerate)).split("/").map((s) => s.trim()).filter(Boolean);
  const [commissionerate = "", division = "", cgstRange = ""] = jurisdiction;
  ann.set("A4", `RANGE : ${cgstRange},  DIVISION : ${division}, COMMISSIONERATE : ${commissionerate}`.toUpperCase());
  ann.set("G6", exporter);
  splitLines(exporterAddress, 36, 5).forEach((line, i) => ann.set(`G${7 + i}`, line));
  ann.set("G12", ids.iec);
  ann.set("G13", str(app.branch_code) || str(company.branchCode));
  ann.set("G14", ids.bin);
  ann.set("G16", str(app.supplier_name));
  const factory = splitLines(str(app.factory_address) || str(app.supplier_address), 36, 2);
  if (factory.length > 1) ann.set("G17", factory[0]);
  ann.set("G18", factory[factory.length - 1]);
  const examDate = docDate(app.examination_date || app.vgm_date);
  if (examDate && examDate !== invDate) ann.set("G19", examDate);
  else fromInv(ann, "G19", "I5", invDate);
  ann.set("G20", str(app.examining_officer) || str(company.examiningOfficer));
  ann.set("G24", jurisdiction.join("/"));
  const location = str(app.location_code).split(/[\s,/]+/).filter(Boolean);
  ["G25", "H25", "J25"].forEach((ref, i) => ann.set(ref, i === 2 ? location.slice(2).join(" ") : location[i]));
  fromInv(ann, "G27", "I4", invNo);
  fromInv(ann, "I27", "I5", invDate);
  ann.formula("G28", `${INV}B${pcsRow}`, calc.packages);
  ann.remerge("G29:H29", "G29:J29");
  ann.set("G29", consignee[0]);
  fromInv(ann, "G31", low("C17"), str(app.final_destination_text));
  ann.set("G37", str(app.permission_no) || str(company.permissionNo));
  ann.set("G39", ids.aeo);
  containers.forEach((c, i) => {
    const r = ann.row(41, i);
    const s = inv.row(19, i);
    fromInv(ann, `A${r}`, `A${s}`, str(c.container_no));
    ann.set(`C${r}`, str(c.size).replace(/\s*FT\.?$/i, "'"));
    if (C === 1) ann.formula(`D${r}`, `${INV}B${pcsRow}`, calc.packages);
    else if (loadRow(i)) ann.formula(`D${r}`, `${PACK}B${loadRow(i)}`, loads.find((l) => l.container === i)!.packages);
    else ann.set(`D${r}`, num(c.packages) || null);
    ann.formula(`E${r}`, `IF(${PACK}C${pack.row(18, i)}="","",${PACK}C${pack.row(18, i)})`, str(c.line_seal_no));
    fromInv(ann, `G${r}`, `E${s}`, str(c.electronic_seal_no));
  });
  bills.forEach((b, i) => {
    const r = ann.row(44, i);
    ann.set(`A${r}`, str(b.bill_no));
    ann.set(`C${r}`, docDate(b.bill_date));
    ann.set(`E${r}`, str(b.company_name));
    ann.set(`G${r}`, str(b.gst_no));
  });
  const official = str(app.vgm_official) || str(company.vgmOfficial);
  const officialName = official.replace(/^MR\.?\s*/i, "");
  ann.set(`B${ann.row(53)}`, `NAME : ${officialName}(${exporter})`);
  ann.bind("G6", "exporter_name", "Exporter name");
  ann.bind("G7", "exporter_address", "Exporter address", "area", undefined, "G11");
  ann.bind("G12", "iec_no", "IEC number");
  ann.bind("G13", "branch_code", "Branch code");
  ann.bind("G14", "bin_no", "BIN number");
  ann.bind("G16", "supplier_name", "Manufacturer", "text", "supplier");
  ann.bind("G17", "factory_address", "Factory address", "area", undefined, "G18");
  ann.bind("G19", "vgm_date", "Date of examination", "date");
  ann.bind("G20", "examining_officer", "Examining officer");
  ann.bind("G24", "commissionerate", "Commissionerate / Division / Range, separated by /");
  if (editing) {
    ann.set("H25", null);
    ann.set("J25", null);
    ann.set("G25", str(app.location_code));
  }
  ann.bind("G25", "location_code", "Location code", "text", undefined, "J25");
  ann.bind("G27", "invoice_no", "Invoice number");
  ann.bind("I27", "invoice_date", "Invoice date", "date");
  ann.bind("G29", "consignee_name", "Consignee", "text", "consignee");
  ann.bind("G31", "final_destination_text", "Final destination", "text", "country");
  ann.bind("G37", "permission_no", "Permission number");
  ann.bind("G39", "aeo_no", "AEO number");
  bindContainers(ann, 41, ["A", "E", "G"]);
  containers.forEach((_, i) => {
    ann.bind(`C${ann.row(41, i)}`, `containers.${i}.size`, "Container size", "text", "container_size");
    if (C > 1 && !loadRow(i)) ann.bind(`D${ann.row(41, i)}`, `containers.${i}.packages`, "Packages in this container", "number");
  });
  bills.forEach((_, i) => {
    const r = ann.row(44, i);
    ann.listRow(r, "gst_bills", i);
    ann.bind(`A${r}`, `gst_bills.${i}.bill_no`, "Manufacturer bill number");
    ann.bind(`C${r}`, `gst_bills.${i}.bill_date`, "Bill date", "date");
    ann.bind(`E${r}`, `gst_bills.${i}.company_name`, "Manufacturer", "text", "bill_supplier");
    ann.bind(`G${r}`, `gst_bills.${i}.gst_no`, "Manufacturer GST number");
  });
  ann.ws.pageSetup.printArea = `A1:J${annPlan.length}`;

  /* -------------------------------------------------------------------- VGM */
  const vgmSheets: SheetCopy[] = [];
  const vgmRegions: Region[] = containers.map((c, i) => {
    const name = i ? `VGM ${i + 1}` : SHEETS.vgm;
    const s = new SheetCopy(wb, images, tpl.getWorksheet(SHEETS.vgm)!, name, range(1, 32), 3);
    const w = containerVgm(app, i);
    s.set("C9", exporter);
    s.set("C10", str(app.shipper_address) || str(company.letterheadAddress));
    s.set("C11", ids.iec);
    s.set("C12", official);
    s.set("C14", str(app.vgm_contact) || str(company.vgmContact) || official);
    fromInv(s, "C15", `A${inv.row(19, i)}`, str(c.container_no));
    s.set("C17", (str(c.quantity) || `1X${str(c.size)}`).toUpperCase().replace(/\s*FT\.?$/, ""));
    s.set("C18", `${num(c.csc_max_weight) || 32500} KGS`);
    if (w.total) {
      const cargo = w.fromPacking ? `${PACK}J${loadRow(i)}` : w.fromShipment ? `${PACK}J${packKg}` : String(w.cargo);
      s.formula("C19", `${cargo}&${quote(`  KGS + ${w.tare}  KGS = `)}&(${cargo}+${w.tare})&${quote("  KGS")}`, `${w.cargo}  KGS + ${w.tare}  KGS = ${w.total}  KGS`);
    }
    s.set("C20", str(c.container_type) || "NORMAL");
    s.set("C30", `Name- ${official}`);
    const vgmDate = docDate(app.vgm_date || app.examination_date);
    if (vgmDate && vgmDate !== invDate) s.set("C31", vgmDate);
    else fromInv(s, "C31", "I5", invDate);
    s.bind("C9", "exporter_name", "Shipper");
    s.bind("C10", "shipper_address", "Shipper address", "area");
    s.bind("C11", "iec_no", "IEC number");
    s.bind("C12", "vgm_official", "Official authorised to sign");
    s.bind("C14", "vgm_contact", "24 x 7 contact details");
    s.bind("C15", `containers.${i}.container_no`, "Container number");
    s.bind("C17", `containers.${i}.quantity`, "Container size", "text", "container_quantity");
    s.bindParts("C18", [{ path: `containers.${i}.csc_max_weight`, label: "Maximum weight on the CSC plate", kind: "number", text: String(num(c.csc_max_weight) || 32500) }, " KGS"]);
    s.bindParts("C19", [
      // Weights from the packing list are changed there.
      ...(w.fromPacking ? [String(w.cargo)] : [{ path: `containers.${i}.gross_weight`, label: "Cargo gross weight in kg", kind: "number" as const, text: w.cargo ? String(w.cargo) : "" }]),
      " KGS + ",
      { path: `containers.${i}.tare_weight`, label: "Container tare weight in kg", kind: "number", text: w.tare ? String(w.tare) : "" },
      ` KGS = ${w.total || ""} KGS`,
    ]);
    s.bind("C20", `containers.${i}.container_type`, "Container type", "text", "container_type");
    s.bind("C31", "vgm_date", "VGM date", "date");
    vgmSheets.push(s);
    s.ws.pageSetup.printArea = "A1:C32";
    return { sheet: name, from: "A", to: "C", lastRow: 32 };
  });

  /* --------------------------------------------------- PROFORMA INVOICE (PI) */
  // Same header and closing as the USD invoice, with bank details and a tall row for each product photo.
  const BLOCK = [23, 23, 23, 23, 23, 29, 23];
  const extra = calc.charges.filter((c) => !c.included && c.usd);
  // The brand logo stands under the goods: a line of text, three rows for the picture and a gap.
  const brandLogo = str(app.brand_logo_url);
  const BRAND = editing || brandLogo ? [23, 23, 23, 23, 23] : [];
  // A CIF proforma shows its rupee value, the IGST and what the price already includes, like the invoices do.
  const cif = proformaCif(app, calc.usdTotal);
  const transitNote = str(app.transit_note);
  const cifRows: ("rupees" | "igst" | "included" | "amounts" | "transit" | "")[] = [];
  if (cif) {
    if (cif.converted) cifRows.push("rupees");
    if (cif.igst) cifRows.push("igst");
    if (calc.included || editing) cifRows.push(...(cifRows.length ? ([""] as const) : []), "included", "amounts");
    if (transitNote || editing) cifRows.push(...(cifRows.length ? ([""] as const) : []), "transit");
    if (cifRows.length) cifRows.push("");
  }
  const piPlan = [...range(1, 8), 10, 11, 12, 12, 12, 12, 13, ...range(14, 18), ...times(19, C), 20, 21, 22, ...items.flatMap(() => BLOCK), ...BRAND, ...extra.map(() => 30), ...cifRows.map(() => 23), 31, 32, ...range(36, 47)];
  const pi = new SheetCopy(wb, images, tpl.getWorksheet(SHEETS.invoice)!, SHEETS.proforma, piPlan, 10);
  const photos = withPhotos ? await loadPhotos([...items, { image_url: brandLogo }]) : new Map();
  const bold = (ref: string, on = true) => {
    const cell = pi.ws.getCell(ref);
    cell.font = { ...cell.font, bold: on };
  };
  const piNo = str(app.proforma_no) || invNo;
  const piDate = docDate(app.proforma_date) || invDate;
  pi.set("A2", "PROFORMA INVOICE");
  pi.set("A4", exporter);
  splitLines(exporterAddress, 46, 4).forEach((line, i) => pi.set(`A${5 + i}`, line));
  pi.set("F8", "AEO No :- ");
  [piNo, piDate, ids.iec, ids.gst, ids.aeo].forEach((v, i) => {
    pi.set(`I${4 + i}`, v);
    bold(`F${4 + i}`);
    bold(`I${4 + i}`, false);
  });

  const taxId = str(app.consignee_tax_id);
  const phone = str(app.consignee_phone);
  const email = str(app.consignee_email);
  const contact = [[phone && `MO: ${phone}`, taxId && `TAX ID: ${taxId}`].filter(Boolean).join("   "), email && `EMAIL: ${email}`];
  const address = splitLines(app.consignee_address, 58, 3);
  pi.set("A10", str(app.consignee_name));
  // While typing, phone and email keep their own rows. On paper no blank rows are left between them.
  if (editing) [address[0], address[1], address[2], ...contact].forEach((line, i) => pi.set(`A${11 + i}`, line));
  else [...address, ...contact].filter(Boolean).forEach((line, i) => pi.set(`A${11 + i}`, line as string));

  const bank = { name: str(app.bank_name), account: str(app.bank_account), swift: str(app.bank_swift), ifsc: str(app.bank_ifsc), branch: str(app.bank_branch) };
  const showBank = app.show_bank !== false;
  if (showBank) {
    pi.set("F9", "BANK DETAILS:");
    pi.set("F10", exporter);
    bold("F10");
    setRuns(pi.ws.getCell("F11"), [[`${bank.name} A/C NO: `.trimStart()], [bank.account, true]]);
    setRuns(pi.ws.getCell("F12"), [["INTERNATIONAL SWIFT CODE: "], [bank.swift, true]]);
    setRuns(pi.ws.getCell("F13"), [["IFSC CODE: "], [bank.ifsc, true]]);
    pi.set("F14", "ADDRESS:");
  } else pi.set("F9", null);
  const bankAddress = splitLines(bank.branch, 46, 2);
  for (const row of showBank ? [14, 15] : []) {
    pi.remerge(`F${row}:J${row}`, `G${row}:J${row}`);
    pi.set(`G${row}`, bankAddress[row - 14]);
    const cell = pi.ws.getCell(`G${row}`);
    cell.style = { ...cell.style, font: { ...pi.ws.getCell("F10").font, bold: true }, alignment: { ...cell.alignment, horizontal: "left", shrinkToFit: true } };
    const edge = pi.ws.getCell(`J${row}`);
    edge.style = { ...edge.style, border: { ...pi.ws.getCell("J12").border } };
  }

  pi.set("A17", str(app.port_loading_text));
  pi.set("C17", str(app.port_discharge_text));
  pi.set("H16", str(app.payment_terms));
  pi.set("H17", str(app.export_terms));
  pi.set("A19", str(app.country_origin) || "INDIA");
  pi.set("C19", str(app.final_destination_text));
  pi.set("H18", hsn);
  pi.set("H19", products);
  containers.forEach((c, i) => {
    const r = pi.row(19, i);
    pi.set(`A${r}`, str(c.container_no));
    pi.set(`C${r}`, str(c.line_seal_no));
    pi.set(`E${r}`, str(c.electronic_seal_no));
    pi.set(`H${r}`, str(c.quantity) || str(c.size));
  });
  const piHead = pi.row(21);
  pi.ws.getRow(piHead).height = 15;
  pi.set(`C${piHead}`, products.toUpperCase());
  pi.set(`J${piHead}`, `(in ${currency})`);

  const blockRow = (i: number) => pi.row(23, i * 6);
  // Products next to each other in the same container share one line, under the last of them.
  const noteKey = (it: any) => str(it?.pi_note).replace(/\s+/g, " ").trim().toUpperCase();
  const notePrinted = (i: number) => noteKey(items[i]) !== noteKey(items[i + 1]);
  items.forEach((it, i) => {
    const r = blockRow(i);
    [16, 15, 15, 15, 12, 15, 15].forEach((h, n) => (pi.ws.getRow(r + n).height = h));
    (pi.ws as any).mergeCellsWithoutStyle(`A${r}:B${r + 6}`);
    pi.set(`C${r + 1}`, [str(it.description), str(it.brand_name) && `BRAND: ${str(it.brand_name)}`].filter(Boolean).join(" - "));
    splitLines(it.dimensions, 50, 2).forEach((line, n) => pi.set(`C${r + 2 + n}`, line));
    pi.set(`C${r + 5}`, notePrinted(i) ? str(it.pi_note) : null);
    const q = r + 2;
    const qty = num(it.quantity);
    const rate = num(it.rate);
    pi.set(`G${q}`, qty || null);
    pi.set(`H${q}`, str(it.unit));
    if (qty && rate) {
      pi.set(`I${q}`, rate, Math.abs(rate * 100 - Math.round(rate * 100)) > 1e-6 ? "0.000" : "0.00");
      pi.formula(`J${q}`, `I${q}*G${q}`, it.amount, money);
    } else pi.set(`J${q}`, it.amount || null, money);

    const photo = photos.get(str(it.image_url));
    if (photo) {
      const [boxW, boxH] = [146, 132];
      const scale = Math.min((boxW - 10) / photo.width, (boxH - 10) / photo.height);
      const [w, h] = [photo.width * scale, photo.height * scale];
      const key = `photo:${str(it.image_url)}`;
      if (!images.has(key)) images.set(key, wb.addImage({ buffer: photo.buffer as any, extension: photo.extension }));
      const EMU = 9525;
      // Offsets have to stay inside the first cell, so the picture starts in the block's first row.
      pi.ws.addImage(images.get(key)!, {
        tl: { nativeCol: 0, nativeColOff: Math.round(((boxW - w) / 2) * EMU), nativeRow: r - 1, nativeRowOff: Math.round(Math.min(20, (boxH - h) / 2) * EMU) } as any,
        ext: { width: w, height: h },
      });
    }
  });
  const brandRow = BRAND.length ? blockRow(items.length) : 0;
  if (brandRow) {
    [14, 18, 18, 18, 6].forEach((h, n) => (pi.ws.getRow(brandRow + n).height = h));
    pi.set(`C${brandRow}`, "BRAND NAME:");
    pi.ws.getCell(`C${brandRow}`).alignment = { horizontal: "center", vertical: "middle" };
    for (const n of [1, 2, 3]) if (pi.ws.getCell(`C${brandRow + n}`).isMerged) pi.ws.unMergeCells(`C${brandRow + n}`);
    (pi.ws as any).mergeCellsWithoutStyle(`C${brandRow + 1}:F${brandRow + 3}`);
    // Merged rows lose the line on the right of the column.
    for (const n of [1, 2, 3]) {
      const edge = pi.ws.getCell(`F${brandRow + n}`);
      edge.style = { ...edge.style, border: { ...edge.border, right: { style: "thin" } } };
    }
    const logo = photos.get(brandLogo);
    if (logo) {
      const widths = [3, 4, 5, 6].map((c) => Math.trunc((pi.ws.getColumn(c).width || 8) * 7 + 5));
      const [boxW, boxH] = [widths.reduce((a, b) => a + b, 0), 72];
      const scale = Math.min(Math.min(220, boxW - 10) / logo.width, (boxH - 6) / logo.height);
      const [w, h] = [logo.width * scale, logo.height * scale];
      // The offset has to stay inside the cell the picture starts in.
      let [col, x] = [2, (boxW - w) / 2];
      for (const width of widths) {
        if (x < width) break;
        x -= width;
        col++;
      }
      const EMU = 9525;
      const id = wb.addImage({ buffer: logo.buffer as any, extension: logo.extension });
      pi.ws.addImage(id, { tl: { nativeCol: col, nativeColOff: Math.round(x * EMU), nativeRow: brandRow, nativeRowOff: Math.round(Math.min(20, (boxH - h) / 2) * EMU) } as any, ext: { width: w, height: h } });
    }
  }
  extra.forEach((c, i) => {
    const r = pi.row(30, i);
    pi.set(`C${r}`, c.label);
    pi.set(`J${r}`, c.usd, Number.isInteger(c.usd) ? money : "0.00");
  });

  const qtyRow = pi.row(31);
  const piTotal = pi.row(32);
  const cifRow = (name: (typeof cifRows)[number]) => qtyRow - cifRows.length + cifRows.indexOf(name);
  if (cif && cifRows.length) {
    const rupees = cif.converted ? `J${piTotal}*${num(app.exchange_rate)}` : `J${piTotal}`;
    cifRows.forEach((name, i) => {
      const r = qtyRow - cifRows.length + i;
      pi.ws.getRow(r).height = name ? 15 : 8;
      if (name === "rupees") pi.formula(`C${r}`, `ROUND(J${piTotal},3)&" ${currency} X ${num(app.exchange_rate)} = "&ROUND(${rupees},2)&" INR"`, `${round(calc.usdTotal, 3)} ${currency} X ${num(app.exchange_rate)} = ${cif.inr} INR`);
      if (name === "igst" && cif.igst) pi.formula(`C${r}`, `ROUND(${rupees},2)&" INR X ${cif.igst.percent}% IGST = "&ROUND(ROUND(${rupees},2)*${cif.igst.percent}/100,2)&" INR IGST"`, `${cif.igst.base} INR X ${cif.igst.percent}% IGST = ${cif.igst.tax} INR IGST`);
      if (name === "included") pi.set(`C${r}`, "THIS VALUE ALREADY ADD IN PRODUCTS CIF PRICE");
      if (name === "amounts") pi.set(`C${r}`, calc.charges.filter((c) => c.included).map((c) => `${c.label}: ${c.usd} ${currency}`).join(", "));
      if (name === "transit") pi.set(`C${r}`, transitNote);
      const cell = pi.ws.getCell(`C${r}`);
      cell.font = { ...cell.font, size: 10, bold: name !== "amounts" };
      cell.alignment = { horizontal: "center", vertical: "middle", shrinkToFit: true };
    });
  }
  const units = [...new Set(items.filter((it) => num(it.quantity)).map((it) => str(it.unit).toUpperCase()))];
  pi.set(`A${qtyRow}`, null);
  for (const [ref, drop] of [["A", "right"], ["B", "left"], ["A", "top"], ["B", "top"]] as const) {
    const cell = pi.ws.getCell(`${ref}${qtyRow}`);
    cell.border = { ...cell.border, [drop]: undefined };
  }
  for (const c of ["C", "D", "E", "F", "G", "H", "I", "J"]) {
    const cell = pi.ws.getCell(`${c}${qtyRow}`);
    cell.border = { ...cell.border, top: { style: "thin" } };
  }
  pi.set(`C${qtyRow}`, `TOTAL ${units.length === 1 ? units[0] : ""}`.trim());
  pi.ws.getCell(`C${qtyRow}`).alignment = { horizontal: "right", vertical: "middle" };
  const totalQty = items.reduce((s, it) => s + num(it.quantity), 0);
  pi.formula(`G${qtyRow}`, `SUM(G${piHead + 1}:G${qtyRow - 1})`, totalQty);
  pi.ws.getCell(`G${qtyRow}`).alignment = { horizontal: "center", vertical: "middle" };
  bold(`C${qtyRow}`);
  bold(`G${qtyRow}`);
  pi.set(`A${piTotal}`, curLabel);
  pi.set(`B${piTotal}`, inWords);
  pi.set(`I${piTotal}`, `Total (in ${currency})${currency === "USD" ? " $" : ""}`);
  pi.ws.getCell(`I${piTotal}`).alignment = { horizontal: "right", vertical: "middle", shrinkToFit: true };
  pi.formula(`J${piTotal}`, `SUM(J${piHead + 1}:J${qtyRow - 1})`, calc.usdTotal, money);
  bold(`J${piTotal}`);
  const sign = pi.row(36);
  pi.set(`G${sign}`, exporter);
  pi.set(`A${sign + 2}`, `State of Origin ${origin}`);
  [0, 1].forEach((i) => pi.set(`A${sign + 4 + i}`, declaration[i]));
  pi.ws.pageSetup.printArea = `A1:J${piPlan.length}`;

  pi.bind("A4", "exporter_name", "Exporter name");
  pi.bind("A5", "exporter_address", "Exporter address", "area", undefined, "A8");
  pi.bind("I4", "proforma_no", "Proforma invoice number");
  pi.bind("I5", "proforma_date", "Proforma invoice date", "date");
  pi.bind("I6", "iec_no", "IEC number");
  pi.bind("I7", "gst_no", "GST number");
  pi.bind("I8", "aeo_no", "AEO number");
  pi.bind("A10", "consignee_name", "Consignee", "text", "consignee");
  pi.bind("A11", "consignee_address", "Consignee address", "area", undefined, "A13");
  pi.bindParts("A14", ["MO: ", { path: "consignee_phone", label: "Consignee phone", kind: "text", text: phone }, "   TAX ID: ", { path: "consignee_tax_id", label: "Consignee tax ID", kind: "text", text: taxId }]);
  pi.bindParts("A15", ["EMAIL: ", { path: "consignee_email", label: "Consignee email", kind: "text", text: email }]);
  if (showBank) {
    pi.bindParts("F11", [{ path: "bank_name", label: "Bank name", kind: "text", pick: "bank", text: bank.name }, " A/C NO: ", { path: "bank_account", label: "Bank account number", kind: "text", text: bank.account, bold: true }]);
    pi.bindParts("F12", ["INTERNATIONAL SWIFT CODE: ", { path: "bank_swift", label: "SWIFT code", kind: "text", text: bank.swift, bold: true }]);
    pi.bindParts("F13", ["IFSC CODE: ", { path: "bank_ifsc", label: "IFSC code", kind: "text", text: bank.ifsc, bold: true }]);
    pi.bind("G14", "bank_branch", "Bank address", "area", undefined, "G15");
  }
  pi.bind("H16", "payment_terms", "Payment terms");
  pi.bind("H17", "export_terms", "Export terms", "text", "export_terms");
  pi.bind("H18", "hsn_codes", "HSN codes", "text", "hsn");
  pi.bind("H19", "products_desc", "Product headings", "text", "header");
  pi.bind("A17", "port_loading_text", "Port of loading", "text", "port_loading");
  pi.bind("C17", "port_discharge_text", "Port of discharge", "text", "port_discharge");
  pi.bind("A19", "country_origin", "Country of origin");
  pi.bind("C19", "final_destination_text", "Final destination", "text", "country");
  bindContainers(pi, 19, ["A", "C", "E", "H"]);
  items.forEach((_, i) => {
    const r = blockRow(i);
    pi.listRow(r + 1, "items", i);
    pi.bind(`A${r}`, `items.${i}.image_url`, "Product photo", "photo");
    pi.bind(`C${r + 1}`, `items.${i}.description`, "Description of goods", "text", "product");
    pi.bind(`C${r + 2}`, `items.${i}.dimensions`, "Dimensions", "area", undefined, `C${r + 3}`);
    pi.bind(`C${r + 5}`, `items.${i}.pi_note`, "Line under the product, such as 1ST CONTAINER", "text", "pi_note");
    pi.bind(`G${r + 2}`, `items.${i}.quantity`, "Quantity", "number");
    pi.bind(`H${r + 2}`, `items.${i}.unit`, "SET or PCS", "text", "unit");
    pi.bind(`I${r + 2}`, `items.${i}.rate`, "Rate", "number");
  });
  if (brandRow) pi.bind(`C${brandRow + 1}`, "brand_logo_url", "Brand logo", "photo");
  extra.forEach((c, i) => pi.bind(`J${pi.row(30, i)}`, c.key, c.label.toLowerCase(), "number"));
  if (cif && editing) {
    const part = (path: string, label: string, usd: number): FieldPart => ({ path, label, kind: "number", text: usd ? String(usd) : "" });
    pi.bindParts(`C${cifRow("amounts")}`, [
      "INSURANCE: ",
      part("cif_insurance", "Insurance included in the price", num(app.cif_insurance)),
      ` ${currency}, FREIGHT: `,
      part("cif_freight", "Freight included in the price", num(app.cif_freight)),
      ` ${currency}`,
    ]);
    pi.bind(`C${cifRow("transit")}`, "transit_note", "Transit note, such as GOODS IN TRANSIT TO ETHIOPIA");
  }
  pi.bind(`B${piTotal}`, "amount_in_words", "Amount in words (leave empty to write it automatically)");
  pi.bindParts(`A${sign + 2}`, ["State of Origin ", { path: "state_of_origin", label: "State of origin and district", kind: "text", text: origin }]);
  pi.bind(`A${sign + 4}`, "declaration", "Declaration", "area", undefined, `A${sign + 5}`);

  return {
    workbook: wb,
    regions: {
      proforma: { sheet: SHEETS.proforma, from: "A", to: "J", lastRow: piPlan.length },
      invoice: { sheet: SHEETS.invoice, from: "A", to: "J", lastRow: invPlan.length },
      inr_invoice: { sheet: SHEETS.invoice, from: "L", to: "W", lastRow: invPlan.length },
      packing_list: { sheet: SHEETS.packing, from: "A", to: "J", lastRow: packPlan.length },
      packing_breakdown: lines.length ? { sheet: SHEETS.packing, from: "L", to: "U", firstRow: pack.row(19), lastRow: packKg } : undefined,
      annexure: { sheet: SHEETS.annexure, from: "A", to: "J", lastRow: annPlan.length },
      vgm: vgmRegions,
    },
    fields: [inv, pack, ann, ...vgmSheets, pi].flatMap((s) => s.fields),
    listRows: [inv, pack, ann, ...vgmSheets, pi].flatMap((s) => s.listRows),
    totals: { usd: calc.usdTotal, inr: round(calc.inrGrandTotal), packages: calc.packages, net: calc.net, gross: calc.gross, cif },
  };
}
