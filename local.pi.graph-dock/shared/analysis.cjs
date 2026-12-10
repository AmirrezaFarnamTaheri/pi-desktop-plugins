"use strict";

/**
 * Graph intelligence for Graph Dock.
 *
 * The dock already answers "who imports whom" as a bounded, in-memory scan. This
 * module turns that same edge list into the questions a reviewer actually asks:
 * which files are the hubs, which areas form modules, and what is circular. No
 * index, no database, no dependency — it consumes the graph the scanner just
 * built and is thrown away with it.
 *
 * Everything here is deliberately honest about its own precision: the graph is
 * heuristic, so a "community" is a modularity grouping of import edges, not an
 * architectural boundary, and callers must label it as such in the UI.
 */

const TYPE_ONLY = /\.d\.ts$/i;
const TEST_SEGMENTS = new Set(["test", "tests", "__tests__", "spec", "specs", "__mocks__", "fixtures"]);
const TEST_BASENAME = /(?:\.(?:test|spec)\.[a-z]+|_test\.go)$/i;

/** Confidence vocabulary, shared with the scanner. Serialised upper-case. */
const CONFIDENCE = {
  extracted: "EXTRACTED",
  inferred: "INFERRED",
  ambiguous: "AMBIGUOUS",
  call: "AMBIGUOUS",
};

/** Map an internal resolution kind to its public confidence label. */
function edgeConfidence(kind) {
  const label = CONFIDENCE[kind];
  if (!label) throw new RangeError(`unknown edge kind: ${kind}`);
  return label;
}

/*
 * Documentation evidence is not import evidence.
 *
 * A resolved citation from a README to `src/net/retry.rs` is real evidence that a
 * reader of this codebase would follow, which is why the graph carries it. But it
 * is not a dependency: nothing loads that file at runtime because a document
 * mentions it. So every analysis in this module — godNodes, communities, cycles,
 * levels, confidenceSummary — deliberately filters citation edges and
 * documentation nodes out, and reports about imports only. The graph still holds the edges;
 * `main.js` reports the citation totals separately so nothing is lost.
 */
function isDocumentationNode(node) {
  return Boolean(node && node.docs === true);
}

function isDocumentationEdge(edge) {
  return Boolean(edge && edge.kind === "citation");
}

/** Node ids that are source files: documentation is not a code module. */
function codeIds(nodes) {
  const docs = new Set();
  for (const node of nodes || []) if (isDocumentationNode(node)) docs.add(node.id);
  return nodeIds(nodes).filter((id) => !docs.has(id));
}

function isTypeOnly(id) {
  return TYPE_ONLY.test(String(id || ""));
}

function isTestNode(id) {
  const value = String(id || "");
  if (!value) return true;
  const base = value.slice(value.lastIndexOf("/") + 1);
  if (TEST_BASENAME.test(base)) return true;
  return value.split("/").some((segment) => TEST_SEGMENTS.has(segment));
}

/** Node ids in a stable order, so every function below is deterministic. */
function nodeIds(nodes) {
  const seen = new Set();
  const ids = [];
  for (const node of nodes || []) {
    const id = node && typeof node.id === "string" ? node.id : null;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids.sort();
}

/**
 * Degree-ranked hubs. Files with no edges and test/type-only files are excluded —
 * a test helper that imports everything is not an architectural hub.
 */
function godNodes(nodes, edges, options) {
  const limit = positiveInt(options && options.limit, 10);
  // A README that cites twenty files is not an architectural hub: doc nodes and
  // their citation edges are left out of the degree ranking.
  const ids = new Set(codeIds(nodes));
  const inDegree = new Map();
  const outDegree = new Map();
  for (const edge of edges || []) {
    if (!edge || typeof edge.from !== "string" || typeof edge.to !== "string") continue;
    if (!ids.has(edge.from) || !ids.has(edge.to)) continue;
    if (edge.from === edge.to) continue;
    if (isDocumentationEdge(edge)) continue;
    // An edge touching a test or type-only file says "the tests use this", not
    // "the architecture depends on this", so it does not count toward degree.
    if (isTestNode(edge.from) || isTestNode(edge.to)) continue;
    if (isTypeOnly(edge.from) || isTypeOnly(edge.to)) continue;
    outDegree.set(edge.from, (outDegree.get(edge.from) || 0) + 1);
    inDegree.set(edge.to, (inDegree.get(edge.to) || 0) + 1);
  }

  const ranked = [];
  for (const id of nodeIds(nodes)) {
    if (isTestNode(id) || isTypeOnly(id)) continue;
    const incoming = inDegree.get(id) || 0;
    const outgoing = outDegree.get(id) || 0;
    const degree = incoming + outgoing;
    if (degree === 0) continue;
    ranked.push({ id, degree, inDegree: incoming, outDegree: outgoing });
  }
  ranked.sort((a, b) => (b.degree - a.degree) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return ranked.slice(0, limit);
}

/**
 * Louvain local moving over the undirected projection of the import graph.
 *
 * One phase only (no aggregation): enough to separate obvious modules, cheap
 * enough to run on every scan, and honest about what it is. Self-loops are
 * dropped because they carry no community signal at file granularity.
 */
function communities(nodes, edges, options) {
  const resolution = positiveNumber(options && options.resolution, 1);
  const maxPasses = positiveInt(options && options.maxPasses, 20);
  const ids = codeIds(nodes);
  if (ids.length === 0) return { assignments: {}, count: 0, modularity: 0 };

  const present = new Set(ids);
  /** Undirected weight per pair, stored once under a canonical key. */
  const pairWeight = new Map();
  for (const edge of edges || []) {
    if (!edge || typeof edge.from !== "string" || typeof edge.to !== "string") continue;
    if (edge.from === edge.to) continue;
    if (!present.has(edge.from) || !present.has(edge.to)) continue;
    // Two documents that cite each other are not a module; citation edges are
    // not import evidence, so they do not join two things into a community.
    if (isDocumentationEdge(edge)) continue;
    const key = edge.from < edge.to ? `${edge.from}\u0000${edge.to}` : `${edge.to}\u0000${edge.from}`;
    pairWeight.set(key, (pairWeight.get(key) || 0) + 1);
  }

  const incident = new Map(ids.map((id) => [id, new Map()]));
  let totalWeight = 0;
  for (const [key, weight] of pairWeight) {
    const [a, b] = key.split("\u0000");
    incident.get(a).set(b, weight);
    incident.get(b).set(a, weight);
    totalWeight += weight;
  }

  // Isolated nodes keep their own community; the moving phase simply never moves them.
  if (totalWeight === 0) {
    const assignments = {};
    ids.forEach((id, index) => {
      assignments[id] = index;
    });
    return { assignments, count: ids.length, modularity: 0 };
  }

  const degree = new Map(ids.map((id) => [id, 0]));
  for (const [id, neighbors] of incident) {
    let sum = 0;
    for (const weight of neighbors.values()) sum += weight;
    degree.set(id, sum);
  }

  const community = new Map(ids.map((id) => [id, id]));
  const communityDegree = new Map(ids.map((id) => [id, degree.get(id)]));
  const twoM = 2 * totalWeight;

  for (let pass = 0; pass < maxPasses; pass += 1) {
    let moved = false;
    for (const id of ids) {
      const own = community.get(id);
      const ki = degree.get(id) || 0;
      if (ki === 0) continue;

      // Weight of this node's edges into each neighbouring community.
      const weightByCommunity = new Map();
      for (const [neighbor, weight] of incident.get(id)) {
        const target = community.get(neighbor);
        weightByCommunity.set(target, (weightByCommunity.get(target) || 0) + weight);
      }

      communityDegree.set(own, (communityDegree.get(own) || 0) - ki);
      let best = own;
      let bestGain = (weightByCommunity.get(own) || 0) - (resolution * (communityDegree.get(own) || 0) * ki) / twoM;
      for (const [candidate, weight] of weightByCommunity) {
        if (candidate === own) continue;
        const gain = weight - (resolution * (communityDegree.get(candidate) || 0) * ki) / twoM;
        const better = gain > bestGain + 1e-12;
        const tiedButLower = Math.abs(gain - bestGain) <= 1e-12 && candidate < best;
        if (better || tiedButLower) {
          best = candidate;
          bestGain = gain;
        }
      }
      communityDegree.set(best, (communityDegree.get(best) || 0) + ki);
      if (best !== own) {
        community.set(id, best);
        moved = true;
      }
    }
    if (!moved) break;
  }

  // Q = Σ_c [ L_c / m − resolution · (d_c / 2m)² ]
  const internal = new Map();
  for (const [key, weight] of pairWeight) {
    const [a, b] = key.split("\u0000");
    const label = community.get(a);
    if (label === community.get(b)) internal.set(label, (internal.get(label) || 0) + weight);
  }
  const groups = new Map();
  for (const id of ids) {
    const label = community.get(id);
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(id);
  }

  let modularity = 0;
  for (const [label, members] of groups) {
    const inner = internal.get(label) || 0;
    let totalDegree = 0;
    for (const id of members) totalDegree += degree.get(id) || 0;
    modularity += inner / totalWeight - resolution * (totalDegree / twoM) ** 2;
  }

  // Number communities by descending size, then by smallest member, so the
  // assignment is stable across scans of the same tree.
  const ordered = [...groups.entries()]
    .map(([label, members]) => ({ members: members.slice().sort(), label }))
    .sort((a, b) => (b.members.length - a.members.length)
      || (a.members[0] < b.members[0] ? -1 : a.members[0] > b.members[0] ? 1 : 0));

  const assignments = {};
  ordered.forEach((group, index) => {
    for (const id of group.members) assignments[id] = index;
  });

  return {
    assignments,
    count: ordered.length,
    modularity: Math.round(modularity * 10000) / 10000,
  };
}

/**
 * Strongly connected components (Tarjan, iterative so a deep chain cannot blow
 * the stack). Only real cycles are reported: SCCs of size > 1 plus self-loops.
 */
function cycles(nodes, edges, options) {
  const limit = positiveInt(options && options.limit, 50);
  const ids = codeIds(nodes);
  const present = new Set(ids);
  const adjacency = new Map(ids.map((id) => [id, []]));
  const selfLoops = new Set();

  for (const edge of edges || []) {
    if (!edge || typeof edge.from !== "string" || typeof edge.to !== "string") continue;
    if (!present.has(edge.from) || !present.has(edge.to)) continue;
    // A doc citing code is not a cycle; only import evidence closes one.
    if (isDocumentationEdge(edge)) continue;
    if (edge.from === edge.to) selfLoops.add(edge.from);
    else adjacency.get(edge.from).push(edge.to);
  }
  for (const list of adjacency.values()) list.sort();

  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const components = [];
  let counter = 0;

  for (const root of ids) {
    if (index.has(root)) continue;
    const work = [{ id: root, next: 0 }];
    index.set(root, counter);
    low.set(root, counter);
    counter += 1;
    stack.push(root);
    onStack.add(root);

    while (work.length) {
      const frame = work[work.length - 1];
      const neighbours = adjacency.get(frame.id) || [];
      if (frame.next < neighbours.length) {
        const target = neighbours[frame.next];
        frame.next += 1;
        if (!index.has(target)) {
          index.set(target, counter);
          low.set(target, counter);
          counter += 1;
          stack.push(target);
          onStack.add(target);
          work.push({ id: target, next: 0 });
        } else if (onStack.has(target)) {
          low.set(frame.id, Math.min(low.get(frame.id), index.get(target)));
        }
        continue;
      }

      work.pop();
      if (work.length) {
        const parent = work[work.length - 1];
        low.set(parent.id, Math.min(low.get(parent.id), low.get(frame.id)));
      }
      if (low.get(frame.id) === index.get(frame.id)) {
        const members = [];
        for (;;) {
          const popped = stack.pop();
          onStack.delete(popped);
          members.push(popped);
          if (popped === frame.id) break;
        }
        const isSelfLoop = members.length === 1 && selfLoops.has(members[0]);
        if (members.length > 1 || isSelfLoop) components.push(members.sort());
      }
    }
  }

  components.sort((a, b) => (b.length - a.length)
    || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  return { count: components.length, components: components.slice(0, limit) };
}

/**
 * Lakos levels: for each file, the length of the longest path that starts at a
 * leaf (a file with no outgoing dependencies) and ends at it.
 *
 * Computed by peeling, never by recursion: every file whose remaining out-degree
 * is zero takes level 0, and each of its dependents is raised to
 * max(current, level + 1) as one of its outgoing edges is consumed. A dependent
 * only joins the queue when its last dependency has been peeled, so the level it
 * carries at that moment is final — a deep chain costs iterations, not stack.
 *
 * Cycle members and nodes depending on cycles are never peeled, because a cycle has no leaf. They are parked
 * one level above the highest acyclic level so they stay visible at the top of a
 * layered drawing, and named in `cycleMembers` so a caller can label them as
 * residual instead of as a depth. `maxLevel` is the acyclic maximum, so a cycle
 * member's level is always greater than it; an empty graph gives `maxLevel: 0`
 * rather than throwing.
 */
function levels(graph, options) {
  const ids = codeIds(graph && graph.nodes);
  const present = new Set(ids);
  const dependents = new Map(ids.map((id) => [id, []]));
  const outCount = new Map(ids.map((id) => [id, 0]));

  // One edge per pair, so an out-degree and its later decrements always agree.
  const pairs = new Set();
  for (const edge of (graph && graph.edges) || []) {
    if (!edge || typeof edge.from !== "string" || typeof edge.to !== "string") continue;
    if (!present.has(edge.from) || !present.has(edge.to)) continue;
    // A document has no place in a layering of code imports: a README parked
    // above everything it cites is not a deeper module.
    if (isDocumentationEdge(edge)) continue;
    const key = `${edge.from}\u0000${edge.to}`;
    if (pairs.has(key)) continue;
    pairs.add(key);
    outCount.set(edge.from, (outCount.get(edge.from) || 0) + 1);
    // A self-loop counts as an outstanding dependency but never as an incoming
    // one: such a file then never peels and lands in `cycleMembers`, which is
    // what cycle analysis says about it too.
    if (edge.from !== edge.to) dependents.get(edge.to).push(edge.from);
  }

  const assigned = new Map();
  const queue = [];
  for (const id of ids) {
    if ((outCount.get(id) || 0) === 0) {
      assigned.set(id, 0);
      queue.push(id);
    }
  }

  for (let head = 0; head < queue.length; head += 1) {
    const id = queue[head];
    const level = assigned.get(id) || 0;
    for (const parent of dependents.get(id)) {
      if (!assigned.has(parent) || assigned.get(parent) < level + 1) assigned.set(parent, level + 1);
      const remaining = (outCount.get(parent) || 0) - 1;
      outCount.set(parent, remaining);
      if (remaining === 0) queue.push(parent);
    }
  }

  // A remaining out-degree identifies residual nodes, not necessarily cycle membership: a residual member can
  // already hold a partial level from a dependency it did manage to peel, so its
  // value cannot be trusted as a real depth.
  const values = new Map();
  const residual = [];
  let acyclicMax = 0;
  for (const id of ids) {
    if ((outCount.get(id) || 0) !== 0) {
      residual.push(id);
      continue;
    }
    const level = assigned.get(id) || 0;
    values.set(id, level);
    if (level > acyclicMax) acyclicMax = level;
  }
  const parked = acyclicMax + 1;
  for (const id of residual) values.set(id, parked);

  // The Tarjan pass is the expensive half of this function and the caller has
  // usually just run `cycles()` for the same graph. When that pass is supplied it
  // is reused instead of recomputed; otherwise this computes its own, exactly as
  // before.
  const supplied = options && typeof options === "object" ? options.cycles : null;
  const cyclePass = supplied && Array.isArray(supplied.components)
    ? supplied
    : cycles(graph?.nodes, graph?.edges, { limit: Math.max(1, ids.length) });
  const cycleMembers = cyclePass.components.flat().sort();
  const cyclic = new Set(cycleMembers);
  return { levels: values, maxLevel: acyclicMax, cycleMembers, blockedByCycles: residual.filter(id => !cyclic.has(id)).sort() };
}

/** Count edges per confidence label, for the panel's "how sure is this" line. */
function confidenceSummary(edges) {
  const summary = { EXTRACTED: 0, INFERRED: 0, AMBIGUOUS: 0 };
  for (const edge of edges || []) {
    // The panel labels this line "how sure is this" about the import graph, so a
    // citation edge's own confidence is not counted here; `main.js` reports the
    // documentation totals separately.
    if (isDocumentationEdge(edge)) continue;
    const label = edge && edge.confidence;
    if (label && Object.prototype.hasOwnProperty.call(summary, label)) summary[label] += 1;
  }
  return summary;
}

function positiveInt(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

function positiveNumber(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return n;
}
module.exports = {
  CONFIDENCE,
  edgeConfidence,
  // `isTestNode`, `isTypeOnly` and `codeIds` are internal filters: no caller
  // outside this module uses them, so they are not part of the surface.
  godNodes,
  communities,
  cycles,
  levels,
  confidenceSummary,
  isDocumentationNode,
  isDocumentationEdge,
};
