import { dbMode } from "../config/db.js";
import { AuditLog, ApprovalHistory, AppDocument, Counter, CompanySettings, BillingRecord, FxRate } from "../models/AuditLog.js";
import { jsonDb, serializeRow } from "../db/json.js";
import { serialize, serializeMany } from "../lib/serialize.js";
import { COMPANY_DEFAULTS } from "../constants/company.js";
import { todayInIndia } from "../lib/dates.js";

export const auditRepo = {
  async create(doc: Record<string, unknown>) {
    if (dbMode === "mongo") return serialize(await AuditLog.create(doc));
    return serializeRow(jsonDb.insert("audit_logs", doc));
  },
  async list(query: Record<string, unknown> = {}, limit = 100) {
    if (dbMode === "mongo") {
      const rows = await AuditLog.find(query).sort({ created_at: -1 }).limit(limit);
      return serializeMany(rows);
    }
    return jsonDb.find("audit_logs").slice(0, limit).map(serializeRow);
  },
};

export const approvalRepo = {
  async create(doc: Record<string, unknown>) {
    if (dbMode === "mongo") return serialize(await ApprovalHistory.create(doc));
    return serializeRow(jsonDb.insert("approval_histories", { ...doc, performed_at: new Date().toISOString() }));
  },
  async listByApplication(applicationId: string) {
    if (dbMode === "mongo") {
      return serializeMany(await ApprovalHistory.find({ application_id: applicationId }).sort({ performed_at: -1 }));
    }
    return jsonDb.find("approval_histories", { application_id: applicationId }).map(serializeRow);
  },
};

export const documentsRepo = {
  async create(doc: Record<string, unknown>) {
    if (dbMode === "mongo") return serialize(await AppDocument.create(doc));
    return serializeRow(jsonDb.insert("documents", { ...doc, uploaded_at: new Date().toISOString() }));
  },
  async listByApplication(applicationId: string) {
    if (dbMode === "mongo") {
      return serializeMany(await AppDocument.find({ application_id: applicationId }).sort({ uploaded_at: -1 }));
    }
    return jsonDb.find("documents", { application_id: applicationId }).map(serializeRow);
  },
  async findById(id: string) {
    if (dbMode === "mongo") {
      const row = await AppDocument.findById(id);
      return row ? serialize(row) : null;
    }
    return serializeRow(jsonDb.findById("documents", id));
  },
  async update(id: string, patch: Record<string, unknown>) {
    if (dbMode === "mongo") {
      const row = await AppDocument.findByIdAndUpdate(id, patch, { new: true });
      return row ? serialize(row) : null;
    }
    const row = jsonDb.updateById("documents", id, patch);
    return row ? serializeRow(row) : null;
  },
  async remove(id: string) {
    if (dbMode === "mongo") return Boolean(await AppDocument.findByIdAndDelete(id));
    return Boolean(jsonDb.deleteById("documents", id));
  },
  async listAll(limit = 100) {
    if (dbMode === "mongo") return serializeMany(await AppDocument.find().sort({ uploaded_at: -1 }).limit(limit));
    return jsonDb.find("documents").slice(0, limit).map(serializeRow);
  },
};

export const countersRepo = {
  /** The number used last, without using one up. */
  async last(key: string): Promise<number> {
    const row = dbMode === "mongo" ? await Counter.findOne({ key }) : jsonDb.findOne("counters", { key });
    return Number(row?.seq || 0);
  },
  async set(key: string, seq: number) {
    if (dbMode === "mongo") {
      await Counter.findOneAndUpdate({ key }, { seq }, { upsert: true });
      return;
    }
    const row = jsonDb.findOne("counters", { key });
    if (row) jsonDb.updateById("counters", row.id, { seq });
    else jsonDb.insert("counters", { key, seq, id: key });
  },
  async next(key: string) {
    if (dbMode === "mongo") {
      const row = await Counter.findOneAndUpdate({ key }, { $inc: { seq: 1 } }, { new: true, upsert: true });
      return row.seq as number;
    }
    const existing = jsonDb.findOne("counters", { key });
    if (!existing) {
      jsonDb.insert("counters", { key, seq: 1, id: key });
      return 1;
    }
    const seq = Number(existing.seq || 0) + 1;
    jsonDb.updateById("counters", existing.id, { seq });
    return seq;
  },
};

export const settingsRepo = {
  async get() {
    if (dbMode === "mongo") {
      const row = await CompanySettings.findOne({ key: "company" });
      return { ...COMPANY_DEFAULTS, ...((row?.value as Record<string, unknown>) || {}) };
    }
    const row = jsonDb.findOne("settings", { key: "company" });
    return { ...COMPANY_DEFAULTS, ...((row?.value as Record<string, unknown>) || {}) };
  },
  async save(value: Record<string, unknown>) {
    // A partial save must not put the other details back to their defaults.
    const merged = { ...(await this.get()), ...value };
    if (dbMode === "mongo") {
      await CompanySettings.findOneAndUpdate({ key: "company" }, { value: merged }, { upsert: true, new: true });
      return merged;
    }
    const row = jsonDb.findOne("settings", { key: "company" });
    if (row) jsonDb.updateById("settings", row.id, { value: merged });
    else jsonDb.insert("settings", { key: "company", value: merged });
    return merged;
  },
};

export const billingRepo = {
  async create(doc: Record<string, unknown>) {
    if (dbMode === "mongo") return serialize(await BillingRecord.create(doc));
    return serializeRow(jsonDb.insert("billing", doc));
  },
  async list(query: Record<string, unknown> = {}) {
    if (dbMode === "mongo") return serializeMany(await BillingRecord.find(query).sort({ created_at: -1 }));
    return jsonDb.find("billing").map(serializeRow);
  },
  async findById(id: string) {
    if (dbMode === "mongo") {
      const row = await BillingRecord.findById(id);
      return row ? serialize(row) : null;
    }
    return serializeRow(jsonDb.findById("billing", id));
  },
  async findOne(query: Record<string, unknown>) {
    if (dbMode === "mongo") {
      const row = await BillingRecord.findOne(query);
      return row ? serialize(row) : null;
    }
    const row = jsonDb.findOne("billing", query);
    return row ? serializeRow(row) : null;
  },
  async update(id: string, patch: Record<string, unknown>) {
    if (dbMode === "mongo") {
      const row = await BillingRecord.findByIdAndUpdate(id, patch, { new: true });
      return row ? serialize(row) : null;
    }
    const row = jsonDb.updateById("billing", id, patch);
    return row ? serializeRow(row) : null;
  },
};

/** One dollar rate per day. A rate only counts for its own date, so an old one is never used by mistake. */
export const fxRepo = {
  async list(): Promise<any[]> {
    const rows: any[] =
      dbMode === "mongo" ? serializeMany(await FxRate.find().sort({ created_at: -1 }).limit(400)) : jsonDb.find("fx_rates").map(serializeRow);
    return rows
      .map((r) => ({ ...r, rate_date: String(r.rate_date || r.week_start || "").slice(0, 10) }))
      .sort((a, b) => b.rate_date.localeCompare(a.rate_date) || String(b.created_at).localeCompare(String(a.created_at)));
  },
  async save(doc: { rate_date: string } & Record<string, unknown>) {
    const same = (await this.list()).find((r) => r.rate_date === doc.rate_date);
    if (dbMode === "mongo") {
      return serialize(same ? await FxRate.findByIdAndUpdate(same.id, doc, { new: true }) : await FxRate.create(doc));
    }
    return serializeRow(same ? jsonDb.updateById("fx_rates", same.id, doc) : jsonDb.insert("fx_rates", doc));
  },
  async today() {
    const date = todayInIndia();
    return (await this.list()).find((r) => r.rate_date === date) ?? null;
  },
};
