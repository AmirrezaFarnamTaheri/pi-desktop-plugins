"use strict";

/**
 * Impact walk checks, offline and deterministic: depth reporting, the minimum
 * depth rule when seeds start at different depths or a node has two paths, the
 * frontier flags that say "there was more past your depth", and the hostile
 * inputs a heuristic graph can actually contain.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const impact = require("../shared/impact.cjs");

const nodesOf = (ids) => ids.map((id) => ({ id }));
const link = (from, to) => ({ from, to });
const graphOf = (ids, edges) => ({ nodes: nodesOf(ids), edges });
const chain = graphOf(
  ["a.js", "b.js", "c.js", "d.js"],
  [link("a.js", "b.js"), link("b.js", "c.js"), link("c.js", "d.js")],
);

test("a chain reports each hop at its own depth", () => {
  const result = impact.impactOf(chain, "a.js");

  assert.deepEqual(result.dependencies, ["b.js", "c.js", "d.js"]);
  assert.deepEqual(result.depths.dependencies, { "a.js": 0, "b.js": 1, "c.js": 2, "d.js": 3 });
  assert.deepEqual(result.dependents, []);
  assert.deepEqual(result.depths.dependents, { "a.js": 0 }, "the seed is depth 0 in both directions");
  assert.deepEqual(result.frontierTruncated, { dependencies: false, dependents: false });
  assert.deepEqual(result.wouldReachMore, { dependencies: false, dependents: false });
  assert.equal(impact.oneHopBeyond(result), false);
});

test("seeds at different depths report each node at its minimum depth", () => {
  // deep -1-> middle -2-> shared, shallow -(3+1)-> shared. A single FIFO pops the
  // depth-3 seed before the depth-1 node discovered under the depth-0 one, and
  // reports `shared` at 4; buckets pop in depth order, so it stays at 2.
  const adjacency = new Map([
    ["deep", ["middle"]],
    ["middle", ["shared"]],
    ["shallow", ["shared"]],
    ["shared", []],
  ]);
  const walk = impact.multiSeedWalk(adjacency, [{ id: "deep", depth: 0 }, { id: "shallow", depth: 3 }], {});
  assert.equal(walk.depths.get("shared"), 2);
  assert.equal(walk.depths.get("middle"), 1);
  assert.deepEqual(walk.nodes, ["middle", "shared"]);

  const flipped = impact.multiSeedWalk(adjacency, [{ id: "shallow", depth: 3 }, { id: "deep", depth: 0 }], {});
  assert.equal(flipped.depths.get("shared"), 2, "seed order does not change the answer");
});

test("maxDepth sets the frontier only when something is left beyond it", () => {
  const capped = impact.impactOf(chain, "a.js", { maxDepth: 1 });
  assert.deepEqual(capped.dependencies, ["b.js"]);
  assert.equal(capped.frontierTruncated.dependencies, true, "c.js is reachable, just past the cap");
  assert.equal(capped.wouldReachMore.dependencies, true);
  assert.equal(capped.frontierTruncated.dependents, false, "per direction: reverse found nothing at all");
  assert.equal(impact.oneHopBeyond(capped), true);

  const exhausted = impact.impactOf(chain, "a.js", { maxDepth: 3 });
  assert.deepEqual(exhausted.dependencies, ["b.js", "c.js", "d.js"]);
  assert.equal(exhausted.frontierTruncated.dependencies, false, "the component ends at depth 3");
  assert.equal(exhausted.wouldReachMore.dependencies, false);

  const unlimited = impact.impactOf(chain, "a.js");
  assert.equal(unlimited.frontierTruncated.dependencies, false, "the default stays unbounded");
  assert.equal(impact.oneHopBeyond(unlimited), false);
});

test("a node reachable by two paths is reported once at its minimum depth", () => {
  const graph = graphOf(
    ["a.js", "m.js", "x.js"],
    [link("a.js", "m.js"), link("m.js", "x.js"), link("a.js", "x.js")],
  );
  const result = impact.impactOf(graph, "a.js");

  assert.deepEqual(result.dependencies, ["m.js", "x.js"]);
  assert.equal(result.depths.dependencies["x.js"], 1, "the direct edge wins over the longer path");
});

test("a filter drops a node from the output without hiding what is behind it", () => {
  const result = impact.impactOf(chain, "a.js", { filter: (id) => id !== "b.js" });

  assert.equal(result.dependencies.includes("b.js"), false, "rejected, so not reported");
  assert.deepEqual(result.dependencies, ["c.js", "d.js"], "the walk still went through it");
  assert.equal(result.depths.dependencies["b.js"], undefined, "depth describes the output, not the path");
  assert.equal(result.depths.dependencies["d.js"], 3);
});

test("a node a filter rejected can still be reported from a later path", () => {
  // x arrives at depth 2 through p1 (rejected) and again at depth 4 through q.
  const graph = graphOf(
    ["a.js", "p1.js", "p2.js", "r.js", "q.js", "x.js"],
    [
      link("a.js", "p1.js"), link("p1.js", "x.js"),
      link("a.js", "p2.js"), link("p2.js", "r.js"), link("r.js", "q.js"), link("q.js", "x.js"),
    ],
  );
  const result = impact.impactOf(graph, "a.js", { filter: (id, at) => id !== "x.js" || at.depth > 2 });

  assert.equal(result.dependencies.includes("x.js"), true, "the later qualifying arrival still reports it");
  assert.equal(result.depths.dependencies["x.js"], 4);
});

test("maxNodes stops the walk and says so without claiming a depth frontier", () => {
  const bounded = impact.impactOf(chain, "a.js", { maxNodes: 2 });

  assert.deepEqual(bounded.dependencies, ["b.js", "c.js"]);
  assert.equal(bounded.maxNodesHit.dependencies, true);
  assert.equal(bounded.frontierTruncated.dependencies, false, "a node budget is not a depth cap");
  assert.equal(bounded.wouldReachMore.dependencies, false);
  assert.equal(bounded.maxNodesHit.dependents, false);
});

test("the caps that were applied are echoed on the result", () => {
  assert.deepEqual(impact.impactOf(chain, "a.js").caps, { maxDepth: null, maxNodes: null }, "no caps is stated, not implied");
  assert.deepEqual(impact.impactOf(chain, "a.js", { maxDepth: 2 }).caps, { maxDepth: 2, maxNodes: null });
  assert.deepEqual(impact.impactOf(chain, "a.js", { maxDepth: 2, maxNodes: 5 }).caps, { maxDepth: 2, maxNodes: 5 });
  assert.deepEqual(
    impact.impactOf(chain, "a.js", { maxNodes: -1 }).caps,
    { maxDepth: null, maxNodes: 0 },
    "a negative node cap clamps to seed-only instead of unlimited",
  );
  assert.equal(
    JSON.stringify(impact.impactOf(chain, "a.js").caps).includes("Infinity"),
    false,
    "Infinity must never reach the panel bridge",
  );
});

test("partial still reports the scan, not the walk", () => {
  assert.equal(impact.impactOf(chain, "a.js").partial, false);
  assert.equal(impact.impactOf({ ...chain, truncated: true }, "a.js").partial, true);
  assert.equal(
    impact.impactOf({ ...chain, analysisMode: "bounded-static-heuristic" }, "a.js", { maxDepth: 1 }).partial,
    true,
    "an own depth cap does not make the scan partial",
  );
});

test("hostile input does not throw", () => {
  assert.throws(() => impact.impactOf({ nodes: [], edges: [] }, "missing.js"), /Unknown file in current graph/);

  const solo = impact.impactOf(graphOf(["a.js"], []), "a.js");
  assert.deepEqual(solo.dependencies, []);
  assert.deepEqual(solo.dependents, []);
  assert.deepEqual(solo.depths.dependencies, { "a.js": 0 });

  const loop = graphOf(["a.js", "b.js"], [link("a.js", "b.js"), link("b.js", "a.js")]);
  assert.deepEqual(impact.impactOf(loop, "a.js").dependencies, ["b.js"], "a cycle terminates");
  assert.deepEqual(impact.impactOf(loop, "a.js").dependents, ["b.js"]);
  assert.deepEqual(impact.impactOf(graphOf(["s.js"], [link("s.js", "s.js")]), "s.js").dependencies, []);

  const junk = {
    nodes: [{ id: "a.js" }, null, { id: 7 }],
    edges: [null, { from: 1 }, { to: 2 }, link("a.js", "a.js")],
  };
  assert.deepEqual(impact.impactOf(junk, "a.js").dependencies, [], "malformed edges are skipped");

  // A cap that is not a number is absent (unlimited); a cap that is a negative
  // number is a caller mistake and clamps to 0 rather than granting the full walk.
  const unnumbered = { maxDepth: "nope", maxNodes: "nope" };
  assert.deepEqual(
    impact.impactOf(graphOf(["a.js", "b.js"], [link("a.js", "b.js")]), "a.js", unnumbered).dependencies,
    ["b.js"],
    "unusable caps fall back to unlimited",
  );
  const negative = impact.impactOf(graphOf(["a.js", "b.js"], [link("a.js", "b.js")]), "a.js", { maxDepth: -3 });
  assert.deepEqual(negative.dependencies, [], "a negative depth is not a request for the whole component");
  assert.equal(negative.frontierTruncated.dependencies, true, "and the frontier says so");
  assert.deepEqual(negative.caps, { maxDepth: 0, maxNodes: null }, "the applied cap is echoed back");
});
