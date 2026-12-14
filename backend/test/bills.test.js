// Bills in the app (src/bills.js) against a stand-in for coins-form-payment. Nothing here can reach Stripe.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createBills, planProgress, friendlyInsurer, isStripeUrl, isOurPage } = require("../src/bills");

const tok = (c) => c.repeat(64);
const PATIENT = { name: "[TEST] One", phone: "12125550142", dob: "1/2/1980" };
const ROW = { itemId: "1", name: "[TEST] One", dob: "01/02/1980", group: "group_mkwta260", token: tok("a"), link: `https://invoice.medicallymodern.com?token=${tok("a")}`, dos: "2026-11-01", payor: "Aetna Commercial", sendInvoice: "Sent", status: "Outstanding", paidAmount: "", paidDate: "", chargeId: "", planStatus: "" };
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
  assert.deepEqual({ ...b, id: "" }, { id: "", state: "due", dos: "2026-11-01", insurer: "Aetna", total: 58, plan: null, deductible: 10, lines: [{ name: "CGM", insurancePaid: 522, patientOwes: 58 }] });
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

test("only bills the team has sent and that are still owed: as on the live board", async () => {
  const s = (o) => setup({ rows: [{ ...ROW, ...o }] });
  // Owed: sent, chased, or on a plan.
  for (const sendInvoice of ["Sent", "Follow-up"]) assert.equal((await s({ sendInvoice }).api.list("u")).length, 1, sendInvoice);
  const [b] = await setup().api.list("u");
  for (const o of [
    { group: "group_mm3ba7x1", sendInvoice: "", status: "Submit" },        // has a link, not billed yet
    { status: "Paid" }, { status: "Bad Debt" }, { status: "Review" },       // paid by cheque, written off, under review
    { group: "group_mkxsng4r", status: "Paid" }, { group: "group_mkp19fyp" }, { group: "group_mm2mhysd" }, { token: "" },
  ]) {
    const x = s(o); assert.deepEqual(await x.api.list("u"), [], JSON.stringify(o));
    assert.ok((await x.api.pay("u", b.id)).status >= 400); assert.equal(x.checkouts().length, 0);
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

const PLAN = "Payment plan: 1 of 3 paid ($20.00 of $58.00) · next $19.00 due Jan 14, 2027 · https://invoice.stripe.com/i/x";

test("a payment plan: where it stands, and a first installment is not 'paid'", async () => {
  const s = setup({ rows: [{ ...ROW, sendInvoice: "Payment plan", planStatus: PLAN, paidAmount: "20" }], me: { ...ME, paidAmount: 20 }, checkout: { checkoutUrl: "https://invoice.stripe.com/i/x", paymentPlan: true } });
  const [b] = await s.api.list("u");
  assert.equal(b.state, "plan");
  assert.deepEqual(b.plan, { paid: 1, payments: 3, paidAmount: 20, total: 58, nextAmount: 19, nextDate: "2027-01-14", pastDue: false });
  assert.ok(!JSON.stringify(b).includes("stripe.com"), "the staff line itself is never sent");
  assert.equal((await s.api.pay("u", b.id)).url, "https://invoice.stripe.com/i/x");
  assert.equal(planProgress(PLAN.replace(" · https", " · 1 PAST DUE · https")).pastDue, true);
  assert.equal(planProgress("Payment plan started in Stripe but not finished (invoice in_1): x"), null);
});

test("a plan paid in full is history; a refused plan is an ordinary bill", async () => {
  let s = setup({ rows: [{ ...ROW, sendInvoice: "Payment plan", planStatus: "Payment plan PAID IN FULL: $58.00 in 3 payments", paidAmount: "58", chargeId: "in_1", status: "Review" }] });
  assert.equal((await s.api.list("u"))[0].state, "paid");
  s = setup({ rows: [{ ...ROW, sendInvoice: "Payment plan", planStatus: "Payment plan not created: Add the patient's email" }] });
  const [b] = await s.api.list("u"); assert.equal(b.state, "due"); assert.ok(!JSON.stringify(b).includes("not created"));
});

test("a cancelled plan is an ordinary bill again, and can ask for a new plan", async () => {
  const s = setup({ rows: [{ ...ROW, sendInvoice: "Payment plan", planStatus: "Payment plan VOIDED" }] });
  const [b] = await s.api.list("u"); assert.equal(b.state, "due");
  assert.equal((await s.api.requestPlan("u", b.id, { payments: 2, email: "a@example.com" })).status, 200);
});

test("asking to pay over time tells staff the count and email, and makes no plan itself", async () => {
  const s = setup(); const [b] = await s.api.list("u");
  assert.equal((await s.api.requestPlan("u", b.id, { payments: 3, email: "a@example.com" })).status, 200);
  assert.equal(JSON.parse(s.calls.at(-1).body).message, "PAYMENT PLAN REQUEST from the app: 3 monthly payments. Email for the plan: a@example.com");
  for (const bad of [{ payments: 1, email: "a@example.com" }, { payments: 2.5, email: "a@example.com" }, { payments: 3, email: "nope" }]) assert.equal((await s.api.requestPlan("u", b.id, bad)).status, 400);
  const on = setup({ rows: [{ ...ROW, sendInvoice: "Payment plan", planStatus: PLAN }] });
  assert.equal((await on.api.requestPlan("u", b.id, { payments: 3, email: "a@example.com" })).status, 409);
});

test("paying sends no amount, and only ever opens Stripe", async () => {
  let s = setup(); const [b] = await s.api.list("u");
  assert.deepEqual(await s.api.pay("u", b.id), { status: 200, url: "https://checkout.stripe.com/c/pay/x" });
  assert.equal(s.checkouts()[0].body, undefined);
  s = setup({ checkout: { checkoutUrl: "https://pay.medicallymodern.com/c/pay/cs_live_x" } }); // our account's checkout domain
  assert.equal((await s.api.pay("u", b.id)).url, "https://pay.medicallymodern.com/c/pay/cs_live_x");
  for (const checkoutUrl of ["https://medicallymodern.com/x", "https://pay.medicallymodern.com.evil.example/", "https://evil.example/stripe.com", "http://checkout.stripe.com/x", "https://notstripe.com", undefined]) {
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
