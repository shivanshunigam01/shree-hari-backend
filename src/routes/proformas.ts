import { Router } from "express";
import { authJwt, forbidViewerWrite, requirePermission, type AuthedRequest } from "../middleware/auth.js";
import { countryFilter } from "../services/applications.js";
import { numbering } from "../services/numbering.js";
import { writeAudit } from "../services/audit.js";
import { proformasRepo } from "../repos/proformas.js";
import { applicationBodySchema } from "../validators/application.js";
import { computeTotals, destIsNepalBhutan, resolveDocumentYear } from "../lib/export-rules.js";
import { todayInIndia } from "../lib/dates.js";
import { fail, ok, zodErrors, HttpError } from "../lib/http.js";

/** Proforma invoices, kept apart from applications. */
export const proformasRouter = Router();
proformasRouter.use(authJwt);

/** Details the server sets itself. */
const OWN = ["id", "_id", "created_at", "updated_at", "createdAt", "updatedAt", "created_by", "created_by_name", "deleted_at", "version", "financial_year", "app_no", "status", "current_stage"];

function read(body: unknown) {
  const parsed = applicationBodySchema.safeParse(body ?? {});
  if (!parsed.success) throw new HttpError(422, "Some details are not filled in correctly", "VALIDATION_ERROR", zodErrors(parsed.error.issues));
  const data: Record<string, any> = { ...parsed.data };
  for (const key of OWN) delete data[key];
  return data;
}

function check(doc: any) {
  if (!String(doc.consignee_name || "").trim()) throw new HttpError(422, "Enter the consignee before saving", "VALIDATION_ERROR");
  if (String(doc.invoice_currency).toUpperCase() === "INR" && !destIsNepalBhutan(doc.final_destination_text)) {
    throw new HttpError(422, "An INR proforma can only be made for Nepal or Bhutan. Choose one of them as the final destination.", "VALIDATION_ERROR");
  }
}

proformasRouter.get("/", requirePermission("applications.view"), async (req: AuthedRequest, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
  const filter: Record<string, unknown> = countryFilter(req.user!);
  return ok(res, { ...(await proformasRepo.list(filter, String(req.query.search || ""), page, limit)), page, limit });
});

proformasRouter.get("/:id", requirePermission("applications.view"), async (req: AuthedRequest, res) => {
  const row = await proformasRepo.findById(req.params.id, countryFilter(req.user!));
  return row ? ok(res, row) : fail(res, 404, "Proforma not found", "NOT_FOUND");
});

proformasRouter.post("/", requirePermission("applications.create"), forbidViewerWrite, async (req: AuthedRequest, res, next) => {
  try {
    const data = read(req.body);
    check(data);
    const financial_year = await resolveDocumentYear();
    const typed = String(data.proforma_no || "").trim();
    if (typed) await numbering.assertFree("proforma", typed, financial_year);
    const row = await proformasRepo.create({
      ...data,
      ...computeTotals(data),
      proforma_no: typed || (await numbering.proforma()),
      proforma_date: data.proforma_date || todayInIndia(),
      financial_year,
      version: 1,
      created_by: req.user!.id,
      created_by_name: req.user!.name,
    });
    await writeAudit({ user: req.user, action: "PROFORMA_CREATED", entityType: "proforma", entityId: row.id, description: `Created proforma ${row.proforma_no}`, ip: req.ip });
    return ok(res, row, "Proforma saved", 201);
  } catch (e) {
    return next(e);
  }
});

proformasRouter.patch("/:id", requirePermission("applications.edit"), forbidViewerWrite, async (req: AuthedRequest, res, next) => {
  try {
    const existing = await proformasRepo.findById(req.params.id, countryFilter(req.user!));
    if (!existing) return fail(res, 404, "Proforma not found", "NOT_FOUND");
    if (req.body?.version != null && Number(req.body.version) !== Number(existing.version)) {
      return fail(res, 409, "This proforma was updated by someone else. Reload and try again.", "CONFLICT");
    }
    const data = read(req.body);
    const merged = { ...existing, ...data };
    check(merged);
    const typed = String(merged.proforma_no || "").trim();
    if (typed && typed !== existing.proforma_no) await numbering.assertFree("proforma", typed, existing.financial_year, existing.id);
    const row = await proformasRepo.update(existing.id, {
      ...data,
      ...computeTotals(merged),
      proforma_no: typed || (await numbering.proforma()),
      version: Number(existing.version || 1) + 1,
    });
    await writeAudit({ user: req.user, action: "PROFORMA_UPDATED", entityType: "proforma", entityId: existing.id, description: `Updated proforma ${row.proforma_no}`, ip: req.ip });
    return ok(res, row, "Proforma saved");
  } catch (e) {
    return next(e);
  }
});

proformasRouter.delete("/:id", requirePermission("applications.delete"), async (req: AuthedRequest, res) => {
  const existing = await proformasRepo.findById(req.params.id, countryFilter(req.user!));
  if (!existing) return fail(res, 404, "Proforma not found", "NOT_FOUND");
  await proformasRepo.update(existing.id, { deleted_at: new Date().toISOString() });
  await writeAudit({ user: req.user, action: "PROFORMA_DELETED", entityType: "proforma", entityId: existing.id, description: `Deleted proforma ${existing.proforma_no}`, ip: req.ip });
  return ok(res, { ok: true }, "Proforma deleted");
});
