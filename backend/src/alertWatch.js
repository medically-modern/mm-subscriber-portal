// ─── Alerts for failures that used to reach only the log ───
//
// §5.134 step 4 in command-center-test, "fill the silences" (Josh, 2026-12-07:
// "make sure that any major errors aren't hidden and all notified through this
// system"). Ported from email-service src/alertWatch.js.
//
//   installCrashAlerts  an uncaught exception or unhandled rejection pushes one
//                       alert, then the process exits 1 exactly as Node would.
//   onceEvery           one alert per key per window (per item, per route).
//   missingSettings     the required Railway variables that are unset (names only).
//   safeError           an error message safe for a push.
//   alertNow            fire-and-forget postAlert: never throws, never awaited.
//
// Nothing here changes what the service does: every caller still answers,
// retries and writes exactly as before. No patient data: Monday item ids only,
// never a name, phone, email or UID.

const { postAlert } = require("./alerts");

const HOUR = 60 * 60 * 1000;

/** An error message safe for a push: no emails, no formatted phone numbers, 200 characters at most. */
function safeError(error) {
  return String((error && error.message) ?? error ?? "unknown error")
    .replace(/\S+@\S+\.\S+/g, "<email>")
    // Formatted phones and +1 numbers only: a bare 10/11-digit run is how Monday item ids look.
    .replace(/(?<!\d)(?:\+1[\s.-]?)?(?:\(\d{3}\)\s?|\d{3}[\s.-])\d{3}[\s.-]\d{4}(?!\d)/g, "<phone>")
    .replace(/\+1\d{10}(?!\d)/g, "<phone>")
    .slice(0, 200);
}

/** Send one alert without waiting for it; never throws into the caller. */
function alertNow(alert, send = postAlert) {
  try {
    Promise.resolve(send(alert)).catch((e) => console.error("[alerts] push failed:", e && e.message));
  } catch (e) {
    console.error("[alerts] push failed:", e && e.message);
  }
}

/** true the first time a key is seen in each window. Keeps at most `max` keys. */
function onceEvery(windowMs = HOUR, now = Date.now, max = 5000) {
  const last = new Map();
  return (key) => {
    const t = now();
    const prev = last.get(key);
    if (prev != null && t - prev < windowMs) return false;
    last.delete(key);
    last.set(key, t);
    if (last.size > max) last.delete(last.keys().next().value);
    return true;
  };
}

/** The settings without which no patient can sign in or save a change (names only). */
const REQUIRED_SETTINGS = ["MONDAY_TOKEN", "JWT_SECRET", "REDIS_URL", "RC_SERVER_URL", "RC_CLIENT_ID", "RC_CLIENT_SECRET", "RC_JWT", "RC_FROM_NUMBER"];
function missingSettings(env = process.env) {
  return REQUIRED_SETTINGS.filter((name) => !String(env[name] || "").trim());
}

/** Push one alert before the process dies, then exit 1, exactly as Node would have. */
function installCrashAlerts({ send = postAlert, exit = (code) => process.exit(code), timeoutMs = 4000, proc = process } = {}) {
  let crashing = false;
  const onCrash = (what) => async (error) => {
    console.error(`[crash] ${what}:`, error && (error.stack || error.message || error));
    if (crashing) return;
    crashing = true;
    try {
      await Promise.race([
        Promise.resolve().then(() => send({
          kind: "process-crashed", level: "error", what: `crashed (${what})`,
          impact: "Work in flight was dropped: a patient's save or sign-in request being handled.",
          check: "Railway logs for mm-patient-portal just before the alert (the stack), then GET /health",
          detail: `The process is exiting; Railway restarts it.\nError: ${safeError(error)}`,
          tags: ["rotating_light"],
        })).catch(() => {}),
        new Promise((resolve) => { const t = setTimeout(resolve, timeoutMs); if (t.unref) t.unref(); }),
      ]);
    } finally {
      exit(1);
    }
  };
  proc.on("uncaughtException", onCrash("uncaught exception"));
  proc.on("unhandledRejection", onCrash("unhandled promise rejection"));
}

module.exports = { HOUR, safeError, alertNow, onceEvery, REQUIRED_SETTINGS, missingSettings, installCrashAlerts };
