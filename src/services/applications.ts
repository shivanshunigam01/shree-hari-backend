import { applicationsRepo } from "../repos/applications.js";
import { numbering } from "./numbering.js";
import { writeAudit } from "./audit.js";
import { COMPANY_DEFAULTS } from "../constants/company.js";
import { fxRepo, settingsRepo } from "../repos/ops.js";
import { HttpError } from "../lib/http.js";
import { normalizeStatus } from "../constants/status.js";
import type { AuthUser } from "../middleware/auth.js";
import { seesAllCountries } from "../lib/roles.js";
import { computeTotals, countryMatches, destIsNepalBhutan, isIndiaPort, resolveDocumentYear } from "../lib/export-rules.js";
import { ALL_RECORDS } from "../constants/permissions.js";
import { mastersRepo } from "../repos/masters.js";
import { isAdminRole } from "../lib/roles.js";

/** The records a user may see: in their countries and, unless they see everyone's work, made by them or given to them. */
export function visibleTo(user: AuthUser): Record<string, unknown> {
  const country = countryFilter(user);
  if (user.permissions.includes(ALL_RECORDS)) return country;
  return { $and: [country, { $or: [{ created_by: user.id }, { assigned_to: user.id }] }] };
}

/** For lists that point to applications, such as bills: says whether the user may see the application behind a row. */
export async function applicationCheck(user: AuthUser) {
  if (user.permissions.includes(ALL_RECORDS)) return () => true;
  const { items } = await applicationsRepo.list(visibleTo(user), { limit: 100000 });
  const ids = new Set(items.map((a: any) => String(a.id)));
  return (id: unknown) => ids.has(String(id));
}

function countryFilter(user: AuthUser): Record<string, unknown> {
  if (seesAllCountries(user.role, user.countries)) return {};
  if (!user.countries.length) {
    return { final_destination_text: { $in: ["__none__"] } };
  }
  return {
    $or: [
      { final_destination_text: { $in: user.countries } },
      { country_id: { $in: user.countries } },
    ],
  };
}

function snapshots(body: any) {
  const customer_snapshot = body.customer_snapshot || {
    id: body.customer_id,
    company_name: body.consignee_name,
    address: body.consignee_address,
    phone: body.consignee_phone,
    email: body.consignee_email,
    tax_id: body.consignee_tax_id,
    country: body.final_destination_text,
  };
  const supplier_snapshot = body.supplier_snapshot || {
    id: body.supplier_id,
    company_name: body.supplier_name,
    address: body.supplier_address,
    gst_no: body.supplier_gst,
    factory_address: body.factory_address,
  };
  const bank_snapshot = body.bank_snapshot || {
    bank_name: body.bank_name,
    account_no: body.bank_account,
    swift_code: body.bank_swift,
    ifsc_code: body.bank_ifsc,
    branch: body.bank_branch,
  };
  const meta = {
    ...(body.meta || {}),
    bank_name: body.bank_name,
    bank_account: body.bank_account,
    bank_swift: body.bank_swift,
    bank_ifsc: body.bank_ifsc,
  };
  return { customer_snapshot, supplier_snapshot, bank_snapshot, meta };
}

async function applyPorts(body: any) {
  const ports = (await mastersRepo.list("ports")) ?? [];
  const loading = ports.find((p: any) => p.name === body.port_loading_text);
  const discharge = ports.find((p: any) => p.name === body.port_discharge_text);
  if (body.port_loading_text && loading && !isIndiaPort(loading.country)) {
    throw new HttpError(422, "Port of loading must be in India", "VALIDATION_ERROR", { port_loading_text: "Must be an India port" });
  }
  // A landlocked buyer (Zambia through Dar es Salaam) has no port of its own in the master, so any port is allowed.
  const hasOwnPort = ports.some((p: any) => p.country && countryMatches(p.country, body.final_destination_text));
  if (body.port_discharge_text && discharge && body.final_destination_text && hasOwnPort && !countryMatches(discharge.country, body.final_destination_text)) {
    throw new HttpError(422, "Port of discharge must match the destination country", "VALIDATION_ERROR", {
      port_discharge_text: "Country does not match destination",
    });
  }
  return {
    port_loading_address: loading?.address || body.port_loading_address || "",
    port_discharge_address: discharge?.address || body.port_discharge_address || "",
  };
}

/** Document numbers are given by the system. Only an admin may type one, and never one that is in use. */
async function checkNumbers(user: AuthUser, body: any, existing: any, year: string) {
  const changed = (field: string) => body[field] !== undefined && String(body[field] ?? "").trim() !== String(existing?.[field] ?? "").trim();
  const locked = [["invoice_no", "invoice number"], ["inr_invoice_no", "INR invoice number"], ["inr_invoice_date", "INR invoice date"]].find(([field]) => changed(field));
  if (locked && !isAdminRole(user.role)) throw new HttpError(403, `Only an admin can change the ${locked[1]}`, "FORBIDDEN");
  for (const [field, kind] of [["invoice_no", "invoice"], ["inr_invoice_no", "inr_invoice"]] as const) {
    if (changed(field) && String(body[field]).trim()) await numbering.assertFree(kind, String(body[field]), year, existing?.id);
  }
}

function syncDoe(body: any) {
  const vgm_date = body.vgm_date || body.examination_date || "";
  return { vgm_date, examination_date: vgm_date };
}

export const applicationService = {

  async create(user: AuthUser, body: any, ip?: string) {
    const company = await settingsRepo.get();
    // Only the rate of the day itself, never an older one.
    const fx = await fxRepo.today();
    const year = await resolveDocumentYear();
    await checkNumbers(user, body, null, year);
    const app_no = await numbering.application();
    const portPatch = await applyPorts(body);
    const doe = syncDoe(body);
    const created = await applicationsRepo.create({
      ...body,
      ...computeTotals({ ...body, exchange_rate: body.exchange_rate ?? fx?.usd_inr }),
      ...snapshots(body),
      ...portPatch,
      ...doe,
      app_no,
      financial_year: year,
      exchange_rate: body.exchange_rate ?? fx?.usd_inr ?? null,
      status: "DRAFT",
      current_stage: body.proforma_id ? "pi" : "created",
      created_by: user.id,
      created_by_name: user.name,
      exporter_name: body.exporter_name || company.companyName,
      exporter_address: body.exporter_address || company.exporterAddress,
      iec_no: body.iec_no || company.iec,
      gst_no: body.gst_no || company.gstin,
      bin_no: body.bin_no || company.bin,
      aeo_no: body.aeo_no || company.aeo,
      lut_no: body.lut_no || company.lutNo,
      state_of_origin: body.state_of_origin || company.stateOfOrigin,
      // Kept with the application, so a later change in Settings does not alter papers already made.
      commissionerate: body.commissionerate || company.commissionerate,
      branch_code: body.branch_code || company.branchCode,
      examining_officer: body.examining_officer || company.examiningOfficer,
      permission_no: body.permission_no || company.permissionNo,
      vgm_official: body.vgm_official || company.vgmOfficial,
      vgm_contact: body.vgm_contact || company.vgmContact || body.vgm_official || company.vgmOfficial,
      shipper_address: body.shipper_address || company.letterheadAddress,
      declaration: body.declaration || company.declaration,
      rodtep_text: body.rodtep_text || COMPANY_DEFAULTS.rodtepText,
      igst_bond_text: destIsNepalBhutan(body.final_destination_text) ? "" : body.igst_bond_text || company.igstBondText,
    });
    await writeAudit({
      user,
      action: "APPLICATION_CREATED",
      entityType: "application",
      entityId: created.id,
      description: `Created application ${app_no}`,
      ip,
    });
    return created;
  },

  async update(id: string, user: AuthUser, body: any, filter: Record<string, unknown>) {
    const existing = await applicationsRepo.findById(id, filter);
    if (!existing) throw new HttpError(404, "Application not found", "NOT_FOUND");
    const status = normalizeStatus(existing.status);
    const locked = ["APPROVED", "DISPATCHED", "COMPLETED", "CANCELLED"].includes(status);
    if (locked && !["super_admin", "admin"].includes(user.role)) {
      throw new HttpError(409, "This application cannot be edited in its current status", "CONFLICT");
    }
    if (body.version != null && existing.version != null && Number(body.version) !== Number(existing.version)) {
      throw new HttpError(409, "This application was updated by someone else. Reload and try again.", "CONFLICT");
    }
    await checkNumbers(user, body, existing, existing.financial_year);
    const portPatch = await applyPorts({ ...existing, ...body });
    const doe = syncDoe({ ...existing, ...body });
    if (destIsNepalBhutan(body.final_destination_text || existing.final_destination_text)) {
      const bills = body.gst_bills ?? existing.gst_bills ?? [];
      const missing = bills.filter((b: any) => (b.bill_no || b.company_name) && !String(b.gst_no || "").trim());
      if (missing.length) {
        throw new HttpError(422, "GST number is required on purchase bills for Nepal/Bhutan", "VALIDATION_ERROR");
      }
    }
    const patch = {
      ...body,
      ...computeTotals({ ...existing, ...body }),
      ...snapshots(body),
      ...portPatch,
      ...doe,
      financial_year: existing.financial_year,
      version: Number(existing.version || 1) + 1,
      app_no: existing.app_no,
    };
    delete (patch as any).status;
    const updated = await applicationsRepo.update(id, patch);
    await writeAudit({
      user,
      action: "APPLICATION_UPDATED",
      entityType: "application",
      entityId: id,
      description: `Updated application ${existing.app_no}`,
    });
    return updated;
  },

  async list(user: AuthUser, query: Record<string, string | undefined>) {
    const page = Math.max(1, Number(query.page || 1));
    const limit = Math.min(100, Math.max(1, Number(query.limit || 20)));
    const filter: Record<string, unknown> = { ...visibleTo(user) };
    if (query.status) filter.status = query.status;
    if (query.created_by) filter.created_by = query.created_by;
    if (query.assigned_to) filter.assigned_to = query.assigned_to;
    if (query.load) filter.load_no = query.load;
    if (query.mine === "1") filter.created_by = user.id;
    if (query.pending === "1") filter.status = "UNDER_REVIEW";
    if (query.drafts === "1") filter.status = "DRAFT";

    const { items, total } = await applicationsRepo.list(filter, { skip: (page - 1) * limit, limit });
    const search = (query.search || query.q || "").toLowerCase().trim();
    const country = (query.country || "").toLowerCase().trim();
    let rows = items;
    if (search) {
      rows = rows.filter((a: any) =>
        [a.app_no, a.load_no, a.invoice_no, a.inr_invoice_no, a.consignee_name, a.final_destination_text, a.created_by_name]
          .join(" ")
          .toLowerCase()
          .includes(search),
      );
    }
    if (country) {
      rows = rows.filter((a: any) =>
        String(a.final_destination_text || a.country_id || "").toLowerCase().includes(country),
      );
    }
    return { items: rows, page, limit, total: search || country ? rows.length : total };
  },
};
