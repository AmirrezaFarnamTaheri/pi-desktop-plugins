"use strict";

/**
 * Audit regressions for the shared modules other than `symbols.cjs`:
 *
 *   - `pathcite` dropped five link classes with no counter (`[t](my file.md)`),
 *     contradicting the README's "nothing is dropped in silence";
 *   - a `:line:col` span silently lost its column;
 *   - `chunkText` gave two byte-identical files the same chunk id, because the id
 *     is content + offset + version and carries no path;
 *   - `recall` matched query tokens as substrings, so `art` matched `cart.js`;
 *   - `recall` reported `partial: true` for every graph, because the only signal
 *     it read was a hardcoded mode string;
 *   - Go resolution materialised `[...byPath.keys()]` once per import specifier;
 *   - `levels()` re-ran the whole Tarjan pass `cycles()` had just computed;
 *   - the dead export surface the audit listed.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const pathcite = require("../shared/pathcite.cjs");
const chunker = require("../shared/chunk.cjs");
const recall = require("../shared/recall.cjs");
const languages = require("../shared/languages.cjs");
const analysis = require("../shared/analysis.cjs");

/* ------------------------------------------------------------------ pathcite */

test("an unparseable link destination is counted, not dropped in silence", () => {
  const index = pathcite.indexOf(["docs/GUIDE.md", "src/a.ts", "my file.md", "src/net/a.ts"]);
  const cases = [
    "[t](my file.md)", // a space inside the destination
    "[t](my%20file.md)", // percent-encoded
    "[t](src\\net\\a.ts)", // Windows separators
  ];
  for (const input of cases) {
    const scan = pathcite.citations(input, { from: "docs/GUIDE.md", index });
    assert.equal(scan.counters.linkUnparsed, 1, `${input} is counted as unparsed`);
    assert.equal(scan.counters.unresolved, 1, `${input} is also an unresolved destination`);
    assert.equal(scan.references.length, 1, `${input} still produces a reference`);
    assert.equal(scan.references[0].status, "unparsed");
    assert.equal(scan.references[0].kind, "link");
    // References are accounted for: every one is resolved, ambiguous, self, or unresolved.
    assert.equal(
      scan.counters.resolved + scan.counters.unresolved + scan.counters.ambiguous + scan.counters.selfCitations,
      scan.counters.references,
      `${input} leaves no reference unaccounted for`,
    );
  }
});

test("a :line:col span keeps its column instead of discarding it", () => {
  const index = pathcite.indexOf(["doc.md", "src/app.ts"]);
  const scan = pathcite.citations("see `src/app.ts:12:3`", { from: "doc.md", index });
  assert.equal(scan.references.length, 1, "one reference");
  assert.equal(scan.references[0].line, 12);
  assert.equal(scan.references[0].column, 3, "the column is recorded, not dropped");
  assert.equal(scan.edges[0].column, 3, "and it rides the edge so the panel can cite it");

  const linked = pathcite.citations("[t](src/app.ts:12:3)", { from: "doc.md", index });
  assert.equal(linked.edges[0].line, 12);
  assert.equal(linked.edges[0].column, 3);
});

/* --------------------------------------------------------------------- chunk */

test("two byte-identical files get different chunk ids", () => {
  const source = "# Same\n\nIdentical text in two places, long enough to be one chunk.\n";
  const one = chunker.chunkText(source, { path: "docs/a.md" });
  const two = chunker.chunkText(source, { path: "docs/b.md" });
  assert.notEqual(one.chunks[0].id, two.chunks[0].id, "the path is part of the id");
  assert.equal(
    chunker.chunkText(source, { path: "docs/a.md" }).chunks[0].id,
    one.chunks[0].id,
    "and the same path still produces the same id",
  );
});

test("the dead export surface is gone from chunk and pathcite", () => {
  const chunkExports = Object.keys(chunker);
  assert.equal(chunkExports.includes("SEPARATOR_LADDER"), false, "the ladder is internal");
  assert.ok(chunkExports.includes("mergeOverlappingStrings"), "chunk.test.js exercises the merge helper");
  const citeExports = Object.keys(pathcite);
  for (const name of ["EDGE_KIND", "CITE_EXTENSIONS", "extensionOf", "splitSuffix", "scanTokens", "scanDocuments"]) {
    assert.equal(citeExports.includes(name), false, `${name} has no caller outside the module`);
  }
  for (const name of ["citations", "indexOf", "resolve", "KIND_WEIGHT", "FENCE_FACTOR", "weightOf", "confidenceFor"]) {
    assert.equal(citeExports.includes(name), true, `${name} is used by a test or by main.js`);
  }
});

/* -------------------------------------------------------------------- recall */

test("a seed token matches a whole word, not a substring of one", () => {
  const graph = {
    nodes: [{ id: "src/art.js", name: "art.js" }, { id: "src/cart.js", name: "cart.js" }, { id: "lib/start.js", name: "start.js" }],
    edges: [],
  };
  assert.deepEqual(recall.recall(graph, "art").seeds, ["src/art.js"], "`art` must not match `cart` or `start`");
  assert.deepEqual(recall.recall(graph, "cart").seeds, ["src/cart.js"]);
  assert.deepEqual(recall.recall(graph, "star").seeds, [], "`star` is not `start` either");
});

test("partial is graded, not a constant", () => {
  const nodes = [{ id: "src/retry.js", name: "retry.js" }];
  const clean = { nodes, edges: [], truncated: false, analysisMode: "bounded-static-heuristic" };
  const cleanResult = recall.recall(clean, "retry");
  assert.equal(cleanResult.partial, false, "a complete scan is not partial just because of a mode label");
  assert.deepEqual(cleanResult.partialReasons, []);

  const truncated = recall.recall({ ...clean, truncated: true, partialReasons: [{ reason: "fileLimit", count: true }] }, "retry");
  assert.equal(truncated.partial, true);
  assert.deepEqual(truncated.partialReasons, ["truncated", "fileLimit"], "the reasons are named, not a bare boolean");
});

/* --------------------------------------------------------------- languages */

test("Go resolution indexes directories once, not once per import specifier", () => {
  const root = path.resolve("ws");
  const svc = path.join(root, "svc");
  const byPath = new Map([
    [path.join(svc, "a.go"), {}],
    [path.join(svc, "b", "b.go"), {}],
    [path.join(svc, "c", "c.go"), {}],
    [path.join(svc, "d", "d.go"), {}],
  ]);
  let keyCalls = 0;
  const originalKeys = byPath.keys.bind(byPath);
  byPath.keys = () => {
    keyCalls += 1;
    return originalKeys();
  };
  const index = { root, byPath, modules: new Map([[svc, "example.com/svc"]]) };
  const source = [
    "package a",
    "import (",
    '  "example.com/svc/b"',
    '  "example.com/svc/c"',
    '  "example.com/svc/d"',
    ")",
  ].join("\n");

  const deps = languages.dependencies(source, path.join(svc, "a.go"), index);
  assert.equal(deps.length, 3);
  assert.ok(deps.every((dep) => dep.kind === "local"), "all three resolve");
  assert.ok(keyCalls <= 1, `the file list is materialised once, not per specifier (was ${keyCalls})`);
});

/* ---------------------------------------------------------------- analysis */

test("levels reuses the cycles pass it was handed", () => {
  const nodes = [{ id: "a.js" }, { id: "b.js" }, { id: "c.js" }];
  const edges = [
    { from: "a.js", to: "b.js" },
    { from: "b.js", to: "a.js" },
    { from: "c.js", to: "a.js" },
  ];
  const supplied = { count: 1, components: [["a.js", "b.js", "c.js"]] };
  const result = analysis.levels({ nodes, edges }, { cycles: supplied });
  assert.deepEqual(result.cycleMembers, ["a.js", "b.js", "c.js"], "the supplied components are used, not recomputed");
  assert.deepEqual(result.blockedByCycles, [], "nothing is blocked once every residual node is named a cycle member");

  // Without a supplied pass it still computes its own.
  assert.deepEqual(analysis.levels({ nodes, edges }).cycleMembers, ["a.js", "b.js"]);

  const cycleExports = Object.keys(analysis);
  for (const name of ["isTestNode", "isTypeOnly", "codeIds"]) {
    assert.equal(cycleExports.includes(name), false, `${name} is internal to analysis.cjs`);
  }
  assert.equal(Object.keys(recall).includes("EDGE_WEIGHT"), false, "EDGE_WEIGHT is internal to recall.cjs");
  assert.equal(Object.keys(recall).includes("seedNodes"), false, "seedNodes is internal to recall.cjs");
  assert.ok(Object.keys(recall).includes("vote"), "recall.test.js imports vote");
  assert.ok(Object.keys(recall).includes("walk"), "recall.test.js imports walk");
});
