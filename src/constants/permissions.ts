export const PERMISSIONS = [
  "applications.view",
  "applications.create",
  "applications.edit",
  "applications.delete",
  "applications.submit",
  "applications.approve",
  "applications.reject",
  "applications.reopen",
  "applications.assign",
  "users.view",
  "users.create",
  "users.edit",
  "users.deactivate",
  "masters.view",
  "masters.create",
  "masters.edit",
  "masters.delete",
  "documents.view",
  "documents.upload",
  "documents.generate",
  "documents.delete",
  "billing.view",
  "billing.create",
  "billing.edit",
  "billing.approve",
  "reports.view",
  "dashboard.view",
  "audit_logs.view",
  "settings.manage",
  "fx.manage",
  "notifications.view",
] as const;

export type Permission = (typeof PERMISSIONS)[number] | typeof ALL_RECORDS;

/** Sees the work of every user. Others see only what they made or were given. */
export const ALL_RECORDS = "records.all";

const ALL: Permission[] = [...PERMISSIONS];

const VIEW_ONLY: Permission[] = [
  "applications.view",
  "masters.view",
  "documents.view",
  "notifications.view",
];

export const ROLE_PERMISSIONS: Record<string, Permission[]> = {
  super_admin: ALL,
  admin: ALL,
  ceo: [
    ALL_RECORDS,
    "applications.view",
    "applications.approve",
    "applications.reject",
    "applications.assign",
    "users.view",
    "masters.view",
    "documents.view",
    "documents.generate",
    "billing.view",
    "reports.view",
    "dashboard.view",
    "audit_logs.view",
    "notifications.view",
  ],
  manager: [
    ALL_RECORDS,
    "applications.view",
    "applications.edit",
    "applications.submit",
    "applications.approve",
    "applications.reject",
    "applications.assign",
    "masters.view",
    "documents.view",
    "documents.generate",
    "reports.view",
    "dashboard.view",
    "notifications.view",
  ],
  documentation: [
    "applications.view",
    "applications.create",
    "applications.edit",
    "applications.submit",
    "masters.view",
    "masters.create",
    "masters.edit",
    "documents.view",
    "documents.upload",
    "documents.generate",
    "billing.view",
    "billing.create",
    "billing.edit",
    "fx.manage",
    "notifications.view",
  ],
  sales: [
    "applications.view",
    "applications.create",
    "applications.edit",
    "applications.submit",
    "masters.view",
    "masters.create",
    "documents.view",
    "documents.generate",
    "billing.view",
    "billing.create",
    "billing.edit",
    "fx.manage",
    "notifications.view",
  ],
  accounts: [
    "applications.view",
    "applications.create",
    "applications.edit",
    "applications.submit",
    "masters.view",
    "documents.view",
    "documents.generate",
    "billing.view",
    "billing.create",
    "billing.edit",
    "reports.view",
    "fx.manage",
    "notifications.view",
  ],
  warehouse: [
    "applications.view",
    "applications.edit",
    "masters.view",
    "documents.view",
    "documents.upload",
    "notifications.view",
  ],
  production: ["applications.view", "masters.view", "documents.view", "notifications.view"],
  purchase: ["applications.view", "masters.view", "masters.create", "documents.view", "notifications.view"],
  quality: ["applications.view", "masters.view", "documents.view", "notifications.view"],
  viewer: VIEW_ONLY,
};

/** The lists under Masters, and the load numbers. Each one can be given to a user on its own. */
export const MASTER_LISTS = {
  customers: "Customers",
  suppliers: "Suppliers",
  products: "Products",
  hsn_codes: "HSN Codes",
  countries: "Countries",
  ports: "Ports",
  shipping_lines: "Shipping Lines",
  banks: "Banks",
  way_bills: "E-way Bills",
  sample_notes: "Sample Notes",
  loads: "Load Numbers",
} as const;

export interface Module {
  key: string;
  section: string;
  label: string;
  hint?: string;
  permissions: string[];
}

const master = (table: keyof typeof MASTER_LISTS, section = "Masters", hint?: string): Module => ({
  key: table,
  section,
  label: MASTER_LISTS[table],
  hint,
  permissions: [`${table}.view`, `${table}.create`, `${table}.edit`],
});

/** What an admin can tick for a user. */
export const MODULES: Module[] = [
  { key: "applications", section: "Applications", label: "All Applications", hint: "See the list and open them", permissions: ["applications.view", "documents.generate"] },
  { key: "applications_new", section: "Applications", label: "New Application", hint: "Make, change and submit them", permissions: ["applications.create", "applications.edit", "applications.submit", "documents.generate", "documents.upload"] },
  master("loads", "Applications"),
  { key: "proforma", section: "Proforma", label: "All Proformas", hint: "See the list and open them", permissions: ["proforma.view", "documents.generate"] },
  { key: "proforma_new", section: "Proforma", label: "New Proforma", hint: "Make and change them", permissions: ["proforma.create", "proforma.edit", "documents.generate"] },
  { key: "documents", section: "Documents", label: "Document Library and Templates", permissions: ["documents.view"] },
  { key: "billing", section: "Documents", label: "Billing", permissions: ["billing.view", "billing.create", "billing.edit"] },
  ...(Object.keys(MASTER_LISTS) as (keyof typeof MASTER_LISTS)[]).filter((t) => t !== "loads").map((t) => master(t)),
  { key: "reports", section: "Operations", label: "Reports", permissions: ["reports.view"] },
  { key: "fx", section: "Operations", label: "Daily dollar rate", permissions: ["fx.manage"] },
  { key: "audit", section: "System", label: "Audit Logs", hint: "Shows what everyone did", permissions: ["audit_logs.view"] },
  { key: "settings", section: "System", label: "Settings", hint: "Can change the company details", permissions: ["settings.manage"] },
  { key: "everyone", section: "Whose work", label: "See everyone's work", hint: "Without this they see only what they made or were given", permissions: [ALL_RECORDS] },
];

export const MODULE_KEYS = MODULES.map((m) => m.key);
const TICKED = new Set(MODULES.flatMap((m) => m.permissions));

export function permissionsForRole(role: string): Permission[] {
  return ROLE_PERMISSIONS[role] ?? VIEW_ONLY;
}

/** Roles speak of masters and applications as a whole; this adds the separate lists and the proformas they cover. */
function expand(list: readonly string[]): string[] {
  const out = new Set(list);
  for (const p of list) {
    const [area, action] = p.split(".");
    if (area === "masters") for (const table of Object.keys(MASTER_LISTS)) out.add(`${table}.${action}`);
    if (area === "applications" && ["view", "create", "edit", "delete"].includes(action)) out.add(`proforma.${action}`);
  }
  return [...out];
}

/**
 * What a user may do. `modules` are the admin's ticks: they replace what the role gives for every ticked thing,
 * while the rest of the role (such as approving) stays. Without ticks the role decides.
 */
export function resolvePermissions(user: { role: string; modules?: string[] | null; permissions?: string[] | null }): string[] {
  const { role, modules, permissions } = user;
  if (role === "super_admin" || role === "admin") return [...expand(ALL), ALL_RECORDS];
  const known = (permissions ?? []).filter((p) => (PERMISSIONS as readonly string[]).includes(p));
  const base = expand(known.length ? known : permissionsForRole(role));
  if (!Array.isArray(modules)) return base;
  const kept = base.filter((p) => !TICKED.has(p) && !p.startsWith("masters."));
  const ticked = MODULES.filter((m) => modules.includes(m.key)).flatMap((m) => m.permissions);
  const all = [...new Set([...kept, ...ticked, "notifications.view"])];
  return role === "viewer" ? all.filter((p) => p.endsWith(".view") || p === ALL_RECORDS) : all;
}

/** The ticks that match what a role gives by itself, shown when no ticks were saved yet. */
export function modulesOf(user: Parameters<typeof resolvePermissions>[0]): string[] {
  if (Array.isArray(user.modules)) return user.modules;
  const have = new Set(resolvePermissions(user));
  return MODULES.filter((m) => have.has(m.permissions[0])).map((m) => m.key);
}

/** For a signed-in user, whose permissions are already worked out. */
export function hasPermission(user: { permissions: string[] }, ...needed: string[]) {
  return needed.some((p) => user.permissions.includes(p));
}
