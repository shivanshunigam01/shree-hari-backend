/** Invoice maths, following the formulas in the company's Excel workbook. */

const num = (v: unknown) => Number(v) || 0;
export const round = (n: number, digits = 2) => Number(Math.round(Number(`${n}e${digits}`)) + `e-${digits}`) || 0;
/** Same as Excel ROUNDDOWN(n, 3). The tiny nudge stops 11.099 becoming 11.098 through floating point error. */
const down3 = (n: number) => Math.floor(n * 1000 + 1e-7) / 1000;

export function itemAmount(it: any) {
  const qty = num(it.quantity);
  const rate = num(it.rate);
  return qty && rate ? round(qty * rate) : num(it.amount);
}

/** Packages = quantity x pieces per set. Falls back to a typed package count. */
export function itemPackages(it: any) {
  const per = piecesPerUnit(it);
  const qty = num(it.quantity);
  return per && qty ? qty * per : num(it.packages);
}

/** One set is two pieces, like a pair of shoes, unless something else was entered for the product. */
export function piecesPerUnit(it: any) {
  const typed = num(it.pcs_per_unit);
  if (typed || num(it.packages)) return typed;
  const unit = String(it.unit ?? "").trim();
  return /^sets?$/i.test(unit) ? 2 : /^(pcs?|pieces?|nos?|box(es)?|ctns?|cartons?)\.?$/i.test(unit) ? 1 : 0;
}

export function normaliseItems(items: any[] = []) {
  return items.map((it) => ({ ...it, pcs_per_unit: piecesPerUnit(it) || null, amount: itemAmount(it), packages: itemPackages(it) }));
}

/**
 * `usd` is the amount on the USD invoice and `inrUsd` the amount, in the same currency, on the INR invoice.
 * `inrKey` is set when the INR invoice has its own amount. Otherwise it repeats the USD one.
 */
export type Charge = { key: string; label: string; usd: number; inrUsd: number; included: boolean; inrKey?: string; usdOn: boolean; inrOn: boolean };

/** IGST on a rupee value, or null when it is switched off or cannot be worked out yet. */
const igstOf = (on: unknown, percent: unknown, rupees: number) => {
  const base = round(rupees);
  return on === true && num(percent) > 0 && base > 0 ? { percent: num(percent), base, tax: round((base * num(percent)) / 100) } : null;
};

/** The rupee value and IGST under the goods of a CIF proforma. A rupee proforma needs no conversion. */
export function proformaCif(app: any, total: number) {
  if (!/\bCIF\b/i.test(String(app.export_terms ?? ""))) return null;
  const rupees = String(app.invoice_currency ?? "").trim().toUpperCase() === "INR";
  const inr = round(total * (rupees ? 1 : num(app.exchange_rate)));
  return { inr, converted: !rupees && inr > 0, igst: igstOf(app.igst_on, app.igst_percent, inr) };
}

export function invoiceCalc(app: any) {
  const ex = num(app.exchange_rate);
  const items = normaliseItems(app.items ?? []);
  const goods = round(items.reduce((s, it) => s + it.amount, 0));

  // "Included" charges are already inside the CIF product price, so only the INR invoice splits them out.
  const shared = (key: string, label: string, included: boolean): Charge => ({ key, label, usd: num(app[key]), inrUsd: num(app[key]), included, usdOn: true, inrOn: true });
  /** Switched on for each invoice on its own. Applications saved before that choice have one amount for both. */
  const chosen = (key: string, label: string): Charge => {
    const usd = app.charges_on === false ? 0 : num(app[key]);
    const usdOn = app.charges_on === true || usd !== 0;
    if (app.inr_charges_on == null) return { key, label, usd, inrUsd: usd, included: false, usdOn, inrOn: usdOn };
    const inrKey = `inr_${key}`;
    return { key, label, usd, inrUsd: app.inr_charges_on ? num(app[inrKey]) : 0, included: false, inrKey, usdOn, inrOn: app.inr_charges_on === true };
  };
  const allCharges: Charge[] = [
    shared("cif_insurance", "INSURANCE", true),
    shared("cif_freight", "FREIGHT", true),
    chosen("loading_charge", "LOADING CHARGE"),
    chosen("other_charge", "OTHER CHARGES"),
    shared("price_increase", "PRICE INCREASE", false),
    shared("freight", "FREIGHT", false),
  ];
  const charges = allCharges.filter((c) => c.usd !== 0 || c.inrUsd !== 0);
  const included = charges.filter((c) => c.included).reduce((s, c) => s + c.usd, 0);
  const added = charges.filter((c) => !c.included).reduce((s, c) => s + c.usd, 0);
  const usdTotal = round(goods + added);

  const share = goods > 0 ? Math.max(0, goods - included) / goods : 1;
  const inrRows = items.map((it) => {
    const qty = num(it.quantity);
    const rate = num(it.rate);
    const manual = num(it.inr_rate) > 0;
    const usdRate = manual ? num(it.inr_rate) : included ? down3(rate * share) : rate;
    const byQty = qty > 0 && usdRate > 0;
    const usdAmount = byQty ? usdRate * qty : it.amount * share;
    return { usdRate, manual, byQty, inrRate: usdRate * ex, usdAmount, inrAmount: byQty ? usdRate * ex * qty : usdAmount * ex };
  });
  const chargeUsd = charges.reduce((s, c) => s + c.inrUsd, 0);
  const inrUsdTotal = inrRows.reduce((s, r) => s + r.usdAmount, 0) + chargeUsd;
  const inrTotal = inrRows.reduce((s, r) => s + r.inrAmount, 0) + chargeUsd * ex;
  // Each invoice has its own IGST choice and percentage.
  const inrIgst = igstOf(app.inr_igst_on, app.inr_igst_percent, inrTotal);

  return {
    items,
    goods,
    charges,
    allCharges,
    included,
    added,
    usdTotal,
    ex,
    inrRows,
    inrUsdTotal,
    inrTotal,
    igst: igstOf(app.igst_on, app.igst_percent, usdTotal * ex),
    inrIgst,
    /** "Total INR" as the INR invoice prints it, which is also what is billed. */
    inrGrandTotal: inrTotal + (inrIgst?.tax ?? 0),
    packages: items.reduce((s, it) => s + it.packages, 0),
    net: items.reduce((s, it) => s + num(it.net_weight), 0),
    gross: items.reduce((s, it) => s + num(it.gross_weight), 0),
  };
}

/**
 * The products of each container, by position, when there are several containers and products were put in them.
 * `container_row` counts containers from 1. Products without a container stay in `loose`.
 */
export function containerLoads(items: any[], containers: number) {
  const inside = (it: any, c: number) => num(it.container_row) === c + 1;
  const loads = Array.from({ length: containers > 1 ? containers : 0 }, (_, container) => {
    const rows = items.flatMap((it, i) => (inside(it, container) ? [i] : []));
    const sum = (key: string) => round(rows.reduce((s, i) => s + num(items[i][key]), 0), 3);
    return { container, rows, packages: sum("packages"), net: sum("net_weight"), gross: sum("gross_weight") };
  }).filter((l) => l.rows.length);
  const placed = new Set(loads.flatMap((l) => l.rows));
  return { loads, loose: items.map((_, i) => i).filter((i) => !placed.has(i)) };
}

/** Cargo + tare for one container. The cargo is the gross weight of its products on the packing list. */
export function containerVgm(app: any, index: number) {
  const list = app.containers?.length ? app.containers : [{}];
  const c = list[index] ?? {};
  const typed = num(c.gross_weight);
  const packed = containerLoads(app.items ?? [], list.length).loads.find((l) => l.container === index)?.gross ?? 0;
  const cargo = packed || typed || (list.length === 1 ? invoiceCalc(app).gross : 0);
  const tare = num(c.tare_weight);
  return { cargo, tare, total: cargo && tare ? cargo + tare : 0, fromShipment: !typed && list.length === 1, fromPacking: packed > 0 };
}

export function packingLine(p: any) {
  const pcs = num(p.pcs);
  const net = pcs && num(p.per_pcs_net) ? round(pcs * num(p.per_pcs_net)) : num(p.net_weight);
  const gross = pcs && num(p.per_pcs_gross) ? round(pcs * num(p.per_pcs_gross)) : num(p.gross_weight);
  return { ...p, net_weight: net, gross_weight: gross };
}
