"use strict";

/**
 * Documentation citations: markdown that names a file becomes a `citation` edge.
 *
 * The graph used to be imports only, so a README saying "the retry logic lives in
 * `src/net/retry.rs:42`" was invisible. It is now a node with marked edges, and
 * these checks pin both halves of that decision:
 *
 *   1. a reference resolves only against files the graph already holds — by exact
 *      path, by a two-segment tail, or by a bare filename that names exactly one
 *      file — and every reference that does not resolve is counted;
 *   2. documentation evidence keeps its own `kind`, and the analyses that answer
 *      import questions (cycles, godNodes, communities, levels, impact) leave it
 *      out on purpose.
 *
 * Fixtures are written to a temp folder, so the walk, the reader and the resolver
 * are all exercised for real.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const analysis = require("../shared/analysis.cjs");
const impact = require("../shared/impact.cjs");
const pathcite = require("../shared/pathcite.cjs");
const { __internals } = require("../main");

const { buildGraph, graphData } = __internals;

function fixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "graphdock-pathcite-"));
  for (const [relative, body] of Object.entries(files)) {
    const full = path.join(root, relative);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, "utf8");
  }
  return root;
}

const citationEdges = (graph, from) =>
  graph.edges.filter((edge) => edge.kind === "citation" && (from === undefined || edge.from === from));

test("a backticked path becomes a citation edge, not an import", () => {
  const root = fixture({
    "README.md": "# Retry\n\nThe retry logic lives in `src/net/retry.rs:42`.\n",
    "src/net/retry.rs": "pub fn retry() {}\n",
  });
  try {
    const graph = buildGraph(root);
    const edge = citationEdges(graph, "README.md")[0];
    assert.ok(edge, "the reference resolved to an edge");
    assert.equal(edge.to, "src/net/retry.rs");
    assert.equal(edge.kind, "citation", "documentation evidence has its own kind");
    assert.equal(edge.via, "backticked");
    assert.equal(edge.confidence, "EXTRACTED", "a backticked path in prose is the strongest rung");
    assert.equal(edge.strength, 0.8);
    assert.equal(edge.inFence, false);
    assert.equal(edge.line, 42, "the :line suffix is recorded, not part of the path");
    assert.equal(edge.endLine, 42);

    const readme = graph.nodes.find((node) => node.id === "README.md");
    assert.equal(readme.docs, true, "the document is a node with the distinguishing field");
    assert.equal(graph.nodes.find((node) => node.id === "src/net/retry.rs").docs, false);
    assert.equal(graph.citations.docs, 1);
    assert.equal(graph.citations.edges, 1);
    assert.deepEqual(graph.unsupportedLanguages, [], "markdown is handled, not unsupported");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("a two-segment suffix resolves, a bare ambiguous filename is refused", () => {
  const root = fixture({
    "docs/suffix.md": "See `net/retry.rs` for the loop.\n",
    "docs/bare.md": "Check `index.ts` for the entry point.\n",
    "src/net/retry.rs": "pub fn retry() {}\n",
    "src/a/index.ts": "export const a = 1;\n",
    "lib/index.ts": "export const b = 2;\n",
  });
  try {
    const graph = buildGraph(root);
    const suffix = citationEdges(graph, "docs/suffix.md")[0];
    assert.ok(suffix, "a two-segment tail matches a file's tail");
    assert.equal(suffix.to, "src/net/retry.rs");
    assert.equal(suffix.resolution, "suffix");

    assert.equal(citationEdges(graph, "docs/bare.md").length, 0, "a bare filename two files share resolves to nothing");
    assert.ok(graph.citations.ambiguous >= 1, "and it is counted, not silently dropped");

    // The same bare name is fine when only one file bears it: within the graph's
    // own node set a unique basename is unambiguous.
    const one = pathcite.citations("`retry.rs`", {
      from: "docs/x.md",
      index: pathcite.indexOf(["docs/x.md", "src/net/retry.rs", "src/a/index.ts", "lib/index.ts"]),
    });
    assert.equal(one.edges.length, 1);
    assert.equal(one.edges[0].to, "src/net/retry.rs");
    assert.equal(one.edges[0].resolution, "name");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("`:12-18` and `#L30-L33` suffixes are stripped from the path and reported", () => {
  const root = fixture({
    "README.md": "See `src/net/retry.rs:12-18` for the loop.\n",
    "docs/guide.md": "Jump to [the retry code](src/net/retry.rs#L30-L33).\n",
    "src/net/retry.rs": "pub fn retry() {}\n",
  });
  try {
    const graph = buildGraph(root);
    const colon = citationEdges(graph, "README.md")[0];
    assert.equal(colon.to, "src/net/retry.rs", "the line span is not part of the resolved path");
    assert.equal(colon.line, 12);
    assert.equal(colon.endLine, 18);

    const hash = citationEdges(graph, "docs/guide.md")[0];
    assert.equal(hash.to, "src/net/retry.rs");
    assert.equal(hash.via, "link");
    assert.equal(hash.line, 30);
    assert.equal(hash.endLine, 33);

    // The reference list keeps what the edge had to drop: which line was named.
    const scan = pathcite.citations("see `src/net/retry.rs:12-18`", {
      from: "README.md",
      index: pathcite.indexOf(["README.md", "src/net/retry.rs"]),
    });
    assert.equal(scan.references.length, 1);
    assert.equal(scan.references[0].path, "src/net/retry.rs");
    assert.equal(scan.references[0].line, 12);
    assert.equal(scan.references[0].endLine, 18);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("a reference that names no file is counted, never dropped in silence", () => {
  const root = fixture({
    "README.md": "The old parser lived in `src/net/missing.rs`, and see docs/gone.md too.\n",
    "src/app.ts": "export const x = 1;\n",
  });
  try {
    const graph = buildGraph(root);
    assert.equal(citationEdges(graph).length, 0, "nothing to point at");
    assert.ok(graph.citations.unresolved >= 2, `counted, got ${graph.citations.unresolved}`);
    assert.ok(graph.citations.references >= 2);
    assert.equal(graph.citations.resolved, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("a reference inside a fenced code block is weaker than the same one in prose", () => {
  const root = fixture({
    "README.md": "# Retry\n\nThe loop is in src/net/retry.rs.\n",
    "docs/sample.md": [
      "For example:",
      "",
      "```rust",
      "// see src/net/retry.rs",
      "use crate::net::retry::run;",
      "```",
      "",
    ].join("\n"),
    "src/net/retry.rs": "pub fn retry() {}\n",
  });
  try {
    const graph = buildGraph(root);
    const prose = citationEdges(graph, "README.md")[0];
    const sample = citationEdges(graph, "docs/sample.md")[0];
    assert.ok(prose && sample, "both resolved");
    assert.equal(prose.to, sample.to, "the same file, named the same way");
    assert.equal(sample.inFence, true, "the sample is marked as fenced");
    assert.equal(prose.strength, 0.6, "a bare path in prose sits on the lowest rung");
    assert.equal(sample.strength, 0.3, "and half of that inside a fence");
    assert.ok(sample.strength < prose.strength, `fenced ${sample.strength} < prose ${prose.strength}`);
    assert.equal(prose.confidence, "INFERRED");
    assert.equal(sample.confidence, "AMBIGUOUS", "a code sample may be illustrative");
    assert.ok(graph.citations.fenced >= 1);

    // The ladder itself, so the ordering is pinned and not incidental: backticked
    // above link above bare, each halved inside a fence.
    assert.ok(pathcite.KIND_WEIGHT.backticked > pathcite.KIND_WEIGHT.link);
    assert.ok(pathcite.KIND_WEIGHT.link > pathcite.KIND_WEIGHT.bare);
    assert.equal(pathcite.weightOf("backticked", true), 0.8 * pathcite.FENCE_FACTOR);
    assert.equal(pathcite.confidenceFor(0.8), "EXTRACTED");
    assert.equal(pathcite.confidenceFor(0.4), "INFERRED");
    assert.equal(pathcite.confidenceFor(0.3), "AMBIGUOUS");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("markdown links resolve relative paths and ignore external ones", () => {
  const root = fixture({
    "README.md": "Read [the retry guide](docs/net/retry.md) first, not [node](https://nodejs.org/api/fs.json).\n",
    "docs/net/retry.md": "notes\n",
  });
  try {
    const graph = buildGraph(root);
    const edges = citationEdges(graph, "README.md");
    assert.equal(edges.length, 1, "the external link is not a citation");
    assert.equal(edges[0].to, "docs/net/retry.md");
    assert.equal(edges[0].via, "link");
    assert.equal(edges[0].strength, 0.7);
    assert.equal(edges[0].confidence, "INFERRED", "one rung under a backticked path");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("an angle-bracket link destination resolves like a plain one and is counted", () => {
  // CommonMark allows `[t](<path>)`. The brackets are syntax: leaving them on the
  // target put the path at offset 1, the `index === 0` guard rejected it, and the
  // reference was lost without even being counted — the one thing this scanner
  // promises never to do.
  const line = "See [the app](<../ts/app.ts>), [gone](<../ts/missing.ts>) and [plain](../ts/app.ts).";
  const root = fixture({ "docs/GUIDE.md": line + "\n", "ts/app.ts": "export const x = 1;\n" });
  try {
    const graph = buildGraph(root);
    const edges = citationEdges(graph, "docs/GUIDE.md");
    assert.equal(edges.length, 1, "the bracketed destination reached the same file as the plain one");
    assert.equal(edges[0].to, "ts/app.ts");
    assert.equal(edges[0].via, "link");
    assert.equal(graph.citations.angleBracketed, 2, "both bracketed destinations are counted");
    assert.equal(graph.citations.references, 3, "two resolved forms plus the one that names nothing");
    assert.equal(graph.citations.link, 3);
    assert.equal(graph.citations.unresolved, 1, "a bracketed path that names no file is counted, not dropped");

    const scan = pathcite.citations(line, { from: "docs/GUIDE.md", index: pathcite.indexOf(["docs/GUIDE.md", "ts/app.ts"]) });
    assert.equal(scan.counters.angleBracketed, 2);
    assert.equal(scan.references[0].path, "ts/app.ts", "the brackets are not part of the path");
    assert.equal(scan.references[0].offset, 15, "the offset names where the path starts, past the stripped `<`");
    assert.equal(line.slice(scan.references[0].offset).startsWith("../ts/app.ts"), true);

    // A destination that is not wrapped is untouched, so the count means stripped pairs.
    const plain = pathcite.citations("[a](../ts/app.ts)", { from: "docs/GUIDE.md", index: pathcite.indexOf(["docs/GUIDE.md", "ts/app.ts"]) });
    assert.equal(plain.counters.angleBracketed, 0);
    assert.equal(plain.edges.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("a destination that is not one path does not resolve to its prefix", () => {
  // `[t](<src/a.ts+backup.ts>)` names two files in one destination. Stripping
  // the brackets made the *prefix* resolvable, so the scan cited `src/a.ts` —
  // a real file — and dropped `+backup.ts` without a word. A link destination is
  // one path or nothing: the whole thing is resolved, and the reference is
  // counted when it names no file.
  const line = "See [t](<src/a.ts+backup.ts>), [p](src/a.ts+backup.ts) and [ok](<src/a.ts#L12>).";
  const root = fixture({ "docs/GUIDE.md": line + "\n", "src/a.ts": "export const a = 1;\n" });
  try {
    const graph = buildGraph(root);
    const edges = citationEdges(graph, "docs/GUIDE.md");
    assert.deepEqual(edges.map((edge) => edge.to), ["src/a.ts"], "only the destination that is one path resolves");
    assert.equal(edges[0].line, 12, "a `#L12` suffix still names a line in the same file");
    assert.equal(graph.citations.unresolved, 2, "both unsupported destinations are counted, not dropped");

    // The prefix is in the index either way; the reference must not become an
    // edge to it.
    const scan = pathcite.citations("[t](<src/a.ts+backup.ts>)", {
      from: "docs/GUIDE.md",
      index: pathcite.indexOf(["docs/GUIDE.md", "src/a.ts"]),
    });
    assert.equal(scan.references.length, 1, "the destination is reported rather than dropped");
    assert.equal(scan.references[0].path, "src/a.ts+backup.ts", "the whole destination is the path");
    assert.equal(scan.references[0].status, "miss");
    assert.equal(scan.counters.unresolved, 1);
    assert.equal(scan.edges.length, 0, "no edge is invented from the prefix");

    // Resolving the whole destination is not the same as rejecting every
    // destination that carries a `+`: one that really is a file still resolves.
    const whole = pathcite.citations("[t](<src/a.ts+backup.ts>)", {
      from: "docs/GUIDE.md",
      index: pathcite.indexOf(["docs/GUIDE.md", "src/a.ts", "src/a.ts+backup.ts"]),
    });
    assert.equal(whole.edges.length, 1);
    assert.equal(whole.edges[0].to, "src/a.ts+backup.ts");

    // The supported suffixes keep working, bracketed and plain.
    for (const form of ["[t](src/a.ts#L12)", "[t](<src/a.ts#L12>)", "[t](src/a.ts:12)", "[t](<src/a.ts:12-14>)"]) {
      const one = pathcite.citations(form, { from: "docs/GUIDE.md", index: pathcite.indexOf(["docs/GUIDE.md", "src/a.ts"]) });
      assert.equal(one.edges.length, 1, `${form} resolves`);
      assert.equal(one.edges[0].to, "src/a.ts");
      assert.equal(one.counters.unresolved, 0, `${form} is not counted unresolved`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("documentation edges stay out of cycles, godNodes, communities, levels and impact", () => {
  const root = fixture({
    "README.md": "See [notes](docs/notes.md) and `src/app.ts`.\n",
    "docs/notes.md": "See [readme](../README.md) back again.\n",
    "src/app.ts": "export const x = 1;\n",
  });
  try {
    const graph = buildGraph(root);
    // The evidence is in the graph — including a doc pair that cites both ways,
    // which is a two-cycle the moment anything treats citations as imports.
    assert.equal(citationEdges(graph).length, 3);

    assert.equal(analysis.cycles(graph.nodes, graph.edges).count, 0, "two documents citing each other are not a cycle");

    const hubs = analysis.godNodes(graph.nodes, graph.edges);
    assert.equal(hubs.some((entry) => entry.id === "README.md"), false, "a README is not an architectural hub");
    assert.equal(hubs.length, 0, "no import edges at all in this fixture");

    const groups = analysis.communities(graph.nodes, graph.edges);
    assert.equal(Object.prototype.hasOwnProperty.call(groups.assignments, "README.md"), false, "docs are not modules");
    assert.equal(groups.count, 1, "only src/app.ts is a code module here");

    const levels = analysis.levels(graph);
    assert.equal(levels.levels.has("README.md"), false, "a doc is not a layer of the import graph");
    assert.deepEqual(levels.cycleMembers, []);

    assert.deepEqual(analysis.confidenceSummary(graph.edges), { EXTRACTED: 0, INFERRED: 0, AMBIGUOUS: 0 }, "the import confidence line counts imports");

    const report = impact.impactOf(graph, "src/app.ts");
    assert.deepEqual(report.dependents, [], "a README naming the file is not a dependant of it");
    assert.deepEqual(report.dependencies, []);
    assert.deepEqual(impact.impactOf(graph, "README.md").dependencies, [], "a doc has no code dependencies");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("a document that names nothing is a node with no edges, and the payload counts it", async () => {
  const root = fixture({
    "README.md": "# Title\n\nSome prose about the project with no paths in it at all.\n",
    "src/app.ts": "export const x = 1;\n",
  });
  try {
    const graph = buildGraph(root);
    const readme = graph.nodes.find((node) => node.id === "README.md");
    assert.ok(readme, "the document is still a node");
    assert.equal(readme.docs, true);
    assert.equal(graph.edges.some((edge) => edge.from === "README.md" || edge.to === "README.md"), false);
    assert.equal(graph.citations.references, 0);
    assert.equal(graph.citations.resolved, 0);
    assert.equal(graph.citations.unresolved, 0);

    const data = await graphData({ root });
    assert.equal(data.ok, true);
    assert.equal(data.stats.docs, 1);
    assert.equal(data.citations.docs, 1);
    assert.equal(data.citations.edges, 0);
    assert.deepEqual(data.analysis.documentation, { docs: 1, edges: 0, unresolved: 0, ambiguous: 0 });
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("a document citing itself produces no edge and is counted", () => {
  const root = fixture({
    "README.md": "This file, README.md, is the entry point, and `docs/README.md` is not it.\n",
    "docs/README.md": "Other notes.\n",
  });
  try {
    const graph = buildGraph(root);
    assert.equal(graph.edges.some((edge) => edge.from === "README.md" && edge.to === "README.md"), false, "self-citation says nothing");
    assert.ok(graph.citations.selfCitations >= 1, "and it is reported");
    assert.equal(citationEdges(graph, "README.md").length, 1, "the other README still resolves");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("hostile markdown does not throw", () => {
  const hostile = [
    "# Hostile",
    "[unclosed label",
    "[](",
    "](",
    "`",
    "``",
    "```",
    "~~~",
    "`src/app.ts",
    ":9999999999999999999999",
    "`src/app.ts:`",
    "x".repeat(200_000) + " src/app.ts",
    "\u0000\uffff binary \u0007 junk",
    "\ufeff\ufeff",
  ].join("\n");
  const root = fixture({ "README.md": hostile, "src/app.ts": "export const x = 1;\n" });
  try {
    let graph;
    assert.doesNotThrow(() => {
      graph = buildGraph(root);
    });
    assert.equal(typeof graph.citations.references, "number");
    assert.ok(Array.isArray(graph.edges));
    assert.equal(graph.nodes.find((node) => node.id === "README.md").docs, true);

    // The module itself is total: every non-string, empty and malformed input is
    // an answer, never an exception.
    const index = pathcite.indexOf(["a.ts"]);
    for (const input of [null, undefined, 0, "", "\ud800", "`", "```", "[a](b", "`a.ts:`", "a".repeat(50_000)]) {
      const out = pathcite.citations(input, { from: "doc.md", index });
      assert.equal(typeof out.counters.references, "number");
      assert.ok(Array.isArray(out.edges));
    }
    assert.deepEqual(pathcite.citations("", {}), { references: [], edges: [], counters: pathcite.citations("").counters });
    assert.doesNotThrow(() => pathcite.resolve(null, null));
    assert.equal(pathcite.resolve(pathcite.indexOf([]), "src/a.ts").status, "miss");
    assert.equal(pathcite.resolve(pathcite.indexOf([]), "a.ts").status, "noise");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
