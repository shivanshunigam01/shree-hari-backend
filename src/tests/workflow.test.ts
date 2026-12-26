import { describe, it, expect, beforeAll } from "vitest";
process.env.FORCE_JSON_DB = "1";
import request from "supertest";
import { connectDb } from "../config/db.js";
import { seedIfEmpty } from "../seed/index.js";
import { createApp } from "../app.js";
import { loadJsonDb } from "../db/json.js";

const app = createApp();
let adminToken = "";
let staffToken = "";
let appId = "";
const post = (url: string, body: object, token = adminToken) => request(app).post(url).set("Authorization", `Bearer ${token}`).send(body);
const patch = (url: string, body: object, token = adminToken) => request(app).patch(url).set("Authorization", `Bearer ${token}`).send(body);

beforeAll(async () => {
  loadJsonDb();
  await connectDb();
  await seedIfEmpty();
});

describe("auth", () => {
  it("logs in admin", async () => {
    const res = await request(app).post("/api/auth/login").send({ email: "admin@srihari.co", password: "Admin@1234" });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    adminToken = res.body.data.token;
    expect(adminToken).toBeTruthy();
  });

  it("rejects wrong password", async () => {
    const res = await request(app).post("/api/auth/login").send({ email: "admin@srihari.co", password: "nope" });
    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
  });

  it("logs in staff", async () => {
    const res = await request(app).post("/api/auth/login").send({ email: "employee@srihari.co", password: "Staff@1234" });
    expect(res.status).toBe(200);
    staffToken = res.body.data.token;
  });

  it("rejects missing token", async () => {
    const res = await request(app).get("/api/auth/me");
    expect(res.status).toBe(401);
  });
});

describe("rbac + country", () => {
  it("admin can list users", async () => {
    const res = await request(app).get("/api/users").set("Authorization", `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
  });

  it("staff cannot create users", async () => {
    const res = await request(app)
      .post("/api/users")
      .set("Authorization", `Bearer ${staffToken}`)
      .send({ name: "X", email: "x@srihari.co", password: "Secret@1", role: "viewer" });
    expect(res.status).toBe(403);
  });
});

describe("applications workflow", () => {
  it("staff creates draft", async () => {
    const res = await request(app)
      .post("/api/applications")
      .set("Authorization", `Bearer ${staffToken}`)
      .send({
        consignee_name: "Test Buyer",
        final_destination_text: "USA",
        country_id: "USA",
        items: [{ description: "EASTERN PAN", quantity: 10, unit: "PCS", rate: 3.2, amount: 32 }],
      });
    expect(res.status).toBe(201);
    appId = res.body.data.id;
    expect(res.body.data.app_no).toMatch(/^SHE/);
    expect(res.body.data.status).toBe("DRAFT");
  });

  it("staff submits", async () => {
    const res = await request(app).post(`/api/applications/${appId}/submit`).set("Authorization", `Bearer ${staffToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe("UNDER_REVIEW");
  });

  it("staff cannot approve own application", async () => {
    const res = await request(app)
      .post(`/api/applications/${appId}/approve`)
      .set("Authorization", `Bearer ${staffToken}`)
      .send({ comment: "ok" });
    expect([403, 401]).toContain(res.status);
  });

  it("admin approves", async () => {
    const res = await request(app)
      .post(`/api/applications/${appId}/approve`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ comment: "Customer and invoice details verified." });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe("APPROVED");
  });

  it("invalid transition is rejected", async () => {
    const res = await request(app)
      .post(`/api/applications/${appId}/approve`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ comment: "again" });
    expect(res.status).toBe(409);
  });
});

describe("export pack rules", () => {
  it("stamps financial year on create", async () => {
    const res = await request(app)
      .post("/api/applications")
      .set("Authorization", `Bearer ${staffToken}`)
      .send({
        consignee_name: "FY Buyer",
        final_destination_text: "USA",
        items: [{ description: "PAN", quantity: 1, unit: "PCS", rate: 1, amount: 1 }],
      });
    expect(res.status).toBe(201);
    expect(res.body.data.financial_year).toBeTruthy();
    expect(res.body.data.invoice_no).toBeFalsy();
  });

  it("keeps one dollar rate per day", async () => {
    const res = await request(app)
      .post("/api/fx-rates")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ rate_date: "2026-04-06", usd_inr: 86.5 });
    expect(res.status).toBe(201);
    expect(res.body.data.usd_inr).toBe(86.5);
    const list = async () => (await request(app).get("/api/fx-rates").set("Authorization", `Bearer ${adminToken}`)).body.data;
    expect((await list()).today).toBeNull(); // an older rate is never used for today
    await post("/api/fx-rates", { usd_inr: 90 });
    await post("/api/fx-rates", { usd_inr: 93 });
    const { today, items, date } = await list();
    expect(today.usd_inr).toBe(93);
    expect(items.filter((r: any) => r.rate_date === date)).toHaveLength(1);
    expect((await post("/api/fx-rates", { rate_date: "2099-01-01", usd_inr: 90 })).status).toBe(400);
  });

  it("blocks packing list until payment and INR invoice", async () => {
    const res = await request(app)
      .post(`/api/applications/${appId}/documents/generate`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ type: "packing_list" });
    expect(res.status).toBe(409);
  });
});

describe("errors in async routes", () => {
  it("answers instead of stopping the server", async () => {
    const { proformasRepo } = await import("../repos/proformas.js");
    const real = proformasRepo.findById;
    const get = () => request(app).get("/api/proformas/not-an-id").set("Authorization", `Bearer ${adminToken}`);
    try {
      proformasRepo.findById = async () => { throw Object.assign(new Error("Cast failed"), { name: "CastError", kind: "ObjectId" }); };
      expect((await get()).status).toBe(404);
      proformasRepo.findById = async () => { throw new Error("Database lost"); };
      expect((await get()).status).toBe(500);
    } finally {
      proformasRepo.findById = real;
    }
  });
});

describe("documents", () => {
  it("rejects invalid file type", async () => {
    const res = await request(app)
      .post(`/api/applications/${appId}/documents`)
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", Buffer.from("MZ"), "virus.exe");
    expect(res.status).toBeGreaterThanOrEqual(400);
  });
});

describe("numbers", () => {
  const goods = { consignee_name: "Number Buyer", final_destination_text: "USA", items: [{ description: "PAN", quantity: 1, unit: "PCS", rate: 1 }] };
  const make = async (extra = {}) => (await post("/api/applications", { ...goods, ...extra })).body.data;

  it("admin changes an application number, but never to one in use", async () => {
    const [a, b] = [await make(), await make()];
    expect((await post(`/api/applications/${a.id}/app-no`, { app_no: "my-500" })).body.data.app_no).toBe("MY-500");
    const clash = await post(`/api/applications/${b.id}/app-no`, { app_no: "MY-500" });
    expect(clash.status).toBe(409);
    expect(clash.body.message).toMatch(/already used/);
    const check = await request(app).get(`/api/applications/${b.id}/app-no?value=my-500`).set("Authorization", `Bearer ${adminToken}`);
    expect(check.body.data.free).toBe(false);
    expect((await post(`/api/applications/${b.id}/app-no`, { app_no: "X-1" }, staffToken)).status).toBe(403);
    expect((await make()).app_no).toMatch(/^SHE\d{6}$/); // automatic numbers carry on
  });

  it("invoice and INR invoice numbers run in sequence and only an admin types them", async () => {
    const put = (kind: string, next: number) => request(app).put("/api/settings/sequences").set("Authorization", `Bearer ${adminToken}`).send({ kind, next });
    await put("invoice", 501);
    await put("inr_invoice", 701);
    const [a, b, c] = [await make(), await make({ invoice_no: "EXP 502" }), await make()];
    const next = async (id: string, type: string) => (await post(`/api/applications/${id}/next-number`, { type })).body.data;
    expect((await next(a.id, "invoice")).invoice_no).toBe("EXP 501");
    expect((await next(c.id, "invoice")).invoice_no).toBe("EXP 503"); // 502 was typed by hand
    const inr = await next(a.id, "inr_invoice");
    expect([inr.inr_invoice_no, Boolean(inr.inr_invoice_date)]).toEqual(["INR 701", true]);
    expect((await patch(`/api/applications/${b.id}`, { invoice_no: "exp 501" })).status).toBe(409);
    expect((await patch(`/api/applications/${b.id}`, { inr_invoice_no: "INR 9", inr_invoice_date: "2026-01-05" })).status).toBe(200);
    const own = (await post("/api/applications", { consignee_name: "Staff buyer", items: [], containers: [] }, staffToken)).body.data;
    expect((await patch(`/api/applications/${own.id}`, { inr_invoice_no: "INR 10" }, staffToken)).status).toBe(403);
    expect((await patch(`/api/applications/${b.id}`, { inr_invoice_no: "INR 10" }, staffToken)).status).toBe(404); // made by the admin
  });
});

describe("proformas", () => {
  const goods = { consignee_name: "PI Buyer", items: [{ description: "PAN", quantity: 10, unit: "SET", rate: 47 }] };
  it("allows rupees only for Nepal and Bhutan", async () => {
    expect((await post("/api/proformas", { ...goods, invoice_currency: "INR", final_destination_text: "ZAMBIA" })).status).toBe(422);
    const nepal = await post("/api/proformas", { ...goods, invoice_currency: "INR", final_destination_text: "NEPAL" });
    expect(nepal.status).toBe(201);
    expect((await patch(`/api/proformas/${nepal.body.data.id}`, { final_destination_text: "ZAMBIA" })).status).toBe(422);
  });
  it("saves many, each with its own number, apart from applications", async () => {
    const first = (await post("/api/proformas", { ...goods, invoice_currency: "USD", show_bank: false, final_destination_text: "ZAMBIA" })).body.data;
    expect(first).toMatchObject({ total_amount: 470, show_bank: false });
    expect(first.proforma_no).toBeTruthy();
    expect((await post("/api/proformas", { ...goods, proforma_no: first.proforma_no })).status).toBe(409);
    const saved = await patch(`/api/proformas/${first.id}`, { consignee_name: "Renamed", version: first.version });
    expect(saved.body.data).toMatchObject({ consignee_name: "Renamed", total_amount: 470, proforma_no: first.proforma_no });
    expect((await patch(`/api/proformas/${first.id}`, { consignee_name: "Old copy", version: first.version })).status).toBe(409);
    const list = await request(app).get("/api/proformas?search=renamed").set("Authorization", `Bearer ${adminToken}`);
    expect(list.body.data.total).toBe(1);
  });
});
