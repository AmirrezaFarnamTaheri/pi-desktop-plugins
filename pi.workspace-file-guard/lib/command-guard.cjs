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
  { re: /^(?:remove-item|ri|clear-content)$/i, why: "deletes or empties files (PowerShell native, the default shell on Windows)" },
  { re: /^(?:format-volume|format|mkfs|diskpart)$/i, why: "destroys a volume" },
  { re: /^(?:reg|schtasks|crontab|systemctl)$/i, why: "changes system state or persistence" },
  { re: /^(?:taskkill|kill|killall|stop-process)$/i, why: "terminates processes" },
  { re: /^(?:net|useradd|usermod|passwd|chpasswd)$/i, why: "changes accounts or passwords" },
];

// Deliberately small, reviewable allow lists. A new option is unknown until
// its semantics have been reviewed. This is not a shell parser or a sandbox:
// aliases, executable lookup, environment and Git configuration remain ambient.
const MAX_COMMAND_CHARS = 8192;
const MAX_LEAVES = 128;
const flags = (short, long = []) => ({ short: new Set(short), long: new Set(long) });
const GIT_FLAGS = {
  status: flags("sb", ["--short", "--branch", "--porcelain", "--long", "--no-ahead-behind", "--untracked-files", "--ignored"]),
  diff: flags("w", ["--stat", "--shortstat", "--numstat", "--name-only", "--name-status", "--check", "--cached", "--staged", "--no-ext-diff", "--no-textconv", "--no-color", "--word-diff", "--ignore-space-change"]),
  log: flags("np", ["--oneline", "--stat", "--graph", "--decorate", "--all", "--no-merges", "--merges", "--name-only", "--name-status", "--no-color", "--no-ext-diff", "--no-textconv"]),
  show: flags("s", ["--stat", "--name-only", "--name-status", "--no-color", "--no-ext-diff", "--no-textconv"]),
  "rev-parse": flags("", ["--show-toplevel", "--git-dir", "--is-inside-work-tree", "--verify", "--short", "--abbrev-ref"]),
  "ls-files": flags("ctmod", ["--cached", "--others", "--modified", "--deleted", "--exclude-standard"]),
};
const COMMAND_FLAGS = {
  ls: flags("alhArt1dS", ["--all", "--almost-all", "--human-readable", "--recursive", "--directory", "--sort"]),
  dir: flags("alhArt1dS", ["--all", "--almost-all", "--human-readable", "--directory"]),
  cat: flags("nbvETAs", ["--number", "--number-nonblank", "--show-all", "--show-ends", "--show-tabs", "--squeeze-blank"]),
  head: flags("nqc", ["--lines", "--bytes", "--quiet", "--verbose"]),
  tail: flags("nqc", ["--lines", "--bytes", "--quiet", "--verbose"]),
  grep: flags("rRniIvclLwoxEFHhqeABC", ["--recursive", "--line-number", "--ignore-case", "--invert-match", "--count", "--files-with-matches", "--fixed-strings", "--extended-regexp", "--include", "--exclude", "--exclude-dir", "--color"]),
  rg: flags("nivilLwoxFHhqeABCgSsu", ["--files", "--hidden", "--glob", "--fixed-strings", "--line-number", "--ignore-case", "--count", "--files-with-matches", "--no-ignore", "--no-heading", "--color"]),
  wc: flags("lwmcL", ["--lines", "--words", "--chars", "--bytes", "--max-line-length"]),
  sort: flags("rnuifbMgh", ["--reverse", "--numeric-sort", "--unique", "--ignore-case", "--check", "--stable"]),
  uniq: flags("cdui", ["--count", "--repeated", "--unique", "--ignore-case"]),
  which: flags("a", []),
  where: flags("", []),
};
const PLAIN_ARGUMENT = /^[\w./:@+-]+$/u;
// A `find` pattern is a glob, so `*.cs` is an ordinary argument to `-name`, not an
// unverified token. Only the options that take a pattern accept one.
const GLOB_ARGUMENT = /^[\w./:@+*?[\]-]+$/u;
const FIND_PATTERN_OPTIONS = new Set(["-name", "-iname", "-path", "-ipath"]);
const FIND_OPTIONS = new Set(["-type", "-name", "-iname", "-path", "-ipath", "-maxdepth", "-mindepth", "-print", "-print0", "-size", "-mtime", "-mmin", "-empty", "-not", "-and", "-or", "-a", "-o"]);
/**
 * Split a leaf into arguments, keeping whether each one was quoted.
 *
 * Quoting is the whole point for a glob: `-name '*.cs'` hands the pattern to
 * `find`, while `-name *.cs` is expanded by the shell first, so the command that
 * actually runs is not the command that was assessed.
 */
function splitArguments(leaf) {
  const tokens = [];
  let current = "";
  let quote = null;
  let quoted = false;
  for (let i = 0; i < leaf.length; i += 1) {
    const char = leaf[i];
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      quoted = true;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      quoted = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (current || quoted) tokens.push({ value: current, quoted });
      current = "";
      quoted = false;
      continue;
    }
    current += char;
  }
  if (current || quoted) tokens.push({ value: current, quoted });
  return tokens;
}

/**
 * True when the line holds a glob the shell would expand before the command runs.
 * Only unquoted metacharacters count: a quoted pattern is passed through intact.
 */
function hasUnquotedGlob(text) {
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === "*" || char === "?") return true;
    if (char === "[" && text.indexOf("]", i + 1) > i) return true;
  }
  return false;
}
function knownArguments(args, policy) {
  return args.every(arg => {
    if (arg === "--") return true;
    if (arg.startsWith("--")) return policy.long.has(arg);
    if (arg.startsWith("-") && arg !== "-") return /^[A-Za-z0-9]+$/.test(arg.slice(1)) && [...arg.slice(1)].every(ch => policy.short.has(ch));
    return PLAIN_ARGUMENT.test(arg);
  });
}
function knownReadOnly(name, leaf, args) {
  const executable = leaf.trim().split(/\s+/)[0];
  if (executable !== name) return false; // qualified or custom executable
  if (name === "git") {
    const [sub, ...rest] = args;
    if (["branch", "tag", "remote"].includes(sub)) return !rest.length || (sub === "remote" && rest.length === 1 && rest[0] === "-v");
    return Object.hasOwn(GIT_FLAGS, sub) && knownArguments(rest, GIT_FLAGS[sub]);
  }
  if (name === "find") {
    const tokens = splitArguments(leaf).slice(1);
    if (!tokens.length) return false;
    return tokens.every((token, index) => {
      const arg = token.value;
      if (arg.startsWith("-")) return FIND_OPTIONS.has(arg);
      if (PLAIN_ARGUMENT.test(arg)) return true;
      // Only a *quoted* pattern is a pattern. `-name *` is expanded by the shell
      // into `-name` plus this directory's filenames — one of which may be
      // `-delete` — so `find` never sees a pattern, and the deny check never sees
      // the deletion. Unquoted globs must stay at `ask`.
      return token.quoted && FIND_PATTERN_OPTIONS.has(tokens[index - 1]?.value) && GLOB_ARGUMENT.test(arg);
    });
  }
  return Object.hasOwn(COMMAND_FLAGS, name) && knownArguments(args, COMMAND_FLAGS[name]);
}

/** Split a command line into leaf commands, including `$( … )` and backticks. */
function decompose(command) {
  const raw = String(command || "");
  if (raw.length > MAX_COMMAND_CHARS) return [];
  const text = raw.replace(/\r/g, "");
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

  // Subcommands with read and write forms need a conservative argument policy.
  const args = argumentsOf(leaf);
  if (name === "git") {
    const [sub, ...rest] = args;
    if (["branch", "tag", "remote"].includes(sub) && rest.length &&
        !(sub === "remote" && rest.length === 1 && rest[0] === "-v")) {
      return { decision: "ask", reason: "git: potentially mutating sub-command arguments", command: leaf };
    }
    if (rest.some(arg => /^(?:--output(?:=|$)|--ext-diff$|--textconv$)/.test(arg))) {
      return { decision: "ask", reason: "git: output or external execution option", command: leaf };
    }
  }
  if (name === "sort" && args.some(arg => /^-o|^--output(?:=|$)/.test(arg))) {
    return { decision: "ask", reason: "sort: output option writes a file", command: leaf };
  }
  if (knownReadOnly(name, leaf, args)) {
    return { decision: "allow", reason: `${name}: supported read-only form`, command: leaf };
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

  if (raw.length > MAX_COMMAND_CHARS) return { decision: "ask", reasons: ["command length exceeds assessment limit"], leaves: [] };
  const leaves = decompose(raw);
  if (leaves.length > MAX_LEAVES) return { decision: "ask", reasons: ["command count exceeds assessment limit"], leaves: [] };
  const results = leaves.map((leaf) => classifyLeaf(leaf));
  const reasons = results.map((result) => `${result.decision}: ${result.reason}`);

  // Redirection hides where output goes, so it always asks even when the leaf is allowed.
  const redirected = /(?:^|[^>])>{1,2}(?!&)/.test(raw) || /\|\s*(?:tee|out-file|set-content)\b/i.test(raw);
  // Deny first: `rm -rf build > out.txt` is a deletion with a redirect, not a redirect.
  if (redirected && !results.some((result) => result.decision === "deny")) {
    return { decision: "ask", reasons: [...reasons, "redirects output: the destination is not the terminal"], leaves };
  }

  // Unknown shell expansion, background execution and redirection are not
  // read-only evidence. This remains advisory, not a sandbox.
  //
  // An unquoted glob belongs here rather than in the argument allow list: bash
  // expands it first, so `find . -name *` runs as `-name` plus a list of this
  // directory's filenames, and if one of them is named `-delete` the deletion is
  // in the expansion, never in the raw text the deny check reads.
  const unquotedGlob = hasUnquotedGlob(raw);
  if ((!results.length || unquotedGlob || /[\x24\x60&<>\\(){}%!?^\r]/.test(raw.replace(/&&/g, ""))) &&
      !results.some(result => result.decision === "deny")) {
    return {
      decision: "ask",
      reasons: [
        ...reasons,
        unquotedGlob
          ? "unquoted glob: the shell expands it before the command runs, so the raw text is not what runs"
          : "unverified shell syntax",
      ],
      leaves,
    };
  }
  const worst = results.some((result) => result.decision === "deny")
    ? "deny"
    : results.every((result) => result.decision === "allow")
      ? "allow"
      : "ask";
  return { decision: worst, reasons, leaves };
}

module.exports = { decompose, commandName, classifyLeaf, assess };
