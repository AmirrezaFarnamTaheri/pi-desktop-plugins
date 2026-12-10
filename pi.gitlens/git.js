"use strict";

/**
 * Git Lens — git runner and parsers.
 *
 * Every git operation is executed with execFile("git", [...]) and an argument
 * array: no shell, no string interpolation, so user input can never become a
 * shell command. Commands always run with `-C <repoRoot>` against the
 * repository root resolved from the current workspace, and GIT_TERMINAL_PROMPT
 * is disabled so git never blocks waiting for credentials.
 *
 * All parsers are pure functions over git output so tests can feed them
 * fixtures without a real repository.
 */

const { runGit, isSafeRelativePath, isSafeRef, parseStatusPorcelain, unquoteGitPath } = require("./git-runner.cjs");

/** One record per commit; fields are unit-separated, records are group-separated. */
const LOG_FORMAT = [
  "%H", "%h", "%an", "%ae", "%aI", "%cI", "%D", "%s", "%b",
].join("%x1f") + "%x1e";

/**
 * Resolve the repository root and the workspace's prefix inside it ("" when
 * the workspace is the root, "src/" when it is a subdirectory) in a single
 * `git rev-parse` spawn. Returns null when the candidate is not a repository.
 */
async function resolveRepoContext(candidate) {
  const output = await runGit(candidate, ["rev-parse", "--show-toplevel", "--show-prefix"], {
    timeoutMs: 8000,
  }).catch((error) => {
    if (/not a git repository/i.test(error.message || "")) return null;
    throw error;
  });
  if (!output) return null;
  const [rootLine = "", prefixLine = ""] = String(output).split("\n");
  const root = rootLine.trim();
  if (!root) return null;
  return { root, prefix: normalizeRepoPrefix(prefixLine) };
}

/** "" for the repository root, otherwise a safe "dir/" prefix. */
function normalizeRepoPrefix(value) {
  const raw = String(value || "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!raw) return "";
  if (!isSafeRelativePath(raw)) {
    throw new Error(`git reported an unsafe repository prefix: ${raw}`);
  }
  return raw.endsWith("/") ? raw : `${raw}/`;
}

/** Resolve the repository root for a candidate directory, or null when it is not a repo. */
async function resolveRepoRoot(candidate) {
  const context = await resolveRepoContext(candidate);
  return context ? context.root : null;
}

/** A branch name safe for create/switch/delete (first char alphanumeric). */
function isSafeBranchName(name) {
  if (typeof name !== "string" || name.length === 0) return false;
  if (name === "HEAD") return false;
  if (name.includes("..") || name.includes("@{")) return false;
  return /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(name);
}

function parseLogRecords(output) {
  const records = [];
  const parts = String(output || "").split("\x1e");
  for (const part of parts) {
    if (!part) continue;
    const fields = part.replace(/^\r?\n/, "").split("\x1f");
    if (fields.length < 9) continue;
    records.push({
      sha: fields[0],
      shortSha: fields[1],
      author: fields[2],
      authorEmail: fields[3],
      authorDate: fields[4],
      committerDate: fields[5],
      refs: fields[6] || null,
      subject: fields[7],
      body: String(fields[8] || "").trim(),
    });
  }
  return records;
}

function parseNameStatus(output) {
  const files = [];
  const lines = String(output || "").split("\n");
  for (const line of lines) {
    if (!line) continue;
    const fields = line.split("\t");
    if (fields.length < 2) continue;
    const statusField = fields[0];
    const status = statusField[0] || "?";
    const score = Number.parseInt(statusField.slice(1), 10);
    files.push({
      status,
      score: Number.isFinite(score) ? score : null,
      path: unquoteGitPath(fields[fields.length - 1]),
      origPath: fields.length > 2 ? unquoteGitPath(fields[1]) : null,
    });
  }
  return files;
}

/**
 * `--name-status` prints a rename as two tab fields ("old.md" / "new.md") while
 * `--numstat` prints one brace-joined path ("docs/{old.md => new.md}"). Split
 * both shapes into the same { path (new), origPath (old) } pair so the counts
 * join on `path`.
 */
function splitNumstatPath(rawPath) {
  const value = String(rawPath ?? "");
  const arrow = value.indexOf(" => ");
  if (arrow < 0) return { path: value, origPath: null };
  const open = value.lastIndexOf("{", arrow);
  const close = value.indexOf("}", arrow);
  if (open >= 0 && close > arrow) {
    const prefix = value.slice(0, open);
    const from = value.slice(open + 1, arrow);
    const to = value.slice(arrow + 4, close);
    const suffix = value.slice(close + 1);
    return {
      path: unquoteGitPath(`${prefix}${to}${suffix}`),
      origPath: unquoteGitPath(`${prefix}${from}${suffix}`),
    };
  }
  const trimDir = (part) => part.replace(/\/+$/, "");
  return {
    path: unquoteGitPath(trimDir(value.slice(arrow + 4))),
    origPath: unquoteGitPath(trimDir(value.slice(0, arrow))),
  };
}

function parseNumstat(output) {
  const files = [];
  const lines = String(output || "").split("\n");
  for (const line of lines) {
    if (!line) continue;
    const [added, deleted, ...rest] = line.split("\t");
    const rawPath = rest.join("\t");
    if (!rawPath) continue;
    const { path: filePath, origPath } = splitNumstatPath(rawPath);
    files.push({
      path: filePath,
      origPath,
      additions: added === "-" ? null : Number(added),
      deletions: deleted === "-" ? null : Number(deleted),
      binary: added === "-" || deleted === "-",
    });
  }
  return files;
}

function parseBlameLinePorcelain(output) {
  const lines = String(output || "").split("\n");
  const records = [];
  let current = null;
  for (const line of lines) {
    if (!line) continue;
    if (/^[0-9a-f]{40} \d+ \d+/.test(line)) {
      if (current) records.push(current);
      const parts = line.split(" ");
      current = {
        sha: parts[0],
        origLine: Number(parts[1]),
        finalLine: Number(parts[2]),
        author: "",
        authorMail: "",
        authorTime: null,
        authorTz: "",
        summary: "",
        content: "",
      };
      continue;
    }
    if (!current) continue;
    if (line.startsWith("\t")) {
      current.content = line.slice(1);
      continue;
    }
    const separator = line.indexOf(" ");
    if (separator === -1) continue;
    const key = line.slice(0, separator);
    const value = line.slice(separator + 1).trim();
    switch (key) {
      case "author":
        current.author = value;
        break;
      case "author-mail":
        current.authorMail = value.replace(/^<|>$/g, "");
        break;
      case "author-time": {
        const parsed = Number(value);
        current.authorTime = Number.isFinite(parsed) ? parsed : null;
        break;
      }
      case "author-tz":
        current.authorTz = value;
        break;
      case "summary":
        current.summary = value;
        break;
      case "filename":
        current.filename = unquoteGitPath(value);
        break;
      default:
        break;
    }
  }
  if (current) records.push(current);
  return records;
}

function parseBranchList(output) {
  // `git for-each-ref` (and `git branch --format`) understands %00 as the NUL
  // field separator but not %x1f/%x1e, and emits one newline-terminated record
  // per ref, so records split on "\n" and fields on "\x00".
  const branches = [];
  const lines = String(output || "").split("\n");
  for (const line of lines) {
    if (!line) continue;
    const fields = line.split("\x00");
    const name = String(fields[0] || "").trim();
    if (!name) continue;
    branches.push({
      name,
      upstream: fields[1] || null,
      committerDate: fields[2] || null,
      subject: fields[3] || "",
    });
  }
  return branches;
}

function parseStashList(output) {
  const stashes = [];
  const parts = String(output || "").split("\x1e");
  for (const part of parts) {
    if (!part) continue;
    const fields = part.replace(/^\r?\n/, "").split("\x1f");
    const ref = String(fields[0] || "").trim();
    if (!ref) continue;
    stashes.push({ ref, message: fields[1] || "" });
  }
  return stashes;
}

module.exports = {
  LOG_FORMAT,
  runGit,
  resolveRepoContext,
  resolveRepoRoot,
  normalizeRepoPrefix,
  unquoteGitPath,
  isSafeRelativePath,
  isSafeRef,
  isSafeBranchName,
  parseStatusPorcelain,
  parseLogRecords,
  parseNameStatus,
  parseNumstat,
  splitNumstatPath,
  parseBlameLinePorcelain,
  parseBranchList,
  parseStashList,
};
