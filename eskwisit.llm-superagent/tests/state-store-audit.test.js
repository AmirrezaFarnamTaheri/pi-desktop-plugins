"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createStateStore } = require("../lib/state-store");

function store(readText) {
  return createStateStore({ getPi: () => ({ fs: { readText } }), stateFile: "state.json" });
}
test("a genuinely absent state file initializes a new state", async () => {
  const state = await store(async () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); }).loadState();
  assert.equal(state.schema, 1);
  assert.equal(state.seq, 0);
});
test("an unreadable state file never resets an existing workflow", async () => {
  await assert.rejects(() => store(async () => { throw Object.assign(new Error("permission denied"), { code: "EACCES" }); }).loadState(), /read|state|permission/i);
});
test("invalid and future state schemas fail closed", async () => {
  for (const raw of ["null", "[]", '{"schema":2}', '{"schema":1,"seq":-1}', '{"schema":1,"tickets":[]}']) {
    await assert.rejects(() => store(async () => raw).loadState(), /state|schema|valid/i);
  }
});
