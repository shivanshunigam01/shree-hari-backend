import { notificationsRepo } from "../repos/masters.js";
import { usersRepo } from "../repos/users.js";
import { ALL_RECORDS, hasPermission } from "../constants/permissions.js";
import { isAdminRole } from "../lib/roles.js";

export async function notifyUser(userId: string, title: string, message: string, extra?: { type?: string; entityType?: string; entityId?: string }) {
  return notificationsRepo.create({
    user_id: userId,
    title,
    message,
    type: extra?.type || "info",
    entity_type: extra?.entityType,
    entity_id: extra?.entityId,
  });
}

export async function notifyAdmins(title: string, message: string, extra?: { type?: string; entityType?: string; entityId?: string }) {
  const users = await usersRepo.list();
  // Someone who may approve but sees only their own work could not open the application.
  const targets = users.map((u) => usersRepo.public(u)).filter((u) => u.active !== false && hasPermission(u, "applications.approve") && hasPermission(u, ALL_RECORDS));
  await Promise.all(targets.map((u: any) => notifyUser(u.id, title, message, extra)));
}

/** Only for admins, not for others who may approve applications. */
export async function notifyOnlyAdmins(title: string, message: string, extra?: { type?: string; entityType?: string; entityId?: string }) {
  const users = await usersRepo.list();
  const targets = users.filter((u: any) => u && u.active !== false && isAdminRole(u.role));
  await Promise.all(targets.map((u: any) => notifyUser(u.id, title, message, extra)));
}
