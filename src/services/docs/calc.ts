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
  return /^sets?$/i.test(unit) ? 2 : /^(pcs?|pieces?|nos?)\.?$/i.test(unit) ? 1 : 0;
}

export function normaliseItems(items: any[] = []) {
  return items.map((it) => ({ ...it, pcs_per_unit: piecesPerUnit(it) || null, amount: itemAmount(it), packages: itemPackages(it) }));
}

export type Charge = { key: string; label: string; usd: number; included: boolean };

export function invoiceCalc(app: any) {
  const ex = num(app.exchange_rate);
  const items = normaliseItems(app.items ?? []);
  const goods = round(items.reduce((s, it) => s + it.amount, 0));

  // "Included" charges are already inside the CIF product price, so only the INR invoice splits them out.
  const allCharges: Charge[] = [
    { key: "cif_insurance", label: "INSURANCE", usd: num(app.cif_insurance), included: true },
    { key: "cif_freight", label: "FREIGHT", usd: num(app.cif_freight), included: true },
    { key: "loading_charge", label: "LOADING CHARGE", usd: num(app.loading_charge), included: false },
    { key: "price_increase", label: "PRICE INCREASE", usd: num(app.price_increase), included: false },
    { key: "freight", label: "FREIGHT", usd: num(app.freight), included: false },
  ];
  const charges = allCharges.filter((c) => c.usd !== 0);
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
  const chargeUsd = charges.reduce((s, c) => s + c.usd, 0);
  const inrUsdTotal = inrRows.reduce((s, r) => s + r.usdAmount, 0) + chargeUsd;
  const inrTotal = inrRows.reduce((s, r) => s + r.inrAmount, 0) + chargeUsd * ex;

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
    packages: items.reduce((s, it) => s + it.packages, 0),
    net: items.reduce((s, it) => s + num(it.net_weight), 0),
    gross: items.reduce((s, it) => s + num(it.gross_weight), 0),
  };
}

/** Cargo + tare for one container. A lone container carries the whole shipment, so it can use the shipment total. */
export function containerVgm(app: any, index: number) {
  const list = app.containers?.length ? app.containers : [{}];
  const c = list[index] ?? {};
  const typed = num(c.gross_weight);
  const cargo = typed || (list.length === 1 ? invoiceCalc(app).gross : 0);
  const tare = num(c.tare_weight);
  return { cargo, tare, total: cargo && tare ? cargo + tare : 0, fromShipment: !typed && list.length === 1 };
}

export function packingLine(p: any) {
  const pcs = num(p.pcs);
  const net = pcs && num(p.per_pcs_net) ? round(pcs * num(p.per_pcs_net)) : num(p.net_weight);
  const gross = pcs && num(p.per_pcs_gross) ? round(pcs * num(p.per_pcs_gross)) : num(p.gross_weight);
  return { ...p, net_weight: net, gross_weight: gross };
}
