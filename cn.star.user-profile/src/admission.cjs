"use strict";

/**
 * Admission control for profile writes.
 *
 * A local profile does not degrade because retrieval is slow; it degrades because
 * the store fills with near-duplicates and noise until the useful facts are a
 * minority. Recall quality is downstream of what was let in, so the decision
 * belongs before the write, not in a filter on the way out.
 *
 * Two pieces came from reading other memory systems:
 *
 *   - an **exact sentinel** (`NO_INGEST`) that an optional model step must reply
 *     with, verbatim, to skip a batch. A sentinel beats "reply if it is not
 *     important", because an uncertain model tends to write something; a model
 *     required to emit an exact token either means it or does not.
 *   - a **budget check before the write** rather than after the store is full, so
 *     the caller is told to consolidate while it still has room to choose.
 *
 * Everything here is deterministic: no model call, no dependencies.
 */

const NO_INGEST = "NO_INGEST";
const MIN_CHARS = 12;
const NEAR_DUPLICATE = 0.8;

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
 * Should this entry be written?
 *
 * Returns `{ admit, reason }`. A rejection always names the entry it collides with
 * or the budget it would break — "rejected" with no reason teaches nothing, and the
 * caller then retries blind.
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
    const existing = String(store[index]);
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
    const used = store.reduce((total, entry) => total + String(entry).length + 3, 0);
    if (used + text.length + 3 > limit) {
      return {
        admit: false,
        reason: `over budget (${used}/${limit}); consolidate with replace or remove before adding`,
      };
    }
  }

  return { admit: true, reason: "admitted" };
}

module.exports = { NO_INGEST, MIN_CHARS, NEAR_DUPLICATE, tokens, similarity, isKillPhrase, evaluate };
