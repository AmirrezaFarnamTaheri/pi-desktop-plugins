"use strict";

// Canonical retrieval normalization. Copied into independently installable plugins.
const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "but", "by", "for", "from", "how",
  "if", "in", "into", "is", "it", "its", "of", "on", "or", "that", "the", "then",
  "there", "these", "this", "to", "was", "when", "where", "which", "who", "why",
  "will", "with", "you", "your", "use", "used", "using", "can", "should", "must",
]);

function foldText(value) {
  return String(value ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

/** Preserve repeated terms for BM25; callers may deduplicate for graph seeding. */
function tokenize(value, options = {}) {
  const raw = String(value ?? "");
  if (!raw) return [];
  const minLength = options.minLength ?? 2;
  const tokens = [];
  const cjk = raw.match(/[\u3400-\u9FFF\uF900-\uFAFF]+/g) || [];
  for (const run of cjk) {
    for (let i = 0; i + 1 < run.length; i++) tokens.push(run.slice(i, i + 2));
    if (run.length === 1) tokens.push(run);
  }
  const words = foldText(raw.replace(/[\u3400-\u9FFF\uF900-\uFAFF]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").replace(/_/g, " "));
  for (const token of words.split(/[^\p{L}\p{N}\p{M}]+/u)) {
    if (token.length < minLength || (options.stopwords !== false && STOPWORDS.has(token))) continue;
    tokens.push(token);
  }
  return tokens;
}

module.exports = { foldText, tokenize };
