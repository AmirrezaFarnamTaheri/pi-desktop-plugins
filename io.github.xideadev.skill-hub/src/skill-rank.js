"use strict";

/**
 * Local, index-free skill ranking.
 *
 * The hub already injects a plain list of every enabled skill, which is fine
 * until the list is long enough that the model picks by name association. This
 * module ranks *candidates* against the current turn with two classic, cheap
 * techniques:
 *
 *   - **BM25** over three fields (name, description, body) — no embeddings, no
 *     model call, no network.
 *   - **Reciprocal rank fusion** to combine the three field rankings by
 *     position, so a long body cannot outvote a precise name match.
 *
 * Everything is computed from documents already in memory. There is no index
 * file, no cache on disk, and nothing to invalidate: the caller re-reads its
 * skills each turn anyway, and a bounded mtime-keyed cache lives only in the
 * process. Off by default — see `src/skill-gate.js` and the README.
 */

const FIELD_NAMES = ["name", "description", "body"];
const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "but", "by", "for", "from", "how",
  "if", "in", "into", "is", "it", "its", "of", "on", "or", "that", "the", "then",
  "there", "these", "this", "to", "was", "when", "where", "which", "who", "why",
  "will", "with", "you", "your", "use", "used", "using", "can", "should", "must",
]);
/**
 * Tunables, named once.
 *
 * `relevanceFloor` is the line between "the best hit is about this turn" and
 * "the ranker only returned the least irrelevant row". It is deliberately not
 * wired into ranking or gating yet: RRF still decides the order, and the
 * absolute score only says whether that order means anything.
 */
const DEFAULTS = {
  relevanceFloor: 0.15,
};

function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function finiteOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Tokens for matching: lower-case, camelCase and snake_case split, CJK bigrams
 * kept whole (no spaces to split on), short tokens and stopwords dropped.
 */
function tokenize(text) {
  const raw = String(text == null ? "" : text);
  if (!raw) return [];

  const tokens = [];
  const cjk = raw.match(/[\u3400-\u9FFF\uF900-\uFAFF]+/g) || [];
  for (const run of cjk) {
    for (let i = 0; i + 1 < run.length; i += 1) tokens.push(run.slice(i, i + 2));
    if (run.length === 1) tokens.push(run);
  }

  const latin = raw
    .replace(/[\u3400-\u9FFF\uF900-\uFAFF]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/_/g, " ")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

  for (const token of latin.split(/[^\p{L}\p{N}\p{M}]+/u)) {
    if (token.length < 2) continue;
    if (STOPWORDS.has(token)) continue;
    tokens.push(token);
  }
  return tokens;
}

function emptyField() {
  return { df: new Map(), tf: new Map(), lengths: new Map(), avgLength: 0, total: 0 };
}

/**
 * Build a BM25 index over `docs` (`[{ id, path, name, description, body }]`).
 * Documents without an `id` are ignored rather than guessed at.
 */
function buildIndex(docs) {
  const index = { n: 0, docs: new Map(), fields: {} };
  for (const field of FIELD_NAMES) index.fields[field] = emptyField();

  for (const doc of Array.isArray(docs) ? docs : []) {
    if (!doc || typeof doc.id !== "string" || !doc.id) continue;
    if (index.docs.has(doc.id)) continue;
    index.n += 1;
    index.docs.set(doc.id, { id: doc.id, path: doc.path || "", name: doc.name || "" });

    for (const field of FIELD_NAMES) {
      const bucket = index.fields[field];
      const tokens = tokenize(doc[field]);
      const counts = new Map();
      for (const token of tokens) counts.set(token, (counts.get(token) || 0) + 1);
      bucket.lengths.set(doc.id, tokens.length);
      bucket.total += tokens.length;
      for (const [token, count] of counts) {
        bucket.tf.set(`${doc.id}\u0000${token}`, count);
        bucket.df.set(token, (bucket.df.get(token) || 0) + 1);
      }
    }
  }

  for (const field of FIELD_NAMES) {
    const bucket = index.fields[field];
    bucket.avgLength = index.n > 0 ? bucket.total / index.n : 0;
  }
  return index;
}

/** BM25 for one field. Scores only documents that match at least one term. */
function bm25(index, query, field, options) {
  const opts = options && typeof options === "object" ? options : {};
  const k1 = Number.isFinite(Number(opts.k1)) ? Number(opts.k1) : 1.2;
  const b = Number.isFinite(Number(opts.b)) ? Number(opts.b) : 0.75;
  const limit = Number.isFinite(Number(opts.limit)) && Number(opts.limit) > 0
    ? Math.floor(Number(opts.limit))
    : 20;

  if (!index || !index.fields || !index.fields[field]) return [];
  const terms = [...new Set(tokenize(query))];
  if (terms.length === 0 || index.n === 0) return [];

  const bucket = index.fields[field];
  const scored = [];
  const seen = new Set();

  for (const term of terms) {
    const df = bucket.df.get(term) || 0;
    if (df === 0) continue;
    const idf = Math.log(1 + (index.n - df + 0.5) / (df + 0.5));
    for (const [id] of index.docs) {
      const tf = bucket.tf.get(`${id}\u0000${term}`) || 0;
      if (tf === 0) continue;
      const length = bucket.lengths.get(id) || 0;
      const norm = bucket.avgLength > 0 ? 1 - b + (b * length) / bucket.avgLength : 1;
      const score = idf * ((tf * (k1 + 1)) / (tf + k1 * norm));
      if (!seen.has(id)) {
        seen.add(id);
        scored.push({ id, score: 0 });
      }
      scored.find((entry) => entry.id === id).score += score;
    }
  }

  scored.sort((a, b2) => (b2.score - a.score) || (a.id < b2.id ? -1 : a.id > b2.id ? 1 : 0));
  return scored.slice(0, limit);
}

/**
 * Reciprocal-rank fusion, by position: `Σ 1 / (k + rank)`.
 * Position-based fusion is what keeps a 40-hit body field from swamping a
 * single-hit name field.
 */
function rrf(lists, options) {
  const opts = options && typeof options === "object" ? options : {};
  const k = Number.isFinite(Number(opts.k)) ? Number(opts.k) : 60;
  const limit = Number.isFinite(Number(opts.limit)) && Number(opts.limit) > 0
    ? Math.floor(Number(opts.limit))
    : 20;

  const scores = new Map();
  for (const list of Array.isArray(lists) ? lists : []) {
    list.forEach((entry, position) => {
      if (!entry || typeof entry.id !== "string") return;
      const weight = 1 / (k + position + 1);
      if (!scores.has(entry.id)) scores.set(entry.id, { id: entry.id, score: 0, ranks: {} });
      scores.get(entry.id).score += weight;
    });
  }

  const fused = [...scores.values()]
    .sort((a, b) => (b.score - a.score) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, limit);
  return fused;
}

/**
 * One document's whole text, as the single field BM25 runs over for the
 * absolute score. `buildIndex` reads fields off the document, so the
 * concatenation is handed back through the `description` slot and everything
 * else is left empty — the corpus stays a plain array of plain objects.
 */
function fullTextDocs(docs) {
  const out = [];
  for (const doc of Array.isArray(docs) ? docs : []) {
    if (!doc || typeof doc.id !== "string" || !doc.id) continue;
    const parts = [doc.name, doc.description, doc.body, doc.desc, doc.text, doc.content]
      .filter((value) => typeof value === "string" && value);
    out.push({ id: doc.id, name: "", description: parts.join("\n"), body: "" });
  }
  return out;
}

/**
 * Absolute relevance in `0..1`: the document's BM25 divided by the BM25 a
 * perfect document could have reached for the same query —
 * `Σ_terms idf(term) · (k1 + 1)`, the per-term ceiling of
 * `idf · tf(k1+1) / (tf + k1·norm)`.
 *
 * The IDF is recomputed over `docs` itself, so a corpus of three skills
 * spreads across the range instead of collapsing: the score answers "is this
 * hit about the query at all", which a fused rank cannot answer.
 *
 * Returns `[{ id, relevance }]` for every id-bearing document, `relevance` 0
 * when no query term matched, sorted by relevance then id. Bounded work: one
 * index build over the candidates the caller already holds.
 */
function absoluteScore(query, docs, options) {
  const opts = options && typeof options === "object" ? options : {};
  const k1 = finiteOr(opts.k1, 1.2);
  const b = finiteOr(opts.b, 0.75);

  const index = buildIndex(fullTextDocs(docs));
  const ids = [...index.docs.keys()];
  if (index.n === 0) return [];

  const bucket = index.fields.description;
  const terms = [...new Set(tokenize(query))];
  const idfs = new Map();
  let ceiling = 0;
  for (const term of terms) {
    const df = bucket.df.get(term) || 0;
    if (df === 0) continue; // a term no candidate contains cannot be matched
    // The same IDF the ranker uses, but recomputed over this candidate set only.
    const idf = Math.log(1 + (index.n - df + 0.5) / (df + 0.5));
    idfs.set(term, idf);
    ceiling += idf * (k1 + 1);
  }

  const scored = ids.map((id) => {
    const length = bucket.lengths.get(id) || 0;
    const norm = bucket.avgLength > 0 ? 1 - b + (b * length) / bucket.avgLength : 1;
    let raw = 0;
    for (const [term, idf] of idfs) {
      const tf = bucket.tf.get(`${id}\u0000${term}`) || 0;
      if (tf === 0) continue;
      raw += idf * ((tf * (k1 + 1)) / (tf + k1 * norm));
    }
    return { id, relevance: ceiling > 0 ? clamp01(raw / ceiling) : 0 };
  });

  scored.sort((a, b2) => (b2.relevance - a.relevance) || (a.id < b2.id ? -1 : a.id > b2.id ? 1 : 0));
  return scored;
}

/**
 * Does this hit mean anything? Accepts a bare relevance number, or a hit from
 * `rankSkills(..., { absolute: true })` — which carries `relevance`. It
 * deliberately does not read `score`: that is the fused rank, comparable only
 * within one query, and treating it as a relevance would be a category error.
 */
function isRelevant(hit, options) {
  const opts = options && typeof options === "object" ? options : {};
  const floor = finiteOr(opts.relevanceFloor, DEFAULTS.relevanceFloor);
  const value = typeof hit === "number" ? hit : hit && typeof hit === "object" ? Number(hit.relevance) : Number.NaN;
  return Number.isFinite(value) && value >= floor;
}

/**
 * Rank skills for one query: three field searches, fused by position.
 *
 * With `{ absolute: true }` every hit also carries `relevance` — the absolute
 * score above, computed over the same candidate set. Order is still RRF's:
 * the field is added for the caller, it does not influence the ranking.
 */
function rankSkills(docs, query, options) {
  const opts = options && typeof options === "object" ? options : {};
  const limit = Number.isFinite(Number(opts.limit)) && Number(opts.limit) > 0
    ? Math.floor(Number(opts.limit))
    : 2;
  const k = Number.isFinite(Number(opts.k)) ? Number(opts.k) : 60;
  const pool = Math.max(limit * 4, 12);

  const index = opts.index && opts.index.fields ? opts.index : buildIndex(docs);
  if (!index || index.n === 0) return [];

  const lists = FIELD_NAMES.map((field) => bm25(index, query, field, { limit: pool }));
  if (lists.every((list) => list.length === 0)) return [];

  const fused = rrf(lists, { k, limit });
  const byId = index.docs;
  const wantAbsolute = opts.absolute === true || opts.relevance === true;
  const relevanceById = wantAbsolute
    ? new Map(
        absoluteScore(query, Array.isArray(docs) ? docs : [], { k1: opts.k1, b: opts.b })
          .map((entry) => [entry.id, entry.relevance]),
      )
    : null;

  return fused.map((entry) => {
    const meta = byId.get(entry.id) || { id: entry.id, path: "", name: "" };
    const hit = {
      id: entry.id,
      path: meta.path,
      name: meta.name,
      score: Math.round(entry.score * 1000000) / 1000000,
      fieldRanks: {},
    };
    if (relevanceById) hit.relevance = relevanceById.get(entry.id) || 0;
    return hit;
  });
}

/**
 * Resolve the references a skill document points at, without touching disk.
 * `{baseDir}` placeholders and bare relative references are rewritten against
 * `baseDir`; the caller supplies `exists(path)` so this stays testable.
 */
function resolveRefs(doc, options) {
  const opts = options && typeof options === "object" ? options : {};
  const baseDir = typeof opts.baseDir === "string" ? opts.baseDir : "";
  const exists = typeof opts.exists === "function" ? opts.exists : () => false;
  const text = String((doc && (doc.body || doc.content)) || "");
  const resolved = [];
  const missing = [];

  const seen = new Set();
  for (const match of text.matchAll(/\{baseDir\}[^\s)`'"]*|(?:^|[\s(`'"])((?:references|templates|scripts|assets)\/[^\s)`'"]+)/gm)) {
    let ref = (match[0] || "").trim().replace(/^[`'"(\s]+/, "").replace(/[.,;:]+$/, "");
    if (!ref || seen.has(ref)) continue;
    seen.add(ref);
    const target = ref.startsWith("{baseDir}")
      ? `${baseDir}${ref.slice("{baseDir}".length)}`
      : baseDir
        ? `${baseDir}/${ref}`
        : ref;
    if (exists(target)) resolved.push({ ref, resolved: target });
    else missing.push({ ref, resolved: target });
  }

  return { resolved, missing };
}

/** Tiny bounded LRU, so a turn does not rebuild the index twice. */
function createIndexCache(options) {
  const opts = options && typeof options === "object" ? options : {};
  const maxEntries = Number.isFinite(Number(opts.maxEntries)) && Number(opts.maxEntries) > 0
    ? Math.floor(Number(opts.maxEntries))
    : 8;
  const entries = new Map();

  function get(key, build) {
    if (typeof key !== "string" || !key) return typeof build === "function" ? build() : undefined;
    if (entries.has(key)) {
      const value = entries.get(key);
      entries.delete(key);
      entries.set(key, value);
      return value;
    }
    const value = typeof build === "function" ? build() : undefined;
    entries.set(key, value);
    while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
    return value;
  }

  return {
    get,
    has: (key) => entries.has(key),
    clear: () => entries.clear(),
    size: () => entries.size,
  };
}

module.exports = {
  FIELD_NAMES,
  tokenize,
  buildIndex,
  bm25,
  rrf,
  rankSkills,
  resolveRefs,
  DEFAULTS,
  absoluteScore,
  isRelevant,
  createIndexCache,
};
