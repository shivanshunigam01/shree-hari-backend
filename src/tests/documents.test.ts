import { describe, it, expect } from "vitest";
process.env.FORCE_JSON_DB = "1";
import fs from "node:fs";
import ExcelJS from "exceljs";
import { computeTotals } from "../lib/export-rules.js";
import { containerVgm, invoiceCalc, itemPackages } from "../services/docs/calc.js";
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
    expect([value(pack, "B27"), value(pack, "I28"), value(pack, "J28")]).toEqual([1526, 23271, 23653]);
    const ann = wb.getWorksheet("ANNEXURE")!;
    expect([value(ann, "G28"), value(ann, "D41"), value(ann, "G31"), value(ann, "A44")]).toEqual([1526, 1526, "LUSAKA,ZAMBIA", "GT/246"]);
    expect(value(wb.getWorksheet("VGM")!, "C19")).toBe("23653  KGS + 3810  KGS = 27463  KGS");
  });
});

describe("IGST on the invoices", () => {
  const app = { ...exp82, cif_insurance: 0, cif_freight: 0, exchange_rate: 91.5, items: [{ description: "GOODS", quantity: 22836, unit: "PCS", rate: 1 }] };
  const read = async (extra: any) => {
    const inv = (await load({ ...app, ...extra })).getWorksheet("INVOICE ")!;
    const at = (col: string) => {
      const out: string[] = [];
      inv.eachRow((_, n) => { const v = value(inv, `${col}${n}`); if (/ INR/.test(String(v ?? ""))) out.push(String(v)); });
      return out;
    };
    let totalInr: any;
    inv.eachRow((_, n) => { if (/Total INR/.test(String(value(inv, `U${n}`)))) totalInr = value(inv, `V${n}`); });
    return { usd: at("C"), inr: at("N"), totalInr };
  };
  const first = "22836 USD X 91.5 = 2089494 INR";
  it("matches EXP 131 and adds the tax to the rupee total", async () => {
    const both = await read({ igst_on: true, igst_percent: 18, inr_igst_on: true, inr_igst_percent: 18 });
    const lines = [first, "2089494 INR X 18% IGST = 376108.92 INR IGST"];
    expect(both).toEqual({ usd: lines, inr: lines, totalInr: 2465602.92 });
  });
  it("is chosen for each invoice on its own", async () => {
    expect(await read({ igst_percent: 18, inr_igst_percent: 18 })).toEqual({ usd: [], inr: [], totalInr: 2089494 });
    expect(await read({ igst_on: true, igst_percent: 9 })).toEqual({ usd: [first, "2089494 INR X 9% IGST = 188054.46 INR IGST"], inr: [], totalInr: 2089494 });
    const mixed = await read({ igst_on: true, igst_percent: 9, inr_igst_on: true, inr_igst_percent: 20 });
    expect([mixed.usd[1], mixed.inr[1], mixed.totalInr]).toEqual(["2089494 INR X 9% IGST = 188054.46 INR IGST", "2089494 INR X 20% IGST = 417898.8 INR IGST", 2507392.8]);
  });
});

describe("the saved rupee amount", () => {
  it("is the Total INR of the invoice, with IGST and charges, because it is billed", () => {
    const app = { exchange_rate: 91.5, items: [{ quantity: 22836, unit: "PCS", rate: 1 }], inr_igst_on: true, inr_igst_percent: 18 };
    expect(computeTotals(app as any).inr_amount).toBe(2465602.92);
    expect(computeTotals({ ...app, inr_igst_on: false } as any).inr_amount).toBe(2089494);
  });
});

describe("charges on the invoices", () => {
  const app = { ...exp82, cif_insurance: 0, cif_freight: 0, exchange_rate: 90, items: [{ description: "GOODS", quantity: 1000, unit: "PCS", rate: 1 }] };
  it("adds loading and other charges to each invoice on its own, and taxes them", async () => {
    const calc = invoiceCalc({ ...app, charges_on: true, loading_charge: 50, other_charge: 25, inr_charges_on: true, inr_loading_charge: 10, inr_other_charge: 0, inr_igst_on: true, inr_igst_percent: 10 });
    expect([calc.usdTotal, calc.inrUsdTotal, calc.inrTotal, calc.inrIgst?.tax]).toEqual([1075, 1010, 90900, 9090]);
    const off = invoiceCalc({ ...app, charges_on: false, loading_charge: 50, inr_charges_on: true, inr_loading_charge: 10 });
    expect([off.usdTotal, off.inrTotal]).toEqual([1000, 90900]);
    const old = invoiceCalc({ ...app, loading_charge: 50 });
    expect([old.usdTotal, old.inrTotal]).toEqual([1050, 94500]);
  });
  it("writes only the charges of that invoice", async () => {
    const inv = (await load({ ...app, charges_on: true, loading_charge: 50, other_charge: 25, inr_charges_on: true, inr_other_charge: 7 })).getWorksheet("INVOICE ")!;
    const rows: any[] = [];
    inv.eachRow((_, n) => { const [c, u] = [value(inv, `C${n}`), value(inv, `U${n}`)]; if (/CHARGE/.test(`${c}${u}`)) rows.push([c, value(inv, `J${n}`), u, value(inv, `W${n}`), value(inv, `V${n}`)]); });
    expect(rows).toEqual([["LOADING CHARGE", 50, null, null, null], ["OTHER CHARGES", 25, "OTHER CHARGES", 7, 630]]);
    const text: string[] = [];
    inv.eachRow((_, n) => { for (const c of ["B", "N"]) if (/THOUSAND/.test(String(value(inv, `${c}${n}`)))) text.push(String(value(inv, `${c}${n}`))); });
    expect(text).toEqual(["ONE THOUSAND SEVENTY FIVE", "ONE THOUSAND SEVEN"]);
    const typed = (await load({ ...app, items: [{ ...app.items[0], inr_rate: 2 }] })).getWorksheet("INVOICE ")!;
    const said: string[] = [];
    typed.eachRow((_, n) => { const v = String(value(typed, `N${n}`)); if (/THOUSAND/.test(v)) said.push(v); });
    expect(said).toEqual(["TWO THOUSAND"]);
  });
  it("prints the letterhead once on every paper", async () => {
    const wb = await load(app);
    for (const ws of wb.worksheets) {
      const tops = ws.getImages().filter((i) => (i.range.tl as any).nativeRow === 0).map((i) => i.imageId);
      expect(ws.getImages().filter((i) => (i.range.tl as any).nativeRow > 0 && tops.includes(i.imageId))).toEqual([]);
    }
  });
});

describe("products by container, as in EXP 131", () => {
  const it131 = (description: string, quantity: number, unit: string, packages: number, net_weight: number, gross_weight: number, container_row: number | null) => ({ description, quantity, unit, packages, pcs_per_unit: packages / quantity, rate: 1, net_weight, gross_weight, container_row });
  const goods = [
    it131("ITALIAN FRONT P SET", 408, "SET", 816, 14136, 14364, 1),
    it131("ITALIAN TOP P SET", 336, "SET", 672, 14136, 14364, 2),
    it131("20X16 WASH BASIN", 478, "SET", 956, 7290, 7492, 1),
    it131("22X16 WASH BASIN", 560, "SET", 1120, 7200, 7400, 2),
    it131("ITALIAN P FULL SET", 30, "BOX", 30, 930, 945, 1),
    it131("ITALIAN P FULL SET", 30, "BOX", 30, 930, 945, 2),
  ];
  const app = { ...exp82, packing_lines: [], containers: [{ container_no: "CMAU 3736221", quantity: "1x40 FT", tare_weight: 3700 }, { container_no: "DFSU 6994743", quantity: "1x40 FT", tare_weight: 3800, gross_weight: 1 }], items: goods };
  const rows = (ws: ExcelJS.Worksheet, col: string, match: RegExp) => {
    const out: any[] = [];
    ws.eachRow((_, n) => { if (match.test(String(value(ws, `${col}${n}`) ?? ""))) out.push(["B", "C", "I", "J"].map((c) => value(ws, `${c}${n}`))); });
    return out;
  };
  it("totals each container, and the whole shipment once", async () => {
    const wb = await load(app);
    const pack = wb.getWorksheet("PACKING LIST ")!;
    expect(rows(pack, "A", /^TOTAL PCS/)).toEqual([[1802, "CMAU 3736221", 22356, 22801], [1822, "DFSU 6994743", 22266, 22709], [3624, null, null, null]]);
    expect(rows(pack, "G", /^TOTAL KG/)[0].slice(2)).toEqual([44622, 45510]);
    expect([value(wb.getWorksheet("ANNEXURE")!, "D41"), value(wb.getWorksheet("ANNEXURE")!, "D42")]).toEqual([1802, 1822]);
    expect(["VGM", "VGM 2"].map((n) => value(wb.getWorksheet(n)!, "C19"))).toEqual(["22801  KGS + 3700  KGS = 26501  KGS", "22709  KGS + 3800  KGS = 26509  KGS"]);
    expect(computeTotals(app).containers.map((c: any) => c.vgm_weight)).toEqual([26501, 26509]);
  });
  it("leaves papers without that choice as they were", async () => {
    const pack = (await load({ ...app, items: goods.map((g) => ({ ...g, container_row: null })) })).getWorksheet("PACKING LIST ")!;
    expect(rows(pack, "A", /^TOTAL PCS/)).toEqual([[3624, null, null, null]]);
    const mixed = (await load({ ...app, items: goods.map((g, i) => ({ ...g, container_row: i === 5 ? null : g.container_row })) })).getWorksheet("PACKING LIST ")!;
    expect(rows(mixed, "G", /^TOTAL KG/)[0].slice(2)).toEqual([44622, 45510]);
  });
  it("asks for the container on screen only", async () => {
    const { sheetLayout } = await import("../services/docs/index.js");
    const cells = (await sheetLayout(app, "packing_list", false)).pages[0].cells;
    expect(cells.filter((c) => /container_row$/.test(c.path ?? "")).map((c) => c.text)).toEqual(expect.arrayContaining(["CONT. 1", "CONT. 2"]));
    const pack = (await load(app)).getWorksheet("PACKING LIST ")!;
    expect(rows(pack, "A", /CONT\./)).toEqual([]);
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
    expect(at("items.0.rate")?.text).toBe("13");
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
    expect(fresh.getWorksheet("INVOICE ")!.getCell("I8").value).toBe("AEO-NEW");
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

  it("prints a container once for neighbouring products that share it", async () => {
    const notes = async (...list: string[]) => {
      const pi = (await load({ ...exp3, items: list.map((pi_note) => ({ ...exp3.items[0], pi_note })) }, true)).getWorksheet("PI")!;
      const rows: string[] = [];
      pi.eachRow((row) => row.eachCell((c) => { if (c.master === c && /GOLDEN|CONTAINER$/i.test(String(c.text))) rows.push(/GOLDEN/.test(c.text) ? "product" : c.text); }));
      return rows;
    };
    expect(await notes("1ST CONTAINER", "1st  container ")).toEqual(["product", "product", "1st  container"]);
    expect(await notes("1ST CONTAINER", "1ST CONTAINER", "2ND CONTAINER", "2ND CONTAINER")).toEqual(["product", "product", "1ST CONTAINER", "product", "product", "2ND CONTAINER"]);
    expect(await notes("1ST CONTAINER", "", "2ND CONTAINER")).toEqual(["product", "1ST CONTAINER", "product", "product", "2ND CONTAINER"]);
  });

  it("prints the brand logo above the total, and nothing without one", async () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    const { storage } = await import("../services/storage.js");
    const { url } = await storage.save(png, { folder: "products", originalName: "logo.png", mimeType: "image/png" });
    const read = async (app: any) => {
      const pi = (await load(app, true)).getWorksheet("PI")!;
      const at: Record<string, number> = {};
      pi.eachRow((row, n) => row.eachCell((c) => { if (c.master === c) at[String(c.text).trim()] = n; }));
      return { pi, at, images: pi.getImages() };
    };
    const [without, withLogo] = [await read(exp3), await read({ ...exp3, brand_logo_url: url })];
    expect(without.at["BRAND NAME:"]).toBeUndefined();
    expect(withLogo.images.length).toBe(without.images.length + 1);
    const [label, total] = [withLogo.at["BRAND NAME:"], withLogo.at["TOTAL SET"]];
    expect(label).toBeGreaterThan(withLogo.at["2ND CONTAINER"]);
    expect(withLogo.images.some((i) => (i.range.tl as any).nativeRow === label && (i.range.tl as any).nativeCol >= 2 && (i.range.tl as any).nativeCol <= 5)).toBe(true);
    expect(total).toBe(label + 5);
    expect(value(withLogo.pi, `J${total + 1}`)).toBe(23500);
    const { sheetLayout } = await import("../services/docs/index.js");
    const page = (await sheetLayout(exp3, "proforma", false)).pages[0];
    expect(page.cells.find((c) => c.path === "brand_logo_url")?.kind).toBe("photo");
  });

  it("keeps a long proforma on as few pages as it needs", async () => {
    const pages = async (n: number) => ((await sheetPdf({ ...exp3, items: Array.from({ length: n }, () => exp3.items[0]) }, "proforma")).toString("latin1").match(/\/Type \/Page\b/g) ?? []).length;
    expect(await pages(3)).toBe(1);
    expect(await pages(6)).toBe(1);
    expect(await pages(12)).toBe(2);
  });

  it("shows the CIF calculation of EXP 137", async () => {
    const app = {
      ...exp3, export_terms: "CIF", exchange_rate: 91.5, cif_insurance: 100, cif_freight: 5970, igst_on: true, igst_percent: 18, transit_note: "GOODS IN TRANSIT TO ETHIOPIA",
      items: [{ description: "WC SANITARY SET", quantity: 195, unit: "SET", rate: 53.215385 }, { description: "SQUATTING PAN", quantity: 2400, unit: "PCS", rate: 8.1 }],
    };
    const lines = async (extra: any = {}) => {
      const pi = (await load({ ...app, ...extra }, true)).getWorksheet("PI")!;
      const out: string[] = [];
      pi.eachRow((_, n) => { const v = String(value(pi, `C${n}`) ?? ""); if (/ INR|CIF PRICE|INSURANCE|FREIGHT|TRANSIT/.test(v)) out.push(v); });
      return out;
    };
    const included = ["THIS VALUE ALREADY ADD IN PRODUCTS CIF PRICE", "INSURANCE: 100 USD, FREIGHT: 5970 USD", "GOODS IN TRANSIT TO ETHIOPIA"];
    expect(await lines()).toEqual(["29817 USD X 91.5 = 2728255.5 INR", "2728255.5 INR X 18% IGST = 491085.99 INR IGST", ...included]);
    expect(await lines({ igst_on: false })).toEqual(["29817 USD X 91.5 = 2728255.5 INR", ...included]);
    expect(await lines({ exchange_rate: null })).toEqual(included);
    expect(await lines({ export_terms: "FOB" })).toEqual([]);
    // A rupee proforma is already in rupees, so nothing is converted.
    expect((await lines({ invoice_currency: "INR", final_destination_text: "NEPAL" }))[0]).toBe("29817 INR X 18% IGST = 5367.06 INR IGST");
    const { sheetLayout } = await import("../services/docs/index.js");
    const cells = (await sheetLayout({ ...app, cif_insurance: 0, cif_freight: 0, transit_note: "" }, "proforma", false)).pages[0].cells as any[];
    const paths = cells.flatMap((c) => [c.path, ...(c.parts ?? []).map((p: any) => p.path)]);
    expect(paths).toEqual(expect.arrayContaining(["cif_insurance", "cif_freight", "transit_note"]));
  });

  it("adds other charges to a CIF proforma and its IGST", async () => {
    const app = { ...exp3, export_terms: "CIF", exchange_rate: 90, cif_freight: 500, cif_insurance: null, other_charge: 250, charges_on: true, igst_on: true, igst_percent: 18 };
    const pi = (await load(app, true)).getWorksheet("PI")!;
    const rows: [string, unknown][] = [];
    pi.eachRow((_, n) => rows.push([String(value(pi, `C${n}`) ?? ""), value(pi, `J${n}`)]));
    expect(rows).toContainEqual(["OTHER CHARGES", 250]);
    const text = rows.map(([c]) => c);
    expect(text).toEqual(expect.arrayContaining(["23750 USD X 90 = 2137500 INR", "2137500 INR X 18% IGST = 384750 INR IGST", "FREIGHT: 500 USD"]));
    expect((await sheetPdf(app, "proforma")).length).toBeGreaterThan(1000);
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

describe("the format of EXP 131", () => {
  const item = (container_row: number, description: string, quantity: number, unit: string, rate: number, inr_rate = 0) => ({ container_row, description, quantity, unit, rate, inr_rate });
  const app = {
    ...exp82, cif_insurance: 0, cif_freight: 0, exchange_rate: 91.5, rodtep_text: null, gateway_port: "MUNDRA",
    second_notify: "ALLIANCE GENERAL TRADING F.Z.E-U.A.E.",
    igst_on: true, igst_percent: 18, inr_igst_on: true, inr_igst_percent: 18,
    containers: [{ container_no: "CMAU 3736221" }, { container_no: "DFSU 6994743" }],
    // Typed out of order: the paper puts each container's products together.
    items: [item(2, "ITALIAN TOP P SET", 336, "SET", 18), item(1, "ITALIAN FRONT P SET", 408, "SET", 18, 15), item(1, "WASH BASIN", 478, "SET", 8), item(2, "BASIN 22X16", 560, "SET", 8.25)],
  };
  const rowOf = (ws: ExcelJS.Worksheet, col: string, text: RegExp, nth = 0) => {
    const out: number[] = [];
    ws.eachRow((_, n) => { if (text.test(String(value(ws, `${col}${n}`) ?? ""))) out.push(n); });
    return out[nth];
  };
  it("groups the products by container and counts nothing twice", async () => {
    const inv = (await load(app)).getWorksheet("INVOICE ")!;
    const first = rowOf(inv, "C", /ITALIAN FRONT/);
    expect([0, 1, 2, 3, 4, 5, 6].map((n) => [value(inv, `A${first + n}`), value(inv, `B${first + n}`), value(inv, `C${first + n}`), value(inv, `N${first + n}`)])).toEqual([
      [null, 816, "ITALIAN FRONT P SET", "ITALIAN FRONT P SET"],
      [null, 956, "WASH BASIN", "WASH BASIN"],
      ["TOTAL PCS", 1772, "CMAU 3736221", "CMAU 3736221"],
      [null, null, null, null],
      [null, 672, "ITALIAN TOP P SET", "ITALIAN TOP P SET"],
      [null, 1120, "BASIN 22X16", "BASIN 22X16"],
      ["TOTAL PCS", 1792, "DFSU 6994743", "DFSU 6994743"],
    ]);
    const total = rowOf(inv, "A", /TOTAL PCS/, 2);
    expect([value(inv, `B${total}`), value(inv, `M${total}`), value(inv, `R${total}`)]).toEqual([3564, 3564, 1782]);
    expect((inv.getCell(`B${total}`).value as any).formula).toBe(`B${first + 2}+B${first + 6}`);
    expect(value(inv, `J${total + 1}`)).toBe(408 * 18 + 478 * 8 + 336 * 18 + 560 * 8.25);
    expect([`I${first}`, `I${first + 5}`, `T${first}`, `U${first}`].map((r) => inv.getCell(r).numFmt)).toEqual(["0", "0.00", "0", "0.0"]);
  });
  it("uses one font, the same order on both invoices, and no box or line the reference lacks", async () => {
    const inv = (await load(app)).getWorksheet("INVOICE ")!;
    const fonts = new Set<string>();
    const text: string[] = [];
    inv.eachRow((row) => row.eachCell((c) => { if (c.master === c && c.value != null) { fonts.add(String(c.font?.name)); text.push(String(c.text)); } }));
    expect([...fonts]).toEqual(["Bookman Old Style"]);
    for (const [label, no] of [["F", "I"], ["Q", "T"]]) {
      expect([value(inv, `${label}8`), value(inv, `${label}9`)]).toEqual(["AEO No :-", "BIN No :-"]);
      expect([label + 6, no + 6, no + 9].map((r) => Boolean(inv.getCell(r).font?.bold))).toEqual([false, false, false]);
      expect([value(inv, `${label}14`), value(inv, `${label}15`), inv.getCell(`${label}14`).font?.bold]).toEqual(["SECOND BUYER :-", "ALLIANCE GENERAL TRADING F.Z.E-U.A.E.", true]);
    }
    expect(text.filter((t) => /gate way|LUT NO|REMISSION OF DUTIES/i.test(t))).toEqual([]);
    expect(text.filter((t) => /RoDTEP SCHEME/.test(t))).toHaveLength(2);
  });
  it("keeps the LUT number on an invoice without IGST", async () => {
    const inv = (await load({ ...app, inr_igst_on: false })).getWorksheet("INVOICE ")!;
    expect([rowOf(inv, "A", /LUT NO/), rowOf(inv, "L", /LUT NO/) > 0]).toEqual([undefined, true]);
  });
  it("keeps the seal and the footer on both invoices", async () => {
    const inv = (await load(app)).getWorksheet("INVOICE ")!;
    const end = rowOf(inv, "G", /AUTHORISED/);
    const at = inv.getImages().map((i) => [(i.range.tl as any).nativeRow + 1 - end, (i.range.tl as any).nativeCol]);
    expect(at).toEqual(expect.arrayContaining([[-5, 7], [-5, 18], [1, 0], [1, 11]]));
  });
});

describe("annexure", () => {
  it("is closed with a line at the bottom, however many rows it has", async () => {
    for (const extra of [{}, { containers: [{}, {}, {}], gst_bills: Array.from({ length: 7 }, (_, i) => ({ bill_no: `B${i}` })) }]) {
      const ann = (await load({ ...exp82, ...extra })).getWorksheet("ANNEXURE")!;
      let sign = 0;
      ann.eachRow((_, n) => { if (/AUTHORISED/.test(String(value(ann, `B${n}`)))) sign = n; });
      const bottom = [..."ABCDEFGHIJ"].map((c) => ann.getCell(`${c}${sign + 2}`).border?.bottom?.style);
      expect(bottom).toEqual(Array(10).fill("thin"));
      expect(ann.pageSetup.printArea).toBe(`A1:J${sign + 2}`);
    }
  });
});

describe("staff weight calculation", () => {
  const app = { ...exp82, packing_lines: [{ serial_no: "1", pcs: 7, description: "STAFF ONLY LINE", per_pcs_net: 3, per_pcs_gross: 4 }] };
  it("stays on screen but is left out of the Excel and the PDF", async () => {
    const { sheetLayout } = await import("../services/docs/index.js");
    const { buildWorkbook } = await import("../services/docs/workbook.js");
    const screen = await sheetLayout(app, "packing_list", false);
    expect(screen.pages).toHaveLength(2);
    expect(screen.pages[1].cells.some((c) => c.text === "STAFF ONLY LINE")).toBe(true);
    const pack = (await load(app)).getWorksheet("PACKING LIST ")!;
    const beyond: string[] = [];
    pack.eachRow((row) => row.eachCell({ includeEmpty: true }, (c) => { if (Number(c.col) > 10 && (c.value != null || c.border?.left || c.fill)) beyond.push(c.address); }));
    expect(beyond).toEqual([]);
    expect(value(pack, "I28")).toBe(23271);
    expect((await buildWorkbook(app, {})).regions.packing_breakdown).toBeUndefined();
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
    expect(["F14", "F15", "F16", "F17", "Q18", "F19"].map((r) => value(inv, r))).toEqual(["SECOND BUYER :-", "NOTIFY TWO", "BOX 2", "THIRD BUYER :-", "NOTIFY THREE", "BOX 3"]);
    expect([value(pack, "F13"), value(pack, "F17"), value(pack, "A13")]).toEqual(["SECOND BUYER :-", "NOTIFY THREE", "SECOND BUYER"]);
    expect([value(inv, "A21"), value(inv, "C23"), value(pack, "A20"), value(pack, "H21")]).toEqual(["MUNDRA", "LUSAKA,ZAMBIA", "MUNDRA", "69101000"]);
    expect([value(inv, "J38"), value(inv, "W38"), value(inv, "V38")].map((n) => Number(Number(n).toFixed(3)))).toEqual([9919, 9918.537, 870847.549]);
    expect((inv.getCell("J38").value as any).formula).toBe("SUM(J29:J37)");
    expect([value(inv, "A39"), value(inv, "A40"), value(inv, "A41")]).toEqual(["NOTE :-", "FREE SAMPLES INCLUDED", "NO COMMERCIAL VALUE"]);
    expect([value(pack, "A35"), value(pack, "A36")]).toEqual(["NOTE :-", "HANDLE WITH CARE"]);
    expect(value(wb.getWorksheet("ANNEXURE")!, "G31")).toBe("LUSAKA,ZAMBIA");
  });
  it("counts a box or a carton as one package, as in EXP 131", () => {
    for (const unit of ["BOX", "Boxes", "CTN", "PCS"]) expect(itemPackages({ unit, quantity: 30 })).toBe(30);
    expect(itemPackages({ unit: "SET", quantity: 30 })).toBe(60);
    expect(itemPackages({ unit: "BOX", quantity: 30, pcs_per_unit: 4 })).toBe(120);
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
    expect(sealNumbers("Cont No. : MRKU2665550(HC")).toEqual([]);
    expect(sealNumbers("MRKU 2665550")).toEqual([]);
    const seen = (text: string, times: number) => Array.from({ length: times }, () => ({ text, score: 1 }));
    expect(agree([...seen("MRKU 2665550", 3), ...seen("2665550", 3)]).number).toBe("");
    expect(agree([...seen("WND02261236", 5), ...seen("WIND02261236", 1)]).sure).toBe(false);
  });
  it.each([["seal-electronic.png", "WIND 02261236"], ["seal-line.png", "MLIN 3899771"]])("reads %s", async (file, number) => {
    const { readSeal } = await import("../services/seal-reader.js");
    const photo = fs.readFileSync(new URL(`./fixtures/${file}`, import.meta.url));
    expect(await readSeal(photo)).toMatchObject({ number, sure: true });
  }, 30_000);
});
