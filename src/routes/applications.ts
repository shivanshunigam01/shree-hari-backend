import { Router } from "express";
import { authJwt, forbidViewerWrite, requireAdmin, requirePermission, type AuthedRequest } from "../middleware/auth.js";
import { applicationsRepo } from "../repos/applications.js";
import { approvalRepo, documentsRepo } from "../repos/ops.js";
import { applicationService, visibleTo } from "../services/applications.js";
import { workflow } from "../services/workflow.js";
import { applicationBodySchema, commentSchema } from "../validators/application.js";
import { fail, ok, zodErrors, HttpError } from "../lib/http.js";
import { upload } from "../middleware/upload.js";
import { storage } from "../services/storage.js";
import { generateExportPdf, type PdfKind } from "../services/pdf/index.js";
import { exportWorkbook, isSheetKind, sheetLayout, sheetPdf } from "../services/docs/index.js";
import { containerVgm, invoiceCalc, round } from "../services/docs/calc.js";
import { settingsRepo } from "../repos/ops.js";
import { todayInIndia } from "../lib/dates.js";
import { numbering } from "../services/numbering.js";
import { destIsNepalBhutan, sealsVerified } from "../lib/export-rules.js";
import { writeAudit } from "../services/audit.js";
import { usersRepo } from "../repos/users.js";
import { upsertIssuedBilling } from "../services/billing.js";

export const applicationsRouter = Router();
applicationsRouter.use(authJwt);

applicationsRouter.get("/", requirePermission("applications.view", "applications.create"), async (req: AuthedRequest, res) => {
  const result = await applicationService.list(req.user!, req.query as Record<string, string | undefined>);
  return ok(res, result);
});

const APP_NO = /^[A-Z0-9][A-Z0-9 ./_-]{1,29}$/;
const cleanAppNo = (v: unknown) => String(v ?? "").trim().replace(/\s+/g, " ").toUpperCase();
async function appNoProblem(app_no: string, id: string) {
  if (!APP_NO.test(app_no)) return "Use 2 to 30 letters, numbers, spaces or - / . _";
  const other = await applicationsRepo.findByNumber("app_no", app_no, { exceptId: id });
  if (!other) return "";
  return `${app_no} is already used by ${other.deleted_at ? "a deleted application" : `the application for ${other.consignee_name || "another buyer"}`}. Choose another number.`;
}

/** Says whether an application number is free, while it is being typed. */
applicationsRouter.get("/:id/app-no", requireAdmin, async (req: AuthedRequest, res) => {
  const app_no = cleanAppNo(req.query.value);
  const problem = await appNoProblem(app_no, req.params.id);
  return ok(res, { app_no, free: !problem, problem });
});

applicationsRouter.post("/:id/app-no", requireAdmin, async (req: AuthedRequest, res, next) => {
  try {
    const app = await applicationsRepo.findById(req.params.id);
    if (!app) return fail(res, 404, "Application not found", "NOT_FOUND");
    const app_no = cleanAppNo(req.body?.app_no);
    if (app_no === app.app_no) return ok(res, app, "Application number saved");
    const problem = await appNoProblem(app_no, app.id);
    if (problem) return fail(res, 409, problem, "CONFLICT");
    const updated = await applicationsRepo.setAppNo(app.id, app_no);
    await writeAudit({ user: req.user, action: "APPLICATION_NUMBER_CHANGED", entityType: "application", entityId: app.id, description: `Application number ${app.app_no} changed to ${app_no}`, ip: req.ip });
    return ok(res, updated, "Application number saved");
  } catch (e: any) {
    // Two admins saving the same number at the same moment: the database lets only one through.
    if (e?.code === 11000) return fail(res, 409, "This number was just taken by another application. Choose another number.", "CONFLICT");
    return next(e);
  }
});

/** Gives an application its next invoice or INR invoice number, before the paper itself is issued. */
applicationsRouter.post("/:id/next-number", requireAdmin, async (req: AuthedRequest, res, next) => {
  try {
    const app = await applicationsRepo.findById(req.params.id);
    if (!app) return fail(res, 404, "Application not found", "NOT_FOUND");
    const patch = req.body?.type === "inr_invoice" ? await inrNumbers(app) : await invoiceNumbers(app);
    if (!Object.keys(patch).length) return ok(res, app, "This application already has its number");
    return ok(res, await applicationsRepo.update(app.id, { ...patch, version: Number(app.version || 1) + 1 }), "Number given");
  } catch (e) {
    return next(e);
  }
});

async function invoiceNumbers(app: any) {
  if (app.invoice_no) return {};
  return { invoice_no: await numbering.invoice(), invoice_date: app.invoice_date || todayInIndia() };
}
async function inrNumbers(app: any): Promise<Record<string, string>> {
  const patch: Record<string, string> = {};
  const same = ((await settingsRepo.get()) as any).inrNumberMode === "same";
  if (!app.inr_invoice_no) patch.inr_invoice_no = (same && app.invoice_no) || (await numbering.inrInvoice());
  if (!app.inr_invoice_date) patch.inr_invoice_date = (same && app.invoice_date) || todayInIndia();
  return patch;
}

applicationsRouter.get("/:id", requirePermission("applications.view", "applications.create"), async (req: AuthedRequest, res) => {
  const app = await applicationsRepo.findById(req.params.id, visibleTo(req.user!));
  if (!app) return fail(res, 404, "Application not found", "NOT_FOUND");
  const history = await approvalRepo.listByApplication(req.params.id);
  const documents = await documentsRepo.listByApplication(req.params.id);
  return ok(res, {
    app,
    containers: app.containers ?? [],
    items: app.items ?? [],
    stages: app.stages ?? [],
    packing_lines: app.packing_lines ?? [],
    history,
    documents,
  });
});

applicationsRouter.post("/", requirePermission("applications.create"), forbidViewerWrite, async (req: AuthedRequest, res) => {
  const parsed = applicationBodySchema.safeParse(req.body ?? {});
  if (!parsed.success) return fail(res, 422, "Validation failed", "VALIDATION_ERROR", zodErrors(parsed.error.issues));
  try {
    const created = await applicationService.create(req.user!, parsed.data, req.ip);
    return ok(res, created, "Application created successfully", 201);
  } catch (e) {
    if (e instanceof HttpError) return fail(res, e.status, e.message, e.code, e.errors);
    throw e;
  }
});

/** Unsaved form data may be incomplete, so drawing only needs an object of a sensible size. */
function draftFrom(body: any) {
  const app = body?.application;
  if (!app || typeof app !== "object" || Array.isArray(app)) return null;
  const lists = ["items", "containers", "packing_lines", "gst_bills", "other_consignees", "other_notify"];
  const good = lists.every((k) => app[k] == null || (Array.isArray(app[k]) && app[k].length <= 300 && app[k].every((row: unknown) => row && typeof row === "object")));
  return good ? app : null;
}

/** The sheet as an editable layout for the screen. */
applicationsRouter.post("/layout", requirePermission("applications.view", "applications.create", "proforma.view", "proforma.create"), async (req: AuthedRequest, res, next) => {
  const app = draftFrom(req.body);
  const kind = String(req.body?.type || "invoice");
  if (!app || !isSheetKind(kind)) return fail(res, 400, "Unknown sheet", "BAD_REQUEST");
  try {
    return ok(res, await sheetLayout(app, kind, Boolean(req.body?.images)));
  } catch (e) {
    return next(e);
  }
});

/** Draws a document from the form as it stands. Nothing is saved and no document number is used up. */
applicationsRouter.post("/preview", requirePermission("documents.generate"), async (req: AuthedRequest, res, next) => {
  const app = draftFrom(req.body);
  const kind = String(req.body?.type || "invoice");
  const excel = kind === "xlsx" || kind === "proforma_xlsx";
  if (!app || (!excel && !isSheetKind(kind))) return fail(res, 400, "Unknown document type", "BAD_REQUEST");
  try {
    const file = isSheetKind(kind) ? await sheetPdf(app, kind) : await exportWorkbook(app, kind === "proforma_xlsx");
    res.type(excel ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" : "application/pdf");
    return res.send(file);
  } catch (e) {
    return next(e);
  }
});

applicationsRouter.patch("/:id", requirePermission("applications.edit"), forbidViewerWrite, async (req: AuthedRequest, res) => {
  const parsed = applicationBodySchema.safeParse(req.body ?? {});
  if (!parsed.success) return fail(res, 422, "Validation failed", "VALIDATION_ERROR", zodErrors(parsed.error.issues));
  try {
    const updated = await applicationService.update(req.params.id, req.user!, parsed.data, visibleTo(req.user!));
    return ok(res, updated, "Application saved");
  } catch (e) {
    if (e instanceof HttpError) return fail(res, e.status, e.message, e.code, e.errors);
    throw e;
  }
});

applicationsRouter.post("/:id/submit", requirePermission("applications.submit"), async (req: AuthedRequest, res) => {
  try {
    const existing = await applicationsRepo.findById(req.params.id, visibleTo(req.user!));
    if (!existing) return fail(res, 404, "Application not found", "NOT_FOUND");
    const updated = await workflow.submit(req.params.id, req.user!, req.ip);
    return ok(res, updated, "Application submitted");
  } catch (e) {
    if (e instanceof HttpError) return fail(res, e.status, e.message, e.code, e.errors);
    throw e;
  }
});

applicationsRouter.post("/:id/resubmit", requirePermission("applications.submit"), async (req: AuthedRequest, res) => {
  try {
    const existing = await applicationsRepo.findById(req.params.id, visibleTo(req.user!));
    if (!existing) return fail(res, 404, "Application not found", "NOT_FOUND");
    const updated = await workflow.resubmit(req.params.id, req.user!, req.ip);
    return ok(res, updated, "Application resubmitted");
  } catch (e) {
    if (e instanceof HttpError) return fail(res, e.status, e.message, e.code, e.errors);
    throw e;
  }
});

applicationsRouter.post("/:id/approve", requirePermission("applications.approve"), async (req: AuthedRequest, res) => {
  const parsed = commentSchema.safeParse(req.body ?? {});
  if (!parsed.success) return fail(res, 400, "Comment is required", "VALIDATION_ERROR", zodErrors(parsed.error.issues));
  try {
    const existing = await applicationsRepo.findById(req.params.id, visibleTo(req.user!));
    if (!existing) return fail(res, 404, "Application not found", "NOT_FOUND");
    const updated = await workflow.approve(req.params.id, req.user!, parsed.data.comment, req.ip);
    return ok(res, updated, "Application approved");
  } catch (e) {
    if (e instanceof HttpError) return fail(res, e.status, e.message, e.code, e.errors);
    throw e;
  }
});

applicationsRouter.post("/:id/reject", requirePermission("applications.reject"), async (req: AuthedRequest, res) => {
  const parsed = commentSchema.safeParse(req.body ?? {});
  if (!parsed.success) return fail(res, 400, "A reason is required", "VALIDATION_ERROR", zodErrors(parsed.error.issues));
  try {
    const existing = await applicationsRepo.findById(req.params.id, visibleTo(req.user!));
    if (!existing) return fail(res, 404, "Application not found", "NOT_FOUND");
    const updated = await workflow.reject(req.params.id, req.user!, parsed.data.comment, req.ip);
    return ok(res, updated, "Application rejected");
  } catch (e) {
    if (e instanceof HttpError) return fail(res, e.status, e.message, e.code, e.errors);
    throw e;
  }
});

applicationsRouter.post("/:id/request-changes", requirePermission("applications.reject"), async (req: AuthedRequest, res) => {
  const parsed = commentSchema.safeParse(req.body ?? {});
  if (!parsed.success) return fail(res, 400, "A reason is required", "VALIDATION_ERROR", zodErrors(parsed.error.issues));
  try {
    const existing = await applicationsRepo.findById(req.params.id, visibleTo(req.user!));
    if (!existing) return fail(res, 404, "Application not found", "NOT_FOUND");
    const updated = await workflow.requestChanges(req.params.id, req.user!, parsed.data.comment, req.ip);
    return ok(res, updated, "Changes requested");
  } catch (e) {
    if (e instanceof HttpError) return fail(res, e.status, e.message, e.code, e.errors);
    throw e;
  }
});

applicationsRouter.post("/:id/assign", requirePermission("applications.assign"), async (req: AuthedRequest, res) => {
  const assignedTo = String(req.body?.assignedTo || req.body?.assigned_to || "");
  if (!assignedTo) return fail(res, 400, "assignedTo is required", "VALIDATION_ERROR");
  const existing = await applicationsRepo.findById(req.params.id, visibleTo(req.user!));
  if (!existing) return fail(res, 404, "Application not found", "NOT_FOUND");
  const staff = await usersRepo.findById(assignedTo);
  if (!staff) return fail(res, 404, "Staff not found", "NOT_FOUND");
  const updated = await applicationsRepo.update(req.params.id, { assigned_to: assignedTo });
  return ok(res, updated, "Application assigned");
});

applicationsRouter.patch("/:id/stages/:stageId", requirePermission("applications.edit"), forbidViewerWrite, async (req: AuthedRequest, res) => {
  if (!(await applicationsRepo.findById(req.params.id, visibleTo(req.user!)))) return fail(res, 404, "Application not found", "NOT_FOUND");
  const updated = await applicationsRepo.updateStage(req.params.id, req.params.stageId, {
    ...req.body,
    completed_by: req.user!.id,
  });
  if (!updated) return fail(res, 404, "Application or stage not found", "NOT_FOUND");
  return ok(res, updated, "Stage updated");
});

applicationsRouter.post("/:id/stages/:stageId/complete", requirePermission("applications.edit"), async (req: AuthedRequest, res) => {
  if (!(await applicationsRepo.findById(req.params.id, visibleTo(req.user!)))) return fail(res, 404, "Application not found", "NOT_FOUND");
  const updated = await applicationsRepo.updateStage(req.params.id, req.params.stageId, {
    status: "completed",
    comment: req.body?.comment,
    completed_by: req.user!.id,
  });
  if (!updated) return fail(res, 404, "Application or stage not found", "NOT_FOUND");
  return ok(res, updated, "Stage completed");
});

applicationsRouter.get("/:id/documents", requirePermission("documents.view", "applications.view", "applications.create"), async (req: AuthedRequest, res) => {
  const app = await applicationsRepo.findById(req.params.id, visibleTo(req.user!));
  if (!app) return fail(res, 404, "Application not found", "NOT_FOUND");
  return ok(res, await documentsRepo.listByApplication(req.params.id));
});

applicationsRouter.post("/:id/documents", requirePermission("documents.upload"), upload.single("file"), async (req: AuthedRequest, res) => {
  const app = await applicationsRepo.findById(req.params.id, visibleTo(req.user!));
  if (!app) return fail(res, 404, "Application not found", "NOT_FOUND");
  if (!req.file) return fail(res, 400, "File is required", "VALIDATION_ERROR");
  const stored = await storage.save(req.file.buffer, {
    folder: "documents",
    originalName: req.file.originalname,
    mimeType: req.file.mimetype,
  });
  const row = await documentsRepo.create({
    application_id: req.params.id,
    document_type: req.body?.documentType || req.body?.document_type || "attachment",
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
  await writeAudit({
    user: req.user,
    action: "DOCUMENT_UPLOADED",
    entityType: "document",
    entityId: (row as any)?.id,
    description: `Uploaded ${stored.fileName} to ${app.app_no}`,
  });
  return ok(res, row, "Document uploaded", 201);
});

applicationsRouter.post("/:id/payment-received", requirePermission("applications.edit"), async (req: AuthedRequest, res) => {
  const existing = await applicationsRepo.findById(req.params.id, visibleTo(req.user!));
  if (!existing) return fail(res, 404, "Application not found", "NOT_FOUND");
  const updated = await applicationsRepo.update(req.params.id, { payment_received: true, current_stage: "payment_received" });
  return ok(res, updated, "Payment marked received");
});

applicationsRouter.post("/:id/documents/generate", requirePermission("documents.generate"), async (req: AuthedRequest, res) => {
  const kind = String(req.body?.type || "invoice") as PdfKind;
  const allowed: PdfKind[] = ["invoice", "proforma", "packing_list", "annexure", "vgm", "inr_invoice"];
  if (!allowed.includes(kind)) return fail(res, 400, "Unknown document type", "BAD_REQUEST");
  let app = await applicationsRepo.findById(req.params.id, visibleTo(req.user!));
  if (!app) return fail(res, 404, "Application not found", "NOT_FOUND");

  const patch: Record<string, unknown> = {};
  if (kind === "proforma") {
    const missingImg = (app.items || []).filter((it: any) => String(it.description || "").trim() && !String(it.image_url || "").trim());
    if (missingImg.length) {
      return fail(res, 422, "Upload a product image on every PI line item", "VALIDATION_ERROR");
    }
  }
  if (kind === "proforma" && !app.proforma_no) {
    // A PI made after the invoice shares its number, as the sheet already shows.
    patch.proforma_no = app.invoice_no || (await numbering.proforma());
    patch.proforma_date = app.proforma_date || app.invoice_date || new Date().toISOString().slice(0, 10);
  }
  // The number may have been typed on the sheet, so the stage moves on whenever the paper is issued, and never back.
  const stage = String(app.current_stage || "created");
  if (kind === "proforma" && ["created", "customer"].includes(stage)) patch.current_stage = "pi";
  if (kind === "invoice" && ["created", "customer", "pi"].includes(stage)) patch.current_stage = "commercial_invoice";
  if (kind === "invoice") Object.assign(patch, await invoiceNumbers(app));
  if (kind === "inr_invoice") {
    if (!app.payment_received) return fail(res, 409, "Mark payment received before generating the INR invoice", "CONFLICT");
    const calc = invoiceCalc(app);
    if (!calc.ex) return fail(res, 422, "Enter the exchange rate before generating the INR invoice", "VALIDATION_ERROR");
    if (calc.included && calc.included >= calc.goods) {
      return fail(res, 422, "Freight and insurance included in the price must be less than the goods value", "VALIDATION_ERROR");
    }
    if (destIsNepalBhutan(app.final_destination_text)) {
      const bills = app.gst_bills || [];
      if (bills.some((b: any) => (b.bill_no || b.company_name) && !b.gst_no)) {
        return fail(res, 422, "GST number is required on purchase bills for Nepal/Bhutan", "VALIDATION_ERROR");
      }
    }
    Object.assign(patch, await inrNumbers(app));
    patch.inr_amount = round(calc.inrGrandTotal);
    patch.current_stage = "inr_invoice";
  }
  if (kind === "packing_list") {
    if (!app.payment_received || !app.inr_invoice_no) {
      return fail(res, 409, "Packing & stuffing unlocks after payment and INR invoice", "CONFLICT");
    }
    if (!sealsVerified(app.containers || [])) {
      return fail(res, 422, "Upload and verify line-seal and e-seal photos for each container", "VALIDATION_ERROR");
    }
    patch.current_stage = "packing_stuffing";
  }
  if (kind === "vgm") {
    const count = app.containers?.length || 1;
    for (let i = 0; i < count; i++) {
      const w = containerVgm(app, i);
      if (w.total) continue;
      const which = count > 1 ? ` for container ${i + 1}` : "";
      return fail(res, 422, w.cargo ? `Enter the container tare weight${which}` : `Enter the cargo gross weight${which}`, "VALIDATION_ERROR");
    }
  }
  if (kind === "vgm" || kind === "annexure") {
    patch.current_stage = "vgm_annexure";
    if (app.vgm_date && !app.examination_date) patch.examination_date = app.vgm_date;
    if (app.examination_date && !app.vgm_date) patch.vgm_date = app.examination_date;
  }
  if (Object.keys(patch).length) {
    app = await applicationsRepo.update(req.params.id, patch);
  }

  if (kind === "vgm") {
    const list = (app.containers || []).length ? app.containers : [{}];
    const rows = [];
    for (let i = 0; i < list.length; i++) {
      const pdf = await generateExportPdf(app, "vgm", { containerIndex: i });
      const stored = await storage.save(pdf, {
        folder: "generated",
        originalName: `${app.invoice_no || app.app_no}-vgm-${i + 1}.pdf`,
        mimeType: "application/pdf",
      });
      const existing = (await documentsRepo.listByApplication(req.params.id)).filter((d: any) => d.document_type === `vgm-${i + 1}` || (d.document_type === "vgm" && list.length === 1));
      const row = await documentsRepo.create({
        application_id: req.params.id,
        document_type: list.length > 1 ? `vgm-${i + 1}` : "vgm",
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
      rows.push(row);
    }
    return ok(res, { items: rows, ...(rows[0] || {}) }, "VGM generated", 201);
  }

  const pdf = await generateExportPdf(app, kind);
  const stored = await storage.save(pdf, {
    folder: "generated",
    originalName: `${app.invoice_no || app.proforma_no || app.app_no}-${kind}.pdf`,
    mimeType: "application/pdf",
  });
  const existing = (await documentsRepo.listByApplication(req.params.id)).filter((d: any) => d.document_type === kind);
  const row = await documentsRepo.create({
    application_id: req.params.id,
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
  await upsertIssuedBilling({
    application: app,
    kind,
    documentId: row.id,
    userId: req.user!.id,
  });
  return ok(res, row, "Document generated", 201);
});

applicationsRouter.delete("/:id", requirePermission("applications.delete"), async (req: AuthedRequest, res) => {
  const existing = await applicationsRepo.findById(req.params.id, visibleTo(req.user!));
  if (!existing) return fail(res, 404, "Application not found", "NOT_FOUND");
  await applicationsRepo.remove(req.params.id);
  return ok(res, { ok: true }, "Application cancelled");
});
