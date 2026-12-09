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

function memoryHost() {
  const files = new Map();
  const api = {
    async readText(p) {
      if (!files.has(p)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return files.get(p);
    },
    async writeText(p, content) { files.set(p, content); },
  };
  return { files, api, open: () => createStateStore({ getPi: () => ({ fs: api }), stateFile: "state.json" }) };
}

test("an interrupted fallback state write retains a verified previous revision", async () => {
  const host = memoryHost();
  const first = host.open();
  const state = await first.loadState();
  state.seq = 1;
  await first.saveState(state);
  const old = host.files.get("state.json");
  const second = host.open();
  const next = await second.loadState();
  next.seq = 2;
  const write = host.api.writeText;
  host.api.writeText = async (p, value) => {
    if (p === "state.json") { host.files.set(p, "{ interrupted"); throw new Error("interrupted"); }
    await write(p, value);
  };
  await assert.rejects(() => second.saveState(next), /state|interrupted/i);
  assert.equal(host.files.get("state.json.previous"), old);
  await assert.rejects(() => host.open().loadState(), /previous|recover|repair/i);
});

test("a missing primary with a recovery copy is not a new workflow", async () => {
  const host = memoryHost();
  host.files.set("state.json.previous", JSON.stringify({ schema: 1, seq: 42 }));
  await assert.rejects(() => host.open().loadState(), /previous|recover/i);
});

test("a stale loaded state cannot overwrite a newer completed revision", async () => {
  const host = memoryHost();
  const a = host.open();
  const b = host.open();
  const older = await a.loadState();
  const newer = await b.loadState();
  newer.seq = 9;
  await b.saveState(newer);
  older.seq = 2;
  await assert.rejects(() => a.saveState(older), /changed|stale|conflict/i);
  assert.equal(JSON.parse(host.files.get("state.json")).seq, 9);
});

test("workbench atomic-write capability is used when available", async () => {
  const host = memoryHost();
  let writes = 0;
  host.api.writeTextAtomic = async (p, content) => { writes++; host.files.set(p, content); };
  const instance = host.open();
  const state = await instance.loadState();
  await instance.saveState(state);
  assert.ok(writes > 0);
  assert.equal(JSON.parse(host.files.get("state.json")).schema, 1);
});

test("native host message-only missing-path errors initialize fresh workspaces", async () => {
  for (const message of ["NOT_FOUND: path not found: state.json", "File not found: state.json"]) {
    for (const fromStat of [false, true]) {
      const missing = async () => { throw new Error(message); };
      const api = { readText: missing, ...(fromStat ? { stat: missing } : {}) };
      const instance = createStateStore({ getPi: () => ({ fs: api }), stateFile: "state.json" });
      assert.equal((await instance.loadState()).seq, 0);
    }
  }
  await assert.rejects(() => store(async () => { throw new Error("Permission denied: file not found in policy"); }).loadState(), /read|state|permission/i);
  await assert.rejects(() => store(async () => { throw Object.assign(new Error("File not found: state.json"), { code: "EACCES" }); }).loadState(), /read|state|permission/i);
});
