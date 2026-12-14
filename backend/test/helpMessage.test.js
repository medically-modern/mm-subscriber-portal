// A message from the app is saved exactly as the reorder form saves one (src/monday.js appendHelpMessage). Runs the
// functions as written, like mondayAddress.test.js: requiring monday.js would open the Redis queue.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const vm = require("node:vm");

const src = readFileSync(join(__dirname, "..", "src", "monday.js"), "utf8");
const fn = (name) => { const a = src.search(new RegExp(`^(async )?function ${name}\\(`, "m")); return src.slice(a, src.indexOf("\n}\n", a) + 2); };

function setup(existing = "") {
  const calls = [];
  const append = vm.runInNewContext(`${fn("extractNoteText")}\n${fn("appendHelpMessage")}\nappendHelpMessage`, {
    SUBSCRIPTION_BOARD_ID: "1", HELP_MESSAGE_COLUMN: "help", WRITE_MUTATION: "WRITE", validateNumericId: String,
    findPatientByUid: async (uid) => (uid === "u" ? { id: "9", column_values: [{ id: "help", text: existing }] } : null),
    mondayQuery: async (query, variables) => { calls.push({ query, variables }); },
  });
  return { append, calls, text: () => JSON.parse(calls.at(-1).variables.value).text };
}
const STAMP = /^\[\d{1,2}\/\d{1,2}\/\d{2}, \d{1,2}:\d{2}\s(AM|PM) ET\]$/;

test("a question: the stamp, then the patient's words", async () => {
  const s = setup(); await s.append("u", "When does my box ship?");
  const [stamp, ...rest] = s.text().split("\n");
  assert.match(stamp, STAMP); assert.deepEqual(rest, ["When does my box ship?"]);
  assert.equal(s.calls[0].variables.columnId, "help"); assert.equal(s.calls[0].variables.itemId, "9");
});

test("a request carries its topic, and earlier messages are kept above it", async () => {
  const before = "[11/24/26, 2:03 PM ET]\nEarlier message";
  const s = setup(before); await s.append("u", "Carrier: Humana\nMember ID: H1", "Update Information");
  assert.ok(s.text().startsWith(`${before}\n\n[`));
  assert.ok(s.text().endsWith("ET]\n[Update Information]\nCarrier: Humana\nMember ID: H1"));
});

test("text that looks like a query stays text; an unknown patient writes nothing", async () => {
  const s = setup(); await s.append("u", 'hi \\") { id } delete_item(item_id: 1) { id } #');
  assert.equal(s.calls[0].query, "WRITE");
  await assert.rejects(s.append("nobody", "x")); assert.equal(s.calls.length, 1);
});
