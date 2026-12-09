"use strict";

// Mechanical privacy backstops, not a complete secret detector.
const RULES = [
  {
    id: "private-key",
    // Consume an unterminated private-key block through EOF, rather than
    // trying every BEGIN marker against the same remaining suffix.
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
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
    // Match the supported hosts directly. Bound optional DNS labels so a
    // non-webhook HTTPS prefix cannot rescan an arbitrarily long suffix.
    re: /https:\/\/(?:hooks\.slack\.com\/services|(?:[a-z0-9-]{1,63}\.){0,8}discord(?:app)?\.com\/api\/webhooks|(?:[a-z0-9-]{1,63}\.){0,8}webhook\.office\.com(?=[:/?#\s"'<>]|$))[^\s"'<>]*/gi,
    mask: "[redacted webhook]",
  },
  { id: "npm-token", re: /\bnpm_[A-Za-z0-9]{36}\b/g, mask: "[redacted npm token]" },
  { id: "stripe-key", re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, mask: "[redacted stripe key]" },
  {
    id: "assignment",
    // Quotes redact the whole value whatever its length; explicit assignments redact even short unquoted values.
    re: /\b(?:api[_-]?key|access[_-]?(?:token|key)|refresh[_-]?token|token|secret|password|passwd|pwd|client[_-]?secret)\b["']?\s*[:=]\s*(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|(?:&amp;|[^\s"',;])+)/gi,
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


/** Match the requested and resolved relative paths before reading. */
function sensitivePath(relative) {
  return String(relative).split(/[\\/]/).some(part => /^(?:\.git|\.ssh|\.aws|\.gnupg|\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|\.docker|credentials(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|ed25519)|.*\.(?:pem|p12|pfx|key|kdbx))$/i.test(part));
}

/** Strong credential indicators; generic assignments in code may be examples. */
function hasStrongSecret(text) {
  return RULES.some(rule => {
    if (rule.id === "assignment") return false;
    rule.re.lastIndex = 0;
    const found = rule.re.test(String(text));
    rule.re.lastIndex = 0;
    return found;
  });
}

module.exports = { RULES, redactSecrets, sensitivePath, hasStrongSecret };
