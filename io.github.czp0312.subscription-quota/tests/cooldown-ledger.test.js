"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createCooldownLedger } = require("../lib/cooldown-ledger.cjs");

const a = "a".repeat(64), b = "b".repeat(64);
const now = 1_700_000_000_000;
test("independent ledger handles preserve the longest server deadline", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quota-ledger-"));
  try {
    const file = path.join(dir, "cooldowns.json");
    const first = createCooldownLedger(file);
    const second = createCooldownLedger(file);
    first.record(a, { retryAt: now + 100_000, status: 429 }, now);
    second.record(b, { retryAt: now + 20_000, status: 503 }, now);
    second.record(a, { retryAt: now + 10_000, status: 429 }, now);
    assert.deepEqual(first.lookup(a, now), { retryAt: now + 100_000, status: 429 });
    assert.deepEqual(first.lookup(b, now), { retryAt: now + 20_000, status: 503 });
    assert.equal(first.lookup(b, now + 20_000), null);
    assert.equal(first.lookup(a, now + 100_000), null);
    first.record(b, { retryAt: now + 200_000, status: 429 }, now + 100_000);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).entries.map(row => row[0]), [b]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("corrupt or unsupported ledger schemas are not treated as an empty budget", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quota-ledger-corrupt-"));
  try {
    const file = path.join(dir, "cooldowns.json");
    const ledger = createCooldownLedger(file);
    for (const raw of ["null", '{"version":2,"entries":[]}', JSON.stringify({ version: 1, entries: [[a, { retryAt: now + 1, status: 429 }], [a, { retryAt: now + 1, status: 429 }]] })]) {
      fs.writeFileSync(file, raw);
      assert.throws(() => ledger.lookup(b, now), /ledger/i);
      assert.throws(() => ledger.record(b, { retryAt: now + 1000, status: 429 }, now), /ledger/i);
      assert.equal(fs.readFileSync(file, "utf8"), raw);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
