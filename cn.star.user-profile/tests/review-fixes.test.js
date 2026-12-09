"use strict";

/** Regressions for the review findings: each test names the defect it pins. */

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const store = require("../src/memory-store.js");
const guard = require("../src/entry-guard.js");
const recall = require("../src/failure-recall.js");

const tempDirs = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
});

describe("redaction gaps found in review", () => {
  it("redacts a short quoted password value", () => {
    const out = guard.redactSecrets('db password="abc" host=localhost');
    assert.ok(out.redactions.includes("assignment"));
    assert.equal(out.text.includes('"abc"'), false);
    assert.ok(out.text.includes("host=localhost"), "the rest of the line survives");
  });

  it("still redacts a long bare value", () => {
    assert.ok(guard.redactSecrets("api_key=abcdef123456").redactions.includes("assignment"));
  });
});

describe("error codes are not error messages", () => {
  it("returns nothing rather than echoing a message that may hold a secret", () => {
    assert.equal(recall.errorCodeOf("token rejected: ghp_aaaaaaaaaaaaaaaaaaaa"), "");
    assert.equal(recall.errorCodeOf("plain failure with no code"), "");
    assert.equal(recall.errorCodeOf("ENOENT: no such file"), "ENOENT");
  });
});

describe("a failed read is not an empty store", () => {
  it("refuses to write over an unreadable store", () => {
    const root = tempDir("up-refuse-");
    const cfg = store.saveConfig(root, {});
    // A directory where USER.md belongs: it exists but cannot be read as a file.
    fs.mkdirSync(store.fileFor(root, "user"), { recursive: true });

    const result = store.applyAction(root, cfg, { action: "add", target: "user", content: "Likes dark themes" });
    assert.equal(result.success, false);
    assert.match(result.error, /refusing to overwrite/);
    assert.equal(fs.statSync(store.fileFor(root, "user")).isDirectory(), true, "nothing was replaced");
  });

  it("still writes normally when the file is absent or readable", () => {
    const root = tempDir("up-write-");
    const cfg = store.saveConfig(root, {});
    assert.equal(store.applyAction(root, cfg, { action: "add", target: "user", content: "User files tickets in Linear" }).added, true);
    assert.equal(store.applyAction(root, cfg, { action: "add", target: "user", content: "User prefers pnpm over npm" }).added, true);
  });
});

describe("redaction classes added after review", () => {
  it("redacts webhook URLs, npm tokens and Stripe keys", () => {
    const webhook = guard.redactSecrets("hook https://hooks.slack.com/services/T000/B000/xxxx done");
    assert.equal(webhook.redactions.includes("webhook-url"), true);
    assert.equal(webhook.text.includes("hooks.slack.com"), false);

    const npm = guard.redactSecrets("//registry.npmjs.org/:_authToken=npm_abcdefghijklmnopqrstuvwxyz0123456789");
    assert.equal(npm.redactions.includes("npm-token"), true);

    const stripe = guard.redactSecrets("key sk_live_abcdefghijklmnop1234");
    assert.equal(stripe.redactions.includes("stripe-key"), true);
    assert.equal(stripe.text.includes("sk_live_"), false);
  });

  it("leaves ordinary URLs and prose alone", () => {
    const clean = guard.redactSecrets("Docs live at https://example.com/guide and the token budget is documented.");
    assert.deepEqual(clean.redactions, []);
    assert.equal(clean.text.includes("https://example.com/guide"), true);
  });
});

describe("bare token assignments", () => {
  it("redacts token=value but not the word in prose", () => {
    // The rule listed api_key / access_token / refresh_token but not a bare `token`,
    // which is the most common way people write one down.
    const out = guard.redactSecrets("token=abcdef123456");
    assert.ok(out.redactions.includes("assignment"));
    assert.equal(out.text.includes("abcdef123456"), false);

    const prose = guard.redactSecrets("the token budget is documented");
    assert.equal(prose.redactions.includes("assignment"), false);
  });
});
