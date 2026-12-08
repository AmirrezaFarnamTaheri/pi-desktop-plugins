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

const RULES = [
  {
    id: "private-key",
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    mask: "[redacted private key]",
  },
  {
    id: "jwt",
    re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g,
    mask: "[redacted jwt]",
  },
  {
    id: "github-token",
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    mask: "[redacted github token]",
  },
  { id: "openai-key", re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/g, mask: "[redacted api key]" },
  { id: "slack-token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, mask: "[redacted slack token]" },
  { id: "aws-key-id", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, mask: "[redacted aws key]" },
  { id: "google-api-key", re: /\bAIza[0-9A-Za-z_-]{30,}\b/g, mask: "[redacted google key]" },
  {
    id: "bearer",
    re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
    mask: "Bearer [redacted]",
  },
  {
    id: "url-credentials",
    re: /\b([a-z][a-z0-9+.-]*:\/\/)[^\s:@/]+:[^\s@/]+@/gi,
    mask: "$1[redacted]@",
  },
  // Webhook URLs are bearer credentials in disguise: whoever holds the URL can post.
  {
    id: "webhook-url",
    re: /https:\/\/[^\s"']*(?:hooks\.slack\.com\/services|discord(?:app)?\.com\/api\/webhooks|webhook\.office\.com)[^\s"']*/gi,
    mask: "[redacted webhook]",
  },
  { id: "npm-token", re: /\bnpm_[A-Za-z0-9]{36}\b/g, mask: "[redacted npm token]" },
  { id: "stripe-key", re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, mask: "[redacted stripe key]" },
  {
    id: "assignment",
    // Quotes redact the whole value whatever its length; a bare value needs six
    // characters so ordinary prose ("password policy") is not mangled.
    re: /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|pwd|client[_-]?secret)\s*[:=]\s*(?:["'][^"'\r\n]*["']|[^\s"',;]{6,})/gi,
    mask: "[redacted credential]",
  },
];

/**
 * Replace known credential shapes with a marker.
 * Returns the text plus the ids of the rules that fired, so a caller can report
 * *that* something was removed without echoing the value.
 */
function redactSecrets(input) {
  let text = String(input == null ? "" : input);
  const redactions = [];
  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    if (!rule.re.test(text)) continue;
    redactions.push(rule.id);
    rule.re.lastIndex = 0;
    text = text.replace(rule.re, rule.mask);
  }
  return { text, redactions };
}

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
