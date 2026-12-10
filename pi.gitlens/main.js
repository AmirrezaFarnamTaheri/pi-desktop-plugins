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

const {
  LOG_FORMAT,
  runGit,
  resolveRepoContext,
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

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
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
 * explicit invalidateRepoContext(), or when the rev-parse itself fails.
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

async function resolveWorkspaceRepo(workspacePath) {
  const key = String(workspacePath);
  const cached = repoContextCache.get(key);
  if (cached) {
    const ttl = cached.root ? REPO_CONTEXT_TTL_MS : REPO_CONTEXT_MISS_TTL_MS;
    if (Date.now() - cached.at < ttl) return cached;
  }
  let context;
  try {
    repoContextStats.resolves += 1;
    context = await resolveRepoContext(workspacePath);
  } catch (error) {
    repoContextCache.delete(key);
    throw fail("INTERNAL", `Failed to inspect git repository at ${workspacePath}: ${error.message}`);
  }
  const entry = {
    root: context ? context.root : null,
    prefix: context ? context.prefix : "",
    at: Date.now(),
  };
  repoContextCache.set(key, entry);
  return entry;
}

async function getRepoContext() {
  const workspace = await pi.workspace.get();
  if (!workspace || !workspace.path) {
    throw fail(
      "NOT_FOUND",
      "No project is open. Open a project folder first, then retry.",
    );
  }
  const { root, prefix } = await resolveWorkspaceRepo(workspace.path);
  if (!root) {
    throw fail("NOT_FOUND", `Not a git repository: ${workspace.path}`);
  }
  return { workspace, root, prefix, isRepoRoot: prefix === "" };
}

/** Pathspec limiting a git call to the open project; null = whole repository. */
function projectPathspec(prefix, rel) {
  if (rel) return [rel];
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
    await runGit(root, ["stash", "list", "--format=%gd%x1f%gs%x1e"]),
  );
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
  return {
    ok: true,
    repo: root,
    project: prefix || null,
    workspace: workspace.path,
    branch: status.branch,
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

async function toolLog(args) {
  const { root, prefix } = await getRepoContext();
  const count = clampInt(args?.count, 1, 100, 20);
  const gitArgs = ["log", "--no-color", "-n", String(count)];
  if (args?.query) gitArgs.push("--grep", String(args.query), "-i");
  if (args?.author) gitArgs.push("--author", String(args.author), "-i");
  gitArgs.push(`--format=${LOG_FORMAT}`);
  const rel = args?.path ? requireRepoPath(args.path) : null;
  const scope = projectPathspec(prefix, rel);
  if (scope) gitArgs.push("--", ...scope);
  const records = parseLogRecords(await runGit(root, gitArgs));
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

  const metaArgs = ["show", "--no-color", "--no-patch", `--format=${LOG_FORMAT}`, ref];
  const meta = parseLogRecords(await runGit(root, metaArgs))[0] || null;

  const nameStatus = parseNameStatus(
    await runGit(root, pushScope(["show", "--no-color", "--format=", "--name-status", ref])),
  );

  let files = nameStatus;
  if (wantStat) {
    const numstat = parseNumstat(
      await runGit(root, pushScope(["show", "--no-color", "--format=", "--numstat", ref])),
    );
    files = mergeCounts(nameStatus, numstat);
  }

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
    files,
    patch,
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
  const scope = projectPathspec(prefix, rel);
  const range = target ? [base, target] : [base];
  const pushScope = (gitArgs) => {
    if (scope) gitArgs.push("--", ...scope);
    return gitArgs;
  };

  const nameStatus = parseNameStatus(
    await runGit(root, pushScope(["diff", "--no-color", "--name-status", ...range])),
  );
  const files = wantStat
    ? mergeCounts(
      nameStatus,
      parseNumstat(await runGit(root, pushScope(["diff", "--no-color", "--numstat", ...range]))),
    )
    : nameStatus;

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
    files,
    patch,
  };
}

async function toolBlame(args) {
  const { root, prefix } = await getRepoContext();
  const rel = requireRepoPath(args?.path);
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

async function toolBranch(args) {
  const { root } = await getRepoContext();
  const action = String(args?.action || "list");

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
      const gitArgs = ["branch"];
      if (args?.force === true) gitArgs.push("--force");
      gitArgs.push(name);
      if (startPoint) gitArgs.push(startPoint);
      await runGit(root, gitArgs);
      const { branches } = await branchList();
      return { ok: true, repo: root, action, branch: name, message: `Created branch ${name}`, branches };
    }
    case "switch": {
      const name = requireBranchName(args?.name);
      await runGit(root, ["switch", name]);
      const { branches, current } = await branchList();
      return { ok: true, repo: root, action, branch: name, current, message: `Switched to branch ${name}`, branches };
    }
    case "delete": {
      const name = requireBranchName(args?.name);
      const gitArgs = ["branch", args?.force === true ? "-D" : "-d", name];
      await runGit(root, gitArgs);
      const { branches } = await branchList();
      return { ok: true, repo: root, action, branch: name, message: `Deleted branch ${name}`, branches };
    }
    default:
      throw fail("INVALID_ARGUMENT", `unknown git_branch action: ${action}`);
  }
}

async function toolCommit(args) {
  const { root, prefix, isRepoRoot } = await getRepoContext();
  const message = String(args?.message ?? "").trim();
  if (!message) throw fail("INVALID_ARGUMENT", "message is required for git_commit");
  if (message.length > 5000) throw fail("INVALID_ARGUMENT", "message is too long (max 5000 characters)");
  const amend = args?.amend === true;
  const stage = args?.stage;
  // Never write outside the folder the user opened: when the project is a
  // repository subdirectory, staging is limited to that prefix.
  const scope = prefix ? ["--", prefix] : [];

  if (stage === "all" || stage === undefined) {
    if (!isRepoRoot) {
      throw fail(
        "INVALID_ARGUMENT",
        `the open project is a subdirectory of the repository (${root}), so staging every change would touch files outside it; use stage: "project" for this folder, stage: "tracked" for tracked files, or an array of ${prefix}-relative paths`,
      );
    }
    await runGit(root, ["add", "-A"]);
  } else if (stage === "project") {
    await runGit(root, ["add", "-A", ...scope]);
  } else if (stage === "tracked") {
    await runGit(root, ["add", "-u", ...scope]);
  } else if (Array.isArray(stage)) {
    if (stage.length === 0) throw fail("INVALID_ARGUMENT", "stage array must not be empty");
    const paths = stage.map((item) => requireRepoPath(item));
    if (prefix) {
      const outside = paths.filter((item) => !item.startsWith(prefix));
      if (outside.length) {
        throw fail(
          "INVALID_ARGUMENT",
          `stage paths must stay inside the open project (${prefix}); got ${outside.join(", ")}`,
        );
      }
    }
    await runGit(root, ["add", "--", ...paths]);
  } else {
    throw fail("INVALID_ARGUMENT", 'stage must be "all", "project", "tracked" or an array of paths');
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
  const { root, prefix } = await getRepoContext();
  const action = String(args?.action || "list");
  const index = clampInt(args?.index, 0, 10_000, 0);
  const stashRef = `stash@{${index}}`;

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
      await runGit(root, ["stash", action, stashRef]);
      const stashes = await stashListFor(root);
      return {
        ok: true,
        repo: root,
        project: prefix || null,
        action,
        index,
        stashRef,
        message: `${action} ${stashRef}`,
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
    requireRepoPath,
    invalidateRepoContext,
    repoContextStats,
    repoContextCache,
    REPO_CONTEXT_TTL_MS,
    REPO_CONTEXT_MISS_TTL_MS,
    MAX_REPO_PATH_CHARS,
  },
};
