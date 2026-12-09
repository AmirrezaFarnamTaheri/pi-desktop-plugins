"use strict";

/**
 * Admission control for profile writes.
 *
 * A local profile does not degrade because retrieval is slow; it degrades because
 * the store fills with near-duplicates and noise until the useful facts are a
 * minority. Recall quality is downstream of what was let in, so the decision
 * belongs before the write, not in a filter on the way out.
 *
 * Three pieces came from reading other memory systems:
 *
 *   - an **exact sentinel** (`NO_INGEST`) that an optional model step must reply
 *     with, verbatim, to skip a batch. A sentinel beats "reply if it is not
 *     important", because an uncertain model tends to write something; a model
 *     required to emit an exact token either means it or does not.
 *   - a **budget check before the write** rather than after the store is full, so
 *     the caller is told to consolidate while it still has room to choose.
 *   - an **order for that consolidation**: a budget rejection that only says
 *     "consolidate" leaves the caller with nothing to act on, so the rejection now
 *     carries the coldest entries and one sentence naming the first of them. The
 *     order is arithmetic over metadata the store already has — see
 *     `./retention.cjs` — and nothing is ever deleted here.
 *   - a **radius derived from the store** (`adaptiveEpsilon`, `clusterEntries`):
 *     one fixed pairwise threshold cannot see a chain — three entries each 0.75
 *     similar to one another never collapse because no *pair* crosses 0.8 — and it
 *     cannot adapt to a store whose entries happen to be terse or verbose. The
 *     shape is `cold_cluster.rs` (`adaptive_eps` / `dbscan`) in `ai-memory`;
 *     re-derived in JavaScript, nothing copied.
 *
 * Everything here is deterministic: no model call, no dependencies. The only
 * clock is `options.now` (used solely to score entries; it defaults to the system
 * clock so a caller that does not care can ignore it).
 */

const retention = require("./retention.cjs");

const NO_INGEST = "NO_INGEST";
const MIN_CHARS = 12;
const NEAR_DUPLICATE = 0.8;

/**
 * Adaptive-clustering defaults — see `adaptiveEpsilon` and `clusterEntries`.
 *
 * `minEps` / `maxEps` bound the derived threshold in *distance* terms, so the
 * similarity floor a cluster member must clear is `1 − eps`: 0.15 means "0.85
 * similar", 0.35 means "0.65 similar", and `EPS_NEUTRAL` (0.2) is exactly the
 * distance form of today's `NEAR_DUPLICATE`. `k: 3` is the neighbour order used
 * for the k-distance curve. `minStore: 3` / `minSize: 3` say a cluster needs
 * three members and a store needs three entries before an epsilon means anything.
 * `maxEntries: 400` caps the pairwise work at 400·399/2 ≈ 80k comparisons.
 */
const CLUSTER_DEFAULTS = Object.freeze({
  k: 3,
  minEps: 0.15,
  maxEps: 0.35,
  minStore: 3,
  minSize: 3,
  maxEntries: 400,
});

/** The distance form of `NEAR_DUPLICATE`, used when no epsilon can be derived. */
const EPS_NEUTRAL = 0.2;

/** At most this many entries are offered as eviction candidates. */
const CANDIDATE_LIMIT = 5;
/** An entry is quoted back truncated; the id is what identifies it. */
const QUOTE_CHARS = 60;

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "in", "is", "it",
  "its", "of", "on", "or", "that", "the", "then", "there", "to", "was", "with",
]);

function tokens(text) {
  return new Set(
    String(text || "")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((token) => token.length > 1 && !STOPWORDS.has(token)),
  );
}

/**
 * Jaccard overlap of two token sets — the one comparison everything here uses.
 * Sets are passed in rather than text so the clustering code can tokenise an
 * entry once and compare it many times.
 */
function overlap(left, right) {
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return shared / (left.size + right.size - shared);
}

/** Jaccard overlap of content words; 1 means the same facts in the same words. */
function similarity(a, b) {
  return overlap(tokens(a), tokens(b));
}

/** The sentinel is matched whole and case-folded, on the first non-empty line. */
function isKillPhrase(reply) {
  const first = String(reply || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return (first || "").toUpperCase() === NO_INGEST;
}

/**
 * The text of a store entry.
 *
 * Entries may be plain strings (the `USER.md` / `MEMORY.md` form) or records
 * (`{ id, text, createdAt, lastAccessAt, accessCount, … }`) when a caller keeps
 * metadata beside the text. Both are accepted so the duplicate and budget checks
 * read the same text the retention scorer does.
 */
function entryText(entry) {
  if (entry && typeof entry === "object") {
    if (entry.text != null) return String(entry.text);
    if (entry.content != null) return String(entry.content);
    return "";
  }
  return entry == null ? "" : String(entry);
}

function numericOr(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

/** A positive whole number, or the fallback — the clustering limits are counts. */
function positiveInt(value, fallback) {
  const whole = Math.floor(numericOr(value, fallback));
  return whole >= 1 ? whole : fallback;
}

/*
 * ── Adaptive clustering ─────────────────────────────────────────────────────
 *
 * A fixed 0.8 pairwise threshold has two blind spots. It cannot see a chain —
 * three entries each 0.75 similar to one another never collapse, because no
 * single *pair* crosses the line — and it cannot adapt: a store of terse entries
 * and a store of verbose ones want different radii.
 *
 * The shape below is `cold_cluster.rs` (`adaptive_eps`, `dbscan`) in `ai-memory`:
 * a k-distance curve, an elbow, a clamp, then single-linkage clustering. It is
 * re-derived here against the text-only input this store actually has — no
 * metadata, no vectors, no dependency — and nothing is copied.
 */

/** The first few words of an entry: enough to recognise it, not enough to bloat a reason. */
const CLUSTER_QUOTE_WORDS = 5;
const ORDINALS = Object.freeze([
  "", "first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth",
]);

/** "a fourth", "a fifth", … — the entry a store of `count` near-duplicates would gain. */
function ordinalAfter(count) {
  const word = ORDINALS[count + 1];
  return word ? `a ${word}` : "one more";
}

function briefWords(text) {
  const words = String(text || "").replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  if (words.length <= CLUSTER_QUOTE_WORDS) return words.join(" ");
  return `${words.slice(0, CLUSTER_QUOTE_WORDS).join(" ")}…`;
}

/** Distance (`1 − similarity`) from each entry to its k-th nearest neighbour. */
function kthNeighbourDistances(sets, k) {
  const out = [];
  for (let i = 0; i < sets.length; i += 1) {
    const row = [];
    for (let j = 0; j < sets.length; j += 1) {
      if (i === j) continue;
      row.push(1 - overlap(sets[i], sets[j]));
    }
    row.sort((a, b) => a - b);
    // A store of one has no neighbours: report the largest possible distance
    // rather than a zero that would claim a structure that is not there.
    out.push(row.length === 0 ? 1 : row[Math.min(k, row.length) - 1]);
  }
  return out;
}

/**
 * The elbow of a sorted curve: the sample furthest *below* the chord joining the
 * first and last points. A store with a dense group shows a low plateau, a jump,
 * then a high plateau, and the maximum deviation lands on the top of the low one.
 *
 * A flat or convex curve has no knee; index 0 is returned rather than a number
 * invented here, and the caller's clamp turns it into a bound.
 */
function elbowIndex(samples) {
  const count = samples.length;
  if (count === 0) return -1;
  if (count === 1) return 0;
  const first = samples[0];
  const span = samples[count - 1] - first;
  let bestIndex = 0;
  let best = -Infinity;
  for (let i = 0; i < count; i += 1) {
    const chord = first + (span * i) / (count - 1);
    const deviation = chord - samples[i];
    if (deviation > best) {
      best = deviation;
      bestIndex = i;
    }
  }
  return bestIndex;
}

/**
 * How close two entries must be to count as the same fact — derived, not fixed.
 *
 * Returns `{ eps, k, kneeIndex, samples }` so the number is auditable: `samples`
 * is the sorted k-distance curve the knee was read off, and `kneeIndex` says
 * which point of it was chosen. `eps` is a *distance*, so a member of a cluster
 * has to be at least `1 − eps` similar to its neighbour.
 *
 * Hostile input is coerced, not thrown at: non-string entries become `""` (and
 * then sit at the far end of every distance), a one-entry store returns the
 * neutral epsilon, and an inverted `[minEps, maxEps]` window is ordered rather
 * than rejected.
 */
function adaptiveEpsilon(texts, options) {
  const opts = options && typeof options === "object" ? options : {};
  const lowEps = Math.min(
    clamp(numericOr(opts.minEps, CLUSTER_DEFAULTS.minEps), 0, 1),
    clamp(numericOr(opts.maxEps, CLUSTER_DEFAULTS.maxEps), 0, 1),
  );
  const highEps = Math.max(
    clamp(numericOr(opts.minEps, CLUSTER_DEFAULTS.minEps), 0, 1),
    clamp(numericOr(opts.maxEps, CLUSTER_DEFAULTS.maxEps), 0, 1),
  );
  const list = (Array.isArray(texts) ? texts : []).map((item) => entryText(item));
  if (list.length < 2) {
    return { eps: clamp(EPS_NEUTRAL, lowEps, highEps), k: 0, kneeIndex: -1, samples: [] };
  }
  const requested = Math.floor(numericOr(opts.k, CLUSTER_DEFAULTS.k));
  const k = Math.max(1, Math.min(requested >= 1 ? requested : CLUSTER_DEFAULTS.k, list.length - 1));
  const samples = kthNeighbourDistances(list.map((text) => tokens(text)), k)
    .sort((a, b) => a - b);
  const kneeIndex = elbowIndex(samples);
  const picked = kneeIndex === -1 ? EPS_NEUTRAL : samples[kneeIndex];
  return { eps: clamp(picked, lowEps, highEps), k, kneeIndex, samples };
}

/**
 * Single-linkage clustering over `similarity`, at the adaptive epsilon.
 *
 * Single-linkage on purpose: transitive chains are exactly the case pairwise
 * rejection misses, so a→b→c must land in one cluster even when a and c are
 * below the threshold. Singleton clusters are included so every index is
 * accounted for, and the pairwise work is capped (`maxEntries`) with the
 * truncation reported rather than a silent sample.
 */
function clusterEntries(entries, options) {
  const opts = options && typeof options === "object" ? options : {};
  const list = Array.isArray(entries) ? entries : [];
  const considered = list.slice(0, positiveInt(opts.maxEntries, CLUSTER_DEFAULTS.maxEntries));
  const texts = considered.map((entry) => entryText(entry));
  const derived = adaptiveEpsilon(texts, opts);
  const eps = clamp(numericOr(opts.eps, derived.eps), 0, 1);
  const threshold = 1 - eps;
  const sets = texts.map((text) => tokens(text));

  // Union-find, keeping the lowest index as the root so cluster order is stable.
  const parent = texts.map((_text, index) => index);
  const find = (start) => {
    let root = start;
    while (parent[root] !== root) root = parent[root];
    let node = start;
    while (parent[node] !== root) {
      const next = parent[node];
      parent[node] = root;
      node = next;
    }
    return root;
  };

  let comparisons = 0;
  for (let i = 0; i < texts.length; i += 1) {
    for (let j = i + 1; j < texts.length; j += 1) {
      comparisons += 1;
      if (overlap(sets[i], sets[j]) < threshold) continue;
      const left = find(i);
      const right = find(j);
      if (left !== right) parent[Math.max(left, right)] = Math.min(left, right);
    }
  }

  const grouped = new Map();
  for (let index = 0; index < texts.length; index += 1) {
    const root = find(index);
    const members = grouped.get(root);
    if (members) members.push(index);
    else grouped.set(root, [index]);
  }

  return {
    clusters: [...grouped.values()],
    eps,
    threshold,
    k: derived.k,
    kneeIndex: derived.kneeIndex,
    samples: derived.samples,
    comparisons,
    considered: texts.length,
    total: list.length,
    truncated: list.length > texts.length,
  };
}

/**
 * The rejection the pairwise rule cannot write.
 *
 * It names the cluster (size, 1-based indices — the same numbering `duplicate of
 * entry N` uses — and the members' opening words) so the caller can go and
 * replace one of them, which is the only way out of a cluster.
 */
function clusterReason(cluster, store) {
  const indices = cluster.map((index) => index + 1).join(", ");
  const samples = cluster
    .slice(0, 2)
    .map((index) => `"${briefWords(entryText(store[index]))}"`)
    .join(", ");
  const more = cluster.length > 2 ? ", …" : "";
  return (
    `merges a cluster of ${cluster.length} near-identical entries ` +
    `(indices ${indices}: ${samples}${more}); ` +
    `replace one of them instead of adding ${ordinalAfter(cluster.length)}`
  );
}

/**
 * Would this candidate join an existing cluster of near-duplicates?
 *
 * Two guards, both about honesty: a store too small to hold a cluster is
 * skipped, and so is a store past the work cap — there the cluster found would
 * be a property of the prefix we looked at, not of the store, so the pairwise
 * verdict stands alone. Returns `null` when there is nothing to say.
 */
function clusterRejection(text, store, options) {
  const opts = options && typeof options === "object" ? options : {};
  if (opts.cluster === false) return null;
  const overrides = opts.cluster && typeof opts.cluster === "object" ? opts.cluster : {};
  const minStore = positiveInt(overrides.minStore, CLUSTER_DEFAULTS.minStore);
  const minSize = positiveInt(overrides.minSize, CLUSTER_DEFAULTS.minSize);
  const cap = positiveInt(overrides.maxEntries, CLUSTER_DEFAULTS.maxEntries);
  if (store.length < Math.max(minStore, minSize) || store.length > cap) return null;

  const result = clusterEntries(store, overrides);
  if (result.truncated) return null;

  const candidate = tokens(text);
  const scores = store.map((entry) => overlap(candidate, tokens(entryText(entry))));

  let best = null;
  for (const cluster of result.clusters) {
    if (cluster.length < minSize) continue;
    let closest = -1;
    for (const index of cluster) {
      if (scores[index] >= result.threshold && scores[index] > closest) closest = scores[index];
    }
    // Similar to one member is not enough; it has to reach the cluster.
    if (closest < 0) continue;
    // The largest cluster wins; ties keep the first one, i.e. the lowest indices.
    if (best === null || cluster.length > best.cluster.length) best = { cluster, closest };
  }
  if (best === null) return null;

  return {
    reason: clusterReason(best.cluster, store),
    cluster: {
      size: best.cluster.length,
      indices: best.cluster.map((index) => index + 1),
      eps: result.eps,
      threshold: result.threshold,
      similarity: Math.round(best.closest * 100) / 100,
    },
  };
}

/** Retention overrides live under `options.retention`; anything else is ignored. */
function retentionOptionsOf(options) {
  const raw = options && typeof options === "object" ? options.retention : null;
  return raw && typeof raw === "object" ? raw : {};
}

/** One line, short enough to sit in a tool result without dominating it. */
function quote(text) {
  const flat = String(text || "").replace(/\s+/g, " ").trim();
  return flat.length <= QUOTE_CHARS ? flat : `${flat.slice(0, QUOTE_CHARS - 1)}…`;
}

function dayCount(days) {
  const whole = Math.max(1, Math.round(days));
  return `${whole} day${whole === 1 ? "" : "s"}`;
}

/** Why this entry is the one to retire — specific beats "cold". */
function candidateReason(candidate, thresholds) {
  if (candidate.pastHorizon) return `past the ${thresholds.hardDeleteAfterDays}-day horizon`;
  if (candidate.accessCount === 0) return "never re-accessed";
  return `cold: last touched ${dayCount(candidate.daysSinceAccess)} ago`;
}

/**
 * The order a budget rejection was missing.
 *
 * Candidates come from `retention.retireable` — the entries a caller *may* act on,
 * coldest first — capped at 5. When nothing qualifies the answer says so instead of
 * inventing one: a fabricated candidate is worse than no candidate, because the
 * caller then deletes a fact that was fine.
 */
function evictionAdvice(store, options) {
  const opts = options && typeof options === "object" ? options : {};
  const overrides = retentionOptionsOf(opts);
  const thresholds = {
    coldThreshold: numericOr(overrides.coldThreshold, retention.DEFAULTS.coldThreshold),
    hardDeleteAfterDays: numericOr(
      overrides.hardDeleteAfterDays,
      retention.DEFAULTS.hardDeleteAfterDays,
    ),
  };
  // The scorer is pure; this is the one place a clock is read, and only because a
  // caller that has no opinion should not have to pass one.
  const now = numericOr(opts.now, Date.now());

  const ranked = retention.retireable(store, now, overrides);
  const candidates = ranked.slice(0, CANDIDATE_LIMIT).map((candidate) => ({
    id: candidate.id,
    score: Math.round(candidate.score * 10000) / 10000,
    reason: candidateReason(candidate, thresholds),
  }));

  if (candidates.length === 0) {
    return {
      candidates: [],
      suggestion:
        `Nothing in this store is retireable yet: no entry scores below ${thresholds.coldThreshold}` +
        ` or is older than ${thresholds.hardDeleteAfterDays} days. Merge or shorten an entry with replace instead.`,
    };
  }

  const first = ranked[0];
  const reason = candidates[0].reason;
  const detail = first.pastHorizon && !first.cold
    ? `it is ${dayCount(first.ageDays)} old and cannot be kept indefinitely`
    : `it scores ${first.score.toFixed(2)} against a threshold of ${thresholds.coldThreshold}`;
  return {
    candidates,
    suggestion: `Replace "${quote(first.text)}" (${reason}) — ${detail}.`,
  };
}

/**
 * Should this entry be written?
 *
 * Returns `{ admit, reason }`. A rejection always names the entry it collides with
 * or the budget it would break — "rejected" with no reason teaches nothing, and the
 * caller then retries blind. An over-budget rejection additionally returns
 * `{ candidates, suggestion }`, so the answer to "consolidate" is a named entry;
 * a cluster rejection additionally returns `{ cluster }`, so "three copies already
 * exist" is a list of indices rather than a claim.
 *
 * `entries` accepts strings or records (see `entryText`); records are what make the
 * candidate list meaningful, since an entry with no timestamps and no access count
 * legitimately scores as fresh. The cluster check needs nothing but text.
 */
function evaluate(candidate, entries, options) {
  const opts = options && typeof options === "object" ? options : {};
  const text = String(candidate == null ? "" : candidate).trim();
  const store = Array.isArray(entries) ? entries : [];
  const limit = Number.isFinite(Number(opts.limit)) && Number(opts.limit) > 0 ? Number(opts.limit) : 0;

  // The control token is checked first: it is not a short entry, it is not an entry
  // at all, and reporting it as "too short" would hide the real reason.
  if (isKillPhrase(text)) {
    return { admit: false, reason: `${NO_INGEST} is a control token, not an entry` };
  }
  if (text.length < MIN_CHARS) {
    return { admit: false, reason: `too short to be a durable fact (${text.length} chars); state it in a sentence` };
  }

  for (let index = 0; index < store.length; index += 1) {
    const existing = entryText(store[index]);
    if (existing === text) {
      return { admit: false, reason: `duplicate of entry ${index + 1}` };
    }
    const score = similarity(existing, text);
    if (score >= NEAR_DUPLICATE) {
      return {
        admit: false,
        reason: `near-duplicate of entry ${index + 1} (${Math.round(score * 100)}% overlap); replace that entry instead of adding a second`,
      };
    }
  }

  if (limit > 0) {
    const used = store.reduce((total, entry) => total + entryText(entry).length + 3, 0);
    if (used + text.length + 3 > limit) {
      return {
        admit: false,
        reason: `over budget (${used}/${limit}); consolidate with replace or remove before adding`,
        // The verdict above never changes; only the wording after it gains an order.
        ...evictionAdvice(store, opts),
      };
    }
  }
  // Last, and only here: every verdict above is decided before this runs, so a
  // reason that already exists keeps its exact bytes. What this adds is the case
  // the pairwise loop above cannot see — a candidate that is not 0.8 similar to
  // any *one* entry but does belong to a group of entries that are near-identical
  // to each other. Nothing is deleted and nothing is rewritten: the caller is told
  // to replace a member instead of adding to the pile.
  const cluster = clusterRejection(text, store, opts);
  if (cluster) return { admit: false, reason: cluster.reason, cluster: cluster.cluster };

  return { admit: true, reason: "admitted" };
}

module.exports = {
  NO_INGEST,
  MIN_CHARS,
  NEAR_DUPLICATE,
  CANDIDATE_LIMIT,
  CLUSTER_DEFAULTS,
  EPS_NEUTRAL,
  tokens,
  similarity,
  isKillPhrase,
  entryText,
  adaptiveEpsilon,
  clusterEntries,
  evaluate,
  evictionAdvice,
};
