import { beforeAll, describe, expect, it } from "vitest";
process.env.FORCE_JSON_DB = "1";
import request from "supertest";
import { connectDb } from "../config/db.js";
import { createApp } from "../app.js";
import { loadJsonDb } from "../db/json.js";

const app = createApp();
const stamp = Date.now();
let admin = "";
let maker = "";
const call = (method: "get" | "post" | "patch" | "delete", url: string, body?: object, token = maker) => request(app)[method](url).set("Authorization", `Bearer ${token}`).send(body);
const login = async (email: string, password: string) => (await request(app).post("/api/auth/login").send({ email, password })).body.data.token as string;
const body = (items: object[], extra: object = {}) => ({ consignee_name: "BUYER", final_destination_text: "Kenya", invoice_currency: "USD", containers: [], items, ...extra });
const products = async (name: string): Promise<any[]> => (await call("get", "/api/masters/products", undefined, admin)).body.data.filter((p: any) => p.name.toLowerCase() === name.toLowerCase());

beforeAll(async () => {
  loadJsonDb();
  await connectDb();
  admin = await login("admin@srihari.co", "Admin@1234");
  // Makes proformas, but may not add products to the master by hand.
  const email = `typist.${stamp}@example.test`;
  await call("post", "/api/users", { name: "Typist", email, password: "Secret@12", countries: ["ALL"], role: "sales", modules: ["proforma", "proforma_new"] }, admin);
  maker = await login(email, "Secret@12");
}, 60000);

describe("products typed into a proforma", () => {
  it("are added to the master once, with their details", async () => {
    const name = `TYPED BASIN ${stamp}`;
    expect((await call("post", "/api/masters/products", { name })).status).toBe(403);
    const row = { description: name, rate: 12.5, unit: "PCS", hsn_code: "69101000", brand_name: "OSIS", dimensions: "500 MM", image_url: "https://example.test/a.png" };
    const made = await call("post", "/api/proformas", body([row, { ...row, description: ` ${name.toLowerCase()}  ` }, { description: "" }]));
    expect(made.status).toBe(201);
    const found = await products(name);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ name, default_rate: 12.5, unit: "PCS", hsn_code: "69101000", brand_name: "OSIS", dimensions: "500 MM", image_url: "https://example.test/a.png" });
    expect(made.body.data.items.map((i: any) => i.product_id || "")).toEqual([found[0].id, found[0].id, ""]);
  });

  it("do not change a product that an admin entered", async () => {
    const name = `MASTER SEAT ${stamp}`;
    const own = (await call("post", "/api/masters/products", { name, default_rate: 40 }, admin)).body.data;
    const made = await call("post", "/api/proformas", body([{ description: name, rate: 99, image_url: "https://example.test/b.png" }]));
    expect(made.body.data.items[0].product_id).toBe(own.id);
    const found = await products(name);
    expect(found).toHaveLength(1);
    expect([found[0].default_rate, found[0].image_url]).toEqual([40, undefined]);
  });

  it("get a photo added later, and stay deleted once deleted", async () => {
    const name = `LATE PHOTO ${stamp}`;
    const made = (await call("post", "/api/proformas", body([{ description: name, rate: 5 }]))).body.data;
    const save = (items: object[]) => call("patch", `/api/proformas/${made.id}`, { items }, admin);
    expect((await save([{ description: name, rate: 7, image_url: "https://example.test/c.png" }])).status).toBe(200);
    const [found] = await products(name);
    expect([found.default_rate, found.image_url]).toEqual([5, "https://example.test/c.png"]);
    await call("delete", `/api/masters/products/${found.id}`, undefined, admin);
    expect((await save([{ description: name, rate: 7 }])).status).toBe(200);
    expect(await products(name)).toHaveLength(0);
  });

  it("keep dollar rates when the proforma is in rupees", async () => {
    const rupees = { invoice_currency: "INR", exchange_rate: 84.37, final_destination_text: "Nepal" };
    await call("post", "/api/proformas", body([{ description: `RUPEE A ${stamp}`, rate: 843.7 }, { description: `RUPEE B ${stamp}`, rate: 281.37, usd_rate: 3.335 }], rupees));
    await call("post", "/api/proformas", body([{ description: `RUPEE C ${stamp}`, rate: 500 }], { ...rupees, exchange_rate: null }));
    expect((await products(`RUPEE A ${stamp}`))[0].default_rate).toBe(10);
    expect((await products(`RUPEE B ${stamp}`))[0].default_rate).toBe(3.335);
    expect((await products(`RUPEE C ${stamp}`))[0].default_rate).toBeUndefined();
  });

  it("are added once when two people save at the same time", async () => {
    const name = `SAME TIME ${stamp}`;
    await Promise.all([1, 2, 3].map(() => call("post", "/api/proformas", body([{ description: name }]))));
    expect(await products(name)).toHaveLength(1);
  });
});
