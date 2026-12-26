import { isAdminRole } from "../lib/roles.js";
import type { AuthUser } from "../middleware/auth.js";

/** Where a proforma stands in the admin's check. An admin's own proforma has none of these. */
export const REVIEW = { waiting: "WAITING", changes: "CHANGES", corrected: "CORRECTED", approved: "APPROVED" };

/** The review of a proforma is between its maker and the admins. */
export function seesReview(row: any, user: AuthUser) {
  return isAdminRole(user.role) || row.created_by === user.id;
}

/** A proforma as it may be sent to a user. The comments have their own address. */
export function withoutReview(row: any, user: AuthUser) {
  const { reviews, review_status, ...rest } = row;
  return seesReview(row, user) ? { ...rest, review_status: review_status || "" } : rest;
}
