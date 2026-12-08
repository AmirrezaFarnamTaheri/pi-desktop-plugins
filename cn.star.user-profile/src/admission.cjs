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
 *
 * Everything here is deterministic: no model call, no dependencies. The only
 * clock is `options.now` (used solely to score entries; it defaults to the system
 * clock so a caller that does not care can ignore it).
 */

const retention = require("./retention.cjs");

const NO_INGEST = "NO_INGEST";
const MIN_CHARS = 12;
const NEAR_DUPLICATE = 0.8;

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

/** Jaccard overlap of content words; 1 means the same facts in the same words. */
function similarity(a, b) {
  const left = tokens(a);
  const right = tokens(b);
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return shared / (left.size + right.size - shared);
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
 * `{ candidates, suggestion }`, so the answer to "consolidate" is a named entry.
 *
 * `entries` accepts strings or records (see `entryText`); records are what make the
 * candidate list meaningful, since an entry with no timestamps and no access count
 * legitimately scores as fresh.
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

  return { admit: true, reason: "admitted" };
}

module.exports = {
  NO_INGEST,
  MIN_CHARS,
  NEAR_DUPLICATE,
  CANDIDATE_LIMIT,
  tokens,
  similarity,
  isKillPhrase,
  entryText,
  evaluate,
  evictionAdvice,
};
