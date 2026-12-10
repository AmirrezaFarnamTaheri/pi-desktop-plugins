"use strict";

/**
 * The reveal audit line, measured against a stub host.
 *
 * The panel used to ask for every key of every card on every render, and the
 * plugin logged each of those calls as "at the operator's request" — so the log
 * said a person had asked for the keys twice a minute while nobody was at the
 * keyboard. A log that describes a timer as a person is worse than no log: it is
 * the line an incident report would quote.
 *
 * A reveal is now recorded either way (the plugin did hand key material to the
 * caller), but only a call that carries the operator's intent may say so.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "keypool-audit-"));
const manifestDir = fs.mkdtempSync(path.join(os.tmpdir(), "keypool-audit-manifest-"));
process.env.PI_KEYPOOL_MANIFEST_DIR = manifestDir;
// Sync reads the real provider table; this suite has no business doing that.
process.env.PI_KEYPOOL_DISABLE_SYNC = "1";
delete process.env.PI_KEYPOOL_PROVIDER_DB;

const SECRET = "sk-fixture-audit-secret-1";
const lines = [];

globalThis.pi = {
  log(level, message) {
    lines.push(`${level}: ${message}`);
  },
  plugin: {
    async getDataPath() {
      return dataDir;
    },
  },
  commands: { async register() {}, async unregister() {} },
  agent: {
    async registerTool() {},
    async unregisterTool() {},
  },
  ui: { async openPanel() {}, async showToast() {} },
  net: {
    async fetch() {
      return { status: 200, headers: {}, bodyText: "{}" };
    },
  },
};

const plugin = require("../main");

test.after(async () => {
  await plugin.onUnload();
  delete process.env.PI_KEYPOOL_MANIFEST_DIR;
  delete process.env.PI_KEYPOOL_DISABLE_SYNC;
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(manifestDir, { recursive: true, force: true });
});

test("a reveal is only called an operator request when the caller says so", async () => {
  await plugin.onLoad();
  const added = await plugin.onPanelInvoke("keypool.addKeys", { providerId: "openai", text: SECRET });
  assert.equal(added.ok, true, `adding a fixture key failed: ${added.error}`);

  // What a polling render sent: no click behind it.
  lines.length = 0;
  const unattended = await plugin.onPanelInvoke("keypool.revealAll", { providerId: "openai" });
  assert.equal(unattended.ok, true, `revealAll failed: ${unattended.error}`);
  assert.deepEqual(unattended.data.secrets, { k1: SECRET }, "the keys are still returned");

  assert.ok(
    !lines.some((line) => /at the operator'?s request/i.test(line)),
    `a reveal nobody clicked must not claim an operator asked: ${lines.join(" | ")}`,
  );
  assert.ok(
    lines.some((line) => /revealed/i.test(line)),
    "but the reveal itself is still recorded — the plugin did hand the key out",
  );

  // What a click sends.
  lines.length = 0;
  const attended = await plugin.onPanelInvoke("keypool.revealAll", { providerId: "openai", operator: true });
  assert.equal(attended.ok, true);
  assert.equal(
    lines.filter((line) => /at the operator'?s request/i.test(line)).length,
    1,
    "one click, one attributable line",
  );

  // A single-key reveal follows the same rule.
  lines.length = 0;
  await plugin.onPanelInvoke("keypool.revealKey", { providerId: "openai", keyId: "k1" });
  assert.ok(!lines.some((line) => /at the operator'?s request/i.test(line)), "an unattributed reveal says nothing about a person");
  lines.length = 0;
  await plugin.onPanelInvoke("keypool.revealKey", { providerId: "openai", keyId: "k1", operator: true });
  assert.equal(lines.filter((line) => /at the operator'?s request/i.test(line)).length, 1);

  // And no line ever carries the key itself.
  assert.ok(!lines.join("\n").includes(SECRET), "the audit line must never contain key material");
});
