// The app's sign-in: a texted code plus date of birth (src/loginCode.js). No Redis, Monday or RingCentral.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createLoginCode, parseDob, sameDob, usPhone, MAX_TRIES, MAX_CODES_PER_HOUR } = require("../src/loginCode");

function fakeRedis() {
  const m = new Map(), ttl = new Map();
  return {
    m, ttl,
    async set(k, v, _ex, secs, nx) { if (nx && m.has(k)) return null; m.set(k, String(v)); if (secs) ttl.set(k, secs); return "OK"; },
    async get(k) { return m.get(k) ?? null; },
    async incr(k) { const n = Number(m.get(k) || 0) + 1; m.set(k, String(n)); return n; },
    async del(k) { return m.delete(k) ? 1 : 0; },
  };
}
const row = (uid, dob, extra = {}) => ({ uid, dob, itemId: `item-${uid}`, name: `Patient ${uid}`, ...extra });
function setup({ rows = [row("u1", "1/2/1980")], env = { PRODUCTION_SMS_ENABLED: "true", APP_ALL_SUBSCRIBERS: "true" }, sendSMS, find } = {}) {
  const texts = [], alerts = [], logs = [], redis = fakeRedis();
  const api = createLoginCode({
    redis, env, secret: () => "test-secret", findPatients: find || (async () => rows),
    sendSMS: sendSMS || (async (to, body) => { texts.push({ to, body }); }),
    issueSession: (uid) => `session:${uid}`, alert: (a) => alerts.push(a), alertOnce: () => true,
    safeError: (e) => e.message, log: (l) => logs.push(l),
  });
  return { api, texts, alerts, logs, redis, code: () => texts.at(-1).body.slice(0, 6) };
}
const PHONE = "(212) 555-0142";
async function ask(s) { const r = await s.api.requestCode(PHONE); await r.sending; return r; }

test("the right code and birth date sign in, once", async () => {
  const s = setup(); await ask(s);
  assert.equal(s.texts[0].to, "2125550142");
  assert.deepEqual(await s.api.verifyCode(PHONE, s.code(), "01/02/1980"), { status: 200, token: "session:u1" });
  assert.equal((await s.api.verifyCode(PHONE, s.code(), "01/02/1980")).status, 401);
});

test("a family sharing a phone: the birth date picks the patient, never the first row", async () => {
  const s = setup({ rows: [row("mom", "1/2/1980"), row("kid", "2010-05-06")] }); await ask(s);
  assert.equal((await s.api.verifyCode(PHONE, s.code(), "05/06/2010")).token, "session:kid");
});

test("several rows for one patient are one patient; twins are refused", async () => {
  let s = setup({ rows: [row("u1", "1/2/1980"), row("u1", "1/2/1980")] }); await ask(s);
  assert.equal((await s.api.verifyCode(PHONE, s.code(), "1/2/1980")).token, "session:u1");
  s = setup({ rows: [row("a", "1/2/1980"), row("b", "1/2/1980")] }); await ask(s);
  assert.equal((await s.api.verifyCode(PHONE, s.code(), "1/2/1980")).status, 409);
});

test("wrong code, wrong birth date and unknown phone get the same answer", async () => {
  const s = setup(); await ask(s);
  const wrong = s.code() === "000000" ? "111111" : "000000";
  const a = await s.api.verifyCode(PHONE, wrong, "1/2/1980");
  const b = await s.api.verifyCode(PHONE, s.code(), "1/3/1980");
  const c = await s.api.verifyCode("2125550199", "123456", "1/2/1980");
  assert.deepEqual(a, b); assert.deepEqual(b, c); assert.equal(a.status, 401);
});

test("asking answers the same for known and unknown phones, before the lookup or the text finishes", async () => {
  const never = () => new Promise(() => {});
  const known = await setup({ sendSMS: never }).api.requestCode(PHONE);
  const slow = await setup({ find: never }).api.requestCode(PHONE);
  const unknown = await setup({ rows: [] }).api.requestCode(PHONE);
  assert.equal(known.message, unknown.message); assert.equal(slow.message, unknown.message);
  assert.equal(known.status, unknown.status);
});

test("five tries a code, even sent at once; then the right code no longer works", async () => {
  const s = setup(); await ask(s);
  const wrong = s.code() === "000000" ? "111111" : "000000";
  await Promise.all(Array.from({ length: MAX_TRIES }, () => s.api.verifyCode(PHONE, wrong, "1/2/1980")));
  assert.equal((await s.api.verifyCode(PHONE, s.code(), "1/2/1980")).status, 401);
});

test("codes an hour are limited, known phone or not, and the counter always expires", async () => {
  for (const rows of [[row("u1", "1/2/1980")], []]) {
    const s = setup({ rows });
    for (let i = 0; i < MAX_CODES_PER_HOUR; i++) assert.equal((await ask(s)).status, 200);
    assert.equal((await ask(s)).status, 429);
    assert.equal(s.redis.ttl.get("logincode_rate:2125550142"), 3600);
  }
});

test("until the app is opened to everyone, a real subscriber gets no text and can't sign in", async () => {
  const s = setup({ env: { PRODUCTION_SMS_ENABLED: "true" }, rows: [row("t", "1/2/1980", { name: "[TEST] One" }), row("real", "3/4/1990")] }); await ask(s);
  assert.equal((await s.api.verifyCode(PHONE, s.code(), "3/4/1990")).status, 401);
  assert.equal((await s.api.verifyCode(PHONE, s.code(), "1/2/1980")).token, "session:t");
  const real = setup({ env: { PRODUCTION_SMS_ENABLED: "true" }, rows: [row("real", "3/4/1990")] }); await ask(real);
  assert.equal(real.texts.length, 0);
});

test("production texting off: only a phone whose every patient is [TEST] is texted", async () => {
  const test1 = row("t", "1/2/1980", { name: "[TEST] One" });
  let s = setup({ env: {}, rows: [test1] }); await ask(s); assert.equal(s.texts.length, 1);
  s = setup({ env: { APP_ALL_SUBSCRIBERS: "true" }, rows: [test1, row("real", "1/2/1981")] }); await ask(s); assert.equal(s.texts.length, 0);
});

test("no code, phone, birth date or name in the logs, the alerts or Redis values", async () => {
  const s = setup({ rows: [row("u1", "unknown")] }); await ask(s);
  await s.api.verifyCode(PHONE, s.code(), "1/2/1980");
  const out = JSON.stringify([s.logs, s.alerts]);
  for (const secret of [s.code(), "2125550142", "1980", "Patient u1"]) assert.ok(!out.includes(secret), secret);
  // Redis holds the code's hash and counters, nothing readable (a hash can contain any digits by chance).
  for (const v of s.redis.m.values()) assert.match(v, /^([0-9a-f]{64}|\d{1,2})$/);
  assert.equal(s.alerts[0].kind, "login-dob-unreadable");
});

test("subscribers only: Not Active gets no text and can't sign in; Paused and blank can", async () => {
  let s = setup({ rows: [row("old", "1/2/1980", { status: "Not Active" })] }); await ask(s);
  assert.equal(s.texts.length, 0);
  for (const status of ["Active", "Paused", ""]) {
    s = setup({ rows: [row("u", "1/2/1980", { status }), row("old", "3/4/1990", { status: "Not Active" })] }); await ask(s);
    assert.equal((await s.api.verifyCode(PHONE, s.code(), "3/4/1990")).status, 401);
    assert.equal((await s.api.verifyCode(PHONE, s.code(), "1/2/1980")).token, "session:u", status);
  }
});

test("a text that fails alerts and still answers as usual", async () => {
  const s = setup({ sendSMS: async () => { throw new Error("RingCentral 503"); } });
  assert.equal((await ask(s)).status, 200);
  assert.equal(s.alerts[0].kind, "login-code-not-sent");
});

test("birth dates as people type them on Monday", () => {
  const want = parseDob("01/02/1980");
  for (const v of ["1/2/1980", "01-02-1980", "01.02.1980", "01021980", "1980-01-02", "1/2/80", "Jan 2, 1980", "January 2nd 1980", "2 Jan 1980", " 1/2/1980 "]) assert.ok(sameDob(parseDob(v), want), v);
  for (const v of ["", "n/a", "13/45/1980", "2/30/1980", "1980", null]) assert.equal(parseDob(v), null, String(v));
  assert.ok(!sameDob(parseDob("1/2/1981"), want)); assert.ok(!sameDob(want, parseDob("1/2/80")));
  assert.equal(usPhone("+1 (212) 555-0142"), "2125550142"); assert.equal(usPhone("555"), null);
});

const REVIEW = { REVIEW_LOGIN_PHONE: "(555) 555-0142", REVIEW_LOGIN_CODE: "246810", REVIEW_LOGIN_DOB: "01/02/1980", PRODUCTION_SMS_ENABLED: "true" };
test("Apple's reviewer: the fixed code opens only the made-up patient, with no lookup and no text", async () => {
  const s = setup({ env: REVIEW, find: async () => { throw new Error("must not look up"); } });
  await (await s.api.requestCode("5555550142")).sending;
  assert.equal(s.texts.length, 0); assert.equal(s.alerts.length, 0);
  assert.equal((await s.api.verifyCode("5555550142", "246810", "01/02/1980")).token, "session:app-review");
  assert.equal((await s.api.verifyCode("5555550142", "246811", "01/02/1980")).status, 401);
  assert.equal((await s.api.verifyCode("2125550142", "246810", "01/02/1980")).status, 401);
});

test("the reviewer account is off unless all three settings are there", async () => {
  const s = setup({ env: { ...REVIEW, REVIEW_LOGIN_DOB: "" }, rows: [] });
  assert.equal((await s.api.verifyCode("5555550142", "246810", "01/02/1980")).status, 401);
});
