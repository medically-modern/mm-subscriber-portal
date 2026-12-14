// ─── Bills in the app ───
//
// What a patient owes after insurance, and paying it. This file calculates and charges nothing: coins-form-payment (the
// invoice.medicallymodern.com page) owns the amounts, payment plans, Stripe and recording a payment. We read the pay link
// token staff already sent for a claim and use that service exactly as its web page does. Nothing in it changed for this.
//
// WHOSE BILL: the Secondary Claims board has no patient id, so a claim is this patient's only when both its phone and its
// birth date are theirs, the same pair that signs them in. A claim with no readable birth date is never shown.
//
// WHICH BILLS: only ones the team has sent. A claim gets its pay link the moment it enters "Send Invoice", before anyone
// bills the patient, so the link alone means nothing: the Send Invoice column must say Sent, Follow-up or Payment plan.
// And only while it is still owed: in one of OWED_GROUPS with a status in OWED_STATUSES. One paid by cheque, written off
// or under review says so in Secondary Status, often with no card payment recorded (checked on the live board, 2026-12-14).
//
// OFF unless BILLING_API_URL is set, and then only where appMayUse allows both the patient and the claim (appAccess.js).

const crypto = require("crypto");
const { appMayUse } = require("./appAccess");
const { parseDob, sameDob, usPhone } = require("./loginCode");

const OWED_GROUPS = new Set(["group_mm3ba7x1", "group_mkwta260"]); // Send Invoice, Patient Responsibility Outstanding
const BILLED = new Set(["sent", "follow-up", "payment plan"]); // the Send Invoice column
const OWED_STATUSES = new Set(["submit", "outstanding", "sent to patient", "late"]); // Secondary Status
const MAX_OPEN = 6, MAX_PAID = 12;
const FAILED = "We couldn't load your bills just now. Please try again in a few minutes, or use the link in our text.";

const num = (v) => { const n = parseFloat(String(v ?? "").replace(/,/g, "")); return Number.isFinite(n) ? n : 0; };
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || "");

/** The payment page's own names for insurers (coins-form-payment src/App.tsx friendlyInsurer). */
const INSURERS = { "horizon bcbs": "Anthem / BCBS", "bcbs tn": "Anthem / BCBS", "bcbs fl": "Anthem / BCBS", "bcbs wy": "Anthem / BCBS", "bcbs wyoming": "Anthem / BCBS" };
function friendlyInsurer(raw) {
  if (!raw) return "Insurance";
  return INSURERS[raw.trim().toLowerCase()] || raw.replace(/\s*(Commercial|Medicare|Medicaid|Low-Cost|\(JLJ\))\s*/gi, " ").replace(/\s*A&B\s*/g, " ").trim() || raw;
}

const lower = (s) => String(s || "").trim().toLowerCase();
const isOwed = (row) => OWED_GROUPS.has(row.group) && BILLED.has(lower(row.sendInvoice)) && OWED_STATUSES.has(lower(row.status));

/** On a plan: the service wrote a Plan Status that isn't a refusal or a cancelled (VOIDED) plan. Its text is for staff and never sent to the app. */
const onPlan = (row) => Boolean(row.planStatus.trim()) && !/^payment plan (not created|voided)/i.test(row.planStatus.trim());
/** The payment service's rule: any payment is the whole balance, except on a plan, where only the charge id ends it. */
const isPaid = (row) => (onPlan(row) ? Boolean(row.chargeId) : Boolean(row.chargeId) || num(row.paidAmount) > 0);

/**
 * Where a plan stands, from the line coins-form-payment writes after every payment (paymentPlan/rules.js statusLine):
 * "Payment plan: 1 of 3 paid ($20.00 of $58.00) · next $19.00 due Jan 14, 2027 · 1 PAST DUE · https://…". null when it
 * says anything else (a plan Stripe hasn't finished setting up).
 */
function planProgress(text) {
  const head = /^Payment plan: (\d+) of (\d+) paid \(\$([\d.]+) of \$([\d.]+)\)/.exec(String(text || "").trim());
  if (!head) return null;
  const next = /· next \$([\d.]+)(?: due ([A-Z][a-z]{2} \d{1,2}, \d{4}))?/.exec(text);
  const day = next?.[2] ? new Date(`${next[2]} 12:00:00 UTC`) : null;
  return {
    paid: Number(head[1]), payments: Number(head[2]), paidAmount: Number(head[3]), total: Number(head[4]),
    nextAmount: next ? Number(next[1]) : 0, nextDate: day && !Number.isNaN(day.getTime()) ? day.toISOString().slice(0, 10) : "",
    pastDue: / PAST DUE/.test(text),
  };
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Checkout may only ever open Stripe: its own addresses, or pay.medicallymodern.com, our Stripe account's custom checkout
 * domain (a CNAME to hosted-checkout.stripecdn.com, checked 2026-12-14). Exactly that host, not the rest of our domain.
 */
const STRIPE_CUSTOM_DOMAIN = "pay.medicallymodern.com";
const isStripeUrl = (url) => { try { const u = new URL(url); return u.protocol === "https:" && (u.hostname === STRIPE_CUSTOM_DOMAIN || u.hostname === "stripe.com" || u.hostname.endsWith(".stripe.com")); } catch { return false; } };
/** The patient's own page: statement, receipt PDF. */
const isOurPage = (url) => { try { const u = new URL(url); return u.protocol === "https:" && (u.hostname === "invoice.medicallymodern.com" || (u.hostname === "medically-modern.github.io" && u.pathname.startsWith("/coins-form-payment"))); } catch { return false; } };

/**
 * getPatient(uid): {name, phone, dob} from the Subscription row. findBillRows(phone): Secondary Claims rows on that
 * number as {itemId, name, dob, group, token, link, dos, payor, sendInvoice,
 * status, paidAmount, paidDate, chargeId, planStatus}.
 */
function createBills({ getPatient, findBillRows, secret, env = process.env, fetchImpl = (...a) => fetch(...a), log = console.log }) {
  const base = () => String(env.BILLING_API_URL || "").trim().replace(/\/+$/, "");
  const enabled = () => Boolean(base());
  const idOf = (row) => crypto.createHmac("sha256", secret()).update(`bill:${row.itemId}`).digest("hex").slice(0, 20);

  async function call(path, { method = "GET", jwt, ip, body, timeoutMs = 15_000 } = {}) {
    const res = await fetchImpl(`${base()}${path}`, {
      method, signal: AbortSignal.timeout(timeoutMs),
      headers: { "content-type": "application/json", ...(ip ? { "x-forwarded-for": ip } : {}), ...(jwt ? { authorization: `Bearer ${jwt}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  }

  async function myRows(uid) {
    if (!enabled()) return [];
    const patient = await getPatient(uid);
    const phone = usPhone(patient?.phone), dob = parseDob(patient?.dob);
    if (!phone || !dob || !appMayUse({ name: patient.name, uid }, env)) return [];
    return (await findBillRows(phone)).filter((r) => {
      const d = parseDob(r.dob);
      return d && (sameDob(d, dob) || sameDob(dob, d)) && /^[0-9a-f]{64}$/i.test(r.token || "") && appMayUse({ name: r.name, uid }, env);
    });
  }

  async function open(row, ip) {
    const { status, data } = await call(`/auth/verify/${row.token}`, { ip });
    if (status !== 200 || !data.success || !data.token) throw new Error(`billing service answered ${status} to a pay link`);
    // The token must open this very claim.
    if (String(data.itemId) !== String(row.itemId)) throw new Error("a pay link opened a different claim");
    return data.token;
  }

  const newest = (a, b) => String(b.dos).localeCompare(String(a.dos));

  async function list(uid, ip) {
    const rows = (await myRows(uid)).sort(newest);
    const due = await Promise.all(rows.filter((r) => !isPaid(r) && isOwed(r)).slice(0, MAX_OPEN).map(async (row) => {
      const me = await call("/api/me", { jwt: await open(row, ip), ip });
      if (me.status !== 200) throw new Error(`billing /api/me answered ${me.status}`);
      const d = me.data;
      if (d.isPaid || !(d.totalPatientOwes > 0)) return null; // paid a moment ago, or nothing owed
      return {
        id: idOf(row), state: onPlan(row) ? "plan" : "due", dos: isDate(d.dos) ? d.dos : "", insurer: friendlyInsurer(d.primaryPayor),
        total: d.totalPatientOwes, plan: onPlan(row) ? planProgress(row.planStatus) : null,
        // As on the page: insurance's part of a line is secondaryPaidLine.
        lines: (d.lineItems || []).map((l) => ({ name: l.name, insurancePaid: l.secondaryPaidLine || 0, patientOwes: l.patientOwes || 0 })),
        deductible: (d.lineItems || []).reduce((n, l) => n + (l.deductibleAmount || 0), 0),
      };
    }));
    const paid = rows.filter(isPaid).slice(0, MAX_PAID).map((row) => ({
      id: idOf(row), state: "paid", dos: isDate(row.dos) ? row.dos : "", total: num(row.paidAmount), paidDate: isDate(row.paidDate) ? row.paidDate : "",
      receiptLink: isOurPage(row.link) ? row.link : "",
    }));
    return [...due.filter(Boolean), ...paid];
  }

  const find = async (uid, id) => (await myRows(uid)).find((r) => idOf(r) === id);

  /** A Stripe page for this bill, made by the payment service from the amount on the claim. The app sends no amount. */
  async function pay(uid, id, ip) {
    const row = await find(uid, id);
    if (!row) return { status: 404, error: "We can't find that bill. Please call us." };
    if (isPaid(row)) return { status: 409, error: "This balance has already been paid." };
    if (!isOwed(row)) return { status: 409, error: "This bill can't be paid in the app right now. Please call us." };
    const res = await call("/api/create-checkout-session", { method: "POST", jwt: await open(row, ip), ip, timeoutMs: 25_000 });
    if (res.status === 200 && isStripeUrl(res.data.checkoutUrl)) return { status: 200, url: res.data.checkoutUrl };
    // The host only: the rest of a checkout address is the patient's.
  const host = (() => { try { return new URL(res.data.checkoutUrl).hostname; } catch { return "none"; } })();
  log(`[bills] checkout for item ${row.itemId} refused: ${res.status}, host ${host}`);
    if ([400, 409].includes(res.status) && res.data.error) return { status: 409, error: res.data.error };
    return { status: 503, error: "We couldn't open the payment page. Nothing was charged. Please try again." };
  }

  /** The page's "Questions?" box: saved on the claim, where staff already look for it. */
  async function ask(uid, id, message, ip) {
    const text = String(message || "").trim().slice(0, 2000);
    if (!text) return { status: 400, error: "Please type a message first." };
    const row = await find(uid, id);
    if (!row) return { status: 404, error: "We can't find that bill. Please call us." };
    const res = await call("/api/send-message", { method: "POST", jwt: await open(row, ip), ip, body: { message: text } });
    return res.status === 200 ? { status: 200, success: true } : { status: 503, error: "We couldn't send that. Please try again." };
  }

  /**
   * "Pay over time". Staff decide on plans and set them up (Send Invoice → Payment plan); this only asks, with the two
   * things they need to fill in: how many payments, and the patient's own email, which Stripe requires.
   */
  async function requestPlan(uid, id, body, ip) {
    const payments = Number(body?.payments), email = String(body?.email || "").trim().slice(0, 120);
    if (!Number.isInteger(payments) || payments < 2 || payments > 12) return { status: 400, error: "Choose how many payments you'd like." };
    if (!EMAIL.test(email)) return { status: 400, error: "Enter your email address. Payment reminders go there." };
    const row = await find(uid, id);
    if (!row) return { status: 404, error: "We can't find that bill. Please call us." };
    if (isPaid(row) || !isOwed(row) || onPlan(row)) return { status: 409, error: "This bill can't be put on a payment plan. Please call us." };
    return ask(uid, id, `PAYMENT PLAN REQUEST from the app: ${payments} monthly payments. Email for the plan: ${email}`, ip);
  }

  return { enabled, list, pay, ask, requestPlan };
}

module.exports = { createBills, planProgress, isOwed, friendlyInsurer, isStripeUrl, isOurPage, onPlan, isPaid, OWED_GROUPS, FAILED };
