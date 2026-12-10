"use strict";

/** Scanner-level checks for self-imports and edge-confidence upgrades. */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const analysis = require("../shared/analysis.cjs");
const { __internals } = require("../main");

function fixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "graphdock-edges-"));
  for (const [relative, body] of Object.entries(files)) {
    const full = path.join(root, relative);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, "utf8");
  }
  return root;
}

test("a file importing itself reaches cycle analysis", () => {
  const root = fixture({ "a.js": "import './a.js';\nexport const value = 1;\n" });
  try {
    const graph = __internals.buildGraph(root);
    assert.equal(graph.edges.some((edge) => edge.from === "a.js" && edge.to === "a.js"), true, "self edge kept");
    const cycles = analysis.cycles(graph.nodes, graph.edges);
    assert.equal(cycles.count, 1);
    assert.deepEqual(cycles.components, [["a.js"]]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("a later exact match upgrades an earlier inferred confidence", () => {
  // './widget' resolves through index (INFERRED) first; './widget/index.ts' is exact.
  const root = fixture({
    "app.ts": "import a from './widget';\nimport b from './widget/index';\nimport c from './widget/index.ts';\n",
    "widget/index.ts": "export default 1;\n",
  });
  try {
    const graph = __internals.buildGraph(root);
    const edges = graph.edges.filter((edge) => edge.from === "app.ts" && edge.to === "widget/index.ts");
    assert.equal(edges.length, 1, "one edge per pair");
    assert.equal(edges[0].confidence, "EXTRACTED", "strongest evidence wins");
    const summary = analysis.confidenceSummary(graph.edges);
    assert.equal(summary.INFERRED, 0, "no inferred edge left for that pair");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("a body that starts with a call still resolves to the declaration brace", () => {
  const { extractSymbols } = require("../shared/symbols.cjs");
  const source = [
    "function run() { initialize();",
    "  return helper();",
    "}",
    "",
  ].join("\n");
  const run = extractSymbols(source, "js").symbols.find((s) => s.name === "run");
  assert.equal(run.endLine, 3, "the lastIndexOf bug ended the body on line 1");
});
