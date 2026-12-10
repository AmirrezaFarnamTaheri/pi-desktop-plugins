"use strict";

/**
 * Deterministic gating for ranked skills.
 *
 * Ranking alone always returns *something*, and a short list of "the least
 * irrelevant skills" is worse than no list: it spends prompt budget and nudges
 * the model toward whatever came top. This gate can return an empty array, and
 * that is the point.
 *
 * Rules, all explainable without a model:
 *   - no query tokens → nothing
 *   - no positive score → nothing
 *   - keep only scores ≥ `max(minScore, RELATIVE_FLOOR · topScore)`
 *   - require at least one shared token between query and skill text
 *   - never exceed `maxSelect`
 */

const rank = require("./skill-rank.js");

const RELATIVE_FLOOR = 0.4;

function tokensOf(candidate) {
  return new Set(
    rank.tokenize(
      [candidate.name, candidate.description, candidate.desc, candidate.text, candidate.id]
        .filter((value) => typeof value === "string")
        .join(" "),
    ),
  );
}

function gate(candidates, query, options) {
  const opts = options && typeof options === "object" ? options : {};
  const maxSelect = Number.isFinite(Number(opts.maxSelect)) && Number(opts.maxSelect) > 0
    ? Math.floor(Number(opts.maxSelect))
    : 2;
  const minScore = Number.isFinite(Number(opts.minScore)) ? Number(opts.minScore) : 0;

  const list = (Array.isArray(candidates) ? candidates : [])
    .filter((candidate) => candidate && typeof candidate === "object")
    .map((candidate) => ({
      candidate,
      score: Number.isFinite(Number(candidate.score)) ? Number(candidate.score) : 0,
      id: typeof candidate.id === "string" ? candidate.id : "",
    }));
  if (list.length === 0) return [];

  const queryTokens = new Set(rank.tokenize(query));
  if (queryTokens.size === 0) return [];

  const topScore = Math.max(...list.map((entry) => entry.score));
  if (!(topScore > 0)) return [];

  const floor = Math.max(minScore, RELATIVE_FLOOR * topScore);

  // Absolute relevance answers a different question than the relative floor:
  // "is the best hit about this turn at all?". Without it the gate can only tell
  // that one candidate is less bad than the others, and it always keeps one.
  // `rank.isRelevant` and `DEFAULTS.relevanceFloor` were exported, tested and
  // never called by the router or by this gate.
  const relevanceFloor = Number.isFinite(Number(opts.relevanceFloor)) ? Number(opts.relevanceFloor) : null;
  const withRelevance = list.filter((entry) => Number.isFinite(Number(entry.candidate.relevance)));
  if (relevanceFloor !== null && withRelevance.length > 0) {
    const best = withRelevance.reduce((top, entry) =>
      Number(entry.candidate.relevance) > Number(top.candidate.relevance) ? entry : top,
    );
    if (!rank.isRelevant(best.candidate, { relevanceFloor })) return [];
  }

  return list
    .filter((entry) => {
      if (entry.score < floor) return false;
      const own = tokensOf(entry.candidate);
      for (const token of queryTokens) {
        if (own.has(token)) return true;
      }
      return false;
    })
    .sort((a, b) => (b.score - a.score) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, maxSelect)
    .map((entry) => entry.candidate);
}

module.exports = { RELATIVE_FLOOR, gate };
