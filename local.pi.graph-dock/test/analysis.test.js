"use strict";

/**
 * Graph intelligence checks, offline and deterministic: hub ranking, community
 * detection, cycle detection, and the confidence tags the scanner attaches to
 * every edge. Fixtures are plain objects, except the last test which builds a
 * real graph from a temp folder.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const analysis = require("../shared/analysis.cjs");
const { __internals } = require("../main");

const nodesOf = (ids) => ids.map((id) => ({ id }));
const link = (from, to) => ({ from, to });

test("godNodes ranks by degree and skips tests, type-only and isolated files", () => {
  const nodes = nodesOf(["a.js", "b.js", "c.js", "test/a.test.js", "types.d.ts", "lonely.js"]);
  const edges = [
    link("b.js", "a.js"),
    link("c.js", "a.js"),
    link("test/a.test.js", "a.js"),
    link("types.d.ts", "a.js"),
  ];

  const ranked = analysis.godNodes(nodes, edges);
  assert.deepEqual(ranked.map((entry) => entry.id), ["a.js", "b.js", "c.js"]);
  assert.equal(ranked[0].degree, 2, "test and type-only edges do not count toward degree");
  assert.equal(ranked[0].inDegree, 2);
  assert.equal(ranked[0].outDegree, 0);
  assert.equal(ranked.some((entry) => entry.id === "lonely.js"), false, "no edges, no hub");
});

test("godNodes honours the limit and ties break by id", () => {
  const nodes = nodesOf(["z.js", "y.js", "hub.js"]);
  const edges = [link("z.js", "hub.js"), link("y.js", "hub.js")];
  const ranked = analysis.godNodes(nodes, edges, { limit: 2 });
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].id, "hub.js");
  assert.equal(ranked[1].id, "y.js", "tie on degree, lower id first");
});

test("communities split two cliques joined by one edge", () => {
  const nodes = nodesOf(["a1.js", "a2.js", "a3.js", "b1.js", "b2.js", "b3.js"]);
  const edges = [
    link("a1.js", "a2.js"), link("a2.js", "a3.js"), link("a3.js", "a1.js"),
    link("b1.js", "b2.js"), link("b2.js", "b3.js"), link("b3.js", "b1.js"),
    link("a1.js", "b1.js"),
  ];

  const result = analysis.communities(nodes, edges);
  assert.equal(result.count, 2);
  assert.equal(result.assignments["a1.js"], result.assignments["a2.js"]);
  assert.equal(result.assignments["a2.js"], result.assignments["a3.js"]);
  assert.equal(result.assignments["b1.js"], result.assignments["b2.js"]);
  assert.equal(result.assignments["b2.js"], result.assignments["b3.js"]);
  assert.notEqual(result.assignments["a1.js"], result.assignments["b1.js"]);
  assert.ok(result.modularity > 0.2, `modularity ${result.modularity} should be clearly positive`);
});

test("communities handle empty and edgeless graphs without throwing", () => {
  assert.deepEqual(analysis.communities([], []), { assignments: {}, count: 0, modularity: 0 });

  const edgeless = analysis.communities(nodesOf(["x.js", "y.js"]), []);
  assert.equal(edgeless.count, 2, "isolated files each keep their own community");
  assert.equal(edgeless.modularity, 0);
});

test("cycles finds a three-node loop and ignores a DAG", () => {
  const nodes = nodesOf(["a.js", "b.js", "c.js", "d.js", "e.js"]);
  const edges = [
    link("a.js", "b.js"), link("b.js", "c.js"), link("c.js", "a.js"),
    link("d.js", "e.js"),
  ];

  const result = analysis.cycles(nodes, edges);
  assert.equal(result.count, 1);
  assert.deepEqual(result.components, [["a.js", "b.js", "c.js"]]);
});

test("cycles reports a self-loop and respects the limit", () => {
  const selfLoop = analysis.cycles(nodesOf(["x.js"]), [link("x.js", "x.js")]);
  assert.equal(selfLoop.count, 1);
  assert.deepEqual(selfLoop.components, [["x.js"]]);

  const nodes = nodesOf(["a1.js", "a2.js", "b1.js", "b2.js"]);
  const edges = [link("a1.js", "a2.js"), link("a2.js", "a1.js"), link("b1.js", "b2.js"), link("b2.js", "b1.js")];
  const capped = analysis.cycles(nodes, edges, { limit: 1 });
  assert.equal(capped.count, 2, "count is the true total");
  assert.equal(capped.components.length, 1, "components are capped");
});

test("levels counts a linear chain from its leaf", () => {
  const result = analysis.levels({
    nodes: nodesOf(["a.js", "b.js", "c.js"]),
    edges: [link("a.js", "b.js"), link("b.js", "c.js")],
  });
  assert.equal(result.levels.get("c.js"), 0, "no dependencies means leaf");
  assert.equal(result.levels.get("b.js"), 1);
  assert.equal(result.levels.get("a.js"), 2);
  assert.equal(result.maxLevel, 2);
  assert.deepEqual(result.cycleMembers, []);
});

test("levels gives a file the depth of its longest path", () => {
  // Diamond: the top imports left and right, and both import the bottom.
  const diamond = analysis.levels({
    nodes: nodesOf(["top.js", "left.js", "right.js", "bottom.js"]),
    edges: [
      link("top.js", "left.js"), link("top.js", "right.js"),
      link("left.js", "bottom.js"), link("right.js", "bottom.js"),
    ],
  });
  assert.equal(diamond.levels.get("bottom.js"), 0);
  assert.equal(diamond.levels.get("left.js"), 1);
  assert.equal(diamond.levels.get("right.js"), 1);
  assert.equal(diamond.levels.get("top.js"), 2);

  // The same shape with one arm a hop longer: the importer takes the longer path.
  const skew = analysis.levels({
    nodes: nodesOf(["top.js", "left.js", "right.js", "mid.js", "bottom.js"]),
    edges: [
      link("top.js", "left.js"), link("top.js", "right.js"),
      link("left.js", "bottom.js"), link("right.js", "mid.js"), link("mid.js", "bottom.js"),
    ],
  });
  assert.equal(skew.levels.get("mid.js"), 1);
  assert.equal(skew.levels.get("right.js"), 2);
  assert.equal(skew.levels.get("top.js"), 3, "top reaches bottom the long way round");
});

test("levels parks a cycle above the acyclic maximum and names its members", () => {
  const result = analysis.levels({
    nodes: nodesOf(["a.js", "b.js", "c.js", "d.js"]),
    edges: [link("a.js", "b.js"), link("b.js", "a.js"), link("d.js", "c.js")],
  });
  assert.deepEqual(result.cycleMembers, ["a.js", "b.js"]);
  assert.equal(result.maxLevel, 1, "d.js depends on the leaf c.js; the cycle is not a depth");
  assert.equal(result.levels.get("c.js"), 0);
  assert.equal(result.levels.get("d.js"), 1);
  assert.ok(result.levels.get("a.js") > result.maxLevel);
  assert.equal(result.levels.get("a.js"), result.levels.get("b.js"), "residual members share one level");

  // A cycle member that also imports a leaf gets a partial level while peeling.
  // That partial value is not a depth and must not be reported as one.
  const mixed = analysis.levels({
    nodes: nodesOf(["a.js", "b.js", "c.js"]),
    edges: [link("a.js", "b.js"), link("b.js", "a.js"), link("b.js", "c.js")],
  });
  assert.deepEqual(mixed.cycleMembers, ["a.js", "b.js"]);
  assert.equal(mixed.maxLevel, 0, "c.js is the only acyclic file");
  assert.ok(mixed.levels.get("b.js") > mixed.maxLevel);

  const selfLoop = analysis.levels({ nodes: nodesOf(["s.js"]), edges: [link("s.js", "s.js")] });
  assert.deepEqual(selfLoop.cycleMembers, ["s.js"]);
  assert.equal(selfLoop.levels.get("s.js"), 1);
  assert.equal(selfLoop.maxLevel, 0);
});

test("levels on an empty graph returns an empty map and maxLevel 0", () => {
  const empty = analysis.levels({ nodes: [], edges: [] });
  assert.equal(empty.levels instanceof Map, true);
  assert.equal(empty.levels.size, 0);
  assert.equal(empty.maxLevel, 0);
  assert.deepEqual(empty.cycleMembers, []);

  const noGraph = analysis.levels();
  assert.equal(noGraph.levels.size, 0);
  assert.equal(noGraph.maxLevel, 0);

  const edgeless = analysis.levels({ nodes: nodesOf(["x.js", "y.js"]), edges: [] });
  assert.equal(edgeless.levels.get("x.js"), 0, "no dependencies means leaf");
  assert.equal(edgeless.maxLevel, 0);
});

test("edgeConfidence maps resolution kinds and rejects unknown ones", () => {
  assert.equal(analysis.edgeConfidence("extracted"), "EXTRACTED");
  assert.equal(analysis.edgeConfidence("inferred"), "INFERRED");
  assert.equal(analysis.edgeConfidence("call"), "AMBIGUOUS");
  assert.throws(() => analysis.edgeConfidence("vibes"), RangeError);
});

test("confidenceSummary counts each label", () => {
  const summary = analysis.confidenceSummary([
    { confidence: "EXTRACTED" },
    { confidence: "INFERRED" },
    { confidence: "INFERRED" },
    { confidence: "AMBIGUOUS" },
    { confidence: "garbage" },
    {},
  ]);
  assert.deepEqual(summary, { EXTRACTED: 1, INFERRED: 2, AMBIGUOUS: 1 });
});

/* --------------------------------------------------- end-to-end through main */

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "graphdock-analysis-"));
  const write = (relative, body) => {
    const full = path.join(root, relative);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, "utf8");
  };
  write("src/app.ts", "import { run } from './run';\nimport w from './widget';\nimport u from '../lib/util.js';\nrun();\n");
  write("src/run.ts", "export function run() {\n  return 1;\n}\n");
  write("src/widget/index.ts", "export default 1;\n");
  write("lib/util.ts", "export const helper = () => 1;\n");
  return root;
}

test("buildGraph tags every edge with a confidence", () => {
  const root = fixture();
  try {
    const graph = __internals.buildGraph(root);
    const confidences = graph.edges.map((edge) => `${edge.from}->${edge.to}:${edge.confidence}`).sort();

    assert.ok(
      confidences.includes("src/app.ts->src/run.ts:EXTRACTED"),
      "an extensionless specifier completed to the same stem is extracted",
    );
    assert.ok(
      confidences.includes("src/app.ts->src/widget/index.ts:INFERRED"),
      "resolving through an index file is a convention, so inferred",
    );
    assert.ok(
      confidences.includes("src/app.ts->lib/util.ts:INFERRED"),
      "a .js specifier matching a .ts source is inferred",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("graphData carries analysis alongside the file graph", async () => {
  const root = fixture();
  try {
    const data = await __internals.graphData({ root });
    assert.equal(data.ok, true);
    assert.ok(Array.isArray(data.analysis.godNodes));
    assert.equal(data.analysis.godNodes[0].id, "src/app.ts");
    assert.ok(Number.isInteger(data.analysis.communities.count));
    assert.ok(Number.isInteger(data.analysis.cycles.count));
    assert.deepEqual(Object.keys(data.analysis.edgeConfidence).sort(), ["AMBIGUOUS", "EXTRACTED", "INFERRED"]);
    assert.equal(data.stats.communities, data.analysis.communities.count);
    assert.equal(data.stats.cycles, data.analysis.cycles.count);
    // Levels ride along as plain data: the panel bridge does not carry a Map.
    assert.equal(typeof data.analysis.levels.byId, "object");
    assert.deepEqual(data.analysis.levels.cycleMembers, []);
    assert.equal(data.analysis.levels.maxLevel, 1, "app.ts is the only file with dependencies");
    assert.equal(data.analysis.levels.byId["src/app.ts"], 1);
    assert.equal(data.analysis.levels.byId["lib/util.ts"], 0, "a leaf is level 0");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("levels distinguishes cyclic components from upstream nodes blocked by cycles", () => {
  const result = analysis.levels({
    nodes: nodesOf(["a.js", "b.js", "upstream.js", "leaf.js"]),
    edges: [link("a.js", "b.js"), link("b.js", "a.js"), link("upstream.js", "a.js")],
  });
  assert.deepEqual(result.cycleMembers, ["a.js", "b.js"]);
  assert.deepEqual(result.blockedByCycles, ["upstream.js"]);
  assert.equal(result.levels.get("leaf.js"), 0);
});

test("symbol capture is taken from the same source reads as file dependencies", () => {
  const root = fixture();
  try {
    const graph = __internals.buildGraph(root, { captureSymbols: true });
    const entries = graph.symbolSources;
    assert.ok(Array.isArray(entries));
    assert.ok(entries.some(entry => entry.id === "src/app.ts" && entry.source.includes("./run")));
    assert.ok(graph.edges.some(edge => edge.from === "src/app.ts" && edge.to === "src/run.ts"));
    fs.writeFileSync(path.join(root, "src/app.ts"), "export const changed = true;\n");
    assert.ok(entries.find(entry => entry.id === "src/app.ts").source.includes("./run"));
    assert.equal(__internals.buildGraph(root).symbolSources, undefined, "ordinary panel scans retain no source bodies");
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});
