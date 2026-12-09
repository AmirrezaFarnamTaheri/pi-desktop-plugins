"use strict";

/**
 * Write-path guard for profile entries.
 *
 * The memory policy already asks the model not to store secrets, but an
 * instruction is not a check. Everything persisted through `applyAction` goes
 * through this module first, so a credential pasted into an entry is redacted
 * mechanically rather than trusted to the model's discipline.
 *
 * Two jobs, both best-effort and deliberately mechanical:
 *
 *   1. **Redaction.** Known credential shapes (private keys, JWTs, provider
 *      tokens, `key: value` assignments, credentials embedded in URLs) become a
 *      `[redacted …]` marker. This is a backstop, not a guarantee — a novel
 *      format can still slip through — but it removes the common cases without
 *      a model call and without slowing the write path.
 *   2. **Bounding.** An entry is one line of durable fact, not a document.
 *      Whitespace is normalised and the text is capped so a single entry cannot
 *      consume a whole store.
 *
 * The redaction list is ordered most-specific first (`private-key` before the
 * generic `assignment` rule) so a key block is labelled correctly instead of
 * being caught by the first loose pattern that matches.
 */

/** One entry is one durable fact; anything longer is a document, not a fact. */
const MAX_ENTRY_CHARS = 600;

const { RULES, redactSecrets } = require("./privacy.cjs");

/** Collapse whitespace and cap length; reports whether it had to cut. */
function boundedText(input, limit) {
  const max = Number.isFinite(Number(limit)) && Number(limit) > 0
    ? Math.floor(Number(limit))
    : MAX_ENTRY_CHARS;
  const collapsed = String(input == null ? "" : input)
    .replace(/\s+/g, " ")
    .replace(/^\s+|\s+$/g, "");
  if ([...collapsed].length <= max) return { text: collapsed, truncated: false };
  const chars = [...collapsed].slice(0, Math.max(1, max - 1)).join("");
  return { text: `${chars}…`, truncated: true };
}

/**
 * The single entry point for the write path: redact, then bound.
 * `changed` is true when the text the caller passed differs from what would be
 * persisted, which lets `applyAction` mention it without leaking either side.
 */
function sanitizeEntry(input, options) {
  const opts = options && typeof options === "object" ? options : {};
  const redacted = redactSecrets(input);
  const bounded = boundedText(redacted.text, opts.maxChars);
  const original = String(input == null ? "" : input);
  return {
    text: bounded.text,
    redactions: redacted.redactions,
    truncated: bounded.truncated,
    changed: bounded.text !== original,
  };
}

module.exports = {
  MAX_ENTRY_CHARS,
  RULES,
  redactSecrets,
  boundedText,
  sanitizeEntry,
};
