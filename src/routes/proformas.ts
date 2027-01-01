import { Router } from "express";
import { authJwt, forbidViewerWrite, requirePermission, type AuthedRequest } from "../middleware/auth.js";
import { visibleTo } from "../services/applications.js";
import { linkProducts } from "../services/proforma-products.js";
import { numbering } from "../services/numbering.js";
import { writeAudit } from "../services/audit.js";
import { proformasRepo } from "../repos/proformas.js";
import { applicationBodySchema } from "../validators/application.js";
import { computeTotals, destIsNepalBhutan, resolveDocumentYear } from "../lib/export-rules.js";
import { todayInIndia } from "../lib/dates.js";
import { isAdminRole } from "../lib/roles.js";
import { notifyOnlyAdmins, notifyUser } from "../services/notifications.js";
import { REVIEW, seesReview, withoutReview } from "../services/reviews.js";
import { randomUUID } from "node:crypto";
import { fail, ok, zodErrors, HttpError } from "../lib/http.js";

/** Proforma invoices, kept apart from applications. */
export const proformasRouter = Router();
proformasRouter.use(authJwt);

/** Details the server sets itself. */
const OWN = ["id", "_id", "created_at", "updated_at", "createdAt", "updatedAt", "created_by", "created_by_name", "deleted_at", "version", "financial_year", "app_no", "status", "current_stage", "review_status", "reviews", "assigned_to"];

function read(body: unknown) {
  const parsed = applicationBodySchema.safeParse(body ?? {});
  if (!parsed.success) throw new HttpError(422, "Some details are not filled in correctly", "VALIDATION_ERROR", zodErrors(parsed.error.issues));
  const data: Record<string, any> = { ...parsed.data };
  for (const key of OWN) delete data[key];
  return data;
}

const tellAdmins = (row: any, title: string, message: string) => notifyOnlyAdmins(title, message, { type: "info", entityType: "proforma", entityId: row.id });

function check(doc: any) {
  if (!String(doc.consignee_name || "").trim()) throw new HttpError(422, "Enter the consignee before saving", "VALIDATION_ERROR");
  if (String(doc.invoice_currency).toUpperCase() === "INR" && !destIsNepalBhutan(doc.final_destination_text)) {
    throw new HttpError(422, "An INR proforma can only be made for Nepal or Bhutan. Choose one of them as the final destination.", "VALIDATION_ERROR");
  }
}

proformasRouter.get("/", requirePermission("proforma.view", "proforma.create"), async (req: AuthedRequest, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
  const filter: Record<string, unknown> = visibleTo(req.user!);
  const { items, total } = await proformasRepo.list(filter, String(req.query.search || ""), page, limit);
  return ok(res, { items: items.map((r: any) => withoutReview(r, req.user!)), total, page, limit });
});

proformasRouter.get("/:id", requirePermission("proforma.view", "proforma.create"), async (req: AuthedRequest, res) => {
  const row = await proformasRepo.findById(req.params.id, visibleTo(req.user!));
  return row ? ok(res, withoutReview(row, req.user!)) : fail(res, 404, "Proforma not found", "NOT_FOUND");
});

proformasRouter.post("/", requirePermission("proforma.create"), forbidViewerWrite, async (req: AuthedRequest, res, next) => {
  try {
    const data = read(req.body);
    check(data);
    const financial_year = await resolveDocumentYear();
    const typed = String(data.proforma_no || "").trim();
    if (typed) await numbering.assertFree("proforma", typed, financial_year);
    if (data.items?.length) data.items = await linkProducts(data, [], req.user!);
    const row = await proformasRepo.create({
      ...data,
      ...computeTotals(data),
      proforma_no: typed || (await numbering.proforma()),
      proforma_date: data.proforma_date || todayInIndia(),
      financial_year,
      version: 1,
      created_by: req.user!.id,
      created_by_name: req.user!.name,
      ...(isAdminRole(req.user!.role) ? {} : { review_status: REVIEW.waiting }),
    });
    if (!isAdminRole(req.user!.role)) await tellAdmins(row, "New proforma to check", `${req.user!.name} made proforma ${row.proforma_no}.`);
    await writeAudit({ user: req.user, action: "PROFORMA_CREATED", entityType: "proforma", entityId: row.id, description: `Created proforma ${row.proforma_no}`, ip: req.ip });
    return ok(res, withoutReview(row, req.user!), "Proforma saved", 201);
  } catch (e) {
    return next(e);
  }
});

proformasRouter.patch("/:id", requirePermission("proforma.edit"), forbidViewerWrite, async (req: AuthedRequest, res, next) => {
  try {
    const existing = await proformasRepo.findById(req.params.id, visibleTo(req.user!));
    if (!existing) return fail(res, 404, "Proforma not found", "NOT_FOUND");
    if (req.body?.version != null && Number(req.body.version) !== Number(existing.version)) {
      return fail(res, 409, "This proforma was updated by someone else. Reload and try again.", "CONFLICT");
    }
    const data = read(req.body);
    const merged = { ...existing, ...data };
    check(merged);
    const typed = String(merged.proforma_no || "").trim();
    if (typed && typed !== existing.proforma_no) await numbering.assertFree("proforma", typed, existing.financial_year, existing.id);
    if (data.items?.length) data.items = await linkProducts(merged, existing.items ?? [], req.user!);
    // What an admin approved is no longer what is saved, so it has to be looked at again.
    const again = existing.review_status === REVIEW.approved && !isAdminRole(req.user!.role);
    const row = await proformasRepo.update(existing.id, {
      ...data,
      ...(again ? { review_status: REVIEW.waiting } : {}),
      ...computeTotals(merged),
      proforma_no: typed || (await numbering.proforma()),
      version: Number(existing.version || 1) + 1,
    });
    await writeAudit({ user: req.user, action: "PROFORMA_UPDATED", entityType: "proforma", entityId: existing.id, description: `Updated proforma ${row.proforma_no}`, ip: req.ip });
    if (again) await tellAdmins(row, "Approved proforma changed", `${req.user!.name} changed proforma ${row.proforma_no} after it was approved.`);
    return ok(res, withoutReview(row, req.user!), "Proforma saved");
  } catch (e) {
    return next(e);
  }
});

proformasRouter.delete("/:id", requirePermission("proforma.delete"), async (req: AuthedRequest, res) => {
  const existing = await proformasRepo.findById(req.params.id, visibleTo(req.user!));
  if (!existing) return fail(res, 404, "Proforma not found", "NOT_FOUND");
  await proformasRepo.update(existing.id, { deleted_at: new Date().toISOString() });
  await writeAudit({ user: req.user, action: "PROFORMA_DELETED", entityType: "proforma", entityId: existing.id, description: `Deleted proforma ${existing.proforma_no}`, ip: req.ip });
  return ok(res, { ok: true }, "Proforma deleted");
});

/** The comments of the admin and the answers of the maker. Nobody else can open them. */
proformasRouter.get("/:id/reviews", requirePermission("proforma.view", "proforma.create"), async (req: AuthedRequest, res) => {
  const row = await proformasRepo.findById(req.params.id, visibleTo(req.user!));
  if (!row || !seesReview(row, req.user!)) return fail(res, 404, "Not found", "NOT_FOUND");
  return ok(res, { status: row.review_status || "", comments: row.reviews ?? [] });
});

/** `action`: an admin sends "changes", "approve" or "comment"; the maker sends "corrected" or "comment". */
proformasRouter.post("/:id/reviews", requirePermission("proforma.view", "proforma.create"), async (req: AuthedRequest, res, next) => {
  try {
    const user = req.user!;
    const admin = isAdminRole(user.role);
    const row = await proformasRepo.findById(req.params.id, visibleTo(user));
    if (!row || !seesReview(row, user)) return fail(res, 404, "Proforma not found", "NOT_FOUND");
    const action = String(req.body?.action || "comment");
    const text = String(req.body?.comment || "").trim().slice(0, 4000);
    if (!(admin ? ["changes", "approve", "comment"] : ["corrected", "comment"]).includes(action)) return fail(res, 403, "Only an admin can do this", "FORBIDDEN");
    if (!text && (action === "changes" || action === "comment")) return fail(res, 422, "Write the comment first", "VALIDATION_ERROR");
    if (action === "corrected" && row.review_status !== REVIEW.changes) return fail(res, 409, "No changes were asked for on this proforma", "CONFLICT");

    const status = { changes: REVIEW.changes, approve: REVIEW.approved, corrected: REVIEW.corrected }[action];
    const comment = { id: randomUUID(), action, comment: text, by: user.id, by_name: user.name, admin, at: new Date().toISOString() };
    const saved = await proformasRepo.addReview(row.id, comment, status ? { review_status: status } : {});

    const no = row.proforma_no;
    const words = {
      changes: ["Changes needed in a proforma", `${no}: ${text}`],
      approve: ["Proforma approved", `${no} is approved.${text ? ` ${text}` : ""}`],
      corrected: ["Proforma corrected", `${user.name} corrected ${no}.${text ? ` ${text}` : ""}`],
      comment: ["Comment on a proforma", `${user.name} on ${no}: ${text}`],
    }[action] as [string, string];
    if (!admin) await tellAdmins(row, ...words);
    else if (row.created_by && row.created_by !== user.id) await notifyUser(row.created_by, ...words, { type: "info", entityType: "proforma", entityId: row.id });
    // The log is open to more people than the comments, so it does not repeat them.
    await writeAudit({ user, action: "PROFORMA_REVIEWED", entityType: "proforma", entityId: row.id, description: `Reviewed proforma ${no}`, ip: req.ip });
    return ok(res, { status: saved.review_status || "", comments: saved.reviews ?? [] }, "Saved", 201);
  } catch (e) {
    return next(e);
  }
});
