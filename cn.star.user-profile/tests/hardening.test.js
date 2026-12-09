"use strict";

/**
 * Write-path hardening checks: mechanical redaction, entry bounding, numbered
 * recall blocks, and failure-triggered recall.
 *
 * These are the claims the plugin makes about itself, so each one is exercised
 * against a temp profile root rather than trusted by inspection.
 */

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const store = require("../src/memory-store.js");
const guard = require("../src/entry-guard.js");
const recall = require("../src/failure-recall.js");

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("entry-guard: credential redaction", () => {
  it("redacts provider tokens, keys, JWTs and assignments, and names the rules", () => {
    const cases = [
      ["uses ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4", "github-token", "ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4"],
      ["key sk-proj-AbCdEfGhIjKlMnOpQrStUv", "openai-key", "sk-proj-AbCdEfGhIjKlMnOpQrStUv"],
      ["slack xoxb-1234567890-abcdefghij", "slack-token", "xoxb-1234567890-abcdefghij"],
      ["aws AKIAIOSFODNN7EXAMPLE", "aws-key-id", "AKIAIOSFODNN7EXAMPLE"],
      ["db password=hunter2hunter2", "assignment", "hunter2hunter2"],
      ["proxy http://user:supersecret@host:8080", "url-credentials", "supersecret"],
      [
        "token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk",
        "jwt",
        "eyJhbGciOiJIUzI1NiJ9",
      ],
      [
        "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----",
        "private-key",
        "MIIEow",
      ],
    ];

    for (const [input, ruleId, secretFragment] of cases) {
      const result = guard.redactSecrets(input);
      assert.ok(result.redactions.includes(ruleId), `${ruleId} should fire for: ${input}`);
      assert.equal(result.text.includes(secretFragment), false, `${ruleId} must remove the value`);
      assert.ok(result.text.includes("[redacted"), `${ruleId} should leave a marker`);
    }
  });

  it("leaves ordinary prose untouched", () => {
    const text = "User prefers TypeScript, short answers, and pnpm over npm.";
    const result = guard.redactSecrets(text);
    assert.equal(result.text, text);
    assert.deepEqual(result.redactions, []);
  });

  it("bounds long entries and normalises whitespace", () => {
    const collapsed = guard.boundedText("  two\n\nlines\tspaced  ");
    assert.equal(collapsed.text, "two lines spaced");
    assert.equal(collapsed.truncated, false);

    const long = guard.boundedText("y".repeat(guard.MAX_ENTRY_CHARS + 50));
    assert.equal(long.truncated, true);
    assert.equal([...long.text].length, guard.MAX_ENTRY_CHARS);
    assert.ok(long.text.endsWith("…"));

    const custom = guard.boundedText("z".repeat(40), 10);
    assert.equal([...custom.text].length, 10);
  });

  it("reports whether sanitising changed the caller's text", () => {
    const clean = guard.sanitizeEntry("User likes dark themes");
    assert.equal(clean.changed, false);
    assert.deepEqual(clean.redactions, []);

    const dirty = guard.sanitizeEntry("token=ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4");
    assert.equal(dirty.changed, true);
    assert.ok(dirty.redactions.includes("github-token"));
  });
});

describe("user-profile store: the guard is on the write path", () => {
  it("redacts a secret before it reaches USER.md", () => {
    const root = makeTempDir("up-guard-");
    const cfg = store.saveConfig(root, {});
    const result = store.applyAction(root, cfg, {
      action: "add",
      target: "user",
      content: "Deploy key is ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4 from the bot account",
    });

    assert.equal(result.success, true);
    assert.match(result.sanitized, /redacted: github-token/);

    const onDisk = fs.readFileSync(store.fileFor(root, "user"), "utf8");
    assert.equal(onDisk.includes("ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4"), false);
    assert.ok(onDisk.includes("[redacted github token]"));
  });

  it("treats two different secrets as the same entry once redacted", () => {
    const root = makeTempDir("up-guard-dup-");
    const cfg = store.saveConfig(root, {});
    const first = store.applyAction(root, cfg, {
      action: "add",
      target: "memory",
      content: "API key ghp_AAAAAAAAAAAAAAAAAAAA",
    });
    assert.equal(first.added, true);

    const second = store.applyAction(root, cfg, {
      action: "add",
      target: "memory",
      content: "API key ghp_BBBBBBBBBBBBBBBBBBBB",
    });
    assert.equal(second.success, true);
    assert.equal(second.duplicate, true, "both redact to one entry");
  });

  it("redacts on replace as well as add", () => {
    const root = makeTempDir("up-guard-replace-");
    const cfg = store.saveConfig(root, { userCharLimit: 400 });
    store.applyAction(root, cfg, { action: "add", target: "user", content: "Old deploy note" });
    const replaced = store.applyAction(root, cfg, {
      action: "replace",
      target: "user",
      old_text: "Old deploy note",
      content: "New deploy note password=correcthorsebattery",
    });
    assert.equal(replaced.success, true);
    assert.match(replaced.sanitized, /redacted: assignment/);
    assert.equal(
      fs.readFileSync(store.fileFor(root, "user"), "utf8").includes("correcthorsebattery"),
      false,
    );
  });

  it("fails open when the profile file cannot be read", () => {
    const root = makeTempDir("up-guard-read-");
    // A directory where the store expects USER.md: readFileSync throws EISDIR.
    fs.mkdirSync(store.fileFor(root, "user"), { recursive: true });
    assert.deepEqual(store.readEntries(root, "user"), []);
    assert.equal(store.buildInjection(root, store.saveConfig(root, {})).includes("(empty)"), true);
  });

  it("numbers recall entries so one fact can be named", () => {
    const root = makeTempDir("up-guard-number-");
    const cfg = store.saveConfig(root, {});
    store.applyAction(root, cfg, { action: "add", target: "user", content: "Likes dark themes" });
    store.applyAction(root, cfg, { action: "add", target: "user", content: "Works on Windows" });
    const block = store.buildInjection(root, cfg);
    assert.ok(block.includes("1. Likes dark themes"));
    assert.ok(block.includes("2. Works on Windows"));
  });
});

describe("failure-recall: repeated failures stage one nudge", () => {
  it("triggers only when the same tool fails three times in the window", () => {
    const root = makeTempDir("up-recall-");
    assert.equal(recall.noteToolOutcome(root, { name: "bash", failed: true, error: "ENOENT: no such file" }).triggered, false);
    assert.equal(recall.noteToolOutcome(root, { name: "bash", failed: false }).triggered, false);
    // Two failures inside the window is not a loop yet.
    assert.equal(
      recall.noteToolOutcome(root, { name: "bash", failed: true, error: "ENOENT: no such file" }).triggered,
      false,
    );
    const third = recall.noteToolOutcome(root, { name: "bash", failed: true, error: "ENOENT: no such file" });
    assert.equal(third.triggered, true);
    assert.equal(third.code, "ENOENT");

    const text = recall.consumeRepair(root);
    assert.ok(text.includes("Recall before retrying"));
    assert.ok(text.includes("`bash`"));
    assert.ok(text.includes("ENOENT"));
    assert.equal(recall.consumeRepair(root), "", "the nudge is delivered once");
  });

  it("keeps a bounded rolling window instead of counting forever", () => {
    const root = makeTempDir("up-recall-mixed-");
    recall.noteToolOutcome(root, { name: "bash", failed: true, error: "ENOENT" });
    recall.noteToolOutcome(root, { name: "Read", failed: true, error: "ENOENT" });
    recall.noteToolOutcome(root, { name: "bash", failed: true, error: "ENOENT" });
    recall.noteToolOutcome(root, { name: "Grep", failed: true, error: "ENOENT" });
    recall.noteToolOutcome(root, { name: "bash", failed: true, error: "ENOENT" });
    // bash failed 3 times in the last 5 outcomes, so this one does trigger; the
    // assertion below pins the window size rather than the absence of a trigger.
    const state = recall.readState(root);
    assert.equal(state.recent.length, recall.WINDOW);
    assert.equal(state.pending.name, "bash");
  });

  it("survives a corrupt state file and unreadable profile root", () => {
    const root = makeTempDir("up-recall-corrupt-");
    fs.writeFileSync(recall.statePath(root), "{ this is not json", "utf8");
    assert.deepEqual(recall.readState(root), { recent: [], pending: null });
    assert.doesNotThrow(() => recall.noteToolOutcome(root, { name: "bash", failed: true, error: "X" }));
    assert.equal(recall.consumeRepair(root), "");
    assert.doesNotThrow(() => recall.noteToolOutcome("", { name: "bash", failed: true }));
  });

  it("lands in the injected prompt above the nudge lines", () => {
    const root = makeTempDir("up-recall-inject-");
    const cfg = store.saveConfig(root, { nudgeInterval: 0 });
    store.applyAction(root, cfg, { action: "add", target: "memory", content: "Uses pnpm workspaces" });
    for (let i = 0; i < 3; i += 1) {
      store.noteToolOutcome(root, { name: "bash", failed: true, error: "EACCES: permission denied" });
    }
    const block = store.buildFullInjection(root, cfg);
    const repairAt = block.indexOf("Recall before retrying");
    const memoryAt = block.indexOf("MEMORY (agent notes)");
    assert.ok(repairAt > -1, "the recall nudge is injected");
    assert.ok(memoryAt > -1 && repairAt > memoryAt, "it follows the snapshot it refers to");
    assert.ok(block.includes("EACCES"));
    assert.equal(store.buildFullInjection(root, cfg).includes("Recall before retrying"), false);
  });

  it("extracts useful codes from error objects and strings", () => {
    assert.equal(recall.errorCodeOf("ENOENT: no such file or directory"), "ENOENT");
    assert.equal(recall.errorCodeOf({ code: "EACCES" }), "EACCES");
    assert.equal(recall.errorCodeOf("command failed with TOOL_TIMEOUT after 30s"), "TOOL_TIMEOUT");
    assert.equal(recall.errorCodeOf(""), "");
    assert.equal(recall.errorCodeOf(null), "");
  });
});

it("redacts short explicit credential assignments", () => {
  assert.equal(guard.redactSecrets("password=abc").text.includes("abc"), false);
});

it("preserves the prior memory document if replacement fails", () => {
  const root = makeTempDir("profile-atomic-");
  const file = path.join(root, "MEMORY.md");
  fs.writeFileSync(file, "previous valid data");
  const rename = fs.renameSync;
  const copy = fs.copyFileSync;
  try {
    fs.renameSync = () => { throw new Error("simulated rename failure"); };
    fs.copyFileSync = () => { throw new Error("simulated copy failure"); };
    assert.throws(() => store.atomicWrite(file, "replacement"));
    assert.equal(fs.readFileSync(file, "utf8"), "previous valid data");
  } finally { fs.renameSync = rename; fs.copyFileSync = copy; }
});

it("refuses a second memory writer while the store is locked", () => {
  const root = makeTempDir("profile-lock-");
  const cfg = store.saveConfig(root, {});
  const lock = store.fileFor(root, "memory") + ".lock";
  fs.writeFileSync(lock, "test writer");
  const result = store.applyAction(root, cfg, { action: "add", target: "memory", content: "Uses durable checkpoints" });
  assert.equal(result.success, false);
  assert.match(result.error, /locked/i);
  assert.equal(fs.readFileSync(lock, "utf8"), "test writer");
});

it("redacts quoted JSON credential keys and escaped quote values", () => {
  const text = JSON.stringify({ password: 'a"b', access_token: "xy" });
  const clean = guard.redactSecrets(text);
  assert.equal(clean.text.includes("xy"), false);
  assert.equal(clean.text.includes('a\\"b'), false);
  assert.ok(clean.redactions.length);
});

it("never reinjects known credential-shaped legacy entries", () => {
  const root = makeTempDir("profile-legacy-");
  const cfg = store.saveConfig(root, {});
  fs.writeFileSync(store.fileFor(root, "memory"), "password=legacy-fixture\n");
  assert.doesNotMatch(store.buildInjection(root, cfg), /legacy-fixture/);
  assert.match(fs.readFileSync(store.fileFor(root, "memory"), "utf8"), /legacy-fixture/);
});

it("does not return legacy credentials through successful or rejected memory mutations", () => {
  const root = makeTempDir("profile-legacy-result-");
  store.ensureDir(root);
  const old = "password=legacy-secret-value";
  fs.writeFileSync(store.fileFor(root, "memory"), old + "\n");
  const failed = store.applyAction(root, {}, { action: "remove", target: "memory", old_text: "unmatched" });
  assert.equal(failed.success, false);
  assert.ok(!JSON.stringify(failed).includes("legacy-secret-value"));
  const added = store.applyAction(root, {}, { action: "add", target: "memory", content: "Project conventions use deterministic fixture clocks." });
  assert.equal(added.success, true);
  assert.ok(!JSON.stringify(added).includes("legacy-secret-value"));
});

it("governs managed entries with revision, identity, provenance and explicit replacement", () => {
  const root = makeTempDir("profile-governed-");
  const cfg = store.saveConfig(root, {});
  const legacy = store.fileFor(root, "memory");
  fs.writeFileSync(legacy, "Legacy manual project convention.\n");
  const initial = store.inspect(root, "memory", cfg);
  assert.equal(initial.success, true);
  assert.equal(initial.records[0].source, "legacy-unverified");
  assert.equal(initial.records[0].createdAt, null);
  const a = store.applyAction(root, cfg, { target: "memory", action: "add", content: "Builds with reproducible offline fixtures.", expected_revision: initial.revision });
  assert.equal(a.success, true);
  assert.notEqual(a.revision, initial.revision);
  assert.equal(a.records[0].id, initial.records[0].id);
  assert.equal(a.records[1].source, "managed-write");
  assert.ok(Number.isFinite(Date.parse(a.records[1].createdAt)));
  const old = a.records[1];
  const b = store.applyAction(root, cfg, { target: "memory", action: "replace", entry_id: old.id, expected_revision: a.revision, content: "Builds with reproducible integration fixtures." });
  assert.equal(b.success, true);
  assert.notEqual(b.records[1].id, old.id);
  assert.equal(b.records[1].supersedes, old.id);
  assert.equal(b.records[0].id, initial.records[0].id);
  const stale = store.applyAction(root, cfg, { target: "memory", action: "remove", entry_id: old.id, expected_revision: a.revision });
  assert.equal(stale.success, false);
  assert.match(stale.error, /revision|changed/i);
  const removed = store.applyAction(root, cfg, { target: "memory", action: "remove", entry_id: b.records[1].id, expected_revision: b.revision });
  assert.equal(removed.success, true);
  assert.equal(removed.records.length, 1);
  const meta = fs.readFileSync(legacy + ".meta.json", "utf8");
  assert.doesNotMatch(meta, /reproducible|integration fixtures/);
  assert.ok(!meta.includes(old.id));
});

it("manual changes invalidate provenance rather than attributing edited text to an old record", () => {
  const root = makeTempDir("profile-governed-edit-");
  const cfg = store.saveConfig(root, {});
  const added = store.applyAction(root, cfg, { target: "user", action: "add", content: "Prefers brief status summaries." });
  assert.equal(added.success, true);
  fs.writeFileSync(store.fileFor(root, "user"), "Manually edited preference.\n");
  const view = store.inspect(root, "user", cfg);
  assert.equal(view.metadataStatus, "stale");
  assert.equal(view.records[0].source, "legacy-unverified");
  assert.equal(view.records[0].createdAt, null);
  assert.notEqual(view.revision, added.revision);
  assert.equal(store.applyAction(root, cfg, { target: "user", action: "remove", entry_id: added.records[0].id, expected_revision: added.revision }).success, false);
});

it("does not allow a managed fact to inject the markdown entry separator", () => {
  const root = makeTempDir("profile-separator-");
  const cfg = store.saveConfig(root, {});
  const added = store.applyAction(root, cfg, { target: "memory", action: "add", content: "A durable convention. § A second unreviewed fact." });
  assert.equal(added.success, false);
  assert.match(added.error, /separator/i);
  assert.deepEqual(store.readEntries(root, "memory"), []);
});

it("inspection never silently treats unreadable content as an empty governed store", () => {
  const root = makeTempDir("profile-governed-invalid-");
  fs.writeFileSync(store.fileFor(root, "memory"), Buffer.from([0xff, 0x00, 0xfe]));
  const view = store.inspect(root, "memory", store.loadConfig(root));
  assert.equal(view.success, false);
  assert.match(view.error, /read/i);
});

it("a failed metadata publication does not misreport an already committed markdown mutation", () => {
  const root = makeTempDir("profile-metadata-fault-");
  const cfg = store.saveConfig(root, {});
  const rename = fs.renameSync;
  const file = store.fileFor(root, "memory");
  try {
    fs.renameSync = (from, to) => {
      if (to === file + ".meta.json") throw new Error("metadata publication failure");
      return rename(from, to);
    };
    const result = store.applyAction(root, cfg, { target: "memory", action: "add", content: "Uses durable checkpoint files." });
    assert.equal(result.success, true);
    assert.match(result.metadataWarning, /metadata could not be committed/i);
    assert.equal(result.metadataStatus, "missing");
    assert.equal(result.records[0].source, "legacy-unverified");
    assert.match(fs.readFileSync(file, "utf8"), /durable checkpoint/);
  } finally { fs.renameSync = rename; }
});

it("redacts complete bare credentials containing ampersands", () => {
  for (const value of ["&fixtureSecret123", "abc&def", "&amp;fixtureSecret123", "x", '"one&two"']) {
    const result = guard.sanitizeEntry("Uses password=" + value + " for fixture setup.");
    assert.match(result.text, /\[redacted credential\]/);
    assert.ok(!result.text.includes("fixtureSecret123") && !result.text.includes("abc&def") && !result.text.includes("one&two"));
  }
});

it("displayed redacted legacy facts remain uniquely addressable without exposing credentials", () => {
  const root = makeTempDir("profile-redacted-select-");
  const cfg = store.saveConfig(root, {});
  const file = store.fileFor(root, "memory");
  fs.writeFileSync(file, "password=legacy-fixture-one\n");
  const visible = store.inspect(root, "memory", cfg).records[0].text;
  const removed = store.applyAction(root, cfg, { action: "remove", target: "memory", old_text: visible });
  assert.equal(removed.success, true);
  assert.deepEqual(store.readEntries(root, "memory"), []);
  fs.writeFileSync(file, "password=legacy-fixture-one\n§\npassword=legacy-fixture-two\n");
  const ambiguous = store.applyAction(root, cfg, { action: "remove", target: "memory", old_text: visible });
  assert.equal(ambiguous.success, false);
  assert.match(ambiguous.error, /matched 2/);
  assert.doesNotMatch(JSON.stringify(ambiguous), /legacy-fixture/);
});
