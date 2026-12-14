// Bills in the app (src/bills.js) against a stand-in for coins-form-payment. Nothing here can reach Stripe.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createBills, friendlyInsurer, isStripeUrl, isOurPage } = require("../src/bills");

const tok = (c) => c.repeat(64);
const PATIENT = { name: "[TEST] One", phone: "12125550142", dob: "1/2/1980" };
const ROW = { itemId: "1", name: "[TEST] One", dob: "01/02/1980", group: "group_mm3ba7x1", token: tok("a"), link: `https://invoice.medicallymodern.com?token=${tok("a")}`, dos: "2026-11-01", payor: "Aetna Commercial", paidAmount: "", paidDate: "", chargeId: "", planStatus: "" };
const ME = { dos: "2026-11-01", primaryPayor: "Aetna Commercial", totalPatientOwes: 58, isPaid: false, paidAmount: 0, lineItems: [{ name: "CGM", secondaryPaidLine: 522, patientOwes: 58, deductibleAmount: 10 }] };

function setup({ patient = PATIENT, rows = [ROW], env = { BILLING_API_URL: "http://pay" }, me = ME, itemId, checkout = { checkoutUrl: "https://checkout.stripe.com/c/pay/x" }, checkoutStatus = 200 } = {}) {
  const calls = [];
  const reply = (status, data) => ({ status, json: async () => data });
  const api = createBills({
    getPatient: async () => patient, findBillRows: async () => rows, secret: () => "s", env, log() {},
    fetchImpl: async (url, o) => {
      const path = url.replace("http://pay", ""); calls.push({ path, ...o });
      if (path.startsWith("/auth/verify/")) return reply(200, { success: true, token: "jwt", itemId: itemId || rows.find((r) => path.endsWith(r.token)).itemId });
      if (path === "/api/me") return reply(200, me);
      if (path === "/api/create-checkout-session") return reply(checkoutStatus, checkout);
      if (path === "/api/send-message") return reply(200, { success: true });
      throw new Error(path);
    },
  });
  return { api, calls, checkouts: () => calls.filter((c) => c.path === "/api/create-checkout-session") };
}

test("off without BILLING_API_URL; and only [TEST] patients and claims until the app is opened", async () => {
  for (const o of [{ env: {} }, { patient: { ...PATIENT, name: "Real" } }, { rows: [{ ...ROW, name: "Real" }] }]) {
    const s = setup(o);
    assert.deepEqual(await s.api.list("u"), []); assert.equal(s.calls.length, 0);
    assert.equal((await s.api.pay("u", "x")).status, 404);
  }
});

test("a bill due, in the payment service's own numbers, with no Monday id", async () => {
  const [b] = await setup().api.list("u", "9.9.9.9");
  assert.deepEqual({ ...b, id: "" }, { id: "", state: "due", dos: "2026-11-01", insurer: "Aetna", total: 58, paidSoFar: 0, deductible: 10, lines: [{ name: "CGM", insurancePaid: 522, patientOwes: 58 }] });
});

test("someone else on the same phone: their bill is never shown or payable", async () => {
  const mine = setup(); const [b] = await mine.api.list("u");
  for (const dob of ["05/06/2010", "", "unknown"]) {
    const s = setup({ rows: [{ ...ROW, dob }] });
    assert.deepEqual(await s.api.list("u"), []);
    assert.equal((await s.api.pay("u", b.id)).status, 404); assert.equal(s.checkouts().length, 0);
  }
  assert.deepEqual(await setup({ patient: { ...PATIENT, dob: "" } }).api.list("u"), []);
});

test("closed, written off and never-invoiced claims are not due", async () => {
  for (const o of [{ group: "group_mkxsng4r" }, { group: "group_mkp19fyp" }, { group: "group_mm2mhysd" }, { token: "" }]) {
    const s = setup({ rows: [{ ...ROW, ...o }] }); assert.deepEqual(await s.api.list("u"), []);
  }
  assert.deepEqual(await setup({ me: { ...ME, totalPatientOwes: 0 } }).api.list("u"), []);
  assert.deepEqual(await setup({ me: { ...ME, isPaid: true } }).api.list("u"), []);
});

test("paid bills are history with the patient's own receipt page, and can't be paid again", async () => {
  const s = setup({ rows: [{ ...ROW, group: "group_mkxsng4r", paidAmount: "58", paidDate: "2026-12-01", chargeId: "pi_1" }] });
  const [b] = await s.api.list("u");
  assert.equal(b.state, "paid"); assert.equal(b.total, 58); assert.equal(b.receiptLink, ROW.link);
  assert.equal((await s.api.pay("u", b.id)).status, 409); assert.equal(s.checkouts().length, 0);
});

test("a payment plan: a first installment is not 'paid', and a refused plan is an ordinary bill", async () => {
  const s = setup({ rows: [{ ...ROW, planStatus: "Plan: 1 of 3 paid", paidAmount: "20" }], me: { ...ME, paidAmount: 20 } });
  const [b] = await s.api.list("u"); assert.equal(b.state, "plan"); assert.equal(b.paidSoFar, 20);
  assert.ok(!JSON.stringify(b).includes("1 of 3"));
  assert.equal((await setup({ rows: [{ ...ROW, planStatus: "Payment plan not created: no email" }] }).api.list("u"))[0].state, "due");
});

test("paying sends no amount, and only ever opens Stripe", async () => {
  let s = setup(); const [b] = await s.api.list("u");
  assert.deepEqual(await s.api.pay("u", b.id), { status: 200, url: "https://checkout.stripe.com/c/pay/x" });
  assert.equal(s.checkouts()[0].body, undefined);
  for (const checkoutUrl of ["https://evil.example/stripe.com", "http://checkout.stripe.com/x", "https://notstripe.com", undefined]) {
    s = setup({ checkout: { checkoutUrl } }); const r = await s.api.pay("u", b.id);
    assert.equal(r.status, 503); assert.equal(r.url, undefined);
  }
  s = setup({ checkoutStatus: 400, checkout: { error: "This balance has already been paid." } });
  assert.deepEqual(await s.api.pay("u", b.id), { status: 409, error: "This balance has already been paid." });
});

test("a pay link that opens another claim is an error, never someone else's bill", async () => {
  const s = setup({ itemId: "999" });
  await assert.rejects(s.api.list("u")); assert.ok(!s.calls.some((c) => c.path === "/api/me"));
});

test("a question goes to the claim; names and links", async () => {
  const s = setup(); const [b] = await s.api.list("u");
  assert.equal((await s.api.ask("u", b.id, " Why? ")).status, 200);
  assert.deepEqual(JSON.parse(s.calls.at(-1).body), { message: "Why?" });
  assert.equal((await s.api.ask("u", b.id, " ")).status, 400);
  assert.equal(friendlyInsurer("Horizon BCBS"), "Anthem / BCBS"); assert.equal(friendlyInsurer("Medicare A&B"), "Medicare A&B");
  assert.ok(isStripeUrl("https://invoice.stripe.com/i/x")); assert.ok(!isStripeUrl("https://stripe.com.evil.example/"));
  assert.ok(!isOurPage("https://example.com/?token=x"));
});
