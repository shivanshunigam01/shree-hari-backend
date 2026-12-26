import mongoose, { Schema } from "mongoose";

/** Holds the same fields as an application, so only the ones that are searched are listed. */
const schema = new Schema(
  {
    proforma_no: { type: String, index: true },
    proforma_date: String,
    financial_year: String,
    invoice_currency: String,
    consignee_name: String,
    final_destination_text: String,
    country_id: String,
    total_amount: Number,
    version: Number,
    review_status: String,
    reviews: [Schema.Types.Mixed],
    created_by: String,
    created_by_name: String,
    deleted_at: Date,
  },
  { strict: false, timestamps: { createdAt: "created_at", updatedAt: "updated_at" } },
);

export const Proforma = mongoose.models.Proforma || mongoose.model("Proforma", schema);
