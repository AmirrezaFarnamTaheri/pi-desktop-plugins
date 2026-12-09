"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { recall, vote, walk, tokensOf } = require("../shared/recall.cjs");

const nodes = ["src/retry.js","lib/http.js","lib/util.js","docs/readme.md"].map((id) => ({ id, name: id.split("/").pop() }));
const edges = [
  { from: "src/retry.js", to: "lib/http.js", confidence: "EXTRACTED" },
  { from: "lib/http.js", to: "lib/util.js", confidence: "AMBIGUOUS" },
];
const graph = { nodes, edges, truncated: false, analysisMode: "bounded-static-heuristic" };

test("tokens split camelCase and drop short words", () => {
  assert.deepEqual(tokensOf("retryPolicy of it"), ["retry", "policy"]);
});

test("a seed votes along its edges, and an exact edge votes louder", () => {
  const result = recall(graph, "retry");
  assert.deepEqual(result.seeds, ["src/retry.js"]);
  const byId = new Map(result.scores.map((entry) => [entry.id, entry.score]));
  assert.ok(byId.get("lib/http.js") > 0, "neighbour scored");
  assert.ok(byId.get("src/retry.js") >= byId.get("lib/http.js"), "the seed itself is not outvoted");
});

test("the path starts at the winner and stays within the limit", () => {
  const result = recall(graph, "retry");
  assert.equal(result.path[0], "src/retry.js");
  assert.ok(result.path.length <= 4);
});

test("no tokens or no seeds returns an empty, partial result", () => {
  assert.deepEqual(recall(graph, "!!").scores, []);
  assert.equal(recall(graph, "!!").partial, true);
  assert.deepEqual(recall(graph, "zebra").seeds, []);
});

test("walk stops when the next node adds nothing", () => {
  const ranked = [{ id: "a", score: 2 }, { id: "b", score: 1 }];
  const adjacency = new Map([["a", [{ id: "b", weight: 1 }]], ["b", []]]);
  assert.deepEqual(walk(ranked, adjacency, 4), ["a", "b"]);
});

test("recall uses consistent Unicode and accent-folded lexical matching", () => {
  const multilingual = { nodes: [{ id: "src/évaluation.js" }, { id: "src/分析报告.js" }, { id: "src/привет.js" }], edges: [] };
  assert.deepEqual(recall(multilingual, "evaluation").seeds, ["src/évaluation.js"]);
  assert.deepEqual(recall(multilingual, "分析报告").seeds, ["src/分析报告.js"]);
  assert.deepEqual(recall(multilingual, "привет").seeds, ["src/привет.js"]);
});
