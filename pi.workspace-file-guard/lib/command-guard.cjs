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
  // Interpreters make the rest of the line code, not arguments: a one-liner can
  // delete anything the classifier would have caught as `rm`.
  { re: /^(?:node|nodejs|python|python2|python3|py|perl|ruby|php|deno|bun|wsl|busybox|mshta|rundll32|regsvr32|cscript|wscript)$/i, why: "runs an interpreter, so the rest of the line is code" },
  // Wrappers and the parallel-executors run a command they are handed; that
  // command is unwrapped below, and the wrapper itself is never read-only.
  { re: /^(?:xargs|parallel)$/i, why: "runs the command it is handed, which the raw text does not show as a leaf" },
  // PowerShell also has write aliases next to its delete ones, and they create or
  // truncate a file just as effectively as `Remove-Item` removes one.
  { re: /^(?:clc|set-content|ac|add-content|sc|out-file|ni|new-item|mi|move-item|rni|rename-item|si|set-item|sp|set-itemproperty|remove-itemproperty)$/i, why: "creates, writes or truncates a file (PowerShell)" },
];

// Deliberately small, reviewable allow lists. A new option is unknown until
// its semantics have been reviewed. This is not a shell parser or a sandbox:
// aliases, executable lookup, environment and Git configuration remain ambient.
const MAX_COMMAND_CHARS = 8192;
const MAX_LEAVES = 128;
/**
 * Calls that delete or move by API rather than by verb: `[System.IO.Directory]::Delete`
 * has no command name for the deny table to match, and the runtime calls inside an
 * interpreter one-liner read as ordinary arguments.
 */
const DENY_PATTERNS = [
  { re: /\[(?:system\.)?io\.(?:directory|directoryinfo|file|fileinfo)\]::(?:delete|move|replace)\b/i, why: ".NET API call deletes, moves or replaces a path" },
  { re: /\b(?:rmSync|rmdirSync|unlinkSync|rmtree|shutil\.rmtree|os\.remove|os\.unlink|os\.rmdir)\s*\(/i, why: "runtime API call deletes a path" },
];
/**
 * Wrappers whose real command is the first command-looking token after them:
 * `sudo rm -rf /` is a deletion with a prefix, and reading only the prefix said
 * "unknown". Unwrapping is what turns those back into the leaf that decides.
 */
const WRAPPERS = new Set(["sudo", "doas", "env", "nohup", "nice", "time", "command", "exec", "setsid", "timeout", "builtin", "watch", "start", "strace", "runas"]);
/** Wrapper options that consume the next token, so it is not mistaken for the command. */
const WRAPPER_VALUE_OPTIONS = new Set(["-u", "--user", "-g", "--group", "-p", "--prompt", "-C", "--close-from", "-h", "--host", "-n", "--adjustment", "-r", "--role", "-t", "--type", "-U", "-T", "--chdir", "-D", "-o", "-e"]);
/** Depth cap: a wrapper chain past this is not assessed, so it is denied. */
const MAX_WRAPPER_DEPTH = 4;
const DECISION_RANK = { allow: 0, ask: 1, deny: 2 };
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
 * Decode a bash ANSI-C word (`$'\x72m'`) into the text the shell would run.
 * Bash, zsh and PowerShell all accept some form of it; only bash expands `$'…'`
 * as C escapes, and an unknown escape is the character itself.
 */
function decodeAnsiC(text) {
  return String(text ?? "").replace(/\$'((?:[^'\\]|\\.)*)'/g, (all, body) => {
    return body.replace(/\\(x[0-9a-fA-F]{1,2}|[0-7]{1,3}|[\s\S])/g, (escape, code) => {
      if (code[0] === "x" || code[0] === "X") return String.fromCharCode(parseInt(code.slice(1), 16));
      if (/^[0-7]{1,3}$/.test(code)) return String.fromCharCode(parseInt(code, 8));
      const table = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", f: "\f", v: "\v", e: "\x1b", "\\": "\\", "'": "'", '"': '"' };
      return Object.hasOwn(table, code) ? table[code] : code;
    });
  });
}

/**
 * The line as the shell reassembles it before the command runs.
 *
 * `r""m` and `r\m` are both the word `rm`, `$'\x72m'` is `rm`, `${IFS}` splits
 * into whitespace, and Win32 drops a trailing run of dots or spaces when it
 * resolves a name (`rm.` is `rm`). Matching the deny table against the raw text
 * made every one of those a different, unknown command — and `ask` is not blocked
 * in `deny` mode, so the obfuscation *was* the bypass. Matching the reassembled
 * text is what closes it.
 */
function normalizeForMatching(text) {
  let out = decodeAnsiC(String(text ?? "").replace(/\r/g, ""));
  out = out.replace(/\$\{IFS(?::[^}]*)?\}|\$IFS\b/gi, " ");
  out = out.replace(/["'`]/g, "");
  out = out.replace(/\\([\s\S])/g, "$1");
  return out;
}

/** The command name after reassembly: first word, no path, no `.exe`, no trailing dots. */
function normalizedCommandName(leaf) {
  const normalised = normalizeForMatching(leaf).trim();
  const token = normalised.split(/\s+/)[0] || "";
  const base = token.split(/[\\/]/).pop() || token;
  return base.replace(/[. ]+$/, "").replace(/\.exe$/i, "").replace(/[. ]+$/, "").toLowerCase();
}

/** Index of the `)` that closes the `(` at `openIndex`, or -1. */
function matchParen(text, openIndex) {
  let depth = 0;
  let quote = null;
  for (let i = openIndex; i < text.length; i += 1) {
    const char = text[i];
    if (quote) {
      if (char === quote && text[i - 1] !== "\\") quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * The command a wrapper is actually asked to run, one candidate per plausible
 * split point. Option values (`sudo -u root`) and `VAR=value` assignments are
 * skipped, and a leading duration (`timeout 5`) is not a command.
 */
function wrapperCandidates(leaf) {
  const tokens = splitArguments(leaf).slice(1).map((token) => token.value);
  const candidates = [];
  for (let i = 0; i < tokens.length && candidates.length < 8; i += 1) {
    const token = tokens[i];
    if (!token || token === "--") continue;
    if (/^-[A-Za-z]/.test(token) || /^--/.test(token)) {
      if (WRAPPER_VALUE_OPTIONS.has(token) && i + 1 < tokens.length && !/^-/.test(tokens[i + 1])) i += 1;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) continue;
    if (/^\d+(?:\.\d+)?[smhd]?$/.test(token)) continue;
    candidates.push(tokens.slice(i).join(" "));
  }
  return candidates;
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
      // `$( … )` is a subshell, so its contents are commands too. Hiding a
      // deletion inside a leaf whose name is `echo` reported the line as an
      // unparsed construct; surfacing the contents lets the deny table see it.
      const close = matchParen(text, i);
      if (close > i) {
        leaves.push(...decompose(text.slice(i + 1, close)));
        current = current.replace(/\$$/, "");
        current += " ";
        i = close;
        continue;
      }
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
    const isSeparator = (char === "&" && next === "&") || (char === "|" && next === "|") || char === ";" || char === "|" || char === "\n";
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

/** First token of a leaf, lower-cased, without a path, without `.exe`, without trailing dots. */
function commandName(leaf) {
  const token = String(leaf || "").trim().split(/\s+/)[0] || "";
  const base = token.split(/[\\/]/).pop() || token;
  // Win32 drops a trailing run of dots or spaces before it resolves a name.
  return base.replace(/[. ]+$/, "").replace(/\.exe$/i, "").replace(/[. ]+$/, "").toLowerCase();
}

function argumentsOf(leaf) {
  return String(leaf || "").trim().split(/\s+/).slice(1);
}

/**
 * One leaf, with the names the shell would actually use and every wrapper peeled.
 *
 * `depth` bounds the unwrapping: a chain of wrappers that cannot be resolved is
 * not assessed, so it denies rather than falling through to `ask`.
 */
function classifyLeaf(leaf, depth = 0) {
  const name = commandName(leaf);
  if (!name) return { decision: "ask", reason: "empty command" };
  const normalised = normalizeForMatching(leaf);
  const reassembled = normalizedCommandName(leaf);
  const names = reassembled && reassembled !== name ? [name, reassembled] : [name];
  const has = (candidate) => names.includes(candidate);
  if (depth > MAX_WRAPPER_DEPTH) {
    return { decision: "deny", reason: "wrapper nesting exceeds the assessment depth", command: leaf };
  }

  // The deny table is matched against both readings: the raw first token and the
  // token as the shell reassembles it. Either one matching is enough, which is
  // what turns `r""m`, `r\m`, `$'\x72m'` and `rm.` back into `rm`.
  for (const candidate of names) {
    for (const rule of DENY) {
      if (rule.re.test(candidate)) return { decision: "deny", reason: `${candidate}: ${rule.why}`, command: leaf };
    }
  }
  for (const rule of DENY_PATTERNS) {
    if (rule.re.test(normalised)) return { decision: "deny", reason: rule.why, command: leaf };
  }

  // A wrapper is not the command: `sudo rm -rf /` is a deletion, and the leaf
  // that decides is the one the wrapper was handed.
  const wrapper = names.find((candidate) => WRAPPERS.has(candidate));
  if (wrapper) {
    const inner = wrapperCandidates(leaf);
    if (inner.length) {
      const worst = inner
        .map((candidate) => classifyLeaf(candidate, depth + 1))
        .reduce((best, result) => (DECISION_RANK[result.decision] > DECISION_RANK[best.decision] ? result : best));
      if (worst.decision === "deny") return { decision: "deny", reason: `${wrapper}: ${worst.reason}`, command: leaf };
      // Running something through a wrapper is never evidence that what it runs
      // is read-only, so the wrapper itself cannot reach `allow`.
      return { decision: "ask", reason: `${wrapper}: ${worst.reason || "runs the command it is handed"}`, command: leaf };
    }
  }

  // `find`, `git` and `sort` are read-only only in their ordinary forms: `find . -delete`
  // deletes, `git branch -D` drops a branch and `sort -o` writes a file. The
  // reassembled name counts here too, so `fi""nd . -delete` cannot slip past.
  if (has("find") && /(?:^|\s)-(?:delete|exec|execdir|fprint|fprintf|fls|ok|okdir)\b/i.test(leaf)) {
    return { decision: "deny", reason: "find: destructive or executing option", command: leaf };
  }
  if (has("git") && /\s(?:-[A-Za-z]*[Ddf]|clean|reset|checkout|restore|stash|push|branch\s+-[Dd])\b/.test(leaf)) {
    return { decision: "ask", reason: "git: sub-command mutates state or is destructive", command: leaf };
  }
  if (has("sed") && /(?:^|\s)-i\b|--in-place/i.test(leaf)) {
    return { decision: "ask", reason: "sed: -i rewrites the file in place", command: leaf };
  }
  if (has("awk") && /system\s*\(|\|\s*(?:sh|bash)\b/i.test(leaf)) {
    return { decision: "deny", reason: "awk: executes a shell command", command: leaf };
  }
  if (names.some((candidate) => /^(?:chmod|chown|dd|mkfifo|tee)$/i.test(candidate))) {
    return { decision: "ask", reason: `${name}: writes, replaces or changes permissions`, command: leaf };
  }
  if (has("tar") && /(?:^|\s)(?:-x|x|--extract)/i.test(leaf)) {
    return { decision: "ask", reason: "tar: extracts a tree over the filesystem", command: leaf };
  }
  if (has("sort") && /(?:^|\s)-o\b/i.test(leaf)) {
    return { decision: "ask", reason: "sort: -o writes a file", command: leaf };
  }

  // Subcommands with read and write forms need a conservative argument policy.
  const args = argumentsOf(leaf);
  if (has("git")) {
    const [sub, ...rest] = args;
    if (["branch", "tag", "remote"].includes(sub) && rest.length &&
        !(sub === "remote" && rest.length === 1 && rest[0] === "-v")) {
      return { decision: "ask", reason: "git: potentially mutating sub-command arguments", command: leaf };
    }
    if (rest.some(arg => /^(?:--output(?:=|$)|--ext-diff$|--textconv$)/.test(arg))) {
      return { decision: "ask", reason: "git: output or external execution option", command: leaf };
    }
  }
  if (has("sort") && args.some(arg => /^-o|^--output(?:=|$)/.test(arg))) {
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

  // Fail closed at the boundary: a line that is too long or has too many leaves
  // was never assessed, and `ask` is not blocked in `deny` mode, so padding a
  // command with spaces used to escape the only blocking tier. Deny instead.
  if (raw.length > MAX_COMMAND_CHARS) {
    return { decision: "deny", reasons: ["command length exceeds assessment limit, so the line cannot be assessed"], leaves: [] };
  }
  const leaves = decompose(raw);
  if (leaves.length > MAX_LEAVES) {
    return { decision: "deny", reasons: ["command count exceeds assessment limit, so the line cannot be assessed"], leaves: [] };
  }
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

module.exports = { decompose, commandName, classifyLeaf, assess, normalizeForMatching };
