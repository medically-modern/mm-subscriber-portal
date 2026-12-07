// backend/src/alertWatch.js (§5.134 step 4): crash alerts that keep Node's exit 1, the dedupe, the startup settings
// check and safeError; then that each log-only failure now sends its kind. No Redis, Monday or network.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { safeError, onceEvery, missingSettings, REQUIRED_SETTINGS, installCrashAlerts, alertNow } = require("../src/alertWatch");

test("a crash alerts once, then exits 1 as Node would", async () => {
  const sent = []; const exits = []; const proc = new EventEmitter();
  installCrashAlerts({ send: async (a) => { sent.push(a); }, exit: (c) => exits.push(c), proc, timeoutMs: 50 });
  proc.emit("unhandledRejection", new Error("boom"));
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(exits, [1]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, "process-crashed");
  proc.emit("uncaughtException", new Error("again"));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sent.length, 1);
});

test("a crash exits 1 even when the push hangs", async () => {
  const exits = []; const proc = new EventEmitter();
  installCrashAlerts({ send: () => new Promise(() => {}), exit: (c) => exits.push(c), proc, timeoutMs: 20 });
  proc.emit("uncaughtException", new Error("boom"));
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(exits, [1]);
});

test("onceEvery, missingSettings, safeError, alertNow", async () => {
  let t = 0;
  const once = onceEvery(1000, () => t);
  assert.equal(once("a"), true); assert.equal(once("a"), false); t = 1000; assert.equal(once("a"), true);
  const all = Object.fromEntries(REQUIRED_SETTINGS.map((k) => [k, "x"]));
  assert.deepEqual(missingSettings(all), []);
  assert.deepEqual(missingSettings({ ...all, JWT_SECRET: "" }), ["JWT_SECRET"]);
  const s = safeError(new Error("x a@b.co (516) 555-1234 item 18407459988"));
  assert.ok(!/b\.co|555/.test(s)); assert.match(s, /18407459988/);
  alertNow({ kind: "x" }, () => { throw new Error("sync"); });
  alertNow({ kind: "x" }, async () => { throw new Error("async"); });
  await new Promise((r) => setImmediate(r));
});

test("each log-only failure now sends its kind", () => {
  const src = (f) => fs.readFileSync(path.join(__dirname, "../src", f), "utf8");
  assert.match(src("auth.js"), /SMS failed[\s\S]*?kind: "login-text-not-sent"/);
  assert.match(src("queue.js"), /DEAD LETTER[\s\S]*?kind: "monday-write-dead"/);
  const idx = src("index.js");
  assert.match(idx, /installCrashAlerts\(\);/);
  for (const k of ["patient-change-failed", "started-without-settings"]) assert.ok(idx.includes(`kind: "${k}"`), k);
  assert.equal((idx.match(/patientChangeFailed\("/g) || []).length, 5, "update, partial update, note, pause, request");
});
