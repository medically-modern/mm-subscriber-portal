// Who may use the app (src/appAccess.js), and the phone lookups it starts from (src/monday.js), run as written.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const vm = require("node:vm");
const { appMayUse } = require("../src/appAccess");
const { createLoginCode, usPhone } = require("../src/loginCode");
const { createOrders } = require("../src/orders");
const { createBills } = require("../src/bills");

const ME = "aaaaaaaa-0000-4000-8000-000000000001";
const env = { APP_ALLOWED_UIDS: ` ${ME.toUpperCase()} , bbbbbbbb-0000-4000-8000-000000000002`, REORDER_API_URL: "http://r", BILLING_API_URL: "http://b" };

test("by UID, never by name; empty or missing lets nobody extra in", () => {
  assert.ok(appMayUse({ name: "Real Person", uid: ME }, env));
  assert.ok(!appMayUse({ name: "Real Person", uid: "cccccccc-0000-4000-8000-000000000003" }, env));
  for (const e of [{}, { APP_ALLOWED_UIDS: "" }, { APP_ALLOWED_UIDS: " , " }]) for (const uid of [ME, "", null, undefined]) assert.ok(!appMayUse({ name: "Real Person", uid }, e));
  assert.ok(!appMayUse({ name: "Real Person", uid: "" }, env));
  assert.ok(appMayUse({ name: "[TEST] X", uid: null }, {}));
});

test("the allowed patient signs in; a relative with the same phone and name does not", async () => {
  const m = new Map(), texts = [];
  const redis = { async set(k, v, _e, _s, nx) { if (nx && m.has(k)) return null; m.set(k, String(v)); return "OK"; }, async get(k) { return m.get(k) ?? null; }, async incr(k) { const n = Number(m.get(k) || 0) + 1; m.set(k, String(n)); return n; }, async del(k) { return m.delete(k) ? 1 : 0; } };
  const api = createLoginCode({ redis, env, secret: () => "s", sendSMS: async (_t, b) => texts.push(b), issueSession: (u) => `s:${u}`, alert() {}, alertOnce: () => true, safeError: String, log() {},
    findPatients: async () => [{ uid: ME, name: "Real Person", dob: "1/2/1980", status: "Active", itemId: "1" }, { uid: "other", name: "Real Person", dob: "3/4/2005", status: "Active", itemId: "2" }] });
  await (await api.requestCode("2125550142")).sending;
  assert.equal(texts.length, 1, "texted even with production texting off: nobody else can be reached");
  assert.equal((await api.verifyCode("2125550142", texts[0].slice(0, 6), "3/4/2005")).status, 401);
  assert.equal((await api.verifyCode("2125550142", texts[0].slice(0, 6), "1/2/1980")).token, `s:${ME}`);
});

test("their own orders and claims open; another patient's session gets none", async () => {
  const order = { itemId: "1", name: "Real Person", status: "Active", nextOrder: "", token: "", response: "", link: "" };
  const orders = createOrders({ findOrderRows: async () => [order], secret: () => "s", env, fetchImpl: async () => { throw new Error("no call"); }, log() {} });
  assert.equal((await orders.list(ME)).length, 1); assert.equal((await orders.list("other")).length, 0);
  const paid = { itemId: "2", name: "Real Person", dob: "1/2/1980", group: "g", token: "a".repeat(64), link: "", dos: "2026-01-01", payor: "", sendInvoice: "Sent", status: "Paid", paidAmount: "5", paidDate: "", chargeId: "pi", planStatus: "" };
  const bills = createBills({ getPatient: async () => ({ name: "Real Person", phone: "2125550142", dob: "1/2/1980" }), findBillRows: async () => [paid], secret: () => "s", env, fetchImpl: async () => { throw new Error("no call"); }, log() {} });
  assert.equal((await bills.list(ME)).length, 1); assert.equal((await bills.list("other")).length, 0);
});

// Monday matches a phone by "contains" and wants every value given: two spellings found only rows holding both.
const src = readFileSync(join(__dirname, "..", "src", "monday.js"), "utf8");
const fn = (name) => { const a = src.indexOf(`async function ${name}(`); return src.slice(a, src.indexOf("\n}\n", a) + 2); };
const onThisPhone = src.match(/^const onThisPhone = .*$/m)[0];
const config = require("../src/config");

for (const [name, phoneCol] of [["findPatientsByPhone", config.COLUMNS.PHONE], ["findBillRows", config.CLAIM_COLUMNS.phone]]) {
  test(`${name} finds the phone with or without the leading 1, and nothing that merely contains it`, async () => {
    const stored = ["2125550142", "12125550142", "992125550142", "21255501421"];
    const asked = [];
    const mondayQuery = async (query, variables) => {
      const values = variables?.phones || JSON.parse(query.match(/column_values: (\[[^\]]*\])/)[1]); asked.push(values);
      return { items_page_by_column_values: { items: stored.filter((p) => values.every((v) => p.includes(v))).map((p, i) => ({ id: String(i), name: "x", group: { id: "g" }, column_values: [{ id: phoneCol, text: p }] })) } };
    };
    const find = vm.runInNewContext(`${onThisPhone}\n${fn(name)}\n${name}`, { ...config, usPhone, mondayQuery, validateNumericId: String, validateColumnId: String });
    assert.deepEqual([...(await find("12125550142"))].map((r) => r.itemId), ["0", "1"]);
    assert.deepEqual([...asked[0]], ["2125550142"]);
  });
}
