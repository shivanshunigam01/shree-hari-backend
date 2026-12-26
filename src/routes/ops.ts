import { Router } from "express";
import { authJwt, requireAdmin, requirePermission, type AuthedRequest, type AuthUser } from "../middleware/auth.js";
import { applicationsRepo } from "../repos/applications.js";
import { applicationCheck, visibleTo } from "../services/applications.js";
import { auditRepo, documentsRepo, settingsRepo, billingRepo, fxRepo } from "../repos/ops.js";
import { proformasRepo } from "../repos/proformas.js";
import { usersRepo } from "../repos/users.js";
import { ALL_RECORDS } from "../constants/permissions.js";
import { REVIEW, withoutReview } from "../services/reviews.js";
import { numbering } from "../services/numbering.js";
import { fail, ok } from "../lib/http.js";
import { COMPANY_DEFAULTS } from "../constants/company.js";
import { writeAudit } from "../services/audit.js";
import { normalizeStatus } from "../constants/status.js";
import { upload, assertImage } from "../middleware/upload.js";
import { storage } from "../services/storage.js";
import { generateExportPdf, type PdfKind } from "../services/pdf/index.js";
import { upsertIssuedBilling } from "../services/billing.js";
import { readSeal } from "../services/seal-reader.js";
import { isAdminRole } from "../lib/roles.js";
import { todayInIndia } from "../lib/dates.js";
import path from "node:path";
import fs from "node:fs";

function sendStoredFile(res: any, doc: any) {
  const url = String(doc.file_url || "");
  if (url.startsWith("http")) return res.redirect(url);
  const abs = storage.resolveLocal(url);
  if (!abs || !fs.existsSync(abs)) return fail(res, 404, "File missing", "NOT_FOUND");
  return res.download(abs, String(doc.file_name || path.basename(abs)));
}

export const dashboardRouter = Router();
dashboardRouter.use(authJwt);

dashboardRouter.get("/summary", requirePermission("applications.view", "applications.create"), async (req: AuthedRequest, res) => {
  const { items } = await applicationsRepo.list(visibleTo(req.user!), { limit: 5000 });
  const count = (status: string) => items.filter((a: any) => normalizeStatus(a.status) === status).length;
  return ok(res, {
    total: items.length,
    draft: count("DRAFT"),
    submitted: count("SUBMITTED"),
    pending: count("UNDER_REVIEW"),
    changesRequired: count("CHANGES_REQUIRED"),
    approved: count("APPROVED"),
    inProgress: count("IN_PROGRESS"),
    ready: count("READY_FOR_DISPATCH"),
    dispatched: count("DISPATCHED"),
    completed: count("COMPLETED"),
    rejected: count("REJECTED"),
  });
});

dashboardRouter.get("/recent-applications", requirePermission("applications.view", "applications.create"), async (req: AuthedRequest, res) => {
  const { items } = await applicationsRepo.list(visibleTo(req.user!), { limit: 10 });
  return ok(res, items);
});

dashboardRouter.get("/pending-approvals", requirePermission("applications.approve"), async (req: AuthedRequest, res) => {
  const { items } = await applicationsRepo.list({ ...visibleTo(req.user!), status: "UNDER_REVIEW" }, { limit: 50 });
  return ok(res, items);
});

/** The proformas on a user's own dashboard, and for an admin those of everyone. */
dashboardRouter.get("/proformas", requirePermission("proforma.view", "proforma.create"), async (req: AuthedRequest, res) => {
  const user = req.user!;
  const { items } = await proformasRepo.list(visibleTo(user), "", 1, 100000);
  const rows = items.map((r: any) => withoutReview(r, user));
  const count = (...status: string[]) => rows.filter((r: any) => status.includes(r.review_status)).length;
  // An admin has to look at new and corrected ones; the maker has to correct what was sent back.
  const turn = isAdminRole(user.role) ? [REVIEW.waiting, REVIEW.corrected] : [REVIEW.changes];
  return ok(res, {
    total: rows.length,
    waiting: count(REVIEW.waiting, REVIEW.corrected),
    changes: count(REVIEW.changes),
    approved: count(REVIEW.approved),
    attention: rows.filter((r: any) => turn.includes(r.review_status)).slice(0, 20),
    recent: rows.slice(0, 10),
  });
});

/** How much each user has made. */
dashboardRouter.get("/team", requireAdmin, async (_req, res) => {
  const [users, applications, proformas] = await Promise.all([usersRepo.list(), applicationsRepo.list({}, { limit: 100000 }), proformasRepo.list({}, "", 1, 100000)]);
  return ok(
    res,
    users
      .filter((u: any) => u.active !== false)
      .map((u: any) => {
        const own = proformas.items.filter((r: any) => r.created_by === u.id);
        return {
          id: u.id,
          name: u.name,
          role: u.role,
          applications: applications.items.filter((r: any) => r.created_by === u.id).length,
          proformas: own.length,
          waiting: own.filter((r: any) => [REVIEW.waiting, REVIEW.corrected].includes(r.review_status)).length,
          changes: own.filter((r: any) => r.review_status === REVIEW.changes).length,
        };
      }),
  );
});

export const auditRouter = Router();
auditRouter.use(authJwt);
auditRouter.get("/", requirePermission("audit_logs.view"), async (_req, res) => {
  return ok(res, await auditRepo.list({}, 200));
});

export const reportsRouter = Router();
reportsRouter.use(authJwt);
reportsRouter.get("/applications", requirePermission("reports.view"), async (req: AuthedRequest, res) => {
  const { items } = await applicationsRepo.list(visibleTo(req.user!), { limit: 2000 });
  return ok(res, items);
});
reportsRouter.get("/shipments", requirePermission("reports.view"), async (req: AuthedRequest, res) => {
  const { items } = await applicationsRepo.list(visibleTo(req.user!), { limit: 2000 });
  return ok(res, items.filter((a: any) => ["DISPATCHED", "COMPLETED", "READY_FOR_DISPATCH"].includes(normalizeStatus(a.status))));
});
reportsRouter.get("/countries", requirePermission("reports.view"), async (req: AuthedRequest, res) => {
  const { items } = await applicationsRepo.list(visibleTo(req.user!), { limit: 2000 });
  const map: Record<string, number> = {};
  for (const a of items) {
    const c = (a as any)?.final_destination_text || (a as any)?.country_id || "Unknown";
    map[c] = (map[c] || 0) + 1;
  }
  return ok(res, Object.entries(map).map(([country, count]) => ({ country, count })));
});

const SEQUENCE_NAME = { invoice: "Invoice", inr_invoice: "INR invoice", proforma: "Proforma" };

export const settingsRouter = Router();
settingsRouter.use(authJwt);
settingsRouter.get("/", async (_req, res) => ok(res, await settingsRepo.get()));
settingsRouter.get("/sequences", async (_req, res) => ok(res, await numbering.sequences()));
settingsRouter.put("/sequences", requirePermission("settings.manage"), async (req: AuthedRequest, res) => {
  const kind = String(req.body?.kind || "") as keyof typeof SEQUENCE_NAME;
  const next = Number(req.body?.next);
  if (!(kind in SEQUENCE_NAME)) return fail(res, 400, "Unknown number sequence", "BAD_REQUEST");
  if (!Number.isInteger(next) || next < 1 || next > 9_999_999) return fail(res, 422, "The next number must be a whole number from 1", "VALIDATION_ERROR");
  await numbering.setNext(kind, next);
  await writeAudit({ user: req.user, action: "SETTINGS_UPDATED", entityType: "settings", entityId: "sequences", description: `${SEQUENCE_NAME[kind]} numbers continue from ${next}`, ip: req.ip });
  return ok(res, await numbering.sequences(), "Next number saved");
});
settingsRouter.patch("/", requirePermission("settings.manage"), async (req, res) => {
  const before: Record<string, unknown> = await settingsRepo.get();
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(req.body ?? {})) {
    if (!(key in COMPANY_DEFAULTS)) continue;
    if (Array.isArray((COMPANY_DEFAULTS as any)[key])) {
      if (Array.isArray(value)) patch[key] = value.map((v) => String(v).trim()).filter(Boolean);
    } else if (typeof value === "string") {
      if (value.length > 600) return fail(res, 422, "One of the details is too long", "VALIDATION_ERROR");
      patch[key] = value.trim();
    }
  }
  for (const key of ["invoicePattern", "inrPattern", "proformaPattern"]) {
    const pattern = patch[key];
    if (typeof pattern === "string" && (pattern.split("{no}").length !== 2 || pattern.length > 40)) {
      return fail(res, 422, "A number format needs {no} once, where the running number goes", "VALIDATION_ERROR");
    }
  }
  if (patch.inrNumberMode && !["own", "same"].includes(String(patch.inrNumberMode))) return fail(res, 422, "Unknown choice for INR invoice numbers", "VALIDATION_ERROR");
  if (patch.companyName === "") return fail(res, 422, "Company name is required", "VALIDATION_ERROR");
  const saved = await settingsRepo.save(patch);
  const changed = Object.keys(patch).filter((k) => String(before[k] ?? "") !== String(patch[k]));
  if (changed.length) {
    await writeAudit({
      user: (req as AuthedRequest).user,
      action: "SETTINGS_UPDATED",
      entityType: "settings",
      entityId: "company",
      description: `Company settings changed: ${changed.map((k) => `${k} "${before[k] ?? ""}" to "${patch[k]}"`).join("; ")}`.slice(0, 1500),
      ip: req.ip,
    });
  }
  return ok(res, saved, "Settings saved");
});

export const documentsPublicRouter = Router();
documentsPublicRouter.use(authJwt);
documentsPublicRouter.get("/", requirePermission("documents.view"), async (req: AuthedRequest, res) => {
  const mine = await applicationCheck(req.user!);
  const rows: any[] = await documentsRepo.listAll(2000);
  return ok(res, rows.filter((d) => !d.application_id || mine(d.application_id)).slice(0, 200));
});
documentsPublicRouter.get("/:id/download", requirePermission("documents.view", "documents.generate"), async (req: AuthedRequest, res) => {
  const doc: any = await documentsRepo.findById(req.params.id);
  if (!doc || (doc.application_id && !(await applicationsRepo.findById(String(doc.application_id), visibleTo(req.user!))))) return fail(res, 404, "Document not found", "NOT_FOUND");
  return sendStoredFile(res, doc);
});
documentsPublicRouter.post("/", requirePermission("documents.upload"), upload.single("file"), async (req: AuthedRequest, res) => {
  if (!req.file) return fail(res, 400, "File is required", "VALIDATION_ERROR");
  const applicationId = String(req.body?.application_id || "").trim() || undefined;
  if (applicationId && !(await applicationsRepo.findById(applicationId, visibleTo(req.user!)))) return fail(res, 404, "Application not found", "NOT_FOUND");
  const stored = await storage.save(req.file.buffer, {
    folder: applicationId ? `documents/${applicationId}` : "documents",
    originalName: req.file.originalname,
    mimeType: req.file.mimetype,
  });
  const row = await documentsRepo.create({
    application_id: applicationId,
    document_type: String(req.body?.document_type || req.body?.documentType || "attachment"),
    file_name: stored.fileName,
    file_url: stored.url,
    mime_type: stored.mimeType,
    file_size: stored.fileSize,
    uploaded_by: req.user!.id,
    uploaded_by_name: req.user!.name,
    version: 1,
    status: "uploaded",
    storage: stored.storage,
    public_id: stored.publicId,
  });
  return ok(res, row, "Document uploaded", 201);
});
documentsPublicRouter.delete("/:id", requirePermission("documents.delete"), async (req: AuthedRequest, res) => {
  const doc = await documentsRepo.findById(req.params.id);
  if (!doc) return fail(res, 404, "Document not found", "NOT_FOUND");
  await storage.remove({
    url: doc.file_url as string | undefined,
    publicId: (doc.public_id || doc.publicId) as string | undefined,
    storage: doc.storage as string | undefined,
  });
  await documentsRepo.remove(req.params.id);
  return ok(res, { ok: true }, "Document removed");
});

export const uploadsRouter = Router();
uploadsRouter.use(authJwt);
uploadsRouter.post("/", requirePermission("documents.upload", "applications.edit", "proforma.create", "proforma.edit", "masters.edit", "products.edit"), upload.single("file"), async (req, res) => {
  if (!req.file) return fail(res, 400, "File is required", "VALIDATION_ERROR");
  const folder = String(req.body?.folder || "uploads").replace(/[^a-z0-9/_-]/gi, "") || "uploads";
  const stored = await storage.save(req.file.buffer, {
    folder,
    originalName: req.file.originalname,
    mimeType: req.file.mimetype,
  });
  return ok(res, stored, "Uploaded", 201);
});
uploadsRouter.post("/image", requirePermission("documents.upload", "applications.edit", "proforma.create", "proforma.edit", "masters.edit", "products.edit"), upload.single("file"), async (req, res) => {
  if (!req.file) return fail(res, 400, "File is required", "VALIDATION_ERROR");
  assertImage(req.file);
  const stored = await storage.save(req.file.buffer, {
    folder: String(req.body?.folder || "images").replace(/[^a-z0-9/_-]/gi, "") || "images",
    originalName: req.file.originalname,
    mimeType: req.file.mimetype,
  });
  return ok(res, stored, "Uploaded", 201);
});

/**
 * Stores a seal photo and reads the number printed on the seal. The photo is kept even when nothing can be read.
 * `file` is the whole photo, which is what gets stored. `crop`, when sent, is the part of it to read.
 */
uploadsRouter.post("/seal", requirePermission("documents.upload", "applications.edit"), upload.fields([{ name: "file", maxCount: 1 }, { name: "crop", maxCount: 1 }]), async (req, res) => {
  const sent = (req.files ?? {}) as Record<string, Express.Multer.File[]>;
  const photo = sent.file?.[0];
  const crop = sent.crop?.[0];
  if (!photo) return fail(res, 400, "File is required", "VALIDATION_ERROR");
  assertImage(photo);
  if (crop) assertImage(crop);
  const [stored, reading] = await Promise.all([
    storage.save(photo.buffer, { folder: "seals", originalName: photo.originalname, mimeType: photo.mimetype }),
    readSeal((crop ?? photo).buffer),
  ]);
  return ok(res, { url: stored.url, ...reading }, "Uploaded", 201);
});

export const billingRouter = Router();
billingRouter.use(authJwt);
billingRouter.get("/", requirePermission("billing.view"), async (req: AuthedRequest, res) => {
  const mine = await applicationCheck(req.user!);
  const rows: any[] = await billingRepo.list();
  return ok(res, rows.filter((b) => mine(b.application_id) || b.created_by === req.user!.id));
});

async function billFor(user: AuthUser, id: string): Promise<any> {
  const bill: any = await billingRepo.findById(id);
  if (!bill) return null;
  if (user.permissions.includes(ALL_RECORDS) || (!bill.application_id && bill.created_by === user.id)) return bill;
  return bill.application_id && (await applicationsRepo.findById(String(bill.application_id), visibleTo(user))) ? bill : null;
}
billingRouter.get("/:id/download", requirePermission("billing.view", "documents.view"), async (req: AuthedRequest, res) => {
  const bill = await billFor(req.user!, req.params.id);
  if (!bill) return fail(res, 404, "Billing record not found", "NOT_FOUND");

  let doc = bill.document_id ? await documentsRepo.findById(String(bill.document_id)) : null;
  if (!doc && bill.application_id) {
    const docs = await documentsRepo.listByApplication(String(bill.application_id));
    const kind = String(bill.document_type || "proforma");
    doc = docs.find((d: any) => d.document_type === kind) || null;
  }

  if (!doc && bill.application_id) {
    const app = await applicationsRepo.findById(String(bill.application_id), visibleTo(req.user!));
    if (!app) return fail(res, 404, "Linked application not found", "NOT_FOUND");
    const kind = (String(bill.document_type || "proforma") as PdfKind);
    const allowed: PdfKind[] = ["invoice", "proforma", "packing_list", "annexure", "vgm", "inr_invoice"];
    if (!allowed.includes(kind)) return fail(res, 400, "This billing record has no downloadable PDF", "BAD_REQUEST");
    if (kind === "proforma") {
      const missingImg = (app.items || []).filter((it: any) => String(it.description || "").trim() && !String(it.image_url || "").trim());
      if (missingImg.length) {
        return fail(res, 422, "Upload a product image on every PI line item", "VALIDATION_ERROR");
      }
    }
    const pdf = await generateExportPdf(app, kind);
    const stored = await storage.save(pdf, {
      folder: "generated",
      originalName: `${app.invoice_no || app.proforma_no || app.app_no}-${kind}.pdf`,
      mimeType: "application/pdf",
    });
    const existing = (await documentsRepo.listByApplication(String(bill.application_id))).filter((d: any) => d.document_type === kind);
    doc = await documentsRepo.create({
      application_id: String(bill.application_id),
      document_type: kind,
      file_name: stored.fileName,
      file_url: stored.url,
      mime_type: "application/pdf",
      file_size: stored.fileSize,
      uploaded_by: req.user!.id,
      uploaded_by_name: req.user!.name,
      version: existing.length + 1,
      status: "generated",
      storage: stored.storage,
      public_id: stored.publicId,
    });
    await billingRepo.update(bill.id, { document_id: doc.id, status: "ISSUED" });
    await upsertIssuedBilling({ application: app, kind, documentId: doc.id, userId: req.user!.id });
  }

  if (!doc) return fail(res, 404, "No PDF for this bill yet. Generate it from the application screen.", "NOT_FOUND");
  return sendStoredFile(res, doc);
});
billingRouter.post("/", requirePermission("billing.create"), async (req: AuthedRequest, res) => {
  const billing_no = await numbering.billing();
  const row = await billingRepo.create({
    ...req.body,
    billing_no,
    status: req.body?.status || "DRAFT",
    created_by: req.user!.id,
  });
  return ok(res, row, "Billing record created", 201);
});
billingRouter.patch("/:id", requirePermission("billing.edit"), async (req: AuthedRequest, res) => {
  if (!(await billFor(req.user!, req.params.id))) return fail(res, 404, "Not found", "NOT_FOUND");
  const row = await billingRepo.update(req.params.id, req.body ?? {});
  if (!row) return fail(res, 404, "Not found", "NOT_FOUND");
  return ok(res, row);
});

export const fxRouter = Router();
fxRouter.use(authJwt);
fxRouter.get("/", requirePermission("fx.manage", "applications.view", "applications.create", "proforma.view", "proforma.create"), async (_req, res) => {
  const items = await fxRepo.list();
  const date = todayInIndia();
  return ok(res, { items: items.slice(0, 120), date, today: items.find((r) => r.rate_date === date) ?? null });
});
fxRouter.post("/", requirePermission("fx.manage"), async (req: AuthedRequest, res) => {
  const usd_inr = Number(req.body?.usd_inr);
  const rate_date = String(req.body?.rate_date || todayInIndia());
  if (!(usd_inr > 0) || usd_inr > 1000) return fail(res, 400, "Enter the dollar rate in rupees", "VALIDATION_ERROR");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(rate_date) || rate_date > todayInIndia()) return fail(res, 400, "The date cannot be later than today", "VALIDATION_ERROR");
  const row = await fxRepo.save({
    rate_date,
    usd_inr,
    pairs: req.body?.pairs || { USD_INR: usd_inr },
    note: req.body?.note || "",
    created_by: req.user!.id,
    created_by_name: req.user!.name,
    active: true,
  });
  return ok(res, row, "Exchange rate saved", 201);
});
