"use strict";

/**
 * Audit regressions for `main.js` and the two shared modules it drives:
 *
 *   1. `buildGraph` ran the whole per-file loop synchronously (2 720 ms at 372
 *      files, zero yields) and wedged the host event loop.
 *   2. The working-tree cache was a 1.5 s clock, shorter than the git read it
 *      cached, so nearly every poll paid a spawn; it is now keyed by what the
 *      scan saw, so an idle tree spawns nothing.
 *   3. `SKIP_DIRS`, dot-directories and file symlinks were dropped with no
 *      diagnostic, so a repo whose sources live under `build/` reported a
 *      complete graph.
 *   4. `citations.docs` counted documents *attempted*, incremented before the
 *      read, so an unreadable document inflated the count.
 *   5. `partial` was a boolean fed by a hardcoded mode string; it is now a
 *      graded `partialReasons[]`.
 *   6. `snapshotId` hashed up to 400 × 64 KiB of source bodies; it now hashes
 *      per-file digests plus the edge list.
 *   7. A chunk body line that looked like a `--- path [bytes a-b]` header was
 *      indistinguishable from one, and two byte-identical files shared chunk ids.
 *   8. `readWorkspaceFile` and `collectSymbolSources` were dead code.
 */

const child = require("node:child_process");
const realExecFile = child.execFile;
const spawns = { async: 0 };
child.execFile = function countingExecFile(...args) {
  if (args[0] === "git") spawns.async += 1;
  return realExecFile.apply(this, args);
};

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const plugin = require("../main");
const { __internals } = plugin;
const { buildGraph, graphData } = __internals;
const MAIN = fs.readFileSync(path.join(__dirname, "..", "main.js"), "utf8");

function fixture(files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "graphdock-audit-"));
  const write = (relative, body) => {
    const full = path.join(root, relative);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, "utf8");
  };
  write("src/app.js", "export const app = 1;\n");
  for (const [relative, body] of Object.entries(files)) write(relative, body);
  return root;
}

function repoFixture() {
  const root = fixture();
  try {
    realExecFile("git", ["-C", root, "init", "-q"], () => {});
  } catch {
    /* a machine without git still exercises the cache: the read fails, is cached, fails no more */
  }
  return root;
}

async function withHost(root, run) {
  const old = globalThis.pi;
  globalThis.pi = {
    workspace: { get: async () => (root ? { path: root } : null) },
    commands: { register: async () => {}, unregister: async () => {} },
    agent: {
      registerTool: async (tool) => {
        globalThis.pi.__tools.set(tool.name, tool);
      },
      unregisterTool: async () => {},
    },
    ui: { revealView: async () => {} },
  };
  globalThis.pi.__tools = new Map();
  try {
    await plugin.onLoad();
    return await run(globalThis.pi.__tools);
  } finally {
    await plugin.onUnload();
    globalThis.pi = old;
  }
}

/* ------------------------------------------------------------------- yielding */

test("the scan yields to the event loop instead of blocking it", async () => {
  const files = {};
  for (let i = 0; i < 48; i += 1) files[`src/m${i}.js`] = `export const value${i} = ${i};\n`;
  const root = fixture(files);
  try {
    let fired = false;
    const pending = __internals.buildGraphAsync(root);
    setImmediate(() => {
      fired = true;
    });
    const graph = await pending;
    assert.equal(graph.nodes.length, 49, "every file was scanned");
    assert.equal(fired, true, "a macrotask ran before the scan finished: the loop was not wedged");
    assert.match(MAIN, /await buildGraphAsync\(root\)/, "the panel path uses the yielding builder");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

/* ---------------------------------------------------------------- the git read */

test("the working-tree read is cached by tree signature, not by a short clock", async () => {
  const root = repoFixture();
  try {
    await plugin.onUnload();
    spawns.async = 0;
    const first = await __internals.readGitChanges(root, "signature-a");
    const afterFirst = spawns.async;
    assert.ok(afterFirst >= 1, "the first read asks git");

    const again = await __internals.readGitChanges(root, "signature-a");
    assert.equal(spawns.async, afterFirst, "the same tree signature spawns nothing");
    assert.deepEqual(again, first);

    await __internals.readGitChanges(root, "signature-b");
    assert.ok(spawns.async > afterFirst, "a tree that changed asks git again");
  } finally {
    await plugin.onUnload();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

/** Windows keeps a directory busy while a just-exited git still holds it as cwd. */
async function removeTree(dir) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (!["EBUSY", "EPERM", "ENOTEMPTY"].includes(error.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  // A leftover temp directory is not a test failure: the assertions already ran.
}

test("an idle tree is not re-read by git on the next poll", async () => {
  const root = repoFixture();
  const realNow = Date.now;
  let now = 10_000;
  Date.now = () => now;
  try {
    await plugin.onUnload();
    spawns.async = 0;
    const first = await graphData({ root });
    assert.equal(first.ok, true, first.error);
    const firstSpawns = spawns.async;
    assert.ok(firstSpawns >= 1, "a cold poll reads git");

    // Past both caches, so this is a real rescan of the same, unchanged tree.
    now = 20_000;
    const second = await graphData({ root });
    assert.equal(second.scannedAt, 20_000, "the graph really was rebuilt");
    assert.equal(spawns.async, firstSpawns, "and it did not pay for git a second time");
  } finally {
    Date.now = realNow;
    await plugin.onUnload();
    await removeTree(root);
  }
});

/* ------------------------------------------------------------------ exclusions */

test("excluded directories are named instead of vanishing from the graph", () => {
  const root = fixture({
    "build/generated.js": "export const generated = 1;\n",
    ".hidden/secret.js": "export const hidden = 1;\n",
  });
  try {
    const graph = buildGraph(root);
    assert.equal(graph.nodes.some((node) => node.id.startsWith("build/")), false, "build/ is still out of scope");
    assert.ok(graph.scanDiagnostics.excludedDirs >= 1, "but the exclusion is counted");
    assert.deepEqual(graph.exclusions.skipDirs, ["build"], "and named");
    assert.ok(graph.scanDiagnostics.dotDirs >= 1, "dot-directories are counted too");
    assert.deepEqual(graph.exclusions.dotDirs, [".hidden"]);
    assert.equal(graph.partial, false, "an expected exclusion is not evidence loss");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("a symlinked source file is counted, not dropped silently", (t) => {
  const root = fixture();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "graphdock-audit-out-"));
  try {
    fs.writeFileSync(path.join(outside, "target.js"), "export const target = 1;\n", "utf8");
    try {
      fs.symlinkSync(path.join(outside, "target.js"), path.join(root, "linked.js"), "file");
    } catch (error) {
      t.skip(`this host refuses file symlinks (${error.code}); the counter is the same code path on Linux`);
      return;
    }
    const graph = buildGraph(root);
    assert.equal(graph.nodes.some((node) => node.id === "linked.js"), false, "a symlink is not followed");
    assert.ok(graph.scanDiagnostics.symlinkFiles >= 1, `counted (${graph.scanDiagnostics.symlinkFiles})`);
    assert.deepEqual(graph.exclusions.symlinks, ["linked.js"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    fs.rmSync(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

/* ----------------------------------------------------------------- citations */

test("citations.docs counts documents scanned, not documents attempted", () => {
  const big = "# big\n\n" + "word ".repeat(60 * 1024);
  const root = fixture({
    "docs/small.md": "# small\n\nsee `src/app.js`\n",
    "docs/huge.md": big,
  });
  try {
    const graph = buildGraph(root);
    assert.equal(graph.citations.docs, 2, "both documents were attempted");
    assert.equal(graph.citations.docsScanned, 1, "only the readable one was scanned");
    assert.equal(graph.citations.docsUnread, 1, "and the one that could not be read is counted");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

/* --------------------------------------------------------------------- partial */

test("partial is graded into named reasons", () => {
  const root = fixture();
  const tight = fixture({ "src/big.js": "export const big = 1;\n".repeat(8) });
  try {
    const clean = buildGraph(root);
    assert.equal(clean.partial, false);
    assert.deepEqual(clean.partialReasons, [], "a complete scan has nothing to report");

    // The budget has to bite, or an empty reason list is the correct answer: the
    // default fixture is smaller than the 64-byte budget, so this scan gets a
    // workspace it genuinely cannot read in full.
    const limited = buildGraph(tight, { maxInputBytes: 64 });
    assert.equal(limited.partial, true);
    assert.ok(
      limited.partialReasons.some((entry) => entry.reason === "budgetSkipped"),
      `reasons name the loss: ${JSON.stringify(limited.partialReasons)}`,
    );
    assert.ok(limited.partialReasons.every((entry) => typeof entry.reason === "string"), "graded, not a boolean");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    fs.rmSync(tight, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

/* ------------------------------------------------------------------ snapshotId */

test("snapshotId hashes per-file digests plus the edge list, not the sources", () => {
  const entries = [
    { id: "a.js", ext: "js", source: "x".repeat(200_000) },
    { id: "b.js", ext: "js", source: "y" },
  ];
  const edges = [{ from: "a.js", to: "b.js", kind: "extracted" }];

  const expected = crypto.createHash("sha256");
  for (const entry of entries) {
    expected.update(`${entry.id}\u0000${entry.ext}\u0000`);
    expected.update(crypto.createHash("sha256").update(entry.source, "utf8").digest("hex"));
    expected.update("\u0000");
  }
  expected.update("\u0001");
  for (const edge of edges) expected.update(`${edge.from}\u0000${edge.to}\u0000${edge.kind}\n`);

  assert.equal(__internals.snapshotIdOf(entries, edges), expected.digest("hex"));
  assert.equal(__internals.snapshotIdOf(entries, edges), __internals.snapshotIdOf(entries, edges), "stable");
  assert.notEqual(__internals.snapshotIdOf(entries, edges), __internals.snapshotIdOf(entries, []), "edges count");
  assert.notEqual(
    __internals.snapshotIdOf(entries, edges),
    __internals.snapshotIdOf([{ ...entries[0], source: "z".repeat(200_000) }, entries[1]], edges),
    "content counts",
  );
});

/* ------------------------------------------------------------- context_pack text */

test("a body line that looks like a chunk header is defused, and ids carry the path", async () => {
  const SAME = "# Same\n\nIdentical text in two places.\n";
  const root = fixture({
    "docs/a.md": SAME,
    "docs/b.md": SAME,
    "notes/fake.md": "Some prose.\n--- notes/other.md [bytes 1-2]\nMore prose.\n",
  });
  try {
    await withHost(root, async (tools) => {
      const tool = tools.get("context_pack");
      assert.ok(tool, "context_pack is registered");

      const same = await tool.execute({ paths: ["docs/a.md", "docs/b.md"] });
      assert.equal(same.ok, true, same.error);
      assert.notEqual(
        same.files[0].chunks[0].id,
        same.files[1].chunks[0].id,
        "two byte-identical files no longer share a chunk id",
      );

      const fake = await tool.execute({ paths: ["notes/fake.md"] });
      assert.equal(fake.ok, true, fake.error);
      // Exactly one unescaped header line per included chunk: the body's lookalike
      // must not read as a header.
      const headers = fake.text.split("\n").filter((line) => /^--- \S+ \[bytes \d+-\d+\]/.test(line));
      assert.equal(headers.length, fake.included, `one header per chunk (${JSON.stringify(fake.text)})`);
      assert.ok(fake.text.includes("\\--- notes/other.md"), "the lookalike body line is escaped");
      assert.equal(fake.escapedBodyLines, 1, "and the escape is counted");
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

/* ------------------------------------------------------------------- dead code */

test("the dead code the audit named is gone", () => {
  assert.equal("readWorkspaceFile" in __internals, false, "readWorkspaceFile had no caller");
  assert.equal("collectSymbolSources" in __internals, false, "collectSymbolSources had no caller");
  assert.equal(/function readWorkspaceFile/.test(MAIN), false);
  assert.equal(/function collectSymbolSources/.test(MAIN), false);
});
