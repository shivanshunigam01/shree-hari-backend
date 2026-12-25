import { describe, it, expect } from "vitest";
process.env.FORCE_JSON_DB = "1";
import fs from "node:fs";
import ExcelJS from "exceljs";
import { computeTotals } from "../lib/export-rules.js";
import { containerVgm, invoiceCalc } from "../services/docs/calc.js";
import { exportWorkbook, sheetPdf, SHEET_KINDS } from "../services/docs/index.js";
import { exp82 } from "./fixtures/exp82.js";
import { exp3 } from "./fixtures/exp3.js";

const value = (ws: ExcelJS.Worksheet, ref: string) => {
  const v = ws.getCell(ref).value as any;
  return v && typeof v === "object" && "formula" in v ? (v.result ?? "") : v;
};
const load = async (app: any, proforma = false) => {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load((await exportWorkbook(app, proforma)) as any);
  return wb;
};

describe("EXP 82 workbook figures", () => {
  it("matches the USD and INR totals", () => {
    const calc = invoiceCalc(exp82);
    expect(calc.usdTotal).toBe(9919);
    expect(calc.packages).toBe(1526);
    expect(calc.inrRows.map((r) => r.usdRate)).toEqual([11.099, 11.099]);
    expect(calc.inrUsdTotal).toBeCloseTo(9918.537, 6);
    expect(calc.inrTotal).toBeCloseTo(870847.5486, 4);
    expect([calc.net, calc.gross]).toEqual([23271, 23653]);
    expect(containerVgm(exp82, 0).total).toBe(27463);
    expect(computeTotals(exp82).inr_amount).toBe(870847.55);
  });

  it("writes them to the same cells, with live formulas", async () => {
    const wb = await load(exp82);
    const inv = wb.getWorksheet("INVOICE ")!;
    const got = Object.fromEntries(["B23", "J23", "J24", "T23", "U23", "V23", "W24", "V29", "V30", "B31", "J32", "V32", "W32"].map((r) => [r, value(inv, r)]));
    expect(got).toMatchObject({ B23: 780, J23: 5070, J24: 4849, T23: 11.099, V29: 4390, V30: 122920, B31: 1526, J32: 9919 });
    expect(got.U23).toBeCloseTo(974.4922, 6);
    expect(got.V23).toBeCloseTo(380051.958, 4);
    expect(got.W24).toBeCloseTo(4139.927, 6);
    expect(got.V32).toBeCloseTo(870847.5486, 4);
    expect((inv.getCell("J23").value as any).formula).toBe("I23*G23");
    expect(value(inv, "B32")).toBe("NINE THOUSAND NINE HUNDRED NINETEEN");
    const pack = wb.getWorksheet("PACKING LIST ")!;
    expect([value(pack, "B27"), value(pack, "I28"), value(pack, "J28"), value(pack, "T21")]).toEqual([1526, 23271, 23653, 11376.5]);
    const ann = wb.getWorksheet("ANNEXURE")!;
    expect([value(ann, "G28"), value(ann, "D41"), value(ann, "G31"), value(ann, "A44")]).toEqual([1526, 1526, "LUSAKA,ZAMBIA", "GT/246"]);
    expect(value(wb.getWorksheet("VGM")!, "C19")).toBe("23653  KGS + 3810  KGS = 27463  KGS");
  });
});

describe("other shipments", () => {
  it("keeps the CIF rate when nothing is split out", () => {
    const calc = invoiceCalc({ ...exp82, cif_insurance: 0, cif_freight: 0, loading_charge: 100 });
    expect(calc.usdTotal).toBe(10019);
    expect(calc.inrRows[0].usdRate).toBe(13);
    expect(calc.inrTotal).toBeCloseTo(10019 * 87.8, 4);
  });

  it("grows for many items and containers", async () => {
    const items = Array.from({ length: 30 }, (_, i) => ({ description: `ITEM ${i + 1}`, quantity: 10, unit: "SET", pcs_per_unit: 2, rate: 5, net_weight: 100, gross_weight: 110 }));
    const containers = [1, 2, 3].map((n) => ({ container_no: `ABCD${n}`, size: "40 FT", quantity: "1x40 FT", gross_weight: 1100, tare_weight: 3800 }));
    const app = { ...exp82, items, containers, cif_insurance: 0, cif_freight: 0 };
    const wb = await load(app);
    expect(wb.worksheets.map((w) => w.name)).toEqual(["INVOICE ", "PACKING LIST ", "ANNEXURE", "VGM", "VGM 2", "VGM 3"]);
    let total: any;
    wb.getWorksheet("INVOICE ")!.eachRow((row) => {
      if (row.getCell("I").value === "USD") total = (row.getCell("J").value as any).result;
    });
    expect(total).toBe(1500);
    for (const kind of SHEET_KINDS) expect((await sheetPdf(app, kind)).subarray(0, 4).toString()).toBe("%PDF");
  });

  it("renders an empty form", async () => {
    for (const kind of SHEET_KINDS) expect((await sheetPdf({}, kind)).subarray(0, 4).toString()).toBe("%PDF");
  });
});

describe("on-screen sheet", () => {
  it("maps every sheet's cells to form fields, including unfinished rows", async () => {
    const { sheetLayout } = await import("../services/docs/index.js");
    const app = { ...exp82, items: [...exp82.items, {}], packing_lines: [{}] };
    for (const kind of SHEET_KINDS) {
      const { pages, totals } = await sheetLayout(app, kind, kind === "invoice");
      const cells = pages.flatMap((p) => p.cells);
      expect(cells.length).toBeGreaterThanOrEqual(8);
      for (const c of cells) expect(c.w > 0 && c.h > 0).toBe(true);
      expect(totals.inr).toBe(870847.55);
    }
    const { pages, media } = await sheetLayout(app, "invoice", true);
    const at = (path: string) => pages[0].cells.find((c) => c.path === path);
    expect(at("items.0.rate")?.text).toBe("13.00");
    expect(at("items.0.packages")?.text).toBe("780");
    expect(at("items.2.description")).toBeTruthy();
    expect(at("exporter_address")?.text.split("\n")).toHaveLength(4);
    expect(Object.keys(media!).length).toBeGreaterThan(1);
  });
});

describe("country matching", () => {
  it("compares whole words", async () => {
    const { countryMatches } = await import("../lib/export-rules.js");
    expect(countryMatches("USA", "LUSAKA,ZAMBIA")).toBe(false);
    expect(countryMatches("Zambia", "LUSAKA,ZAMBIA")).toBe(true);
    expect(countryMatches("Sri Lanka", "sri lanka")).toBe(true);
  });
});

describe("company settings", () => {
  it("fill the sheets, and an application's own numbers win", async () => {
    const { buildWorkbook } = await import("../services/docs/workbook.js");
    const settings = { iec: "IEC-NEW", aeo: "AEO-NEW", branchCode: "RAJKOT", vgmOfficial: "MR. NEW" };
    const fresh = (await buildWorkbook({}, settings)).workbook;
    expect(fresh.getWorksheet("INVOICE ")!.getCell("I6").value).toBe("IEC-NEW");
    expect(fresh.getWorksheet("INVOICE ")!.getCell("I9").value).toBe("AEO-NEW");
    expect(fresh.getWorksheet("ANNEXURE")!.getCell("G13").value).toBe("RAJKOT");
    expect(fresh.getWorksheet("VGM")!.getCell("C12").value).toBe("MR. NEW");
    const own = (await buildWorkbook({ iec_no: "IEC-OWN" }, settings)).workbook;
    expect(own.getWorksheet("INVOICE ")!.getCell("I6").value).toBe("IEC-OWN");
  });
});

describe("EXP 3 proforma invoice", () => {
  it("matches the company's PI, with live formulas and product photos", async () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    const { storage } = await import("../services/storage.js");
    const { url } = await storage.save(png, { folder: "products", originalName: "photo.png", mimeType: "image/png" });
    const app = { ...exp3, items: exp3.items.map((it) => ({ ...it, image_url: url })) };
    const pi = (await load(app, true)).getWorksheet("PI")!;
    const find = (text: string) => {
      let ref = "";
      pi.eachRow((row) => row.eachCell((c) => { if (!ref && c.master === c && String(c.text).trim() === text) ref = c.address; }));
      return ref;
    };
    expect([value(pi, "A2"), value(pi, "I4"), value(pi, "I5")]).toEqual(["PROFORMA INVOICE", "EXP 3", "15.05.2026"]);
    expect(pi.getCell("F13").text).toBe("IFSC CODE: SAMP0000000");
    const total = find("TOTAL SET").replace("C", "");
    expect(value(pi, `G${total}`)).toBe(500);
    expect(value(pi, `J${Number(total) + 1}`)).toBe(23500);
    expect(value(pi, `B${Number(total) + 1}`)).toBe("TWENTY THREE THOUSAND FIVE HUNDRED");
    expect((pi.getCell(`J${Number(total) + 1}`).value as any).formula).toMatch(/^SUM\(J/);
    expect(find("1ST CONTAINER") && find("2ND CONTAINER")).toBeTruthy();
    expect(pi.getImages()).toHaveLength(5);
  });

  it("uses the invoice number until a PI number is typed", async () => {
    const pi = (await load({ invoice_no: "EXP 9", items: [{}] }, true)).getWorksheet("PI")!;
    expect(value(pi, "I4")).toBe("EXP 9");
  });

  it("writes INR proformas in rupees and leaves the bank out when asked", async () => {
    const wb = await load({ ...exp3, invoice_currency: "INR", final_destination_text: "NEPAL", show_bank: false }, true);
    expect(wb.worksheets.map((w) => w.name)).toEqual(["PI"]);
    const text: string[] = [];
    wb.getWorksheet("PI")!.eachRow((row) => row.eachCell((c) => c.master === c && c.value != null && text.push(String(value(wb.getWorksheet("PI")!, c.address)))));
    expect(text).toContain("TWENTY THREE THOUSAND FIVE HUNDRED ONLY");
    expect(text).toContain("(in INR)");
    expect(text.join("\n")).not.toMatch(/BANK DETAILS|SWIFT|IFSC|A\/C NO|ADDRESS:/);
  });
});

describe("extra parties and notes", () => {
  const app = {
    ...exp82,
    other_consignees: [{ name: "SECOND BUYER", address: "ROAD 2,\nNDOLA", phone: "123" }],
    other_notify: [{ name: "NOTIFY TWO", address: "BOX 2" }, { name: "NOTIFY THREE", address: "BOX 3" }],
    invoice_note: "FREE SAMPLES INCLUDED\nNO COMMERCIAL VALUE",
    packing_note: "HANDLE WITH CARE",
  };
  it("get their own rows without breaking the figures", async () => {
    const wb = await load(app);
    const inv = wb.getWorksheet("INVOICE ")!;
    const pack = wb.getWorksheet("PACKING LIST ")!;
    expect([value(inv, "A14"), value(inv, "A15"), value(inv, "L14")]).toEqual(["SECOND BUYER", "ROAD 2, NDOLA, TEL: 123", "SECOND BUYER"]);
    expect([value(inv, "F16"), value(inv, "Q16"), value(pack, "F15"), value(pack, "A13")]).toEqual(["NOTIFY THREE", "NOTIFY THREE", "NOTIFY THREE", "SECOND BUYER"]);
    expect([value(inv, "A19"), value(inv, "C21"), value(pack, "A18"), value(pack, "H19")]).toEqual(["MUNDRA", "LUSAKA,ZAMBIA", "MUNDRA", "69101000"]);
    expect([value(inv, "J36"), value(inv, "W36"), value(inv, "V36")].map((n) => Number(Number(n).toFixed(3)))).toEqual([9919, 9918.537, 870847.549]);
    expect((inv.getCell("J36").value as any).formula).toBe("SUM(J27:J35)");
    expect([value(inv, "A37"), value(inv, "A38"), value(inv, "A39")]).toEqual(["NOTE :-", "FREE SAMPLES INCLUDED", "NO COMMERCIAL VALUE"]);
    expect([value(pack, "A33"), value(pack, "A34")]).toEqual(["NOTE :-", "HANDLE WITH CARE"]);
    expect(value(wb.getWorksheet("ANNEXURE")!, "G31")).toBe("LUSAKA,ZAMBIA");
  });
  it("counts a set as two pieces", () => {
    expect(invoiceCalc({ items: [{ quantity: 5, unit: "SET" }, { quantity: 5, unit: "PCS" }] }).items.map((i) => i.packages)).toEqual([10, 5]);
  });
});

describe("seal photos", () => {
  it("picks the seal number out of other print", async () => {
    const { sealNumbers, agree } = await import("../services/seal-reader.js");
    expect(sealNumbers("WINDO2261236")).toEqual(["WIND 02261236"]);
    expect(sealNumbers("MLIN 3899771")).toContain("MLIN 3899771");
    expect(sealNumbers("28373335")).toEqual(["28373335"]);
    expect(sealNumbers("ISO/PAS 17712 H")).toEqual([]);
    expect(sealNumbers("WARNER")).toEqual([]);
    expect(agree([])).toEqual({ number: "", sure: false, options: [] });
  });
  it.each([["seal-electronic.png", "WIND 02261236"], ["seal-line.png", "MLIN 3899771"]])("reads %s", async (file, number) => {
    const { readSeal } = await import("../services/seal-reader.js");
    const photo = fs.readFileSync(new URL(`./fixtures/${file}`, import.meta.url));
    expect(await readSeal(photo)).toMatchObject({ number, sure: true });
  }, 30_000);
});
