// ─── The account Apple's App Review signs in with ───
//
// App Review needs a working login (guideline 2.1) and can't receive our texts. With REVIEW_LOGIN_PHONE,
// REVIEW_LOGIN_CODE and REVIEW_LOGIN_DOB all set (Railway variables, never in this public repo) that one phone signs
// in with that fixed code, as the made-up patient below. Any of them unset = off, and sessions already issued stop
// working. It must be a number no patient has: use a fictional one such as (555) 555-01xx.
//
// The made-up patient never reaches Monday, RingCentral or the cache: reviewRoutes answers every /api/me route itself.
// The account is disclosed to Apple in the review notes.

const REVIEW_UID = "app-review";

const day = (offset) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

function reviewPatient() {
  return {
    name: "Jordan Sample", group: "Active", status: "Active", nextOrder: day(18), subscription: "Sensors & Supplies",
    phone: "5555550142", email: "jordan@example.com", address: "100 Example Street, Apt 4B, New York, NY 10001",
    primaryInsurance: "Aetna", memberId1: "SAMPLE-0001", mnExpiry: day(52),
    sensorsType: "Dexcom G7", suppliesType: "t:slim", infusionSet1: "AutoSoft 90 6 mm 23\"", infQty1: "3",
    doctorName: "Dr. Riley Example", doctorPhone: "5555550177",
  };
}

const reviewOrder = () => ({
  id: "review-order", state: "open", shipDate: day(18),
  sensor: { name: "Dexcom G7", backordered: false },
  sets: [{ slot: 1, name: "AutoSoft 90 6 mm 23\"", backordered: false, qty: 3 }],
  cartridges: { name: "t:slim", backordered: false, qty: 3 },
  maxBoxes: 3, address: "100 Example Street, Apt 4B, New York, NY 10001", insurance: "Aetna",
  insuranceWarning: false, supplyDays: 90, changeLink: "",
});

const reviewBills = () => [
  { id: "review-bill", state: "due", dos: day(-40), insurer: "Aetna", total: 58, plan: null, deductible: 0,
    lines: [{ name: "CGM sensors", insurancePaid: 522, patientOwes: 58 }, { name: "Infusion sets", insurancePaid: 310, patientOwes: 0 }] },
  { id: "review-plan", state: "plan", dos: day(-75), insurer: "Aetna", total: 120, deductible: 0,
    plan: { paid: 1, payments: 3, paidAmount: 40, total: 120, nextAmount: 40, nextDate: day(9), pastDue: false },
    lines: [{ name: "CGM sensors", insurancePaid: 480, patientOwes: 120 }] },
  { id: "review-paid", state: "paid", dos: day(-130), total: 44.75, paidDate: day(-98), receiptLink: "" },
];

/** {phone, code, dob} when the account is switched on, else null. */
function reviewLogin(env = process.env) {
  const phone = String(env.REVIEW_LOGIN_PHONE || "").replace(/\D/g, "");
  const code = String(env.REVIEW_LOGIN_CODE || "").trim();
  const dob = String(env.REVIEW_LOGIN_DOB || "").trim();
  return phone.length === 10 && /^\d{6}$/.test(code) && dob ? { phone, code, dob } : null;
}

/** Goes after requireAuth on every /api/me, /api/orders and /api/bills route: answers for the review account, passes everyone else on. */
function reviewRoutes(req, res, next) {
  if (req.uid !== REVIEW_UID) return next();
  if (!reviewLogin()) return res.status(401).json({ error: "Session expired" });
  if (req.path === "/api/bills") return res.json({ enabled: true, bills: reviewBills() });
  if (/^\/api\/bills\/[^/]+\/pay$/.test(req.path)) return res.status(409).json({ error: "This is the review account, so it can't be charged. For a patient, this opens Stripe's payment page." });
  if (req.path === "/api/orders") return res.json({ orders: [reviewOrder()] });
  if (req.path.startsWith("/api/orders/") && req.method === "GET") return res.json({ estimate: { text: "$58.00", note: "" } });
  if (req.path.startsWith("/api/orders/")) {
    const weeks = Math.min(Math.max(Number(req.body?.postponeWeeks) || 0, 0), 4);
    return res.json({ answer: weeks ? "postponed" : "confirmed", shipDate: day(18 + weeks * 7), message: "Done." });
  }
  if (req.method === "GET" || req.path === "/api/me/refresh") return res.json(reviewPatient());
  return res.json({ success: true, message: "Done." });
}

module.exports = { REVIEW_UID, reviewLogin, reviewPatient, reviewRoutes };
