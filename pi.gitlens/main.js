"use strict";

/**
 * Git Lens — PI-Desktop plugin entry.
 *
 * Plugin id : pi.gitlens
 * Commands  : gitlens.open / gitlens.openHistory / gitlens.openChanges /
 *             gitlens.openBranches / gitlens.openBlame
 * Panel channels: git.state / git.status / git.log / git.show / git.diff /
 *             git.blame / git.branch / git.commit / git.stash
 *
 * Design notes
 * - All git access goes through ./git.js: execFile("git", [...]) with
 *   argument arrays, `-C <repoRoot>`, no shell, no string interpolation.
 * - The repository root and the project's prefix inside it are resolved from
 *   pi.workspace.get() in one `git rev-parse --show-toplevel --show-prefix`
 *   call, so the plugin can never run git against a directory the user did
 *   not open. Every operation is scoped with `-- <prefix>`, so when the open
 *   project is a repository subdirectory nothing outside it is read or
 *   staged.
 * - The resolved root/prefix pair is cached per workspace path (git process
 *   creation dominates every call) and invalidated on unload and when the
 *   workspace or the repository changes.
 * - Handlers are for the work-panel view only. Nothing is registered as an
 *   agent tool; the AI does not get git_status / git_commit / etc.
 *
 * Permissions
 * - ui.view: the work-panel view (contributes.views); the five commands reveal
 *   it through pi.ui.revealView.
 */

const fs = require("node:fs");
const nodePath = require("node:path");
const {
  LOG_FORMAT,
  runGit,
  resolveRepoContext,
  normalizeRelPath,
  isInsidePrefix,
  isSafeRelativePath,
  isSafeRef,
  isSafeBranchName,
  parseStatusPorcelain,
  parseLogRecords,
  parseNameStatus,
  parseNumstat,
  parseBlameLinePorcelain,
  parseBranchList,
  parseStashList,
} = require("./git");

const VIEWS = ["overview", "history", "diff", "branches", "blame"];
const MAX_TOOL_PATCH_CHARS = 120_000;
const MAX_TOOL_ENTRIES = 1_000;
const MAX_BLAME_LINES = 2_000;
const MAX_REPO_PATH_CHARS = 4_096;
/** How long a resolved root/prefix pair is reused; a "not a repo" answer less. */
const REPO_CONTEXT_TTL_MS = 30_000;
const REPO_CONTEXT_MISS_TTL_MS = 5_000;

const VIEW_LABELS = {
  en: {
    overview: "Overview",
    history: "History",
    diff: "Changes",
    branches: "Branches",
    blame: "Blame",
  },
  "zh-CN": {
    overview: "概览",
    history: "历史",
    diff: "变更",
    branches: "分支",
    blame: "追溯",
  },
};

function isZhLocale(locale) {
  return String(locale || "").toLowerCase().startsWith("zh");
}

async function hostLocale() {
  try {
    if (typeof pi.app?.getLocale === "function") {
      return await pi.app.getLocale();
    }
  } catch {
    /* older hosts */
  }
  return "en";
}

function appearanceBase(appearance) {
  if (!appearance || typeof appearance !== "object") return "system";
  if (appearance.base === "light" || appearance.base === "dark") return appearance.base;
  if (appearance.theme === "light" || appearance.theme === "dark") return appearance.theme;
  return "system";
}

function flattenAppearance(appearance, locale) {
  const pluginTheme =
    appearance && appearance.pluginTheme && typeof appearance.pluginTheme === "object"
      ? appearance.pluginTheme
      : null;
  const base = appearanceBase(appearance);
  return {
    theme: (appearance && appearance.theme) || base,
    base,
    locale: (appearance && appearance.locale) || locale || "en",
    pluginTheme,
    pluginThemeCss:
      (appearance && appearance.pluginThemeCss) || (pluginTheme && pluginTheme.css) || null,
  };
}

/**
 * Work-panel views have no host push channel (`appearance:changed` never
 * arrives). The renderer adapter polls `app.getAppearance`, which lands here.
 */
async function readAppearance() {
  const locale = await hostLocale();
  try {
    if (typeof pi.app?.getAppearance === "function") {
      const appearance = await pi.app.getAppearance();
      if (appearance && typeof appearance === "object") {
        const flat = flattenAppearance(appearance, locale);
        if (flat.base === "light" || flat.base === "dark") return flat;
      }
    }
  } catch {
    /* older hosts: keep the last app theme in the renderer */
  }
  return null;
}

function viewLabel(view, locale) {
  const table = isZhLocale(locale) ? VIEW_LABELS["zh-CN"] : VIEW_LABELS.en;
  return table[view] || view;
}

/** Where a command asked the panel to land; consumed by the panel via git.state. */
let panelState = null;

/**
 * Test seam: awaited between the stash guard and the mutation so a test can
 * prove a concurrent `git stash push` is caught instead of waited out. Never
 * set outside tests, and it cannot change what is inspected — only what the
 * repository looks like when the guard's answer is re-checked.
 */
let stashRaceHook = null;

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/**
 * An error the renderer shows as-is. `details` carries the machine-readable
 * half (offending paths, the sha that moved) so a caller or a test never has to
 * parse the prose.
 */
function fail(code, message, details) {
  const error = new Error(message);
  error.code = code;
  if (details) error.details = details;
  return error;
}

/**
 * `git status -b` prints the branch slot as raw porcelain text: "master",
 * "HEAD (no branch)" when detached, and "No commits yet on master" in an empty
 * repository (both would otherwise land in the branch chip verbatim).
 */
function normalizeStatusBranch(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return { branch: null, detached: false };
  if (value === "HEAD (no branch)") return { branch: null, detached: true };
  const unborn = value.match(/^No commits yet on (.+)$/);
  if (unborn) return { branch: unborn[1].trim() || null, detached: false };
  return { branch: value, detached: false };
}

function clampInt(value, min, max, fallback) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function truncateText(text, limit = MAX_TOOL_PATCH_CHARS) {
  const value = String(text || "");
  if (value.length <= limit) return value;
  return `${value.slice(0, limit)}\n… [truncated ${value.length - limit} characters]`;
}

function truncateEntries(list, limit = MAX_TOOL_ENTRIES) {
  if (list.length <= limit) return { entries: list, truncated: false };
  return { entries: list.slice(0, limit), truncated: true };
}

function requireRepoPath(value) {
  const rel = String(value ?? "");
  if (!rel || rel.length > MAX_REPO_PATH_CHARS || !isSafeRelativePath(rel)) {
    throw fail(
      "INVALID_ARGUMENT",
      `path must be a non-empty repository-relative path of at most ${MAX_REPO_PATH_CHARS} characters (no absolute paths, no '..' escapes)`,
    );
  }
  return rel;
}

function requireRef(value, label = "ref") {
  const ref = String(value ?? "");
  if (!isSafeRef(ref)) {
    throw fail(
      "INVALID_ARGUMENT",
      `${label} must be a safe ref expression (e.g. HEAD, a sha, a branch name); got "${ref}"`,
    );
  }
  return ref;
}

function requireBranchName(value) {
  const name = String(value ?? "");
  if (!isSafeBranchName(name)) {
    throw fail(
      "INVALID_ARGUMENT",
      `branch name must be a safe git ref name (alphanumeric start, only [A-Za-z0-9._/-]); got "${name}"`,
    );
  }
  return name;
}

/**
 * Resolved root/prefix per workspace path. `git rev-parse` is one process
 * spawn, and the renderer polls git.state every second, so the answer is
 * reused for REPO_CONTEXT_TTL_MS and re-resolved after unload, after an
 * explicit invalidateRepoContext(). A failed inspection is cached for the same
 * miss window instead of being dropped: the renderer polls git.state every
 * second, and an uncached failure would spawn one doomed `git rev-parse` per
 * second for as long as the workspace stays broken.
 *
 * Mutations pass { fresh: true }: within the TTL a cached answer can still name
 * the parent repository after `git init` created a repository inside the project
 * (or after the project folder became a repository of its own some other way),
 * and a commit or a stash then lands in a repository the user never opened.
 */
const repoContextCache = new Map();
const repoContextStats = { resolves: 0 };

function invalidateRepoContext(workspacePath) {
  if (workspacePath === undefined) {
    repoContextCache.clear();
    return;
  }
  repoContextCache.delete(String(workspacePath));
}

async function resolveWorkspaceRepo(workspacePath, options = {}) {
  const key = String(workspacePath);
  const cached = repoContextCache.get(key);
  if (cached && options.fresh !== true) {
    const ttl = cached.root ? REPO_CONTEXT_TTL_MS : REPO_CONTEXT_MISS_TTL_MS;
    if (Date.now() - cached.at < ttl) {
      if (cached.error) throw fail("INTERNAL", cached.error);
      return cached;
    }
  }
  let context;
  try {
    repoContextStats.resolves += 1;
    context = await resolveRepoContext(workspacePath);
  } catch (error) {
    const message = `Failed to inspect git repository at ${workspacePath}: ${error.message}`;
    repoContextCache.set(key, { root: null, prefix: "", at: Date.now(), error: message });
    throw fail("INTERNAL", message);
  }
  const entry = {
    root: context ? context.root : null,
    prefix: context ? context.prefix : "",
    at: Date.now(),
  };
  repoContextCache.set(key, entry);
  return entry;
}

async function getRepoContext(options = {}) {
  const workspace = await pi.workspace.get();
  if (!workspace || !workspace.path) {
    throw fail(
      "NOT_FOUND",
      "No project is open. Open a project folder first, then retry.",
    );
  }
  const { root, prefix } = await resolveWorkspaceRepo(workspace.path, options);
  if (!root) {
    throw fail("NOT_FOUND", `Not a git repository: ${workspace.path}`);
  }
  return { workspace, root, prefix, isRepoRoot: prefix === "" };
}

/**
 * Turn a caller-supplied path into the repo-relative pathspec git should use.
 * The path is folded first and must stay inside the open project: from `sub/`,
 * both "root.txt" and "sub/../root.txt" name a file the user never opened, and
 * handing them to `git -- <path>` would widen a read or stage that file.
 */
function resolveProjectPath(prefix, rel) {
  const resolved = normalizeRelPath(rel);
  if (!resolved) {
    throw fail(
      "INVALID_ARGUMENT",
      `path must be a repository-relative path inside the open project; got "${rel}"`,
    );
  }
  if (!isInsidePrefix(resolved, prefix)) {
    throw fail(
      "INVALID_ARGUMENT",
      `path must stay inside the open project (${prefix}); got "${rel}"`,
    );
  }
  return resolved;
}

/** Pathspec limiting a git call to the open project; null = whole repository. */
function projectPathspec(prefix, rel) {
  if (rel) return [resolveProjectPath(prefix, rel)];
  return prefix ? [prefix] : null;
}

function mergeCounts(nameStatus, numstat) {
  const byPath = new Map();
  const byOrigPath = new Map();
  for (const file of numstat) {
    byPath.set(file.path, file);
    if (file.origPath) byOrigPath.set(file.origPath, file);
  }
  return nameStatus.map((file) => {
    const counts = byPath.get(file.path) || (file.origPath ? byOrigPath.get(file.origPath) : null);
    return {
      ...file,
      additions: counts ? counts.additions : null,
      deletions: counts ? counts.deletions : null,
      binary: counts ? counts.binary : false,
    };
  });
}

async function stashListFor(root) {
  return parseStashList(
    await runGit(root, ["stash", "list", "--format=%gd%x1f%H%x1f%gs%x1e"]),
  );
}

/**
 * Repo-relative paths that are staged in the index but sit outside the open
 * project. `git commit -m` commits the whole index, so one of these would ride
 * along with a project commit.
 */
async function stagedOutsideProject(root, prefix) {
  if (!prefix) return [];
  const status = parseStatusPorcelain(
    await runGit(root, ["status", "--porcelain=v1", "-z", "--untracked-files=no"]),
  );
  const outside = new Set();
  for (const entry of status.entries) {
    if (!entry.x || entry.x === " " || entry.x === "?") continue;
    for (const candidate of [entry.path, entry.origPath]) {
      if (candidate && !isInsidePrefix(candidate, prefix)) outside.add(candidate);
    }
  }
  return [...outside].sort();
}

/**
 * Files a stash would write back into the worktree that sit outside the open
 * project. `--include-untracked` is NUL-delimited so names git would otherwise
 * quote survive. git older than 2.32 lacks the flag; there the untracked half of
 * the stash lives in its third parent, so the fallback unions
 * `ls-tree -r --name-only <stash>^3` instead of silently dropping it. `run` is
 * injectable so a test can exercise the fallback on a modern git.
 */
async function stashPathsOutsideProject(root, ref, prefix, run = runGit) {
  if (!prefix) return [];
  let output;
  let fallback = false;
  try {
    output = await run(root, ["stash", "show", "--name-only", "-z", "--include-untracked", ref]);
  } catch {
    fallback = true;
    output = await run(root, ["stash", "show", "--name-only", "-z", ref]);
  }
  const paths = String(output || "").split("\0").filter(Boolean);
  if (fallback) {
    console.warn(
      `[pi.gitlens] git stash show --include-untracked is unsupported; unioning the untracked tree of ${ref}`,
    );
    // `<ref>^3` only exists when the stash was pushed with --include-untracked.
    const untracked = await run(root, ["ls-tree", "-r", "--name-only", "-z", `${ref}^3`]).catch(() => "");
    paths.push(...String(untracked || "").split("\0").filter(Boolean));
  }
  return [...new Set(paths.filter((item) => !isInsidePrefix(item, prefix)))].sort();
}

/**
 * The sha a positional stash row points at *right now*. `stash@{n}` is a
 * position, so this is re-read immediately before the mutation and compared
 * with the sha the guard inspected: a `git stash push` in another terminal
 * between the check and the action renumbers every row, and without this the
 * pop/drop would hit a stash that was never inspected.
 */
async function resolveStashRefSha(root, ref) {
  return String(await runGit(root, ["rev-parse", "--verify", `${ref}^{commit}`])).trim().toLowerCase();
}

/**
 * Resolve the stash the caller means to a live row. `stash@{n}` is only a
 * position in the list: a stash pushed from another terminal renumbers every
 * row, so a remembered index then names a different stash. The stash commit sha
 * is the stable identity; when a caller sends both and they disagree, the
 * request is refused instead of acting on whichever stash now sits at that
 * index.
 */
async function resolveStashTarget(root, args) {
  const stashes = await stashListFor(root);
  const index = clampInt(args?.index, 0, 10_000, -1);
  const sha = String(args?.sha ?? "").trim().toLowerCase();
  if (!sha) {
    const entry = stashes[index];
    if (!entry) throw fail("NOT_FOUND", `there is no stash@{${index}}; refresh the stash list`);
    return { stashes, entry, index };
  }
  if (!/^[0-9a-f]{4,40}$/.test(sha)) {
    throw fail("INVALID_ARGUMENT", `sha must be the stash commit id (hex); got "${args.sha}"`);
  }
  const found = stashes.findIndex((entry) => entry.sha && entry.sha.toLowerCase().startsWith(sha));
  if (found < 0) {
    throw fail(
      "NOT_FOUND",
      `stash ${sha} is no longer in the stash list (another window may have popped or dropped it); refresh and retry`,
    );
  }
  if (index >= 0 && index !== found) {
    throw fail(
      "INVALID_ARGUMENT",
      `the stash list changed: index ${index} is now ${stashes[index] ? stashes[index].ref : "empty"}, but stash ${sha} sits at stash@{${found}}; refresh and retry`,
    );
  }
  return { stashes, entry: stashes[found], index: found };
}

// ---------------------------------------------------------------------------
// panel git handlers
// ---------------------------------------------------------------------------

async function toolStatus(args) {
  const { root, workspace, prefix } = await getRepoContext();
  const gitArgs = ["status", "--porcelain=v1", "-z", "-b", "--untracked-files=all"];
  const rel = args?.path ? requireRepoPath(args.path) : null;
  const scope = projectPathspec(prefix, rel);
  if (scope) gitArgs.push("--", ...scope);
  const status = parseStatusPorcelain(await runGit(root, gitArgs));
  const { branch, detached } = normalizeStatusBranch(status.branch);
  return {
    ok: true,
    repo: root,
    project: prefix || null,
    workspace: workspace.path,
    branch,
    detached,
    upstream: status.upstream,
    ahead: status.ahead,
    behind: status.behind,
    gone: status.gone,
    staged: truncateEntries(status.staged).entries,
    unstaged: truncateEntries(status.unstaged).entries,
    untracked: truncateEntries(status.untracked).entries,
    conflicts: status.conflicts,
    truncated: status.staged.length + status.unstaged.length + status.untracked.length > MAX_TOOL_ENTRIES,
  };
}

/**
 * In an empty repository (`git init`, no commit) every revision walk fails with
 * "your current branch 'master' does not have any commits yet". That is an empty
 * history, not an error: the Overview must render on the first day of a project.
 */
function isEmptyRepositoryError(error) {
  return /does not have any commits yet/i.test(String(error?.message || ""));
}

async function toolLog(args) {
  const { root, prefix } = await getRepoContext();
  const count = clampInt(args?.count, 1, 100, 20);
  const gitArgs = ["log", "--no-color", "-z", "-n", String(count)];
  if (args?.query) gitArgs.push("--grep", String(args.query), "-i");
  if (args?.author) gitArgs.push("--author", String(args.author), "-i");
  gitArgs.push(`--format=${LOG_FORMAT}`);
  const rel = args?.path ? requireRepoPath(args.path) : null;
  const scope = projectPathspec(prefix, rel);
  if (scope) gitArgs.push("--", ...scope);
  let records;
  try {
    records = parseLogRecords(await runGit(root, gitArgs));
  } catch (error) {
    if (!isEmptyRepositoryError(error)) throw error;
    records = [];
  }
  return { ok: true, repo: root, project: prefix || null, count: records.length, requested: count, commits: records };
}

async function toolShow(args) {
  const { root, prefix } = await getRepoContext();
  const ref = args?.ref ? requireRef(args.ref, "ref") : "HEAD";
  const wantPatch = args?.patch === true;
  const wantStat = args?.stat !== false;
  const rel = args?.path ? requireRepoPath(args.path) : null;
  const scope = projectPathspec(prefix, rel);
  const pushScope = (gitArgs) => {
    if (scope) gitArgs.push("--", ...scope);
    return gitArgs;
  };

  const metaArgs = ["show", "--no-color", "--no-patch", "-z", `--format=${LOG_FORMAT}`, ref];
  const meta = parseLogRecords(await runGit(root, metaArgs))[0] || null;

  const nameStatus = parseNameStatus(
    await runGit(root, pushScope(["show", "--no-color", "--format=", "--name-status", ref])),
  );

  let files = nameStatus;
  if (wantStat) {
    const numstat = parseNumstat(
      await runGit(root, pushScope(["show", "--no-color", "--format=", "--numstat", "-z", ref])),
    );
    files = mergeCounts(nameStatus, numstat);
  }
  // A commit touching 50k files must not build 50k rows in the panel.
  const capped = truncateEntries(files);

  let patch = null;
  if (wantPatch) {
    patch = truncateText(
      await runGit(root, pushScope(["show", "--no-color", "--format=", "--unified=3", ref])),
    );
  }

  return {
    ok: true,
    repo: root,
    project: prefix || null,
    ref,
    commit: meta,
    files: capped.entries,
    filesTruncated: capped.truncated,
    patch,
  };
}

/** Cap on what the sheet reads for an untracked file. */
const MAX_UNTRACKED_BYTES = 1_000_000;

/**
 * Read the head of an untracked file so the Changes view can show it. `git diff
 * HEAD -- <path>` returns nothing for a file git never tracked, which is why the
 * sheet used to open on "—". The read is confined to the real path: the file is
 * resolved through realpath and must still sit inside the open project, so a
 * symlink in the worktree cannot read a file outside it.
 */
function readUntrackedFile(root, prefix, rel) {
  const realRoot = fs.realpathSync.native(root);
  const realFile = fs.realpathSync.native(nodePath.join(realRoot, rel));
  const resolved = nodePath.relative(realRoot, realFile).split(nodePath.sep).join("/");
  if (!resolved || !isSafeRelativePath(resolved) || !isInsidePrefix(resolved, prefix)) {
    throw fail(
      "INVALID_ARGUMENT",
      `path must stay inside the open project (${prefix || "repository root"}); got "${rel}"`,
      { paths: [resolved || rel] },
    );
  }
  const stat = fs.statSync(realFile);
  if (!stat.isFile()) throw fail("INVALID_ARGUMENT", `not a regular file: ${rel}`);
  const size = Math.min(stat.size, MAX_UNTRACKED_BYTES);
  const buffer = Buffer.alloc(size);
  const handle = fs.openSync(realFile, "r");
  try {
    fs.readSync(handle, buffer, 0, size, 0);
  } finally {
    fs.closeSync(handle);
  }
  return {
    content: truncateText(buffer.toString("utf8")),
    binary: buffer.subarray(0, Math.min(size, 8_000)).includes(0),
    truncated: stat.size > MAX_UNTRACKED_BYTES,
  };
}

async function toolDiff(args) {
  const { root, prefix } = await getRepoContext();
  const base = args?.base ? requireRef(args.base, "base") : "HEAD";
  const target = args?.target !== undefined && String(args.target) !== ""
    ? requireRef(args.target, "target")
    : null;
  const wantPatch = args?.patch === true;
  const wantStat = args?.stat !== false;
  const rel = args?.path ? requireRepoPath(args.path) : null;

  if (args?.untracked === true) {
    const path = resolveProjectPath(prefix, requireRepoPath(args.path));
    const file = readUntrackedFile(root, prefix, path);
    return {
      ok: true,
      repo: root,
      project: prefix || null,
      base,
      target: null,
      path,
      untracked: true,
      files: [{ status: "?", score: null, path, origPath: null, additions: null, deletions: null }],
      filesTruncated: false,
      patch: null,
      content: file.content,
      binary: file.binary,
      contentTruncated: file.truncated,
    };
  }

  const scope = projectPathspec(prefix, rel);
  const range = target ? [base, target] : [base];
  const pushScope = (gitArgs) => {
    if (scope) gitArgs.push("--", ...scope);
    return gitArgs;
  };

  const nameStatus = parseNameStatus(
    await runGit(root, pushScope(["diff", "--no-color", "--name-status", ...range])),
  );
  const all = wantStat
    ? mergeCounts(
      nameStatus,
      parseNumstat(await runGit(root, pushScope(["diff", "--no-color", "--numstat", "-z", ...range]))),
    )
    : nameStatus;
  const capped = truncateEntries(all);

  let patch = null;
  if (wantPatch) {
    patch = truncateText(
      await runGit(root, pushScope(["diff", "--no-color", "--unified=3", ...range])),
    );
  }

  return {
    ok: true,
    repo: root,
    project: prefix || null,
    base,
    target,
    files: capped.entries,
    filesTruncated: capped.truncated,
    patch,
  };
}

async function toolBlame(args) {
  const { root, prefix } = await getRepoContext();
  // `blame -- <path>` is a read of the repository, so it obeys the same boundary
  // as status/diff/show: the path must resolve inside the opened project.
  const rel = resolveProjectPath(prefix, requireRepoPath(args?.path));
  const startLine = clampInt(args?.startLine, 1, 1_000_000_000, 0);
  const endLine = clampInt(args?.endLine, 1, 1_000_000_000, 0);
  const limit = clampInt(args?.limit, 1, 5000, MAX_BLAME_LINES);

  const blameArgs = ["blame", "--line-porcelain"];
  if (startLine > 0) {
    blameArgs.push("-L", endLine > startLine ? `${startLine},${endLine}` : `${startLine},`);
  }
  blameArgs.push("--", rel);
  const records = parseBlameLinePorcelain(await runGit(root, blameArgs));
  const limited = records.slice(0, limit);
  // Report the range git actually returned: `-L 3,` runs to EOF and a
  // requested endLine past EOF (or below startLine) is not the real end.
  const firstLine = limited.length ? limited[0].finalLine : startLine > 0 ? startLine : 1;
  const lastLine = limited.length ? limited[limited.length - 1].finalLine : firstLine;
  return {
    ok: true,
    repo: root,
    project: prefix || null,
    path: rel,
    startLine: limited.length ? firstLine : startLine > 0 ? startLine : 1,
    endLine: lastLine,
    lines: limited,
    totalLines: records.length,
    truncated: records.length > limit,
  };
}

/**
 * `--force` recreates a branch and `-D` deletes it without the merged check, so
 * both throw commits away. The panel never sends either, which means only a
 * caller reaching past the UI can: those have to say confirm: true.
 */
function requireForceConfirm(force, args, what) {
  if (!force) return false;
  if (args?.confirm === true) return true;
  throw fail(
    "INVALID_ARGUMENT",
    `force is refused without an explicit confirm: ${what}. Resend with confirm: true if that is what you mean`,
    { reason: "force-needs-confirm" },
  );
}

/**
 * Paths a branch switch would touch outside the open project. git refuses only
 * when a local edit would be overwritten, so a switch from a subdirectory
 * project silently rewrites clean files elsewhere in the repository; the panel
 * warns with this list instead.
 */
async function switchOutsideProject(root, prefix, name) {
  if (!prefix) return [];
  const output = await runGit(root, ["diff", "--name-only", "-z", "--no-renames", "HEAD", name]).catch(() => "");
  const paths = String(output || "").split("\0").filter(Boolean);
  return [...new Set(paths.filter((item) => !isInsidePrefix(item, prefix)))].sort();
}

async function toolBranch(args) {
  const action = String(args?.action || "list");
  // A branch switch/create rewrites the checkout: revalidate the repository it
  // belongs to instead of trusting a cached root that may be a parent repo.
  const { root, prefix } = await getRepoContext({ fresh: action !== "list" });

  async function branchList() {
    const currentRaw = await runGit(root, ["symbolic-ref", "--short", "HEAD"]).catch(() => "");
    const list = parseBranchList(
      await runGit(root, [
        "for-each-ref",
        "refs/heads",
        "--format=%(refname:short)%00%(upstream:short)%00%(committerdate:iso8601)%00%(subject)",
      ]),
    );
    return { branches: list, current: currentRaw.trim() || null };
  }

  switch (action) {
    case "list": {
      const { branches, current } = await branchList();
      return { ok: true, repo: root, action, current, count: branches.length, branches };
    }
    case "create": {
      const name = requireBranchName(args?.name);
      const startPoint = args?.startPoint ? requireRef(args.startPoint, "startPoint") : null;
      const force = requireForceConfirm(args?.force === true, args, `recreate branch ${name}`);
      const gitArgs = ["branch"];
      if (force) gitArgs.push("--force");
      gitArgs.push(name);
      if (startPoint) gitArgs.push(startPoint);
      await runGit(root, gitArgs);
      const { branches } = await branchList();
      return { ok: true, repo: root, action, branch: name, message: `Created branch ${name}`, branches };
    }
    case "switch": {
      const name = requireBranchName(args?.name);
      // Reported before the switch happens: after it, the paths git rewrote
      // outside the open project are no longer visible in a diff.
      const outsideProject = await switchOutsideProject(root, prefix, name);
      await runGit(root, ["switch", name]);
      const { branches, current } = await branchList();
      return {
        ok: true,
        repo: root,
        action,
        branch: name,
        current,
        outsideProject,
        message: `Switched to branch ${name}`,
        branches,
      };
    }
    case "delete": {
      const name = requireBranchName(args?.name);
      const force = requireForceConfirm(args?.force === true, args, `delete unmerged branch ${name}`);
      const gitArgs = ["branch", force ? "-D" : "-d", name];
      await runGit(root, gitArgs);
      const { branches } = await branchList();
      return { ok: true, repo: root, action, branch: name, message: `Deleted branch ${name}`, branches };
    }
    default:
      throw fail("INVALID_ARGUMENT", `unknown git_branch action: ${action}`);
  }
}

async function toolCommit(args) {
  // A commit writes to the repository this folder belongs to *now*: a cached
  // parent-repo answer would commit in a repository the user never opened.
  const { root, prefix, isRepoRoot } = await getRepoContext({ fresh: true });
  const message = String(args?.message ?? "").trim();
  if (!message) throw fail("INVALID_ARGUMENT", "message is required for git_commit");
  if (message.length > 5000) throw fail("INVALID_ARGUMENT", "message is too long (max 5000 characters)");
  const amend = args?.amend === true;
  const stage = args?.stage;
  // `--amend` replaces the outer commit — message, tree and sha — so from a
  // project that is a repository subdirectory it would rewrite paths the user
  // never opened. Only offered where the project is the whole repository.
  if (amend && !isRepoRoot) {
    throw fail(
      "INVALID_ARGUMENT",
      `--amend would rewrite the whole commit, including paths outside the open project (${prefix}); open the repository root (${root}) to amend`,
      { reason: "amend-needs-repo-root" },
    );
  }
  // Never write outside the folder the user opened: when the project is a
  // repository subdirectory, staging is limited to that prefix.
  const scope = prefix ? ["--", prefix] : [];
  // `git commit -m` commits the whole index, so anything already staged outside
  // the open project would ride along with this commit. Checked before staging,
  // so a refusal leaves the index untouched.
  const alreadyStaged = await stagedOutsideProject(root, prefix);
  if (alreadyStaged.length) {
    throw fail(
      "INVALID_ARGUMENT",
      `the index already holds changes outside the open project (${prefix}): ${alreadyStaged.join(", ")}. Commit or unstage them yourself first — Git Lens only commits ${prefix}`,
      { paths: alreadyStaged, reason: "index-outside-project" },
    );
  }
  if (stage === "none") {
    // Commit exactly what the user staged: no `git add` runs at all, so an
    // unstaged modification stays unstaged and is not swept into the commit.
  } else if (stage === "all" || stage === undefined) {
    if (!isRepoRoot) {
      throw fail(
        "INVALID_ARGUMENT",
        `the open project is a subdirectory of the repository (${root}), so staging every change would touch files outside it; use stage: "project" for this folder, "tracked" for tracked files, "none" to commit only what is already staged, or an array of ${prefix}-relative paths`,
        { reason: "subdirectory-project" },
      );
    }
    await runGit(root, ["add", "-A"]);
  } else if (stage === "project") {
    await runGit(root, ["add", "-A", ...scope]);
  } else if (stage === "tracked") {
    await runGit(root, ["add", "-u", ...scope]);
  } else if (Array.isArray(stage)) {
    if (stage.length === 0) throw fail("INVALID_ARGUMENT", "stage array must not be empty");
    // Normalise before the boundary check: "sub/../root.txt" is inside the
    // project string-wise but names a file outside it.
    const paths = stage.map((item) => resolveProjectPath(prefix, requireRepoPath(item)));
    await runGit(root, ["add", "--", ...paths]);
  } else {
    throw fail(
      "INVALID_ARGUMENT",
      'stage must be "all", "project", "tracked", "none" or an array of paths',
      { reason: "unknown-stage" },
    );
  }

  const commitArgs = ["commit"];
  if (amend) commitArgs.push("--amend");
  commitArgs.push("-m", message);
  await runGit(root, commitArgs);

  const shortSha = String(await runGit(root, ["rev-parse", "--short", "HEAD"])).trim();
  const subject = String(await runGit(root, ["log", "-1", "--format=%s"])).trim();
  return {
    ok: true,
    repo: root,
    project: prefix || null,
    sha: shortSha,
    subject,
    amended: amend,
    message,
    status: await toolStatus({}),
  };
}

async function toolStash(args) {
  const action = String(args?.action || "list");
  // pop/drop write to the worktree, so revalidate the repository first.
  const { root, prefix } = await getRepoContext({ fresh: action !== "list" });

  switch (action) {
    case "list": {
      const stashes = await stashListFor(root);
      return { ok: true, repo: root, project: prefix || null, action, count: stashes.length, stashes };
    }
    case "push": {
      const before = (await stashListFor(root)).length;
      // `stash push -- <prefix>` keeps changes outside the opened project in
      // the working tree instead of sweeping the whole repository.
      const pushArgs = ["stash", "push"];
      if (args?.includeUntracked === true) pushArgs.push("--include-untracked");
      const message = String(args?.message ?? "").trim();
      if (message) pushArgs.push("-m", message);
      if (prefix) pushArgs.push("--", prefix);
      await runGit(root, pushArgs);
      const stashes = await stashListFor(root);
      const created = stashes.length > before;
      return {
        ok: true,
        repo: root,
        project: prefix || null,
        action,
        created,
        message: created ? message || "Changes stashed" : "No local changes to stash (working tree is clean)",
        stashes,
      };
    }
    case "pop":
    case "drop": {
      const target = await resolveStashTarget(root, args);
      const inspectedSha = String(target.entry.sha || "").toLowerCase();
      // A pop restores whatever the stash holds: refuse one that would write
      // paths outside the folder the user opened, and refuse to drop it too —
      // discarding those changes is just as much a change to state outside the
      // project.
      const escaping = await stashPathsOutsideProject(root, target.entry.ref, prefix);
      if (escaping.length) {
        // The instruction has to be one git actually accepts: `git stash pop
        // <sha>` is rejected ("is not a stash reference") while `stash@{n}` and
        // `git stash show -p <sha>` both work.
        throw fail(
          "INVALID_ARGUMENT",
          `${action} ${target.entry.ref} would ${action === "pop" ? "restore" : "destroy"} files outside the open project (${prefix}): ${escaping.join(", ")}. Inspect it with \`git stash show -p ${target.entry.sha}\`, then run \`git stash ${action} ${target.entry.ref}\` in a terminal to handle it there`,
          { paths: escaping, reason: "stash-outside-project", stashRef: target.entry.ref, sha: target.entry.sha },
        );
      }
      if (!inspectedSha) {
        throw fail(
          "INVALID_ARGUMENT",
          `${target.entry.ref} carries no stash commit id, so it cannot be re-identified before ${action}; refresh the stash list and retry`,
          { reason: "stash-unidentified", stashRef: target.entry.ref },
        );
      }
      // Guard-then-act, closed: everything above addressed `stash@{n}`, which is
      // only a position. A `git stash push` in another terminal between the
      // guard and this line renumbers the list, and the mutation would then hit
      // a stash that was never inspected. Re-resolve the position in the same
      // beat and require the sha the guard saw.
      await stashRaceHook?.({ root, ref: target.entry.ref, sha: inspectedSha });
      const liveSha = await resolveStashRefSha(root, target.entry.ref).catch(() => "");
      if (liveSha !== inspectedSha) {
        throw fail(
          "INVALID_ARGUMENT",
          `${target.entry.ref} now points at ${liveSha || "nothing"}, but ${inspectedSha.slice(0, 7)} was inspected; the stash list changed while ${action} was being prepared. Refresh the stash list and retry`,
          { reason: "stash-moved", ref: target.entry.ref, expectedSha: inspectedSha, actualSha: liveSha },
        );
      }
      await runGit(root, ["stash", action, target.entry.ref]);
      const stashes = await stashListFor(root);
      return {
        ok: true,
        repo: root,
        project: prefix || null,
        action,
        index: target.index,
        sha: target.entry.sha,
        stashRef: target.entry.ref,
        message: `${action} ${target.entry.ref}`,
        stashes,
      };
    }
    default:
      throw fail("INVALID_ARGUMENT", `unknown git_stash action: ${action}`);
  }
}

/**
 * Show a toast, and keep a refused toast from turning the command into a
 * silent no-op: the host discards the command's return value, so the failure
 * is logged here instead of being swallowed.
 */
async function showToastSafely(message) {
  try {
    if (typeof pi.ui?.showToast !== "function") return false;
    await pi.ui.showToast(message, "info");
    return true;
  } catch (error) {
    console.warn(`[pi.gitlens] ui.showToast failed: ${error?.message || error}`);
    return false;
  }
}

/** Reveal the contributed `git` work-panel view (permission ui.view). */
async function revealWorkPanelView(viewId = "git") {
  try {
    if (typeof pi.ui?.revealView !== "function") return false;
    await pi.ui.revealView({ viewId });
    return true;
  } catch (error) {
    // Older hosts, or a session-less invocation: the toast below still tells
    // the user where the panel is.
    console.warn(`[pi.gitlens] ui.revealView failed: ${error?.message || error}`);
    return false;
  }
}

async function openPanelView(view, extra = {}) {
  const target = VIEWS.includes(view) ? view : "overview";
  panelState = {
    view: target,
    path: extra.path && isSafeRelativePath(extra.path) ? String(extra.path) : null,
    ref: extra.ref && isSafeRef(extra.ref) ? String(extra.ref) : null,
    openedAt: Date.now(),
  };
  // Git Lens only docks in the work panel (no detached window). The live view
  // polls git.state and switches pages when openedAt changes; revealing the
  // view here is what puts it on screen on hosts that support it.
  const locale = await hostLocale();
  const zh = isZhLocale(locale);
  const page = viewLabel(target, locale);
  const revealed = await revealWorkPanelView("git");
  const toast = revealed
    ? (zh ? `Git Lens：已在工作面板中打开「${page}」。` : `Git Lens: ${page} is open in the work panel.`)
    : (zh
      ? `Git Lens 只在右侧工作面板中打开。按 Mod+J，然后选择 Git Lens（${page}）。`
      : `Git Lens lives in the work panel. Press Mod+J, then choose Git Lens (${page}).`);
  const toastShown = await showToastSafely(toast);
  return {
    ok: true,
    view: target,
    revealed,
    toastShown,
    note: revealed
      ? (zh ? `已在工作面板中打开 Git Lens 的「${page}」页面。` : `Git Lens opened its ${page} page in the work panel.`)
      : (zh
        ? `已请求 Git Lens 在工作面板中打开「${page}」页面。如果没有出现，请打开右侧工作面板（Mod+J）并选择 Git Lens。`
        : `Git Lens requested ${page} in the work panel. If it is not visible, open the right work panel (Mod+J) and choose Git Lens.`),
  };
}

// ---------------------------------------------------------------------------
// panel bridge (onPanelInvoke)
// ---------------------------------------------------------------------------

async function onPanelInvoke(channel, payload) {
  const args = payload || {};
  switch (channel) {
    case "git.state": {
      const workspace = await pi.workspace.get();
      const context = workspace?.path
        ? await resolveWorkspaceRepo(workspace.path).catch(() => ({ root: null, prefix: "" }))
        : { root: null, prefix: "" };
      return {
        ok: true,
        state: panelState,
        workspace: workspace?.path ? { path: workspace.path, name: workspace.name } : null,
        repoRoot: context.root || null,
        projectPrefix: context.prefix || null,
        isRepoRoot: context.root ? context.prefix === "" : null,
        appearance: await readAppearance(),
      };
    }
    case "app.getAppearance":
      return readAppearance();
    case "git.status":
      return toolStatus(args);
    case "git.log":
      return toolLog(args);
    case "git.show":
      return toolShow(args);
    case "git.diff":
      return toolDiff(args);
    case "git.blame":
      return toolBlame(args);
    case "git.branch":
      return toolBranch(args);
    case "git.commit":
      return toolCommit(args);
    case "git.stash":
      return toolStash(args);
    default:
      throw new Error(`unsupported panel channel: ${channel}`);
  }
}

// ---------------------------------------------------------------------------
// lifecycle
// ---------------------------------------------------------------------------

/**
 * Pick a command title. A localised title must fall back to English — never to
 * `undefined`, which is what the palette showed for a zh-CN UI when the call
 * sites passed no translation.
 */
function commandTitle(en, cn, zh) {
  const english = String(en ?? "").trim();
  const localized = String(cn ?? "").trim();
  const chosen = zh ? localized || english : english || localized;
  return chosen || "Git Lens";
}

async function registerCommands() {
  const zh = isZhLocale(await hostLocale());
  const title = (en, cn) => commandTitle(en, cn, zh);
  await pi.commands.register({
    id: "gitlens.open",
    title: title("Git Lens: Open", "Git Lens: 打开"),
    keywords: ["git", "lens", "gitlens"],
    run: () => openPanelView("overview"),
  });
  await pi.commands.register({
    id: "gitlens.openHistory",
    title: title("Git Lens: Open History", "Git Lens: 打开历史"),
    keywords: ["git", "history", "log"],
    run: () => openPanelView("history"),
  });
  await pi.commands.register({
    id: "gitlens.openChanges",
    title: title("Git Lens: Open Changes", "Git Lens: 打开变更"),
    keywords: ["git", "diff", "changes"],
    run: () => openPanelView("diff"),
  });
  await pi.commands.register({
    id: "gitlens.openBranches",
    title: title("Git Lens: Open Branches", "Git Lens: 打开分支"),
    keywords: ["git", "branch"],
    run: () => openPanelView("branches"),
  });
  await pi.commands.register({
    id: "gitlens.openBlame",
    title: title("Git Lens: Open Blame", "Git Lens: 打开追溯"),
    keywords: ["git", "blame"],
    run: () => openPanelView("blame"),
  });
}

async function onLoad() {
  await registerCommands();
}

async function onUnload() {
  // Drop the cached repository root so a re-enable re-resolves it.
  invalidateRepoContext();
  const commands = [
    "gitlens.open",
    "gitlens.openHistory",
    "gitlens.openChanges",
    "gitlens.openBranches",
    "gitlens.openBlame",
  ];
  await Promise.all(commands.map((id) => pi.commands.unregister(id).catch(() => {})));
}

module.exports = {
  onLoad,
  onUnload,
  onPanelInvoke,
  __test: {
    readAppearance,
    flattenAppearance,
    appearanceBase,
    commandTitle,
    mergeCounts,
    projectPathspec,
    resolveProjectPath,
    stagedOutsideProject,
    stashPathsOutsideProject,
    resolveStashTarget,
    resolveStashRefSha,
    normalizeStatusBranch,
    switchOutsideProject,
    readUntrackedFile,
    truncateEntries,
    requireRepoPath,
    invalidateRepoContext,
    repoContextStats,
    repoContextCache,
    REPO_CONTEXT_TTL_MS,
    REPO_CONTEXT_MISS_TTL_MS,
    MAX_REPO_PATH_CHARS,
    MAX_TOOL_ENTRIES,
    /** Arm the guard-vs-action seam; pass null to disarm. */
    setStashRaceHook(hook) {
      stashRaceHook = typeof hook === "function" ? hook : null;
    },
  },
};
