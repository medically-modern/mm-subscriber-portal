// Orders in the app (src/orders.js) against a stand-in for reorder-patient-form.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createOrders, toSubmission, toEstimate, maxBoxes } = require("../src/orders");

const TOKEN = "a".repeat(64);
const ME = { nextOrder: "2027-01-10", sensorsType: "Dexcom G7", suppliesType: "t:slim", cartridgeQty: "3", infusionSet1: "AutoSoft 90 6 mm 23\"", infQty1: "3", infusionSet2: null, primaryInsurance: "Aetna Commercial", activeStatus: "Active", address: "1 Example St" };
const ROW = { itemId: "111", name: "[TEST] One", status: "Active", nextOrder: "2027-01-10", token: TOKEN, link: "https://example.com?token=x", response: "" };
const KEY = "0123456789abcdef-key";

function setup({ rows = [ROW], env = { REORDER_API_URL: "http://reorder" }, verify = { success: true, token: "jwt" }, verifyStatus = 200, me = ME, submit } = {}) {
  const calls = [];
  const reply = (status, data) => ({ status, json: async () => data });
  const fetchImpl = async (url, o) => {
    const path = url.replace("http://reorder", ""); calls.push({ path, ...o, body: o.body && JSON.parse(o.body) });
    if (path.startsWith("/auth/verify/")) return reply(verifyStatus, verify);
    if (path === "/api/me") return reply(200, me);
    if (path === "/api/order-options") return reply(200, { productStatus: { "Infusion Sets::autosoft 90 6 mm 23\"": "backordered" } });
    if (path.startsWith("/api/oop-estimate")) return reply(200, { ok: true, kind: "amount", text: "$58.00", quantityAware: true });
    if (path === "/api/submit") return submit ? submit() : reply(200, { success: true, message: "Thank you!" });
    throw new Error(path);
  };
  const api = createOrders({ findOrderRows: async () => rows, secret: () => "s", env, fetchImpl, log() {} });
  return { api, calls, reply, submits: () => calls.filter((c) => c.path === "/api/submit") };
}
const ok = { key: KEY, postponeWeeks: 0, infQty1: 2, cartridgeQty: 3 };

test("off without REORDER_API_URL: no orders, no calls", async () => {
  const s = setup({ env: {} });
  assert.deepEqual(await s.api.list("u"), []);
  assert.equal((await s.api.answer("u", "x", ok)).status, 404);
  assert.equal(s.calls.length, 0);
});

test("a real subscriber's row is never opened or answered until the app is opened to everyone", async () => {
  const real = { ...ROW, name: "Real Person" };
  let s = setup({ rows: [real] });
  assert.deepEqual(await s.api.list("u"), []);
  assert.equal(s.calls.length, 0);
  s = setup({ rows: [real], env: { REORDER_API_URL: "http://reorder", APP_ALL_SUBSCRIBERS: "true" } });
  assert.equal((await s.api.list("u"))[0].state, "open");
});

test("an open order, with its stock note and the patient's own address passed on", async () => {
  const s = setup(); const [o] = await s.api.list("u", "9.9.9.9");
  assert.equal(o.state, "open"); assert.equal(o.maxBoxes, 3); assert.equal(o.sets[0].backordered, true); assert.equal(o.sensor.backordered, false);
  assert.ok(!JSON.stringify(o).includes("111"), "no Monday id");
  assert.ok(s.calls.every((c) => c.headers["x-forwarded-for"] === "9.9.9.9"));
});

test("confirm and postpone send what the web form sends", async () => {
  const s = setup(); const [o] = await s.api.list("u");
  assert.equal((await s.api.answer("u", o.id, ok)).answer, "confirmed");
  assert.deepEqual(s.submits()[0].body, { response: "confirm", currentOrderDate: "2027-01-10", isAnthemOrCigna: false, orderChanges: { infQty1: 2, cartridgeQty: 3 }, insuranceResponse: "confirmed" });
  assert.equal(s.submits()[0].headers["x-idempotency-key"], `app-${KEY}`);
  const r = await s.api.answer("u", o.id, { ...ok, postponeWeeks: 2, insurance: { carrier: "Humana", memberId: "H1" } });
  assert.equal(r.shipDate, "2027-01-24");
  const b = s.submits()[1].body;
  assert.equal(b.response, "delay"); assert.equal(b.newOrderDate, "2027-01-24"); assert.equal(b.insuranceResponse, "changed"); assert.equal(b.newMemberId, "H1");
});

test("already answered, closed and someone else's orders are refused without a submit", async () => {
  let s = setup(); const [o] = await s.api.list("u");
  assert.equal((await s.api.answer("u", "not-mine", ok)).status, 404);
  s = setup({ verify: { success: false, alreadySubmitted: true }, rows: [{ ...ROW, response: "Confirm" }] });
  assert.equal((await s.api.list("u"))[0].answer, "confirmed");
  assert.equal((await s.api.answer("u", o.id, ok)).status, 409);
  s = setup({ verify: { error: "expired" }, verifyStatus: 410 });
  assert.equal((await s.api.list("u"))[0].state, "waiting");
  assert.equal((await s.api.answer("u", o.id, ok)).status, 410);
  assert.equal(s.submits().length, 0);
});

test("no link yet is waiting, with no call; a reorder service that is down is an error, not 'no order'", async () => {
  let s = setup({ rows: [{ ...ROW, token: "" }] });
  assert.equal((await s.api.list("u"))[0].state, "waiting"); assert.equal(s.calls.length, 0);
  s = setup({ verify: {}, verifyStatus: 503 });
  await assert.rejects(s.api.list("u"));
});

test("bad quantities never reach the reorder service", () => {
  for (const a of [{ infQty1: 4 }, { infQty1: 0 }, { infQty1: 1.5 }, { infQty1: "2" }, { cartridgeQty: 9 }, { postponeWeeks: 5 }, { postponeWeeks: -1 }, { insurance: { carrier: "X" } }])
    assert.ok(toSubmission({ ...ok, ...a }, ME).error, JSON.stringify(a));
  assert.ok(toSubmission({ ...ok, infQty1: 9 }, { ...ME, primaryInsurance: "Anthem BCBS Commercial" }).submission);
  assert.ok(toSubmission({ ...ok, postponeWeeks: 1 }, { ...ME, nextOrder: "" }).error);
  assert.equal(maxBoxes("Horizon BCBS"), 9); assert.equal(maxBoxes("Cigna"), 3);
});

test("a timeout, a partial save and an expired form session are never reported as saved or as signed out", async () => {
  for (const [submit, status] of [[() => { throw new Error("timeout"); }, 503], [() => ({ status: 207, json: async () => ({ success: false }) }), 502], [() => ({ status: 401, json: async () => ({ error: "x" }) }), 503]]) {
    const s = setup({ submit }); const [o] = await s.api.list("u");
    const r = await s.api.answer("u", o.id, ok);
    assert.equal(r.status, status); assert.ok(r.error); assert.equal(r.answer, undefined);
  }
});

test("the estimate is the server's words, or nothing", async () => {
  const s = setup(); const [o] = await s.api.list("u");
  assert.deepEqual(await s.api.estimate("u", o.id, 2), { text: "$58.00", note: "" });
  assert.ok(s.calls.some((c) => c.path === "/api/oop-estimate?infusionSets=2"));
  assert.equal(await setup({ me: { ...ME, primaryInsurance: "Horizon BCBS" } }).api.estimate("u", o.id, 2), null);
  assert.equal(toEstimate({ ok: true, hidden: true, text: "$1" }), null);
  assert.match(toEstimate({ ok: true, kind: "needBenefits", text: "Need benefits" }).note, /confirming/);
});
