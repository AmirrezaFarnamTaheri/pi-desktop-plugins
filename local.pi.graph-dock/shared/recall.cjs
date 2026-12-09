"use strict";

/**
 * Query recall over the import graph.
 *
 * The dock answers "who imports whom"; this answers "where should I look for X"
 * without an embedding index. The shape is stolen from graph-RAG's cheaper half:
 * find a few edges lexically, let each edge vote for the nodes it joins, then walk
 * the strongest chain out from the winner. No vectors, no index, no model call —
 * it runs on the same in-memory graph the panel already builds.
 *
 * Confidence is not decoration here: an EXTRACTED edge votes at full weight, an
 * INFERRED edge at half, an AMBIGUOUS one at a quarter. A guessed import should
 * not outvote an exact one.
 */

const EDGE_WEIGHT = { EXTRACTED: 1, INFERRED: 0.5, AMBIGUOUS: 0.25 };
const MIN_TOKEN = 3;
const MAX_PATH = 4;

function tokensOf(text) {
  const raw = String(text || "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase();
  return [...new Set(raw.split(/[^a-z0-9]+/).filter((token) => token.length >= MIN_TOKEN))];
}

function weightOf(edge) {
  return EDGE_WEIGHT[edge && edge.confidence] || 0.25;
}

/** Nodes whose id or basename matches a query token. */
function seedNodes(graph, tokens) {
  const seeds = [];
  for (const node of graph.nodes || []) {
    const haystack = `${node.id} ${node.name || ""}`.toLowerCase();
    const hits = tokens.filter((token) => haystack.includes(token));
    if (hits.length === 0) continue;
    seeds.push({ id: node.id, score: hits.length });
  }
  seeds.sort((a, b) => (b.score - a.score) || (a.id < b.id ? -1 : 1));
  return seeds;
}

/**
 * Score nodes by edge votes from the seeds.
 * A seed starts at its own match score; every incident edge moves `weight` to the
 * far endpoint, so a well-connected file outranks a lone mention.
 */
function vote(graph, seeds) {
  // A lexical name match is stronger evidence than any single neighbour vote, so a
  // seed keeps a bonus. Without it a 1-1 tie falls to alphabetical order.
  const SEED_BONUS = 1.5;
  const seedScore = new Map(seeds.map((seed) => [seed.id, seed.score * SEED_BONUS]));
  const scores = new Map(seedScore);
  const adjacency = new Map();

  for (const edge of graph.edges || []) {
    if (!edge || typeof edge.from !== "string" || typeof edge.to !== "string") continue;
    // A self-import is kept in the graph for cycle detection, but it must not vote:
    // otherwise one file doubles its own score with no evidence from anywhere else.
    if (edge.from === edge.to) continue;
    // Documentation evidence does not vote: a README that cites a file is not a
    // dependency of it, so it must not move weight between neighbours. Docs can
    // still be a *seed* — they are a sensible place to look for a topic — they
    // just do not connect two files the way an import does.
    if (edge.kind === "citation") continue;
    if (!adjacency.has(edge.from)) adjacency.set(edge.from, []);
    if (!adjacency.has(edge.to)) adjacency.set(edge.to, []);
    adjacency.get(edge.from).push({ id: edge.to, weight: weightOf(edge) });
    adjacency.get(edge.to).push({ id: edge.from, weight: weightOf(edge) });
  }

  // Vote with the raw match score: the bonus is a ranking prior, not evidence, so it
  // must not travel along the edge and tie the seed with its own neighbour.
  for (const seed of seeds) {
    const id = seed.id;
    const base = seed.score;
    for (const neighbour of adjacency.get(id) || []) {
      scores.set(neighbour.id, (scores.get(neighbour.id) || 0) + base * neighbour.weight);
    }
  }

  return {
    scores,
    adjacency,
    ranked: [...scores.entries()]
      .map(([id, score]) => ({ id, score: Math.round(score * 1000) / 1000 }))
      .sort((a, b) => (b.score - a.score) || (a.id < b.id ? -1 : 1)),
  };
}

/** Greedy walk from the best node through its strongest unvisited neighbours. */
function walk(ranked, adjacency, limit) {
  if (ranked.length === 0) return [];
  const path = [ranked[0].id];
  const visited = new Set(path);
  const byId = new Map(ranked.map((entry) => [entry.id, entry.score]));
  const floor = ranked[0].score * 0.2;

  while (path.length < limit) {
    const current = path[path.length - 1];
    const next = (adjacency.get(current) || [])
      .filter((neighbour) => !visited.has(neighbour.id) && (byId.get(neighbour.id) || 0) > 0)
      .sort((a, b) => ((byId.get(b.id) || 0) - (byId.get(a.id) || 0))
        || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
    if (!next || (byId.get(next.id) || 0) < floor) break;
    path.push(next.id);
    visited.add(next.id);
  }
  return path;
}

/**
 * One call: tokens → seeds → votes → ranked nodes and the strongest chain.
 * `partial` mirrors the graph's own honesty flag: a capped scan cannot promise
 * the best answer, only the best answer inside what it read.
 */
function recall(graph, query, options) {
  const opts = options && typeof options === "object" ? options : {};
  const limit = Number.isFinite(Number(opts.limit)) && Number(opts.limit) > 0 ? Math.floor(Number(opts.limit)) : 10;
  const tokens = tokensOf(query);
  if (tokens.length === 0) {
    return { query: String(query || ""), tokens, seeds: [], scores: [], path: [], partial: true };
  }

  const seeds = seedNodes(graph, tokens).slice(0, opts.maxSeeds || 8);
  if (seeds.length === 0) {
    return { query: String(query || ""), tokens, seeds: [], scores: [], path: [], partial: true };
  }

  const { ranked, adjacency } = vote(graph, seeds);
  return {
    query: String(query || ""),
    tokens,
    seeds: seeds.map((seed) => seed.id),
    scores: ranked.slice(0, limit),
    path: walk(ranked, adjacency, MAX_PATH),
    partial: Boolean(graph && (graph.truncated || graph.analysisMode !== "exact")),
  };
}

module.exports = { EDGE_WEIGHT, tokensOf, seedNodes, vote, walk, recall };
