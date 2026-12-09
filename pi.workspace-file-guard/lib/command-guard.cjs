"use strict";

/**
 * Advisory shell-command classifier.
 *
 * The guard classifies write paths; this classifies the *command line* that would
 * do the writing. It is advisory by design: the plugin declares no tool
 * interception, so it cannot stop a shell call — it can only answer "what would
 * this line do" before the model decides to run it, and say why.
 *
 * The design comes from a terminal's auto-execution policy: decompose the line
 * into its leaf commands (including subshells), then evaluate an explicit deny
 * list, an explicit allow list and a redirection check, returning a labelled
 * decision rather than a boolean. The deny list holds *interpreters and exfil
 * paths* — the things that make the rest of the line unknowable — not
 * dangerous-sounding verbs, because `git status` and `git clean -xdf` differ by
 * one word.
 */

const DENY = [
  { re: /^(?:ba|z|k|da|fi)?sh$|^(?:pwsh|powershell)(?:\.exe)?$/i, why: "spawns another interpreter, so the rest of the line is opaque" },
  { re: /^(?:cmd|cmd\.exe)$/i, why: "spawns cmd.exe" },
  { re: /^(?:invoke-expression|iex|eval|source|\.)$/i, why: "evaluates a string as code" },
  { re: /^(?:curl|wget|iwr|invoke-webrequest|invoke-restmethod)$/i, why: "fetches remote content" },
  { re: /^(?:ssh|scp|sftp|rsync|telnet|nc|ncat|nltest)$/i, why: "moves data to another host" },
  { re: /^(?:dig|nslookup|host)$/i, why: "probes DNS, a common exfil channel" },
  { re: /^(?:rm|del|erase|rd|rmdir)$/i, why: "deletes files or directories" },
  { re: /^(?:format-volume|format|mkfs|diskpart)$/i, why: "destroys a volume" },
  { re: /^(?:reg|schtasks|crontab|systemctl)$/i, why: "changes system state or persistence" },
  { re: /^(?:taskkill|kill|killall|stop-process)$/i, why: "terminates processes" },
  { re: /^(?:net|useradd|usermod|passwd|chpasswd)$/i, why: "changes accounts or passwords" },
];

const ALLOW = [
  // Only git needs a sub-command gate: `git clean` is not read-only, `ls -la` is.
  { re: /^(?:git)$/i, argRe: /^(?:status|diff|log|show|rev-parse|branch|remote|tag|ls-files)$/i },
  { re: /^(?:ls|dir|gci|get-childitem|find|where|which)$/i },
  { re: /^(?:cat|type|gc|get-content|head|tail)$/i },
  { re: /^(?:grep|rg|findstr|select-string|ag)$/i },
  { re: /^(?:wc|sort|uniq|measure-object)$/i },
];

const READ_ONLY_FLAGS = /^(?:-[A-Za-z-]*|--[A-Za-z-]+|\.{0,2}\/[\w./-]+|[\w./-]+|=.*)$/;

/** Split a command line into leaf commands, including `$( … )` and backticks. */
function decompose(command) {
  const text = String(command || "").replace(/\r/g, "");
  const leaves = [];
  let current = "";
  let depth = 0;
  let quote = null;

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];

    if (quote) {
      current += char;
      if (char === quote && text[i - 1] !== "\\") quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === "(" && text[i - 1] === "$") {
      depth += 1;
      current += char;
      continue;
    }
    if (char === ")" && depth > 0) {
      depth -= 1;
      current += char;
      continue;
    }
    if (char === "`") {
      // Backtick substitution is a subshell too; surface its contents.
      const close = text.indexOf("`", i + 1);
      if (close > i) {
        leaves.push(...decompose(text.slice(i + 1, close)));
        current += " ";
        i = close;
        continue;
      }
    }
    const isSeparator = depth === 0
      && ((char === "&" && next === "&") || (char === "|" && next === "|") || char === ";" || char === "|" || char === "\n");
    if (isSeparator) {
      if (current.trim()) leaves.push(current.trim());
      current = "";
      if ((char === "&" || char === "|") && next === char) i += 1;
      continue;
    }
    current += char;
  }
  if (current.trim()) leaves.push(current.trim());
  return leaves;
}

/** First token of a leaf, lower-cased, without a path and without `.exe`. */
function commandName(leaf) {
  const token = String(leaf || "").trim().split(/\s+/)[0] || "";
  const base = token.split(/[\\/]/).pop() || token;
  return base.replace(/\.exe$/i, "").toLowerCase();
}

function argumentsOf(leaf) {
  return String(leaf || "").trim().split(/\s+/).slice(1);
}

function classifyLeaf(leaf) {
  const name = commandName(leaf);
  if (!name) return { decision: "ask", reason: "empty command" };

  for (const rule of DENY) {
    if (rule.re.test(name)) return { decision: "deny", reason: `${name}: ${rule.why}`, command: leaf };
  }

  // `find`, `git` and `sort` are read-only only in their ordinary forms: `find . -delete`
  // deletes, `git branch -D` drops a branch and `sort -o` writes a file.
  if (name === "find" && /(?:^|\s)-(?:delete|exec|execdir|fprint|fprintf|fls|ok|okdir)\b/i.test(leaf)) {
    return { decision: "deny", reason: "find: destructive or executing option", command: leaf };
  }
  if (name === "git" && /\s(?:-[A-Za-z]*[Ddf]|clean|reset|checkout|restore|stash|push|branch\s+-[Dd])\b/.test(leaf)) {
    return { decision: "ask", reason: "git: sub-command mutates state or is destructive", command: leaf };
  }
  if (name === "sed" && /(?:^|\s)-i\b|--in-place/i.test(leaf)) {
    return { decision: "ask", reason: "sed: -i rewrites the file in place", command: leaf };
  }
  if (name === "awk" && /system\s*\(|\|\s*(?:sh|bash)\b/i.test(leaf)) {
    return { decision: "deny", reason: "awk: executes a shell command", command: leaf };
  }
  if (/^(?:chmod|chown|dd|mkfifo|tee)$/i.test(name)) {
    return { decision: "ask", reason: `${name}: writes, replaces or changes permissions`, command: leaf };
  }
  if (name === "tar" && /(?:^|\s)(?:-x|x|--extract)/i.test(leaf)) {
    return { decision: "ask", reason: "tar: extracts a tree over the filesystem", command: leaf };
  }
  if (name === "sort" && /(?:^|\s)-o\b/i.test(leaf)) {
    return { decision: "ask", reason: "sort: -o writes a file", command: leaf };
  }

  // Do not infer read-only behavior from a subcommand name alone.
  if (name === "git") {
    const args = argumentsOf(leaf);
    const sub = args[0];
    const rest = args.slice(1);
    const listOnly = sub === "branch" || sub === "tag" || sub === "remote";
    if (listOnly && rest.length && !(sub === "remote" && rest.length === 1 && rest[0] === "-v")) {
      return { decision: "ask", reason: "git: potentially mutating sub-command arguments", command: leaf };
    }
    if (rest.some(arg => /^(?:--output(?:=|$)|--ext-diff$|--textconv$)/.test(arg))) {
      return { decision: "ask", reason: "git: output or external execution option", command: leaf };
    }
  }
  if (name === "sort" && argumentsOf(leaf).some(arg => /^-o|^--output(?:=|$)/.test(arg))) {
    return { decision: "ask", reason: "sort: output option writes a file", command: leaf };
  }
  for (const rule of ALLOW) {
    if (!rule.re.test(name)) continue;
    const args = argumentsOf(leaf);
    if (rule.argRe && args.length > 0 && !rule.argRe.test(args[0])) break; // e.g. `git clean` is not read-only
    if (args.every((arg) => READ_ONLY_FLAGS.test(arg))) {
      return { decision: "allow", reason: `${name}: read-only`, command: leaf };
    }
    break;
  }

  return { decision: "ask", reason: `${name}: not on the allow list`, command: leaf };
}

/**
 * Classify a whole command line.
 * Returns `{ decision: "allow" | "ask" | "deny", reasons, leaves }`; the worst leaf
 * decides, so one denied leaf denies the line.
 */
function assess(command) {
  const raw = String(command || "");
  if (!raw.trim()) return { decision: "ask", reasons: ["empty command line"], leaves: [] };

  const leaves = decompose(raw);
  const results = leaves.map((leaf) => classifyLeaf(leaf));
  const reasons = results.map((result) => `${result.decision}: ${result.reason}`);

  // Redirection hides where output goes, so it always asks even when the leaf is allowed.
  const redirected = /(?:^|[^>])>{1,2}(?!&)/.test(raw) || /\|\s*(?:tee|out-file|set-content)\b/i.test(raw);
  // Deny first: `rm -rf build > out.txt` is a deletion with a redirect, not a redirect.
  if (redirected && !results.some((result) => result.decision === "deny")) {
    return { decision: "ask", reasons: [...reasons, "redirects output: the destination is not the terminal"], leaves };
  }

  if (!results.length || /["use strict";

/**
 * Advisory shell-command classifier.
 *
 * The guard classifies write paths; this classifies the *command line* that would
 * do the writing. It is advisory by design: the plugin declares no tool
 * interception, so it cannot stop a shell call — it can only answer "what would
 * this line do" before the model decides to run it, and say why.
 *
 * The design comes from a terminal's auto-execution policy: decompose the line
 * into its leaf commands (including subshells), then evaluate an explicit deny
 * list, an explicit allow list and a redirection check, returning a labelled
 * decision rather than a boolean. The deny list holds *interpreters and exfil
 * paths* — the things that make the rest of the line unknowable — not
 * dangerous-sounding verbs, because `git status` and `git clean -xdf` differ by
 * one word.
 */

const DENY = [
  { re: /^(?:ba|z|k|da|fi)?sh$|^(?:pwsh|powershell)(?:\.exe)?$/i, why: "spawns another interpreter, so the rest of the line is opaque" },
  { re: /^(?:cmd|cmd\.exe)$/i, why: "spawns cmd.exe" },
  { re: /^(?:invoke-expression|iex|eval|source|\.)$/i, why: "evaluates a string as code" },
  { re: /^(?:curl|wget|iwr|invoke-webrequest|invoke-restmethod)$/i, why: "fetches remote content" },
  { re: /^(?:ssh|scp|sftp|rsync|telnet|nc|ncat|nltest)$/i, why: "moves data to another host" },
  { re: /^(?:dig|nslookup|host)$/i, why: "probes DNS, a common exfil channel" },
  { re: /^(?:rm|del|erase|rd|rmdir)$/i, why: "deletes files or directories" },
  { re: /^(?:format-volume|format|mkfs|diskpart)$/i, why: "destroys a volume" },
  { re: /^(?:reg|schtasks|crontab|systemctl)$/i, why: "changes system state or persistence" },
  { re: /^(?:taskkill|kill|killall|stop-process)$/i, why: "terminates processes" },
  { re: /^(?:net|useradd|usermod|passwd|chpasswd)$/i, why: "changes accounts or passwords" },
];

const ALLOW = [
  // Only git needs a sub-command gate: `git clean` is not read-only, `ls -la` is.
  { re: /^(?:git)$/i, argRe: /^(?:status|diff|log|show|rev-parse|branch|remote|tag|ls-files)$/i },
  { re: /^(?:ls|dir|gci|get-childitem|find|where|which)$/i },
  { re: /^(?:cat|type|gc|get-content|head|tail)$/i },
  { re: /^(?:grep|rg|findstr|select-string|ag)$/i },
  { re: /^(?:wc|sort|uniq|measure-object)$/i },
];

const READ_ONLY_FLAGS = /^(?:-[A-Za-z-]*|--[A-Za-z-]+|\.{0,2}\/[\w./-]+|[\w./-]+|=.*)$/;

/** Split a command line into leaf commands, including `$( … )` and backticks. */
function decompose(command) {
  const text = String(command || "").replace(/\r/g, "");
  const leaves = [];
  let current = "";
  let depth = 0;
  let quote = null;

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];

    if (quote) {
      current += char;
      if (char === quote && text[i - 1] !== "\\") quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === "(" && text[i - 1] === "$") {
      depth += 1;
      current += char;
      continue;
    }
    if (char === ")" && depth > 0) {
      depth -= 1;
      current += char;
      continue;
    }
    if (char === "`") {
      // Backtick substitution is a subshell too; surface its contents.
      const close = text.indexOf("`", i + 1);
      if (close > i) {
        leaves.push(...decompose(text.slice(i + 1, close)));
        current += " ";
        i = close;
        continue;
      }
    }
    const isSeparator = depth === 0
      && ((char === "&" && next === "&") || (char === "|" && next === "|") || char === ";" || char === "|" || char === "\n");
    if (isSeparator) {
      if (current.trim()) leaves.push(current.trim());
      current = "";
      if ((char === "&" || char === "|") && next === char) i += 1;
      continue;
    }
    current += char;
  }
  if (current.trim()) leaves.push(current.trim());
  return leaves;
}

/** First token of a leaf, lower-cased, without a path and without `.exe`. */
function commandName(leaf) {
  const token = String(leaf || "").trim().split(/\s+/)[0] || "";
  const base = token.split(/[\\/]/).pop() || token;
  return base.replace(/\.exe$/i, "").toLowerCase();
}

function argumentsOf(leaf) {
  return String(leaf || "").trim().split(/\s+/).slice(1);
}

function classifyLeaf(leaf) {
  const name = commandName(leaf);
  if (!name) return { decision: "ask", reason: "empty command" };

  for (const rule of DENY) {
    if (rule.re.test(name)) return { decision: "deny", reason: `${name}: ${rule.why}`, command: leaf };
  }

  // `find`, `git` and `sort` are read-only only in their ordinary forms: `find . -delete`
  // deletes, `git branch -D` drops a branch and `sort -o` writes a file.
  if (name === "find" && /(?:^|\s)-(?:delete|exec|execdir|fprint|fprintf|fls|ok|okdir)\b/i.test(leaf)) {
    return { decision: "deny", reason: "find: destructive or executing option", command: leaf };
  }
  if (name === "git" && /\s(?:-[A-Za-z]*[Ddf]|clean|reset|checkout|restore|stash|push|branch\s+-[Dd])\b/.test(leaf)) {
    return { decision: "ask", reason: "git: sub-command mutates state or is destructive", command: leaf };
  }
  if (name === "sed" && /(?:^|\s)-i\b|--in-place/i.test(leaf)) {
    return { decision: "ask", reason: "sed: -i rewrites the file in place", command: leaf };
  }
  if (name === "awk" && /system\s*\(|\|\s*(?:sh|bash)\b/i.test(leaf)) {
    return { decision: "deny", reason: "awk: executes a shell command", command: leaf };
  }
  if (/^(?:chmod|chown|dd|mkfifo|tee)$/i.test(name)) {
    return { decision: "ask", reason: `${name}: writes, replaces or changes permissions`, command: leaf };
  }
  if (name === "tar" && /(?:^|\s)(?:-x|x|--extract)/i.test(leaf)) {
    return { decision: "ask", reason: "tar: extracts a tree over the filesystem", command: leaf };
  }
  if (name === "sort" && /(?:^|\s)-o\b/i.test(leaf)) {
    return { decision: "ask", reason: "sort: -o writes a file", command: leaf };
  }

  // Do not infer read-only behavior from a subcommand name alone.
  if (name === "git") {
    const args = argumentsOf(leaf);
    const sub = args[0];
    const rest = args.slice(1);
    const listOnly = sub === "branch" || sub === "tag" || sub === "remote";
    if (listOnly && rest.length && !(sub === "remote" && rest.length === 1 && rest[0] === "-v")) {
      return { decision: "ask", reason: "git: potentially mutating sub-command arguments", command: leaf };
    }
    if (rest.some(arg => /^(?:--output(?:=|$)|--ext-diff$|--textconv$)/.test(arg))) {
      return { decision: "ask", reason: "git: output or external execution option", command: leaf };
    }
  }
  if (name === "sort" && argumentsOf(leaf).some(arg => /^-o|^--output(?:=|$)/.test(arg))) {
    return { decision: "ask", reason: "sort: output option writes a file", command: leaf };
  }
  for (const rule of ALLOW) {
    if (!rule.re.test(name)) continue;
    const args = argumentsOf(leaf);
    if (rule.argRe && args.length > 0 && !rule.argRe.test(args[0])) break; // e.g. `git clean` is not read-only
    if (args.every((arg) => READ_ONLY_FLAGS.test(arg))) {
      return { decision: "allow", reason: `${name}: read-only`, command: leaf };
    }
    break;
  }

  return { decision: "ask", reason: `${name}: not on the allow list`, command: leaf };
}

/**
 * Classify a whole command line.
 * Returns `{ decision: "allow" | "ask" | "deny", reasons, leaves }`; the worst leaf
 * decides, so one denied leaf denies the line.
 */
function assess(command) {
  const raw = String(command || "");
  if (!raw.trim()) return { decision: "ask", reasons: ["empty command line"], leaves: [] };

  const leaves = decompose(raw);
  const results = leaves.map((leaf) => classifyLeaf(leaf));
  const reasons = results.map((result) => `${result.decision}: ${result.reason}`);

  // Redirection hides where output goes, so it always asks even when the leaf is allowed.
  const redirected = /(?:^|[^>])>{1,2}(?!&)/.test(raw) || /\|\s*(?:tee|out-file|set-content)\b/i.test(raw);
  // Deny first: `rm -rf build > out.txt` is a deletion with a redirect, not a redirect.
  if (redirected && !results.some((result) => result.decision === "deny")) {
    return { decision: "ask", reasons: [...reasons, "redirects output: the destination is not the terminal"], leaves };
  }

&<>]/.test(raw) && !results.some(result => result.decision === "deny") && !/&&/.test(raw)) {
    return { decision: "ask", reasons: [...reasons, "unverified shell syntax"], leaves };
  }
  const worst = results.some((result) => result.decision === "deny")
    ? "deny"
    : results.every((result) => result.decision === "allow")
      ? "allow"
      : "ask";
  return { decision: worst, reasons, leaves };
}

module.exports = { decompose, commandName, classifyLeaf, assess };
