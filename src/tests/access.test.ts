import { beforeAll, describe, expect, it } from "vitest";
process.env.FORCE_JSON_DB = "1";
import request from "supertest";
import { connectDb } from "../config/db.js";
import { env } from "../config/env.js";
import { seedIfEmpty } from "../seed/index.js";
import { createApp } from "../app.js";
import { loadJsonDb } from "../db/json.js";
import { resolvePermissions } from "../constants/permissions.js";

const app = createApp();
const stamp = Date.now();
const token: Record<string, string> = {};
const id: Record<string, string> = {};
const call = (method: "get" | "post" | "patch" | "delete", url: string, who: string, body?: object) => {
  const r = request(app)[method](url).set("Authorization", `Bearer ${token[who]}`);
  return body ? r.send(body) : r;
};
const status = async (...args: Parameters<typeof call>) => (await call(...args)).status;

async function signIn(who: string, email: string, password: string) {
  const res = await request(app).post("/api/auth/login").send({ email, password });
  token[who] = res.body.data.token;
  return res.body.data.user;
}
async function addUser(who: string, body: object) {
  const email = `${who}.${stamp}@example.test`;
  const res = await call("post", "/api/users", "admin", { name: who, email, password: "Secret@12", countries: ["ALL"], ...body });
  expect(res.status).toBe(201);
  id[who] = res.body.data.id;
  return signIn(who, email, "Secret@12");
}
const proforma = (who: string, buyer: string) => call("post", "/api/proformas", who, { consignee_name: buyer, final_destination_text: "Kenya", invoice_currency: "USD", items: [], containers: [] });
const application = (who: string, buyer: string) => call("post", "/api/applications", who, { consignee_name: buyer, final_destination_text: "Kenya", items: [], containers: [] });

beforeAll(async () => {
  loadJsonDb();
  await connectDb();
  await seedIfEmpty();
  await signIn("admin", env.adminEmail, "Admin@1234");
  await addUser("maker", { role: "sales", modules: ["proforma", "proforma_new"] });
  await addUser("other", { role: "sales", modules: ["proforma", "proforma_new", "applications", "applications_new", "billing", "documents", "customers"] });
  await addUser("boss", { role: "ceo" });
}, 60000);

describe("HSN codes", () => {
  it("are added by staff and chosen for products", async () => {
    const code = String(stamp).slice(-8);
    await addUser("clerk", { role: "sales", modules: ["products", "hsn_codes"] });
    await addUser("goods", { role: "sales", modules: ["products"] });
    const added = await call("post", "/api/masters/hsn-codes", "clerk", { name: ` ${code} `, description: "WASH BASIN" });
    expect([added.status, added.body.data.name]).toEqual([201, code]);
    expect(await status("post", "/api/masters/hsn_codes", "clerk", { name: code })).toBe(409);
    expect(await status("post", "/api/masters/hsn_codes", "clerk", { name: "6910, 6911" })).toBe(409);
    expect(await status("post", "/api/masters/hsn_codes", "clerk", { name: `${code.slice(0, 4)}.${code.slice(4, 6)}` })).toBe(201);
    expect(await status("post", "/api/masters/way_bills", "admin", { name: `12${stamp}` })).toBe(201);
    // Someone with only the products can choose codes, but not change the list.
    expect(await status("get", "/api/masters/hsn_codes", "goods")).toBe(200);
    expect(await status("post", "/api/masters/hsn_codes", "goods", { name: "69101000" })).toBe(403);
    const product = await call("post", "/api/masters/products", "goods", { name: `BASIN ${stamp}`, hsn_code: `${code}, 69109000` });
    expect(product.body.data.hsn_code).toBe(`${code}, 69109000`);
  });
});

describe("ticked modules", () => {
  it("gives the list of modules to admins only", async () => {
    const res = await call("get", "/api/users/modules", "admin");
    expect(res.body.data.modules.map((m: any) => m.key)).toEqual(expect.arrayContaining(["applications", "applications_new", "loads", "proforma", "customers", "banks"]));
    expect(res.body.data.roles.sales).toContain("applications");
    expect(res.body.data.roles.sales).not.toContain("everyone");
    expect(await status("get", "/api/users/modules", "maker")).toBe(403);
  });

  it("opens only what is ticked", async () => {
    expect(await status("get", "/api/proformas", "maker")).toBe(200);
    for (const url of ["/api/applications", "/api/billing", "/api/documents", "/api/reports/applications", "/api/audit-logs", "/api/users", "/api/dashboard/summary", "/api/dashboard/team"]) expect([url, await status("get", url, "maker")]).toEqual([url, 403]);
    expect((await application("maker", "X")).status).toBe(403);
    expect(await status("post", "/api/fx-rates", "maker", { usd_inr: 80 })).toBe(403);
  });

  it("gives each master list on its own", async () => {
    expect(await status("post", "/api/masters/customers", "other", { company_name: `C ${stamp}` })).toBe(201);
    expect(await status("post", "/api/masters/banks", "other", { bank_name: "B" })).toBe(403);
    expect(await status("post", "/api/masters/shipping-lines", "other", { name: "S" })).toBe(403);
    // The proforma form still needs the lists to choose from.
    expect(await status("get", "/api/masters/customers", "maker")).toBe(200);
    expect(await status("post", "/api/masters/customers", "maker", { company_name: "C" })).toBe(403);
  });

  it("changes at once when the ticks change, and nothing ticked means nothing", async () => {
    const me = await addUser("empty", { role: "sales", modules: [] });
    expect(me.permissions).toEqual(["notifications.view"]);
    expect(await status("get", "/api/proformas", "empty")).toBe(403);
    expect(await status("get", "/api/masters/customers", "empty")).toBe(403);
    expect(await status("patch", `/api/users/${id.empty}`, "admin", { modules: ["proforma"] })).toBe(200);
    expect(await status("get", "/api/proformas", "empty")).toBe(200);
    expect((await proforma("empty", "X")).status).toBe(403);
    expect(await status("patch", `/api/users/${id.empty}`, "admin", { modules: null })).toBe(200);
    expect(await status("get", "/api/applications", "empty")).toBe(200);
    expect(await status("patch", `/api/users/${id.empty}`, "admin", { modules: ["wrong"] })).toBe(400);
    expect(await status("patch", `/api/users/${id.empty}`, "empty", { modules: ["everyone"] })).toBe(403);
  });

  it("keeps a viewer read-only and an admin able to do everything", () => {
    const viewer = resolvePermissions({ role: "viewer", modules: ["applications", "applications_new", "customers"] });
    expect(viewer).toContain("applications.view");
    expect(viewer.some((p) => /create|edit|submit|generate/.test(p))).toBe(false);
    expect(resolvePermissions({ role: "admin", modules: [] })).toEqual(expect.arrayContaining(["records.all", "proforma.delete", "banks.delete", "settings.manage"]));
    // What is not a module, such as approving, stays with the role.
    expect(resolvePermissions({ role: "manager", modules: ["applications"] })).toContain("applications.approve");
    expect(resolvePermissions({ role: "manager", modules: ["applications"] })).not.toContain("records.all");
  });
});

describe("own work", () => {
  let pi = "";
  let shipment = "";
  it("shows a proforma to its maker and the admin, not to another user", async () => {
    const made = await proforma("maker", `Maker buyer ${stamp}`);
    expect(made.status).toBe(201);
    expect(made.body.data.review_status).toBe("WAITING");
    pi = made.body.data.id;
    const list = async (who: string) => (await call("get", "/api/proformas?limit=100", who)).body.data.items.map((r: any) => r.id);
    expect(await list("maker")).toEqual([pi]);
    expect(await list("admin")).toContain(pi);
    expect(await list("other")).not.toContain(pi);
    expect(await status("get", `/api/proformas/${pi}`, "maker")).toBe(200);
    expect(await status("get", `/api/proformas/${pi}`, "other")).toBe(404);
    expect(await status("patch", `/api/proformas/${pi}`, "other", { consignee_name: "Z" })).toBe(404);
  });

  it("does the same for applications, their bills and their files", async () => {
    await addUser("third", { role: "sales", modules: ["applications", "applications_new", "billing", "documents"] });
    const made = await application("other", `Other buyer ${stamp}`);
    expect(made.status).toBe(201);
    shipment = made.body.data.id;
    const stage = made.body.data.stages[0].id;
    expect(await status("get", `/api/applications/${shipment}`, "other")).toBe(200);
    for (const [method, url] of [["get", ""], ["patch", ""], ["post", "/submit"], ["post", "/payment-received"], ["get", "/documents"], ["patch", `/stages/${stage}`], ["post", `/stages/${stage}/complete`]] as const) {
      expect([url, await status(method, `/api/applications/${shipment}${url}`, "third", method === "get" ? undefined : {})]).toEqual([url, 404]);
    }
    const bill = await call("post", "/api/billing", "other", { application_id: shipment, amount: 5 });
    expect(bill.status).toBe(201);
    const bills = async (who: string) => (await call("get", "/api/billing", who)).body.data.map((r: any) => r.id);
    expect(await bills("other")).toContain(bill.body.data.id);
    expect(await bills("admin")).toContain(bill.body.data.id);
    expect(await bills("third")).toEqual([]);
    expect(await status("patch", `/api/billing/${bill.body.data.id}`, "third", { amount: 1 })).toBe(404);
    const file = await request(app).post(`/api/applications/${shipment}/documents`).set("Authorization", `Bearer ${token.other}`).attach("file", Buffer.from("%PDF-1.4 test"), { filename: "a.pdf", contentType: "application/pdf" });
    expect(file.status).toBe(201);
    const files = async (who: string) => (await call("get", "/api/documents", who)).body.data.map((r: any) => r.id);
    expect(await files("other")).toContain(file.body.data.id);
    expect(await files("third")).not.toContain(file.body.data.id);
    expect(await status("get", `/api/documents/${file.body.data.id}/download`, "third")).toBe(404);
    expect(await status("get", `/api/documents/${file.body.data.id}/download`, "other")).toBe(200);
  });

  it("opens an application to the user it is given to, and all of them with the tick", async () => {
    expect(await status("post", `/api/applications/${shipment}/assign`, "admin", { assignedTo: id.third })).toBe(200);
    expect(await status("get", `/api/applications/${shipment}`, "third")).toBe(200);
    expect(await status("get", `/api/proformas/${pi}`, "other")).toBe(404);
    await call("patch", `/api/users/${id.other}`, "admin", { modules: ["proforma", "everyone"] });
    expect(await status("get", `/api/proformas/${pi}`, "other")).toBe(200);
    await call("patch", `/api/users/${id.other}`, "admin", { modules: ["proforma", "proforma_new", "applications", "applications_new"] });
  });

  it("gives every user a dashboard of their own", async () => {
    const mine = (await call("get", "/api/dashboard/proformas", "maker")).body.data;
    expect(mine).toMatchObject({ total: 1, waiting: 1, changes: 0 });
    expect(mine.recent.map((r: any) => r.id)).toEqual([pi]);
    expect((await call("get", "/api/dashboard/proformas", "other")).body.data.total).toBe(0);
    expect((await call("get", "/api/dashboard/summary", "other")).body.data.total).toBe(1);
    expect((await call("get", "/api/dashboard/recent-applications", "other")).body.data.map((r: any) => r.id)).toEqual([shipment]);
    expect((await call("get", "/api/dashboard/proformas", "admin")).body.data.attention.map((r: any) => r.id)).toContain(pi);
    const team = (await call("get", "/api/dashboard/team", "admin")).body.data;
    expect(team.find((u: any) => u.id === id.maker)).toMatchObject({ proformas: 1, waiting: 1, applications: 0 });
  });

  it("keeps the review between the admin and the maker", async () => {
    const url = `/api/proformas/${pi}/reviews`;
    const news = async (who: string) => (await call("get", "/api/notifications", who)).body.data.items.map((n: any) => `${n.title} ${n.message}`).join("\n");
    expect(await news("admin")).toContain("New proforma to check");
    expect(await status("post", url, "admin", { action: "changes" })).toBe(422);
    expect(await status("post", url, "maker", { action: "approve" })).toBe(403);
    expect(await status("post", url, "maker", { action: "corrected" })).toBe(409);

    const secret = `Change the price ${stamp}`;
    expect((await call("post", url, "admin", { action: "changes", comment: secret })).body.data.status).toBe("CHANGES");
    const seen = (await call("get", url, "maker")).body.data;
    expect(seen.comments).toHaveLength(1);
    expect(seen.comments[0]).toMatchObject({ comment: secret, admin: true });
    expect(await news("maker")).toContain(secret);
    expect((await call("get", "/api/dashboard/proformas", "maker")).body.data.attention.map((r: any) => r.id)).toEqual([pi]);

    // Neither another user nor someone who may see everyone's proformas gets the comments.
    expect(await status("get", url, "other")).toBe(404);
    expect(await status("post", url, "other", { comment: "x" })).toBe(404);
    expect(await status("get", `/api/proformas/${pi}`, "boss")).toBe(200);
    expect(await status("get", url, "boss")).toBe(404);
    for (const address of [`/api/proformas/${pi}`, "/api/proformas?limit=100", "/api/dashboard/proformas", "/api/audit-logs", "/api/notifications"]) {
      const text = (await call("get", address, "boss")).text;
      expect(text).not.toContain(secret);
      expect(text).not.toContain("review_status");
    }
    expect((await call("get", `/api/proformas/${pi}`, "maker")).body.data.reviews).toBeUndefined();

    // Saving the proforma neither changes nor removes the review.
    const saved = await call("patch", `/api/proformas/${pi}`, "maker", { consignee_name: "New name", review_status: "APPROVED", reviews: [], created_by: id.other });
    expect(saved.body.data).toMatchObject({ review_status: "CHANGES", created_by: id.maker });
    expect((await call("post", url, "maker", { action: "corrected", comment: "Done" })).body.data).toMatchObject({ status: "CORRECTED" });
    expect(await news("admin")).toContain("Proforma corrected");
    const done = (await call("post", url, "admin", { action: "approve" })).body.data;
    expect(done.status).toBe("APPROVED");
    expect(done.comments.map((c: any) => c.action)).toEqual(["changes", "corrected", "approve"]);
    expect((await call("patch", `/api/proformas/${pi}`, "maker", { consignee_name: "Again" })).body.data.review_status).toBe("WAITING");
    expect(await news("other")).not.toContain(String(stamp));
  });
});
