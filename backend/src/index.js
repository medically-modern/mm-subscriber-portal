const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const { RedisStore } = require("rate-limit-redis");
const cookieParser = require("cookie-parser");
const { issueSession, requestMagicLink, verifyMagicLink, requireAuth, logout, COOKIE_OPTIONS } = require("./auth");
const { findPatientsByPhone, findOrderRows, findBillRows, getPatientData, appendHelpMessage, updatePatientData, appendPatientNote, pauseSubscription, initWriteQueue } = require("./monday");
const { queueHealthCheck } = require("./queue");
const { redis, getCachedPatientData, cachePatientData, invalidatePatientCache, healthCheck } = require("./redis");
const { alertNow, onceEvery, safeError, missingSettings, installCrashAlerts } = require("./alertWatch");

// A crash pushes one alert with its error, then exits 1 as before (alertWatch.js).
installCrashAlerts();
const alertOncePerHour = onceEvery();

// Sign-in for the patient iPhone app: a texted code plus date of birth (loginCode.js).
const { createLoginCode } = require("./loginCode");
const { reviewRoutes } = require("./reviewAccount");
const { createOrders, FAILED: ORDERS_FAILED } = require("./orders");
const { createBills, FAILED: BILLS_FAILED } = require("./bills");
const bills = createBills({ getPatient: getPatientData, findBillRows, secret: () => process.env.JWT_SECRET });
const orders = createOrders({ findOrderRows, secret: () => process.env.JWT_SECRET });
const { sendSMS } = require("./sms");
const loginCode = createLoginCode({
  redis, findPatients: findPatientsByPhone, sendSMS, issueSession: (uid) => issueSession(uid).jwt,
  alert: alertNow, alertOnce: onceEvery(), safeError, secret: () => process.env.JWT_SECRET,
});

/* A patient's change (profile, note, pause, request) that failed: they saw an error and may or may not try again.
   Once per route an hour; the route only, never the patient. */
function patientChangeFailed(route, err, detail) {
  if (!alertOncePerHour(`change:${route}`)) return;
  alertNow({
    kind: "patient-change-failed", level: "warn", what: `a patient's ${route} was not saved`,
    impact: "The patient saw an error (or a partial save); if they don't try again, the change or request never reaches the team. Others this hour on this route are not alerted.",
    check: "Railway logs for mm-patient-portal ([api]); Monday's status and GET /health (redis, queue)",
    detail: detail || `Error: ${safeError(err)}`,
  });
}

const app = express();

// ─── Security headers ───
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      ...helmet.contentSecurityPolicy.getDefaultDirectives(),
      "script-src": ["'self'"],
      "style-src": ["'self'", "https:", "'unsafe-inline'"],
      "font-src": ["'self'", "https:", "data:"],
      "img-src": ["'self'", "data:", "https:"],
    },
  },
}));

// ─── CORS — GitHub Pages frontend → Railway backend ───
const ALLOWED_ORIGINS = [
  "https://medically-modern.github.io",
  "https://portal.medicallymodern.com",
  process.env.PORTAL_URL,
].filter(Boolean);

app.use(cors({
  origin(origin, cb) {
    // Allow no-origin requests (mobile apps, curl)
    if (!origin) return cb(null, true);
    if (ALLOWED_ORIGINS.some((o) => origin.startsWith(o))) return cb(null, true);
    cb(new Error("Not allowed by CORS"));
  },
  credentials: true,  // Required for cookies
}));

app.use(express.json());
app.use(cookieParser());

// Trust Railway proxy for rate limiting
app.set("trust proxy", 1);

// ─── Rate limiters (Redis-backed for horizontal scaling) ───
const redisStore = (prefix) => new RedisStore({ sendCommand: (...args) => redis.call(...args), prefix: `rl:${prefix}:` });
const globalLimiter = rateLimit({ windowMs: 60_000, max: 60, standardHeaders: true, legacyHeaders: false, store: redisStore("global") });
const authLimiter = rateLimit({ windowMs: 60_000, max: 10, standardHeaders: true, legacyHeaders: false, store: redisStore("auth") });
const apiLimiter = rateLimit({ windowMs: 60_000, max: 30, standardHeaders: true, legacyHeaders: false, store: redisStore("api") });

app.use(globalLimiter);

// ─── Health check ───
app.get("/health", async (req, res) => {
  const redisOk = await healthCheck();
  const queue = queueHealthCheck();
  res.json({ status: "ok", redis: redisOk ? "connected" : "disconnected", queue, friday: require("./monday").fridayForward.status(), friday_shadow: require("./monday").fridayShadow.health(), timestamp: new Date().toISOString() });
});

// ─── Frontend config (public, non-sensitive keys only) ───
app.get("/api/config", (req, res) => {
  res.json({
    googleMapsKey: process.env.GOOGLE_MAPS_API_KEY || null,
  });
});

// ═══════════════════════════════════════════════════════
// AUTH ROUTES
// ═══════════════════════════════════════════════════════

// POST /auth/request-link — Send magic link SMS
app.post("/auth/request-link", authLimiter, async (req, res) => {
  try {
    const { phone } = req.body;
    if (!phone) {
      return res.status(400).json({ error: "Phone number required" });
    }

    const result = await requestMagicLink(phone);
    if (result.error) {
      return res.status(result.status).json({ error: result.error });
    }

    res.json({ message: result.message });
  } catch (err) {
    console.error("[auth] Error requesting magic link:", err.message);
    res.status(500).json({ error: "Something went wrong. Please try again." });
  }
});

// GET /auth/verify/:token — Verify magic link, issue session cookie
app.get("/auth/verify/:token", async (req, res) => {
  try {
    const { token } = req.params;
    const result = await verifyMagicLink(token);

    if (result.error) {
      return res.status(result.status).json({ error: result.error });
    }

    // Set httpOnly session cookie (works same-origin)
    res.cookie("session", result.jwt, COOKIE_OPTIONS);

    // Also return token in body for cross-origin (GitHub Pages → Railway)
    // Frontend stores in sessionStorage and sends via Authorization header
    res.json({ success: true, uid: result.uid, token: result.jwt });
  } catch (err) {
    console.error("[auth] Error verifying token:", err.message);
    res.status(500).json({ error: "Something went wrong. Please try again." });
  }
});

// POST /auth/request-code — Text the iPhone app's 6-digit sign-in code
app.post("/auth/request-code", authLimiter, async (req, res) => {
  try {
    const result = await loginCode.requestCode(req.body?.phone);
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.json({ message: result.message });
  } catch (err) {
    console.error("[auth] Error requesting sign-in code:", safeError(err));
    res.status(500).json({ error: "Something went wrong. Please try again." });
  }
});

// POST /auth/verify-code — Code + date of birth → session token for the app (Authorization header, no cookie)
app.post("/auth/verify-code", authLimiter, async (req, res) => {
  try {
    const { phone, code, dob } = req.body || {};
    const result = await loginCode.verifyCode(phone, code, dob);
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.json({ token: result.token });
  } catch (err) {
    console.error("[auth] Error verifying sign-in code:", safeError(err));
    res.status(500).json({ error: "Something went wrong. Please try again." });
  }
});

// POST /auth/logout — Blacklist session, clear cookie
app.post("/auth/logout", requireAuth, async (req, res) => {
  try {
    const jwt = require("jsonwebtoken");
    const sessionToken = req.cookies?.session || req.headers.authorization?.slice(7);
    const decoded = jwt.decode(sessionToken);
    if (decoded?.jti && decoded?.exp) {
      await logout(decoded.jti, decoded.exp);
    }

    res.clearCookie("session", { ...COOKIE_OPTIONS, maxAge: 0 });
    res.json({ success: true });
  } catch (err) {
    console.error("[auth] Logout error:", err.message);
    res.clearCookie("session", { ...COOKIE_OPTIONS, maxAge: 0 });
    res.json({ success: true });
  }
});

// GET /auth/check — Check if session is valid (no data, just auth status)
app.get("/auth/check", requireAuth, (req, res) => {
  res.json({ authenticated: true, uid: req.uid });
});

// ═══════════════════════════════════════════════════════
// PATIENT API ROUTES (all require auth)
// ═══════════════════════════════════════════════════════

// GET /api/me — Full patient profile + subscription data
app.get("/api/me", apiLimiter, requireAuth, reviewRoutes, async (req, res) => {
  try {
    // Try cache first
    let data = await getCachedPatientData(req.uid);
    if (!data) {
      data = await getPatientData(req.uid);
      if (!data) {
        return res.status(404).json({ error: "Patient not found" });
      }
      // Cache for 15 minutes — most patient data changes infrequently
      await cachePatientData(req.uid, data, 900);
    }

    // Strip internal fields before sending to client
    const { itemId, ...safeData } = data;
    res.json(safeData);
  } catch (err) {
    console.error("[api] Error fetching patient data:", err.message);
    res.status(500).json({ error: "Unable to load your data. Please try again." });
  }
});

// POST /api/me/refresh — Force cache refresh
app.post("/api/me/refresh", apiLimiter, requireAuth, reviewRoutes, async (req, res) => {
  try {
    await invalidatePatientCache(req.uid);
    const data = await getPatientData(req.uid);
    if (!data) {
      return res.status(404).json({ error: "Patient not found" });
    }
    await cachePatientData(req.uid, data, 900);

    const { itemId, ...safeData } = data;
    res.json(safeData);
  } catch (err) {
    console.error("[api] Error refreshing patient data:", err.message);
    res.status(500).json({ error: "Unable to refresh your data. Please try again." });
  }
});

// POST /api/me/update — Update patient fields in Monday
app.post("/api/me/update", apiLimiter, requireAuth, reviewRoutes, async (req, res) => {
  try {
    const updates = req.body;
    if (!updates || Object.keys(updates).length === 0) {
      return res.status(400).json({ error: "No updates provided" });
    }
    console.log("[api] Update request for UID", req.uid, "fields:", Object.keys(updates).join(", "));
    const result = await updatePatientData(req.uid, updates);
    // Invalidate cache so next load gets fresh data
    await invalidatePatientCache(req.uid);

    if (result.partial) {
      patientChangeFailed("profile update", null, `${result.failures.length} of ${result.saved + result.failures.length} fields failed: ${result.failures.map((f) => String(f).split(":")[0]).join(", ")}`);
      // Some fields saved, some failed — tell user which ones
      const failedNames = result.failures.map((f) => f.split(":")[0]);
      return res.status(207).json({
        success: false,
        message: `Saved ${result.saved} field(s), but ${result.failures.length} had issues.`,
        failures: result.failures,
        failedFields: failedNames,
      });
    }

    res.json({ success: true, message: "Changes saved!" });
  } catch (err) {
    console.error("[api] Update error:", err.message, err.stack);
    patientChangeFailed("profile update", err);
    res.status(500).json({ error: "Failed to save changes. Please try again." });
  }
});

// POST /api/me/note — Append note to Patient Portal Notes column
app.post("/api/me/note", apiLimiter, requireAuth, reviewRoutes, async (req, res) => {
  try {
    const { note } = req.body;
    if (!note || !note.trim()) {
      return res.status(400).json({ error: "Note is required" });
    }
    await appendPatientNote(req.uid, note.trim());
    res.json({ success: true, message: "Note saved!" });
  } catch (err) {
    console.error("[api] Note error:", err.message);
    patientChangeFailed("note", err);
    res.status(500).json({ error: "Failed to save note. Please try again." });
  }
});

// POST /api/me/pause — Pause subscription (flip status + append note)
app.post("/api/me/pause", apiLimiter, requireAuth, reviewRoutes, async (req, res) => {
  try {
    const { reason } = req.body;
    if (!reason || !reason.trim()) {
      return res.status(400).json({ error: "Please provide a reason for pausing." });
    }
    await pauseSubscription(req.uid, reason.trim());
    await invalidatePatientCache(req.uid);
    res.json({ success: true, message: "Your subscription has been paused." });
  } catch (err) {
    console.error("[api] Pause error:", err.message);
    patientChangeFailed("pause", err);
    res.status(500).json({ error: "Failed to pause subscription. Please try again." });
  }
});

// POST /api/me/request — Submit a patient message or request (Patient Help Message, as the reorder form)
app.post("/api/me/request", apiLimiter, requireAuth, reviewRoutes, async (req, res) => {
  try {
    const { type, details } = req.body;

    const allowedTypes = ["pause", "resume", "change_subscription", "update_info", "question", "delete_account"];
    if (!type || !allowedTypes.includes(type)) {
      return res.status(400).json({ error: "Invalid request type" });
    }
    if (!details || details.length > 1000) {
      return res.status(400).json({ error: "Details required (max 1000 chars)" });
    }

    // The topic staff see above the patient's words. A question has none, as on the reorder form.
    const topics = {
      pause: "Pause Subscription",
      resume: "Resume Subscription",
      change_subscription: "Change Subscription",
      update_info: "Update Information",
      question: "",
      delete_account: "Delete App Account", // Apple 5.1.1(v): the app offers deletion; the team handles what the law lets us delete
    };

    await appendHelpMessage(req.uid, String(details).trim(), topics[type]);

    // Invalidate cache so next load shows fresh data
    await invalidatePatientCache(req.uid);

    res.json({ success: true, message: "Your request has been submitted. Our team will review it shortly." });
  } catch (err) {
    console.error("[api] Error creating patient request:", err.message);
    patientChangeFailed("request", err);
    res.status(500).json({ error: "Unable to submit your request. Please try again." });
  }
});

// ═══════════════════════════════════════════════════════
// ORDERS IN THE APP (orders.js): through reorder-patient-form. Off unless REORDER_API_URL is set.
// ═══════════════════════════════════════════════════════

function orderAnswerFailed(detail) {
  if (!alertOncePerHour("app-order-answer")) return;
  alertNow({
    kind: "app-order-answer-failed", level: "warn", what: "an order answer from the app was not saved",
    impact: "The patient saw an error; if they don't try again or use their texted link, the order is not confirmed. Others this hour are not alerted.",
    check: "Railway logs for mm-patient-portal ([orders]) and reorder-patient-form ([api] Submit); GET /health on both",
    detail,
  });
}

app.get("/api/orders", apiLimiter, requireAuth, reviewRoutes, async (req, res) => {
  try {
    res.json({ orders: await orders.list(req.uid, req.ip) });
  } catch (err) {
    console.error("[orders] list failed:", safeError(err));
    res.status(503).json({ error: ORDERS_FAILED });
  }
});

app.get("/api/orders/:id/estimate", apiLimiter, requireAuth, reviewRoutes, async (req, res) => {
  try {
    res.json({ estimate: await orders.estimate(req.uid, req.params.id, parseInt(req.query.boxes, 10) || 0, req.ip) });
  } catch (err) {
    console.error("[orders] estimate failed:", safeError(err));
    res.json({ estimate: null }); // as on the web form: no number rather than an error
  }
});

app.post("/api/orders/:id/answer", apiLimiter, requireAuth, reviewRoutes, async (req, res) => {
  try {
    const { status, ...body } = await orders.answer(req.uid, req.params.id, req.body, req.ip);
    res.status(status).json(body);
    if (status >= 500) orderAnswerFailed(`Answered ${status}`);
    else if (status === 200) await invalidatePatientCache(req.uid).catch(() => {});
  } catch (err) {
    console.error("[orders] answer failed:", safeError(err));
    orderAnswerFailed(`Error: ${safeError(err)}`);
    res.status(503).json({ error: ORDERS_FAILED });
  }
});

// ═══════════════════════════════════════════════════════
// BILLS IN THE APP (bills.js): through coins-form-payment. Off unless BILLING_API_URL is set.
// ═══════════════════════════════════════════════════════

function billRoute(what, run) {
  return async (req, res) => {
    try {
      const { status = 200, ...body } = await run(req);
      res.status(status).json(body);
    } catch (err) {
      console.error(`[bills] ${what} failed:`, safeError(err));
      if (alertOncePerHour(`app-bills:${what}`)) {
        alertNow({
          kind: "app-bills-failed", level: "warn", what: `bills in the app: ${what} failed`,
          impact: "A patient could not see or pay a bill in the app. Nothing was charged. The texted pay link still works. Others this hour are not alerted.",
          check: "Railway logs for mm-patient-portal ([bills]); GET /health on coins-form-payment", detail: `Error: ${safeError(err)}`,
        });
      }
      res.status(503).json({ error: BILLS_FAILED });
    }
  };
}

app.get("/api/bills", apiLimiter, requireAuth, reviewRoutes, billRoute("list", async (req) => ({ enabled: bills.enabled(), bills: await bills.list(req.uid, req.ip) })));
app.post("/api/bills/:id/pay", apiLimiter, requireAuth, reviewRoutes, billRoute("pay", (req) => bills.pay(req.uid, req.params.id, req.ip)));
app.post("/api/bills/:id/plan-request", apiLimiter, requireAuth, reviewRoutes, billRoute("plan request", (req) => bills.requestPlan(req.uid, req.params.id, req.body, req.ip)));
app.post("/api/bills/:id/question", apiLimiter, requireAuth, reviewRoutes, billRoute("question", (req) => bills.ask(req.uid, req.params.id, req.body?.message, req.ip)));

// ─── Start server ───
const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`[portal-api] Patient portal backend running on port ${PORT}`);
  // Initialize write queue after server is listening
  initWriteQueue();
  // Without these no patient can sign in or save a change: say so at startup (names only).
  const missing = missingSettings();
  if (missing.length) {
    console.error(`[startup] Missing required settings: ${missing.join(", ")}`);
    alertNow({
      kind: "started-without-settings", level: "error", what: "started without required settings",
      impact: "Patients cannot sign in (login texts) or save changes until the variables are set.",
      check: "The Railway variables of mm-patient-portal (names in the alert; Josh changes them)",
      detail: `Missing: ${missing.join(", ")}`,
    });
  }
});
