// A patient's request text reaches Monday as a variable, never as part of the query (src/monday.js). Reads source only,
// like mondayAddress.test.js: requiring monday.js would open the Redis queue.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const vm = require("node:vm");

const src = readFileSync(join(__dirname, "..", "src", "monday.js"), "utf8");
const fn = src.slice(src.indexOf("async function createPatientRequest("), src.indexOf("// ═", src.indexOf("async function createPatientRequest(")));

test("text that tries to end the string changes no query", async () => {
  const calls = [];
  const create = vm.runInNewContext(`${fn}; createPatientRequest`, {
    validateNumericId: (v) => String(v),
    mondayQuery: async (query, variables) => { calls.push({ query, variables }); return { create_subitem: { id: "9" } }; },
  });
  const attack = 'hi \\") { id } delete_item(item_id: 1) { id } #\n<b>x</b>';
  await create("1", "Patient Question", attack);
  await create("1", "Patient Question", "plain");
  assert.equal(calls[1].query, calls[3].query);
  assert.ok(!calls.some((c) => c.query.includes("delete_item")));
  assert.equal(calls[1].variables.body, 'hi \\") { id } delete_item(item_id: 1) { id } #<br>&lt;b&gt;x&lt;/b&gt;');
});
