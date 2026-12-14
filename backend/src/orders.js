// ─── Orders in the app ───
//
// A subscriber answers an open reorder from the app instead of the texted link. This file decides nothing about orders:
// reorder-patient-form owns the link gate, the double-submit lock, the Monday writes, the estimate and the confirmation
// text. We read the patient's own REORDER_TOKEN (the one in their text) and use that service exactly as its web form does.
// Nothing in reorder-patient-form changed for this.
//
// OFF unless REORDER_API_URL is set, and then only for rows appMayUse allows (appAccess.js). Use the private address:
// that service limits requests per IP, and only over the private network can we pass on the patient's own.

const crypto = require("crypto");
const { appMayUse } = require("./appAccess");

const FAILED = "We couldn't load your order just now. Please try again in a few minutes, or call us.";
const UNSURE = "We couldn't tell whether that was saved. Please try again: it won't be sent twice.";

const norm = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || "");
const addDays = (date, n) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const qty = (v, fallback) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 ? n : fallback; };

/** The same rule as the web form (docs/app.js isHighCapInsurance): boxes of infusion sets in one order. */
function maxBoxes(insurance) {
  const i = norm(insurance);
  return (i.includes("anthem") && i.includes("commercial")) || (i.includes("horizon") && i.includes("bcbs")) ? 9 : 3;
}

/** What the app shows, from the reorder form's /api/me and /api/order-options. */
function toOpenOrder(id, me, options, link) {
  const stock = options?.productStatus || {};
  const product = (group, name) => ({ name, backordered: stock[`${group}::${norm(name)}`] === "backordered" });
  const sets = [];
  if (me.infusionSet1) sets.push({ slot: 1, ...product("Infusion Sets", me.infusionSet1), qty: qty(me.infQty1, 3) });
  if (me.infusionSet2) sets.push({ slot: 2, ...product("Infusion Sets", me.infusionSet2), qty: qty(me.infQty2, 0) });
  return {
    id, state: "open", shipDate: isDate(me.nextOrder) ? me.nextOrder : "",
    sensor: me.sensorsType ? product("CGM Sensors", me.sensorsType) : null,
    sets,
    cartridges: me.suppliesType ? { ...product("Cartridges", me.suppliesType), qty: Math.min(Math.max(qty(me.cartridgeQty, 3), 1), 3) } : null,
    maxBoxes: maxBoxes(me.primaryInsurance),
    address: me.address || "", insurance: me.primaryInsurance || "",
    // The form hides the estimate and asks for new insurance on these.
    insuranceWarning: ["inactive", "medicare advantage"].includes(norm(me.activeStatus)),
    supplyDays: norm(me.primaryInsurance).includes("medicaid") ? 60 : 90,
    changeLink: link, // the patient's own texted link: switching products stays on the web form, which knows what fits which pump
  };
}

/** The app's answer → the web form's submission (docs/app.js buildSubmission), or { error }. */
function toSubmission(answer, me) {
  const weeks = Number(answer?.postponeWeeks ?? 0);
  if (!Number.isInteger(weeks) || weeks < 0 || weeks > 4) return { error: "Choose a delay of 1 to 4 weeks." };
  const shipDate = isDate(me.nextOrder) ? me.nextOrder : null;
  if (weeks && !shipDate) return { error: "Your order has no ship date to move yet. Please call us." };

  const orderChanges = {};
  const whole = (v) => Number.isInteger(v) && v >= 0;
  if (me.infusionSet1 || me.infusionSet2) {
    const q1 = me.infusionSet1 ? answer.infQty1 : 0, q2 = me.infusionSet2 ? answer.infQty2 : 0;
    const max = maxBoxes(me.primaryInsurance);
    if (!whole(q1) || !whole(q2) || (me.infusionSet1 && q1 < 1) || q1 + q2 < 1 || q1 + q2 > max) return { error: `Choose 1 to ${max} boxes of infusion sets.` };
    if (me.infusionSet1) orderChanges.infQty1 = q1;
    if (me.infusionSet2) orderChanges.infQty2 = q2;
  }
  if (me.suppliesType) {
    if (!whole(answer.cartridgeQty) || answer.cartridgeQty < 1 || answer.cartridgeQty > 3) return { error: "Choose 1 to 3 boxes of cartridges." };
    orderChanges.cartridgeQty = answer.cartridgeQty;
  }

  const submission = { response: weeks ? "delay" : "confirm", currentOrderDate: shipDate, isAnthemOrCigna: maxBoxes(me.primaryInsurance) === 9, orderChanges, insuranceResponse: "confirmed" };
  if (weeks) {
    submission.indefinite = false;
    submission.newOrderDate = addDays(shipDate, weeks * 7);
    submission.delayLessThan20Days = Date.parse(`${submission.newOrderDate}T12:00:00Z`) - Date.now() < 20 * 86_400_000;
  }
  const carrier = String(answer.insurance?.carrier || "").trim().slice(0, 80), memberId = String(answer.insurance?.memberId || "").trim().slice(0, 40);
  if (carrier || memberId) {
    if (!carrier || !memberId) return { error: "Enter your new insurance company and member ID." };
    Object.assign(submission, { insuranceResponse: "changed", newInsuranceType: carrier, newMemberId: memberId });
  }
  return { submission };
}

/** The form's number and words (docs/app.js renderOopEstimate). null: show nothing. Never calculated here. */
function toEstimate(res) {
  if (!res?.ok || res.hidden || res.kind === "hidden" || !res.text) return null;
  let note = "";
  if (res.kind === "zero") note = "Your plan covers these supplies in full.";
  else if (res.kind === "needBenefits") note = "We're still confirming a few details with your insurance. We'll let you know before anything is charged.";
  else if (res.kind === "range") note = "Your plan reports more than one possible rate, so this is a range.";
  if (res.quantityAware === false && res.kind !== "needBenefits") note += `${note ? " " : ""}Based on your current order; changing quantities may change this.`;
  return { text: res.text, note };
}

/** findOrderRows(uid): the patient's rows as {itemId, name, status, nextOrder, token, response, link}. */
function createOrders({ findOrderRows, secret, env = process.env, fetchImpl = (...a) => fetch(...a), log = console.log }) {
  const base = () => String(env.REORDER_API_URL || "").trim().replace(/\/+$/, "");
  const enabled = () => Boolean(base());
  // A row's id in the app: Monday ids stay inside.
  const idOf = (row) => crypto.createHmac("sha256", secret()).update(`order:${row.itemId}`).digest("hex").slice(0, 20);

  async function call(path, { method = "GET", jwt, ip, body, key, timeoutMs = 15_000 } = {}) {
    const res = await fetchImpl(`${base()}${path}`, {
      method, signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "content-type": "application/json", ...(ip ? { "x-forwarded-for": ip } : {}),
        ...(jwt ? { authorization: `Bearer ${jwt}` } : {}), ...(key ? { "x-idempotency-key": key } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  }

  const allowedRows = async (uid) => (await findOrderRows(uid)).filter((r) => appMayUse({ name: r.name, uid }, env));

  /** open (with a session), answered, or waiting (no link yet, or the gate closed it). */
  async function openRow(row, ip) {
    if (!/^[0-9a-f]{64}$/i.test(row.token || "")) return { state: "waiting" };
    const { status, data } = await call(`/auth/verify/${row.token}`, { ip });
    if (data.success && data.token) return { state: "open", jwt: data.token };
    if (data.alreadySubmitted) return { state: "answered" };
    if (status === 429 || status >= 500) throw new Error(`reorder service answered ${status}`);
    return { state: "waiting" };
  }

  async function list(uid, ip) {
    if (!enabled()) return [];
    const rows = await allowedRows(uid);
    return Promise.all(rows.map(async (row) => {
      const id = idOf(row), shipDate = isDate(row.nextOrder) ? row.nextOrder : "";
      const opened = await openRow(row, ip);
      if (opened.state === "open") {
        const [me, options] = await Promise.all([call("/api/me", { jwt: opened.jwt, ip }), call("/api/order-options", { jwt: opened.jwt, ip })]);
        if (me.status !== 200) throw new Error(`reorder /api/me answered ${me.status}`);
        return toOpenOrder(id, me.data, options.status === 200 ? options.data : null, row.link);
      }
      const r = norm(row.response);
      return { id, state: opened.state, shipDate, ...(opened.state === "answered" ? { answer: r.includes("confirm") ? "confirmed" : r.includes("delay") ? "postponed" : "other" } : {}) };
    }));
  }

  const find = async (uid, id) => (enabled() ? (await allowedRows(uid)).find((r) => idOf(r) === id) : null);

  async function estimate(uid, id, boxes, ip) {
    const row = await find(uid, id);
    const opened = row && (await openRow(row, ip));
    if (opened?.state !== "open") return null;
    const me = await call("/api/me", { jwt: opened.jwt, ip });
    // The form shows none for these (docs/app.js updateOop, oopEstimateKey).
    if (me.status !== 200 || !me.data.primaryInsurance || me.data.primaryInsurance === "Horizon BCBS" || ["inactive", "medicare advantage"].includes(norm(me.data.activeStatus))) return null;
    const query = (me.data.infusionSet1 || me.data.infusionSet2) && boxes >= 1 && boxes <= 9 ? `?infusionSets=${boxes}` : "";
    const res = await call(`/api/oop-estimate${query}`, { jwt: opened.jwt, ip });
    return res.status === 200 ? toEstimate(res.data) : null;
  }

  async function answer(uid, id, body, ip) {
    const key = String(body?.key || "");
    if (!/^[\w-]{16,64}$/.test(key)) return { status: 400, error: "Please update the app and try again." };
    const row = await find(uid, id);
    if (!row) return { status: 404, error: "We can't find that order. Please call us." };
    const opened = await openRow(row, ip);
    if (opened.state === "answered") return { status: 409, error: "Your order has already been submitted. If you need to make changes, please text or call us." };
    if (opened.state !== "open") return { status: 410, error: "This order can't be changed in the app right now. Please text or call us." };
    const me = await call("/api/me", { jwt: opened.jwt, ip });
    if (me.status !== 200) return { status: 503, error: FAILED };
    const { submission, error } = toSubmission(body, me.data);
    if (error) return { status: 400, error };

    let res;
    // Longer than Monday's slowest save. The key makes a retry after a timeout safe.
    try { res = await call("/api/submit", { method: "POST", jwt: opened.jwt, ip, body: submission, key: `app-${key}`, timeoutMs: 45_000 }); } catch (err) {
      log(`[orders] submit for item ${row.itemId} got no answer: ${err.name}`);
      return { status: 503, error: UNSURE };
    }
    if (res.status === 200 && res.data.success) return { status: 200, answer: submission.response === "delay" ? "postponed" : "confirmed", shipDate: submission.newOrderDate || submission.currentOrderDate || "", message: res.data.message };
    log(`[orders] submit for item ${row.itemId} refused: ${res.status}`);
    if (res.status === 207) return { status: 502, error: "Some of your answer couldn't be saved. Please call us at (347) 503-7148 so we can finish it." };
    // Never pass on a 401: it would sign the patient out of the app.
    if ([400, 403, 409, 410].includes(res.status) && res.data.error) return { status: res.status, error: res.data.error };
    return { status: 503, error: UNSURE };
  }

  return { enabled, list, estimate, answer };
}

module.exports = { createOrders, toOpenOrder, toSubmission, toEstimate, maxBoxes, FAILED };
