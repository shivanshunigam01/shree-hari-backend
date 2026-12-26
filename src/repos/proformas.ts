import { dbMode } from "../config/db.js";
import { Proforma } from "../models/Proforma.js";
import { jsonDb, serializeRow } from "../db/json.js";
import { serialize, serializeMany } from "../lib/serialize.js";
import { matchesFilter, sameNumber } from "./applications.js";

const TABLE = "proformas";
const live = { deleted_at: { $in: [null, undefined] } };

export const proformasRepo = {
  /** Newest first. The rows leave out the goods, which the list does not show. */
  async list(filter: Record<string, unknown>, search = "", page = 1, limit = 20) {
    const fields = ["proforma_no", "consignee_name", "final_destination_text"];
    const text = search.trim();
    const pattern = new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    if (dbMode === "mongo") {
      const query: any = { $and: [live, filter, ...(text ? [{ $or: fields.map((f) => ({ [f]: pattern })) }] : [])] };
      const [rows, total] = await Promise.all([
        Proforma.find(query).select("-items -containers -reviews").sort({ created_at: -1 }).skip((page - 1) * limit).limit(limit),
        Proforma.countDocuments(query),
      ]);
      return { items: serializeMany(rows), total };
    }
    const rows = jsonDb.find(TABLE).filter((r) => !r.deleted_at && matchesFilter(r, filter) && (!text || fields.some((f) => pattern.test(String(r[f] ?? "")))));
    return { items: rows.slice((page - 1) * limit, page * limit).map(({ items, containers, reviews, ...r }) => serializeRow(r)), total: rows.length };
  },
  async findById(id: string, filter: Record<string, unknown> = {}): Promise<any> {
    if (dbMode === "mongo") {
      const row = await Proforma.findOne({ $and: [{ _id: id }, live, filter] });
      return row ? serialize(row) : null;
    }
    const row = jsonDb.findById(TABLE, id);
    return row && !row.deleted_at && matchesFilter(row, filter) ? serializeRow(row) : null;
  },
  async findByNumber(value: string, opts: { exceptId?: string; year?: string } = {}): Promise<any> {
    const number = sameNumber(value);
    if (dbMode === "mongo") {
      const query: any = { ...live, proforma_no: number };
      if (opts.exceptId) query._id = { $ne: opts.exceptId };
      if (opts.year) query.financial_year = opts.year;
      const row = await Proforma.findOne(query);
      return row ? serialize(row) : null;
    }
    return jsonDb.find(TABLE).find((r) => !r.deleted_at && r.id !== opts.exceptId && (!opts.year || r.financial_year === opts.year) && number.test(String(r.proforma_no ?? ""))) ?? null;
  },
  async create(doc: Record<string, unknown>): Promise<any> {
    if (dbMode === "mongo") return serialize(await Proforma.create(doc));
    return serializeRow(jsonDb.insert(TABLE, doc));
  },
  async update(id: string, patch: Record<string, unknown>): Promise<any> {
    if (dbMode === "mongo") {
      const row = await Proforma.findByIdAndUpdate(id, { $set: patch }, { new: true });
      return row ? serialize(row) : null;
    }
    return serializeRow(jsonDb.updateById(TABLE, id, patch));
  },
  /** Adds one comment, so two people writing at the same time both keep theirs. */
  async addReview(id: string, comment: Record<string, unknown>, patch: Record<string, unknown>): Promise<any> {
    if (dbMode === "mongo") {
      const row = await Proforma.findByIdAndUpdate(id, { $push: { reviews: comment }, $set: patch }, { new: true });
      return row ? serialize(row) : null;
    }
    const row = jsonDb.findById(TABLE, id);
    return row ? serializeRow(jsonDb.updateById(TABLE, id, { ...patch, reviews: [...(row.reviews ?? []), comment] })) : null;
  },
};
