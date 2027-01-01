import { mastersRepo } from "../repos/masters.js";
import { writeAudit } from "./audit.js";
import type { AuthUser as User } from "../middleware/auth.js";

const key = (name: unknown) => String(name ?? "").trim().replace(/\s+/g, " ").toLowerCase();
const text = (value: unknown) => String(value ?? "").trim();
const empty = (value: unknown) => value == null || value === "";

/** The master keeps dollar rates, so a rupee rate is turned back with the rate on the proforma. */
function dollarRate(item: any, proforma: any) {
  const rate = Number(item.rate) || 0;
  if (rate <= 0) return null;
  const currency = text(proforma.invoice_currency).toUpperCase() || "USD";
  if (currency === "USD") return rate;
  const ex = Number(proforma.exchange_rate) || 0;
  if (currency !== "INR" || ex <= 1) return null;
  const usd = Number(item.usd_rate) || 0;
  // The rate it was worked out from is exact, unless the rupee rate was changed afterwards.
  return usd > 0 && Math.abs(usd * ex - rate) < 0.01 ? usd : Math.round((rate / ex) * 100) / 100;
}

function details(item: any, proforma: any) {
  const all = {
    hsn_code: text(item.hsn_code),
    unit: text(item.unit),
    dimensions: text(item.dimensions),
    brand_name: text(item.brand_name),
    image_url: text(item.image_url),
    default_rate: dollarRate(item, proforma),
  };
  return Object.fromEntries(Object.entries(all).filter(([, v]) => !empty(v)));
}

async function link(proforma: any, before: any[], user: User) {
  const byName = new Map<string, any>();
  // The list is newest first, so the oldest of several with one name is kept.
  for (const p of (await mastersRepo.list("products")) ?? []) byName.set(key(p.name), p);
  // A product that was already on the saved proforma may have been deleted from the master on purpose.
  const saved = new Set(before.map((it) => key(it.description)));

  const items: any[] = [];
  for (const item of proforma.items) {
    const name = key(item.description);
    const known = byName.get(name);
    if (!name || (!known && saved.has(name))) {
      items.push(item);
      continue;
    }
    let product = known;
    if (!known) {
      product = await mastersRepo.create("products", { name: text(item.description), ...details(item, proforma), from_proforma: true, created_by: user.id });
      await writeAudit({ user, action: "MASTER_CREATED", entityType: "products", entityId: product.id, description: `Added product ${product.name} from a proforma` });
    } else if (known.from_proforma) {
      // A photo or rate often comes at a later save. Only empty details are filled in.
      const missing = Object.fromEntries(Object.entries(details(item, proforma)).filter(([k]) => empty(known[k])));
      if (Object.keys(missing).length) product = (await mastersRepo.update("products", known.id, { ...missing, updated_by: user.id })) || known;
    }
    byName.set(name, product);
    items.push({ ...item, product_id: product.id });
  }
  return items;
}

let queue: Promise<unknown> = Promise.resolve();

/**
 * Adds products typed straight into a proforma to the Products master, and returns the rows linked to them.
 * One save at a time, so two people typing the same new product do not add it twice.
 */
export function linkProducts(proforma: any, before: any[], user: User): Promise<any[]> {
  const run = queue.then(() => link(proforma, before, user)).catch((err) => {
    // The proforma matters more than the master, so it is still saved.
    console.error("Products of a proforma could not be added to the master:", err);
    return proforma.items;
  });
  queue = run;
  return run;
}
