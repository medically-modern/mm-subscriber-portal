// ─── Sign-in for the patient iPhone app: a texted 6-digit code plus date of birth ───
//
// The web portal's magic link (auth.js) signs in the first patient found for a phone number. Family members can
// share a number, so the app also asks for a date of birth and opens only the one patient who matches both.
//
//   requestCode(phone)           answers the same way, at the same speed, whether or not the phone is known;
//                                the lookup and the text happen after the answer.
//   verifyCode(phone, code, dob) one error for a wrong code, a wrong birth date and an unknown phone.
//
// Codes live in Redis for 10 minutes as an HMAC, allow 5 tries, and work once. Nothing here logs a code, a phone,
// a birth date or a name. Everything outside is passed in, so the tests need no Redis, Monday or RingCentral.

const crypto = require("crypto");
const { appMayUse, isTestRow, isAllowedUid } = require("./appAccess");
const { REVIEW_UID, reviewLogin } = require("./reviewAccount");

const CODE_TTL = 600;            // 10 minutes
const MAX_TRIES = 5;             // per code
const MAX_CODES_PER_HOUR = 5;    // per phone, known or not

const SENT = "If this number is in our system, you'll get a code by text shortly.";
const NO_MATCH = "That code and date of birth don't match. Check both, or request a new code.";

/** 10 US digits, or null. A leading 1 is the country code. */
function usPhone(raw) {
  let d = String(raw ?? "").replace(/\D/g, "");
  if (d.length === 11 && d[0] === "1") d = d.slice(1);
  return d.length === 10 ? d : null;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * A birth date as {y, m, d, short}, or null when it can't be read. Monday's DOB column is free text, so this takes
 * 1/2/1980, 01-02-1980, 01021980, 1980-01-02, 1/2/80, "Jan 2, 1980" and "2 January 1980". Month first, as in the US.
 * short: only two digits of the year were given.
 */
function parseDob(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  let y, m, d, x;
  if ((x = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[t ].*)?$/))) [, y, m, d] = x;
  else if ((x = s.match(/^(\d{1,2})\s*[-/. ]\s*(\d{1,2})\s*[-/. ]\s*(\d{4}|\d{2})$/))) [, m, d, y] = x;
  else if ((x = s.match(/^(\d{2})(\d{2})(\d{4})$/))) [, m, d, y] = x;
  else if ((x = s.match(/^([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/))) { m = MONTHS.indexOf(x[1].slice(0, 3)) + 1; d = x[2]; y = x[3]; }
  else if ((x = s.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]{3,9})\.?,?\s+(\d{4})$/))) { m = MONTHS.indexOf(x[2].slice(0, 3)) + 1; d = x[1]; y = x[3]; }
  else return null;
  const short = String(y).length === 2;
  y = Number(y); m = Number(m); d = Number(d);
  // A real calendar day (2000 stands in for a two-digit year; it was a leap year).
  const t = new Date(Date.UTC(short ? 2000 : y, m - 1, d));
  if (t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return null;
  return { y, m, d, short };
}

/** Whether Monday's birth date is the one the patient entered (which always has a four-digit year). */
function sameDob(stored, entered) {
  if (!stored || !entered || entered.short) return false;
  if (stored.m !== entered.m || stored.d !== entered.d) return false;
  return stored.short ? stored.y === entered.y % 100 : stored.y === entered.y;
}

/**
 * The app is for subscribers (Josh, 2026-12-14): a row on the Subscription board that isn't Not Active. Paused is
 * still a subscriber, who needs the app to ask to resume. Blank is unknown, not inactive, as in the reorder link gate.
 */
const isSubscriber = (p) => Boolean(p.uid) && !/^(not active|dead)$/i.test(String(p.status || "").trim());

/**
 * redis: an ioredis client. findPatients(phone): every Subscription row on that number, as {uid, itemId, name, dob, status}.
 * issueSession(uid): a JWT. alert: alertNow. alertOnce: onceEvery().
 */
function createLoginCode({ redis, findPatients, sendSMS, issueSession, alert, alertOnce, safeError, secret, env = process.env, log = console.log }) {
  const codeKey = (phone) => `logincode:${phone}`;
  const triesKey = (phone) => `logincode_tries:${phone}`;
  const hash = (phone, code) => crypto.createHmac("sha256", secret()).update(`login-code:${phone}:${code}`).digest("hex");

  async function underHourlyLimit(phone) {
    const key = `logincode_rate:${phone}`;
    // NX + EX first, so the counter can never be left without an expiry (which would lock the number out for good).
    await redis.set(key, 0, "EX", 3600, "NX");
    return (await redis.incr(key)) <= MAX_CODES_PER_HOUR;
  }

  async function sendCode(phone) {
    const patients = (await findPatients(phone)).filter((p) => isSubscriber(p) && appMayUse(p, env));
    if (!patients.length) { log("[login-code] requested for a phone with no patient"); return; }
    // The same live-fire gate as the magic link. On a shared number everyone must be a [TEST] row or in APP_ALLOWED_UIDS.
    if (env.PRODUCTION_SMS_ENABLED !== "true" && !patients.every((p) => isTestRow(p.name) || isAllowedUid(p.uid, env))) {
      log("[login-code] SMS disabled: no code made or sent");
      return;
    }
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
    await redis.set(triesKey(phone), 0, "EX", CODE_TTL);
    await redis.set(codeKey(phone), hash(phone, code), "EX", CODE_TTL);
    await sendSMS(phone, `${code} is your Medically Modern sign-in code. It expires in 10 minutes.\n\nDon't share it. We will never call or text to ask for it.`);
    log("[login-code] code sent");
  }

  async function requestCode(rawPhone) {
    const phone = usPhone(rawPhone);
    if (!phone) return { status: 400, error: "Enter a 10-digit US mobile number." };
    if (reviewLogin(env)?.phone === phone) return { status: 200, message: SENT, sending: Promise.resolve() }; // fixed code, no text
    if (!(await underHourlyLimit(phone))) return { status: 429, error: "Too many codes requested. Try again in an hour, or call us." };
    const sending = sendCode(phone).catch((err) => {
      log(`[login-code] not sent: ${safeError(err)}`);
      if (!alertOnce("login-code-not-sent")) return;
      alert({
        kind: "login-code-not-sent", level: "error", what: "a patient's app sign-in code was not sent",
        impact: "The patient was told a code is on its way and it never arrives; if RingCentral or Monday is down, no patient can sign in to the app. Others this hour are not alerted.",
        check: "Railway logs for mm-patient-portal ([login-code]); RingCentral sign-in (RC_*) if a 401/403",
        detail: `Error: ${safeError(err)}`, tags: ["warning"],
      });
    });
    // `sending` is for the tests. The route must not wait for it: the wait would show that the phone is known.
    return { status: 200, message: SENT, sending };
  }

  async function verifyCode(rawPhone, rawCode, rawDob) {
    const phone = usPhone(rawPhone);
    const code = String(rawCode ?? "").replace(/\s/g, "");
    const dob = parseDob(rawDob);
    if (!phone || !/^\d{6}$/.test(code)) return { status: 400, error: "Enter the 6-digit code from the text." };
    if (!dob || dob.short) return { status: 400, error: "Enter your date of birth as MM/DD/YYYY." };

    const review = reviewLogin(env);
    if (review?.phone === phone) {
      return code === review.code && sameDob(parseDob(review.dob), dob)
        ? { status: 200, token: issueSession(REVIEW_UID) }
        : { status: 401, error: NO_MATCH };
    }

    const saved = await redis.get(codeKey(phone));
    if (!saved) return { status: 401, error: NO_MATCH };
    // Counted before comparing, so guesses sent at the same moment can't share one try.
    if ((await redis.incr(triesKey(phone))) > MAX_TRIES) {
      await redis.del(codeKey(phone));
      await redis.del(triesKey(phone));
      return { status: 401, error: NO_MATCH };
    }
    if (!crypto.timingSafeEqual(Buffer.from(saved, "hex"), Buffer.from(hash(phone, code), "hex"))) return { status: 401, error: NO_MATCH };

    const patients = (await findPatients(phone)).filter((p) => isSubscriber(p) && appMayUse(p, env));
    const uids = new Set(patients.filter((p) => sameDob(parseDob(p.dob), dob)).map((p) => p.uid));
    if (uids.size === 0) {
      const unreadable = patients.find((p) => !parseDob(p.dob));
      if (unreadable && alertOnce(`login-dob-unreadable:${unreadable.itemId}`)) {
        alert({
          kind: "login-dob-unreadable", level: "warn", what: "a patient can't sign in to the app: their date of birth on Monday is blank or unreadable",
          impact: "The patient entered a correct code and is told it doesn't match. They can't sign in until the date is fixed.",
          check: `The DOB column of Subscription item ${unreadable.itemId}: enter it as MM/DD/YYYY`,
          detail: `Item ${unreadable.itemId}`,
        });
      }
      return { status: 401, error: NO_MATCH };
    }
    // Twins on one phone: never guess which.
    if (uids.size > 1) return { status: 409, error: "We found more than one patient with that phone and date of birth. Please call us at (347) 503-7148." };

    // Works once: only the request that deletes the code gets the session.
    if ((await redis.del(codeKey(phone))) !== 1) return { status: 401, error: NO_MATCH };
    await redis.del(triesKey(phone));
    log("[login-code] session created");
    return { status: 200, token: issueSession([...uids][0]) };
  }

  return { requestCode, verifyCode };
}

module.exports = { createLoginCode, parseDob, sameDob, usPhone, MAX_TRIES, MAX_CODES_PER_HOUR };
