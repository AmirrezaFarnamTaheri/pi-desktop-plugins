"use strict";

/**
 * Impact analysis for one file: the transitive walk in both directions.
 *
 * The dock asks two questions about a file — what does it import, and who
 * imports it — and both are the same traversal over opposite adjacency maps.
 * The walk is shaped after a multi-seed caller traversal (ast-bro's
 * `calls/traverse.rs`), re-implemented here; three properties are load-bearing:
 *
 *   1. **Depth buckets, not one FIFO.** A single queue is only depth-ordered
 *      when everything in it sits within one depth of everything else, which a
 *      spread of seed depths breaks: a deeper seed can be popped before the
 *      shallower nodes discovered under a nearer one, so a node reachable both
 *      ways is first seen at the wrong (longer) depth. A map keyed by depth
 *      pops in nondecreasing order whatever the spread, which is exactly what
 *      makes "first visit = minimum depth" true.
 *   2. **Two visited sets.** `seen` decides what is walked, `reported` decides
 *      what is returned. A node a filter drops is still walked through, so a
 *      filter can never hide the deeper nodes behind it, and a later qualifying
 *      arrival can still report that node.
 *   3. **An honest frontier.** `frontierTruncated` is computed once the walk is
 *      final, from the nodes the depth cap stopped us at — never from a
 *      post-hoc filter of the returned list, and never from a cap that belongs
 *      to the *scan*. It answers "was there more past the depth you gave me",
 *      not "was the graph capped elsewhere". `wouldReachMore` is the stricter
 *      reading of the same frontier: a bigger depth would actually *show* a
 *      node that is not already in the result.
 *
 * Defaults: both caps are unlimited, so a caller that passes no options keeps
 * the unbounded walk it had before. A cap that is present but negative is
 * clamped to 0 (seed only) and reported on `caps`, and a cap that is not a
 * number at all is treated as absent — never as a request to walk everything.
 * `caps` on the result always says what was applied, so `null` (unlimited) is
 * the caller's own choice rather than the default it never saw.
 */

/**
 * A cap, or `Infinity` when absent/unusable. Zero is meaningful ("seed only").
 *
 * A negative cap is not a request for "unlimited": it is a caller mistake, and
 * granting the unbounded walk is the expensive way to honour it. Clamp it to 0
 * and let `impactOf` echo the applied cap, so the caller sees the difference
 * instead of silently getting the whole component back.
 */
function capOf(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return Infinity;
  return n < 0 ? 0 : Math.floor(n);
}

/** The caps as applied, in a form that survives the panel bridge (`null` = unlimited). */
function capsOf(options) {
  const bridgeable = (cap) => (Number.isFinite(cap) ? cap : null);
  return {
    maxDepth: bridgeable(capOf(options && options.maxDepth)),
    maxNodes: bridgeable(capOf(options && options.maxNodes)),
  };
}

function bucketPush(buckets, depth, id) {
  if (!buckets.has(depth)) buckets.set(depth, []);
  buckets.get(depth).push(id);
}

/**
 * Breadth-first walk from one or more `{ id, depth }` seeds over a directed
 * adjacency map.
 *
 * Each seed starts at its own depth, so a node reachable from two seeds keeps
 * the smaller total depth. Seeds themselves are never reported.
 *
 * @param {Map<string, string[]>} adjacency
 * @param {Array<{ id: string, depth?: number }>} seeds
 * @param {{ maxDepth?: number, maxNodes?: number, filter?: (id: string, at: { depth: number, from: string }) => boolean }} [options]
 * @returns {{
 *   nodes: string[],
 *   depths: Map<string, number>,
 *   frontierTruncated: boolean,
 *   wouldReachMore: boolean,
 *   maxNodesHit: boolean,
 * }}
 */
function multiSeedWalk(adjacency, seeds, options) {
  const maxDepth = capOf(options && options.maxDepth);
  const maxNodes = capOf(options && options.maxNodes);
  const filter = typeof (options && options.filter) === "function" ? options.filter : null;
  const edgesFrom = adjacency instanceof Map ? adjacency : new Map();

  const seen = new Set();
  const reported = new Set();
  /** id -> depth at which it was reported (seeds included, at their seed depth). */
  const depths = new Map();
  /** depth -> ids discovered at that depth, popped in nondecreasing depth order. */
  const buckets = new Map();
  const nodes = [];
  /** Nodes the depth cap kept us from expanding; the frontier, once final. */
  const cutoff = new Set();
  let maxNodesHit = false;

  // Shallowest seed first, so a node seeded twice keeps its minimum depth.
  const ordered = (seeds || [])
    .filter((seed) => seed && typeof seed.id === "string" && seed.id)
    .map((seed) => ({ id: seed.id, depth: Number.isFinite(seed.depth) && seed.depth > 0 ? Math.floor(seed.depth) : 0 }))
    .sort((a, b) => (a.depth - b.depth) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  for (const seed of ordered) {
    // A seed is its own starting point, never its own impact.
    reported.add(seed.id);
    if (seed.depth >= maxDepth) {
      // Already at the cap: its own edges are exactly what the cap kept back.
      cutoff.add(seed.id);
      continue;
    }
    if (seen.has(seed.id)) continue;
    seen.add(seed.id);
    depths.set(seed.id, seed.depth);
    bucketPush(buckets, seed.depth, seed.id);
  }

  const startDepth = ordered.length ? ordered[0].depth : 0;
  let lastQueued = ordered.length ? ordered[ordered.length - 1].depth : startDepth - 1;
  let stopped = false;

  for (let depth = startDepth; depth <= lastQueued && !stopped; depth += 1) {
    const batch = buckets.get(depth);
    if (!batch) continue;
    buckets.delete(depth);
    for (const id of batch) {
      for (const next of edgesFrom.get(id) || []) {
        const nextDepth = depth + 1;
        const firstVisit = !seen.has(next);
        if (firstVisit) seen.add(next);
        if (!reported.has(next) && (!filter || filter(next, { depth: nextDepth, from: id }))) {
          if (nodes.length >= maxNodes) {
            // The node budget, not the depth cap, ended this walk. Keep the two
            // apart: a node cap says nothing about the depth frontier.
            maxNodesHit = true;
            stopped = true;
            break;
          }
          reported.add(next);
          depths.set(next, nextDepth);
          nodes.push(next);
        }
        if (!firstVisit) continue;
        if (nextDepth >= maxDepth) {
          cutoff.add(next);
          continue;
        }
        bucketPush(buckets, nextDepth, next);
        if (nextDepth > lastQueued) lastQueued = nextDepth;
      }
      if (stopped) break;
    }
  }

  // Only now is the frontier final. Checking mid-walk would make the answer
  // depend on the order buckets happened to be popped in.
  let frontierTruncated = false;
  let wouldReachMore = false;
  for (const id of cutoff) {
    const next = edgesFrom.get(id) || [];
    if (next.length > 0) frontierTruncated = true;
    if (!wouldReachMore && next.some((node) => !seen.has(node))) wouldReachMore = true;
  }

  return { nodes, depths, frontierTruncated, wouldReachMore, maxNodesHit };
}

/** Does a finished result still have something one hop past its depth? */
function oneHopBeyond(result) {
  const more = result && result.wouldReachMore;
  return Boolean(more && (more.dependencies || more.dependents));
}

/**
 * Transitive dependencies and dependents of one file.
 *
 * Both directions are the same walk, so both caps apply per direction and each
 * direction reports its own frontier honestly: one direction can run out while
 * the other is still cut short.
 *
 * `depths` holds the depth at which each *reported* node was reached in that
 * direction, plus the queried file at depth 0. A node a filter dropped has no
 * depth because it is not in the output — it was still walked through.
 */
function impactOf(graph, id, options) {
  const nodes = (graph && graph.nodes) || [];
  const edges = (graph && graph.edges) || [];
  if (!nodes.some((node) => node && node.id === id)) throw Error("Unknown file in current graph");

  const forward = new Map();
  const reverse = new Map();
  const link = (map, from, to) => {
    if (!map.has(from)) map.set(from, []);
    map.get(from).push(to);
  };
  for (const edge of edges) {
    if (!edge || typeof edge.from !== "string" || typeof edge.to !== "string") continue;
    // A document that names this file is not a dependant of it. Citation edges are
    // deliberately left out here, as in every other analysis: "what breaks if I
    // change this" is an import question, and a README mentioning the file does
    // not break. The graph still carries those edges; `graph.citations` totals
    // them so the omission is visible rather than silent.
    if (edge.kind === "citation") continue;
    link(forward, edge.from, edge.to);
    link(reverse, edge.to, edge.from);
  }

  const seeds = [{ id, depth: 0 }];
  const dependencies = multiSeedWalk(forward, seeds, options);
  const dependents = multiSeedWalk(reverse, seeds, options);

  return {
    id,
    // The arrays keep their old shape and order: sorted ids, seed excluded.
    dependencies: dependencies.nodes.slice().sort(),
    dependents: dependents.nodes.slice().sort(),
    depths: {
      dependencies: Object.fromEntries(dependencies.depths),
      dependents: Object.fromEntries(dependents.depths),
    },
    // Per direction, because the two walks are separate.
    frontierTruncated: {
      dependencies: dependencies.frontierTruncated,
      dependents: dependents.frontierTruncated,
    },
    wouldReachMore: {
      dependencies: dependencies.wouldReachMore,
      dependents: dependents.wouldReachMore,
    },
    maxNodesHit: {
      dependencies: dependencies.maxNodesHit,
      dependents: dependents.maxNodesHit,
    },
    // The caps actually applied, echoed rather than left for the caller to guess.
    // `null` is "unlimited" (Infinity does not survive the bridge), and a negative
    // request appears here as the 0 it was clamped to.
    caps: capsOf(options),
    // Unchanged: whether the *scan* was partial, not whether this walk was cut.
    partial: Boolean(
      (graph && graph.analysisMode) === "bounded-static-heuristic"
      || (graph && graph.truncated)
      || (graph && graph.unresolvedImports)
      || (graph && graph.unsupportedLanguages && graph.unsupportedLanguages.length)
      || (graph && graph.unreadableFiles)
      || (graph && graph.truncatedFiles),
    ),
  };
}

module.exports = { impactOf, multiSeedWalk, oneHopBeyond };
