"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const store = require("../src/memory-store.js");
const { run } = require("../src/profilectl.cjs");
test("local owner can review and export redacted records, and delete an exact revision even when injection is disabled", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "profilectl-"));
  try {
    store.saveConfig(root, { enabled: false });
    fs.writeFileSync(store.fileFor(root, "memory"), "password=legacy-fixture\n");
    const exported = run(["export"], root);
    assert.equal(exported.success, true);
    assert.doesNotMatch(JSON.stringify(exported), /legacy-fixture/);
    const view = run(["inspect", "memory"], root);
    const id = view.records[0].id;
    assert.equal(run(["remove", "memory", id, "wrong-revision"], root).success, false);
    assert.equal(run(["remove", "memory", id, view.revision], root).success, true);
    assert.equal(fs.readFileSync(store.fileFor(root, "memory"), "utf8"), "");
    assert.equal(run(["inspect", "memory"], root).records.length, 0);
    assert.equal(store.loadConfig(root).enabled, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
