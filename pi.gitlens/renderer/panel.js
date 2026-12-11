"use strict";

/* Git Lens panel renderer — talks to the plugin process through the host
 * bridge. Custom channels (git.*) are forwarded by the host to the plugin's
 * onPanelInvoke. All user-controlled text is inserted with textContent. */

const STRINGS = {
  en: {
    navOverview: "All",
    navHistory: "Log",
    navChanges: "Diff",
    navBranches: "Branch",
    navBlame: "Blame",
    current: "current",
    refresh: "Refresh",
    back: "Back",
    staged: "Staged",
    unstaged: "Unstaged",
    untracked: "Untracked",
    conflicts: "Conflicts",
    recentCommits: "Recent commits",
    changedFiles: "Changed files",
    branch: "Branch",
    upstream: "upstream",
    ahead: "ahead",
    behind: "behind",
    gone: "gone",
    noRepo: "The current project is not a git repository.",
    noWorkspace: "No project is open. Open a project folder, then retry.",
    loading: "Loading…",
    search: "Search commits…",
    author: "Author",
    query: "Query",
    fileFilter: "Path (optional)",
    showPatch: "Show patch",
    hidePatch: "Hide patch",
    commitMessage: "Commit message",
    stageAll: "Stage all changes",
    commit: "Commit",
    amend: "Amend",
    stageAllHint: "Checked: stage every change first. Unchecked: commit only what is already staged.",
    committed: "Committed",
    nothingCommitted: "Nothing to commit — the working tree is clean.",
    branchName: "Branch name",
    startPoint: "Start point (optional)",
    create: "Create",
    switchBranch: "Switch",
    deleteBranch: "Delete",
    deleteBranchConfirm: "Delete branch",
    created: "Created",
    switched: "Switched to",
    switchTouchedOutside: "Files outside this project changed on that branch:",
    untrackedFile: "Untracked file — not in any commit yet",
    deleted: "Deleted",
    blamePath: "Repository-relative file path",
    blame: "Blame",
    line: "Line",
    date: "Date",
    summary: "Summary",
    lineSource: "Source",
    stash: "Stash",
    stashes: "Stashes",
    stashMessage: "Message (optional)",
    pushStash: "Stash changes",
    popStash: "Pop",
    dropStash: "Drop",
    includeUntracked: "Include untracked",
    stashed: "Stashed",
    popped: "Popped",
    dropped: "Dropped",
    noChanges: "No changed files.",
    noCommits: "No commits found.",
    noBranches: "No local branches.",
    noStashes: "No stashes.",
    stashListFailed: "Could not read the stash list.",
    retry: "Retry",
    noBlame: "Enter a file path to blame.",
    openPanelFailed: "Could not open the Git Lens panel.",
    truncated: "showing first {n}",
    details: "Details",
    pageTitle: "Git Lens",
    viewsAria: "Git Lens pages",
    operationFailed: "operation failed",
    pageOverview: "Overview",
    pageHistory: "History",
    pageChanges: "Changes",
    pageBranches: "Branches",
    pageBlame: "Blame",
  },
  "zh-CN": {
    navOverview: "概览",
    navHistory: "历史",
    navChanges: "变更",
    navBranches: "分支",
    navBlame: "追溯",
    current: "当前",
    refresh: "刷新",
    back: "返回",
    staged: "已暂存",
    unstaged: "未暂存",
    untracked: "未跟踪",
    conflicts: "冲突",
    recentCommits: "最近提交",
    changedFiles: "变更文件",
    branch: "分支",
    upstream: "上游",
    ahead: "领先",
    behind: "落后",
    gone: "已失效",
    noRepo: "当前项目不是 Git 仓库。",
    noWorkspace: "未打开项目。请先打开项目目录再试。",
    loading: "加载中…",
    search: "搜索提交…",
    author: "作者",
    query: "关键词",
    fileFilter: "路径（可选）",
    showPatch: "显示补丁",
    hidePatch: "隐藏补丁",
    commitMessage: "提交说明",
    stageAll: "暂存所有更改",
    commit: "提交",
    amend: "修补提交",
    stageAllHint: "勾选：先暂存所有更改。不勾选：只提交已暂存的内容。",
    committed: "已提交",
    nothingCommitted: "没有需要提交的内容 — 工作区干净。",
    branchName: "分支名称",
    startPoint: "起点（可选）",
    create: "创建",
    switchBranch: "切换",
    deleteBranch: "删除",
    deleteBranchConfirm: "删除分支",
    created: "已创建",
    switched: "已切换到",
    switchTouchedOutside: "该分支改动了本项目之外的文件：",
    untrackedFile: "未跟踪的文件 — 尚未进入任何提交",
    deleted: "已删除",
    blamePath: "仓库相对文件路径",
    blame: "追溯",
    line: "行号",
    date: "日期",
    summary: "摘要",
    lineSource: "源码",
    stash: "贮藏",
    stashes: "贮藏列表",
    stashMessage: "备注（可选）",
    pushStash: "贮藏更改",
    popStash: "应用并移除",
    dropStash: "丢弃",
    includeUntracked: "包含未跟踪文件",
    stashed: "已贮藏",
    popped: "已应用",
    dropped: "已丢弃",
    noChanges: "没有变更的文件。",
    noCommits: "未找到提交记录。",
    noBranches: "没有本地分支。",
    noStashes: "没有贮藏记录。",
    stashListFailed: "无法读取贮藏列表。",
    retry: "重试",
    noBlame: "请输入文件路径以查看行级追溯。",
    openPanelFailed: "无法打开 Git Lens 面板。",
    truncated: "仅显示前 {n} 项",
    details: "详情",
    pageTitle: "Git Lens",
    viewsAria: "Git Lens 页面",
    operationFailed: "操作失败",
    pageOverview: "概览",
    pageHistory: "历史",
    pageChanges: "变更",
    pageBranches: "分支",
    pageBlame: "追溯",
  },
};

const NAV_ITEMS = [
  { id: "overview", label: "navOverview" },
  { id: "history", label: "navHistory" },
  { id: "diff", label: "navChanges" },
  { id: "branches", label: "navBranches" },
  { id: "blame", label: "navBlame" },
];

let t = STRINGS.en;
let locale = "en";
let currentView = "overview";
let repoRoot = null;
let repoIsRoot = null;
let workspace = null;
let historyCache = null;
let diffCache = null;
let blameCache = null;

const $ = (id) => document.getElementById(id);
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
};

function resolveLocale(value) {
  return String(value || "").toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

function setLocale(next) {
  locale = resolveLocale(next);
  t = STRINGS[locale] || STRINGS.en;
  document.documentElement.lang = locale;
  document.title = t.pageTitle;
  const nav = $("nav");
  if (nav) nav.setAttribute("aria-label", t.viewsAria);
  const refreshBtn = $("refreshAll");
  if (refreshBtn) {
    refreshBtn.title = t.refresh;
    refreshBtn.setAttribute("aria-label", t.refresh);
  }
}

function bridge(channel, payload) {
  return window.pluginBridge.invoke(channel, payload || {}).then((result) => {
    if (result && typeof result === "object" && result.ok === false) {
      throw new Error(result.error || t.operationFailed);
    }
    return result;
  });
}

function toast(message, kind) {
  let wrap = document.querySelector(".toast-wrap");
  if (!wrap) {
    wrap = el("div", "toast-wrap");
    document.body.appendChild(wrap);
  }
  const node = el("div", `toast ${kind === "error" ? "error" : kind === "ok" ? "ok" : ""}`, message);
  wrap.appendChild(node);
  setTimeout(() => {
    node.remove();
    if (!wrap.children.length) wrap.remove();
  }, 2600);
}

function showBanner(message) {
  const banner = $("banner");
  if (!message) {
    banner.hidden = true;
    banner.textContent = "";
    return;
  }
  banner.textContent = message;
  banner.hidden = false;
}

function fmtDate(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/* ---- navigation -------------------------------------------------------- */

function buildNav() {
  const nav = $("nav");
  nav.textContent = "";
  for (const item of NAV_ITEMS) {
    const button = el("button", "tab", t[item.label]);
    button.type = "button";
    button.dataset.view = item.id;
    button.setAttribute("role", "tab");
    button.setAttribute("aria-selected", item.id === currentView ? "true" : "false");
    button.addEventListener("click", () => activateView(item.id));
    nav.appendChild(button);
  }
}

function activateView(view) {
  currentView = view;
  for (const item of NAV_ITEMS) {
    const button = navButton(item.id);
    if (button) {
      button.classList.toggle("active", item.id === view);
      button.setAttribute("aria-selected", item.id === view ? "true" : "false");
    }
    const section = $(`view-${item.id}`);
    if (section) section.hidden = item.id !== view;
  }
  renderCurrentView();
}

function navButton(view) {
  return document.querySelector(`.tab[data-view="${view}"]`);
}

/* ---- rendering helpers -------------------------------------------------- */

function emptyState(text) {
  const box = el("div", "empty");
  box.appendChild(el("p", "empty-body", text));
  return box;
}

function sectionTitle(label, count) {
  const title = el("div", "section-title", label);
  if (count !== undefined && count !== null) {
    title.appendChild(el("span", "count", String(count)));
  }
  return title;
}

function grouped(nodes) {
  const group = el("div", "group");
  for (const node of nodes) group.appendChild(node);
  return group;
}

function fileRow(file, onClick) {
  const row = el(onClick ? "button" : "div", "file-row");
  if (onClick) row.type = "button";
  const main = el("div", "cell-main");
  main.appendChild(el("span", "file-path", file.path));
  const trail = el("div", "cell-trail");
  const counts = el("span", "counts");
  if (typeof file.additions === "number" || typeof file.deletions === "number") {
    counts.append(
      el("span", "add", typeof file.additions === "number" ? `+${file.additions} ` : ""),
      el("span", "del", typeof file.deletions === "number" ? `-${file.deletions}` : ""),
    );
    trail.appendChild(counts);
  }
  trail.appendChild(el("span", `status-badge ${file.status || "M"}`, file.status || "M"));
  row.append(main, trail);
  if (onClick) row.addEventListener("click", onClick);
  return row;
}

function commitRow(commit, onClick) {
  const row = el("button", "commit-row");
  row.type = "button";
  const body = el("div", "commit-body");
  body.append(
    el("span", "subject", commit.subject || "—"),
    el("span", "meta", `${commit.shortSha} · ${commit.author} · ${fmtDate(commit.authorDate)}`),
  );
  row.appendChild(body);
  if (onClick) row.addEventListener("click", () => onClick(commit));
  return row;
}

/** Above this many lines the rest of the patch is one text node, not one div each. */
const MAX_PATCH_LINE_NODES = 4_000;

/**
 * Paint a diff. Coloured per-line divs are kept for readability, but only up to
 * MAX_PATCH_LINE_NODES: a 120k-character patch of one-character lines would
 * otherwise build tens of thousands of nodes and freeze the panel, so the tail
 * becomes a single text node with a truncation marker.
 */
function renderPatch(container, patch) {
  container.textContent = "";
  if (!patch) return;
  const box = el("div", "patch");
  const pre = el("pre");
  const lines = String(patch).replace(/\n$/, "").split("\n");
  const shown = lines.slice(0, MAX_PATCH_LINE_NODES);
  for (const line of shown) {
    const lineNode = el("div");
    let cls = "";
    if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ")) cls = "hunk";
    else if (line.startsWith("@@")) cls = "hunk";
    else if (line.startsWith("+")) cls = "add";
    else if (line.startsWith("-")) cls = "del";
    lineNode.className = cls;
    lineNode.textContent = line;
    pre.appendChild(lineNode);
  }
  if (lines.length > shown.length) {
    pre.appendChild(el(
      "div",
      "hunk",
      `… ${lines.length - shown.length} more lines not rendered`,
    ));
  }
  box.appendChild(pre);
  container.appendChild(box);
}

/** Show a plain text body (an untracked file) without building per-line nodes. */
function renderPlainText(container, text, note) {
  container.textContent = "";
  if (note) container.appendChild(el("div", "empty", note));
  const box = el("div", "patch");
  const pre = el("pre");
  pre.textContent = String(text ?? "");
  box.appendChild(pre);
  container.appendChild(box);
}

/* ---- sheet navigation (list → full-page detail, Back to return) ------ */

function closeSheet(view) {
  if (!view) return;
  view.classList.remove("is-sheet");
  view._sheetStack = [];
  const sheet = view.querySelector(":scope > .sheet");
  if (sheet) sheet.remove();
}

function pushSheet(view, frame) {
  if (!view._sheetStack) view._sheetStack = [];
  view._sheetStack.push(frame);
  view.classList.add("is-sheet");
  renderSheet(view);
}

function popSheet(view) {
  if (!view._sheetStack || !view._sheetStack.length) return;
  view._sheetStack.pop();
  if (!view._sheetStack.length) {
    closeSheet(view);
    return;
  }
  renderSheet(view);
}

function renderSheet(view) {
  const frame = view._sheetStack[view._sheetStack.length - 1];
  let sheet = view.querySelector(":scope > .sheet");
  if (!sheet) {
    sheet = el("div", "sheet");
    view.appendChild(sheet);
  }
  sheet.textContent = "";
  const bar = el("div", "sheet-bar");
  const back = el("button", "sheet-back", t.back);
  back.type = "button";
  back.addEventListener("click", () => popSheet(view));
  bar.append(back, el("div", "sheet-title", frame.title || ""));
  const body = el("div", "sheet-body");
  sheet.append(bar, body);
  Promise.resolve(frame.fill(body)).catch((error) => {
    body.textContent = "";
    body.appendChild(emptyState(error.message || String(error)));
  });
}

function openCommitSheet(view, commit) {
  pushSheet(view, {
    title: commit.shortSha || t.details,
    fill: (body) => fillCommitSheet(view, body, commit),
  });
}

async function fillCommitSheet(view, body, commit) {
  const meta = el("div", "detail-meta");
  meta.append(
    el("span", "", `${commit.author}${commit.authorEmail ? ` <${commit.authorEmail}>` : ""}`),
    el("span", "", fmtDate(commit.authorDate)),
  );
  if (commit.refs) meta.appendChild(el("span", "", commit.refs));
  body.appendChild(meta);
  body.appendChild(el("div", "sheet-subject", commit.subject || "—"));
  if (commit.body) body.appendChild(el("div", "detail-body", commit.body));

  const filesBox = el("div", "group");
  body.appendChild(filesBox);
  try {
    const detail = await bridge("git.show", { ref: commit.sha, stat: true, patch: false });
    if (!detail.files.length) {
      filesBox.appendChild(el("div", "empty", t.noChanges));
      return;
    }
    for (const file of detail.files) {
      filesBox.appendChild(fileRow(file, () => {
        pushSheet(view, {
          title: file.path,
          fill: async (patchBody) => {
            const withPatch = await bridge("git.show", {
              ref: commit.sha,
              path: file.path,
              patch: true,
              stat: false,
            });
            renderPatch(patchBody, withPatch.patch);
            if (!withPatch.patch) patchBody.appendChild(emptyState("—"));
          },
        });
      }));
    }
  } catch (error) {
    filesBox.appendChild(emptyState(error.message || String(error)));
  }
}

/**
 * Open a changed file. An untracked file has no diff against HEAD, which is why
 * the sheet used to come up empty: git.diff reads the bytes instead when the row
 * says the file is untracked.
 */
function openFileSheet(view, file) {
  pushSheet(view, {
    title: file.path,
    fill: async (body) => {
      try {
        const payload = { path: file.path, patch: true, stat: false };
        if (file.untracked) payload.untracked = true;
        const result = await bridge("git.diff", payload);
        if (result.untracked) {
          if (result.binary) {
            body.appendChild(emptyState(t.untrackedFile));
            return;
          }
          renderPlainText(body, result.content, t.untrackedFile);
          return;
        }
        renderPatch(body, result.patch);
        if (!result.patch) body.appendChild(emptyState("—"));
      } catch (error) {
        body.appendChild(emptyState(error.message || String(error)));
      }
    },
  });
}

/* ---- view: overview ----------------------------------------------------- */

/**
 * The Overview is the first screen on a brand-new project, so each section owns
 * its failure: a read that fails blanks only its own section (the counts row or
 * the commit list) instead of replacing the whole page with an error.
 */
async function renderOverview() {
  const view = $("view-overview");
  closeSheet(view);
  view.textContent = "";
  const listPane = el("div", "list-pane");

  const bar = el("div", "counts-bar");
  listPane.appendChild(bar);
  try {
    const status = await bridge("git.status");
    const stats = [
      { label: t.staged, value: status.staged.length, cls: "staged" },
      { label: t.unstaged, value: status.unstaged.length, cls: "unstaged" },
      { label: t.untracked, value: status.untracked.length, cls: "untracked" },
      { label: t.conflicts, value: status.conflicts.length, cls: "conflicts" },
    ];
    for (const item of stats) {
      const chip = el("button", "count-chip");
      chip.type = "button";
      const nClass = `n ${item.cls}${item.value === 0 ? " is-zero" : ""}`;
      chip.append(el("span", nClass, String(item.value)), el("span", "k", item.label));
      chip.addEventListener("click", () => activateView("diff"));
      bar.appendChild(chip);
    }
  } catch (error) {
    bar.appendChild(emptyState(error?.message || String(error)));
  }

  const commitSection = el("div");
  listPane.appendChild(commitSection);
  view.appendChild(listPane);

  let commits;
  try {
    commits = (await bridge("git.log", { count: 10 })).commits;
  } catch (error) {
    // The counts above survive: only the log is unavailable.
    commitSection.appendChild(sectionTitle(t.recentCommits));
    commitSection.appendChild(emptyState(error?.message || String(error)));
    return;
  }
  commitSection.appendChild(sectionTitle(t.recentCommits, commits.length));
  if (!commits.length) {
    commitSection.appendChild(emptyState(t.noCommits));
  } else {
    commitSection.appendChild(grouped(commits.map((commit) => (
      commitRow(commit, () => openCommitSheet(view, commit))
    ))));
  }
}

/* ---- view: history ------------------------------------------------------ */

async function renderHistory() {
  const view = $("view-history");
  closeSheet(view);
  view.textContent = "";

  const listPane = el("div", "list-pane");
  const toolbar = el("div", "toolbar");
  const search = el("input", "input");
  search.placeholder = t.search;
  search.type = "search";
  search.value = historyCache?.query || "";
  const pathInput = el("input", "input");
  pathInput.placeholder = t.fileFilter;
  pathInput.value = historyCache?.path || "";
  toolbar.append(search, pathInput);
  const listBox = el("div");
  listPane.append(toolbar, listBox);
  view.appendChild(listPane);

  const run = async () => {
    closeSheet(view);
    listBox.textContent = "";
    listBox.appendChild(el("div", "loading", t.loading));
    try {
      const payload = { count: 100 };
      if (search.value.trim()) payload.query = search.value.trim();
      if (pathInput.value.trim()) payload.path = pathInput.value.trim();
      const log = await bridge("git.log", payload);
      const focusSha = historyCache?.focusSha || null;
      historyCache = { query: search.value, path: pathInput.value };
      listBox.textContent = "";
      if (!log.commits.length) {
        listBox.appendChild(emptyState(t.noCommits));
        return;
      }
      listBox.appendChild(grouped(log.commits.map((commit) => (
        commitRow(commit, (c) => openCommitSheet(view, c))
      ))));
      if (focusSha) {
        const focus = log.commits.find((c) => c.sha.startsWith(focusSha));
        if (focus) openCommitSheet(view, focus);
      }
    } catch (error) {
      listBox.textContent = "";
      listBox.appendChild(emptyState(error.message || String(error)));
    }
  };

  search.addEventListener("keydown", (e) => { if (e.key === "Enter") run(); });
  pathInput.addEventListener("keydown", (e) => { if (e.key === "Enter") run(); });
  run();
}


/* ---- view: changes (diff) ------------------------------------------------ */

async function renderChanges() {
  const view = $("view-diff");
  closeSheet(view);
  view.textContent = "";

  const listPane = el("div", "list-pane");
  const toolbar = el("div", "toolbar");
  const pathInput = el("input", "input");
  pathInput.placeholder = t.fileFilter;
  pathInput.value = diffCache?.path || "";
  toolbar.append(pathInput);
  const groups = el("div");
  listPane.append(toolbar, groups);
  view.appendChild(listPane);
  renderCommitBox(listPane);

  const run = async () => {
    closeSheet(view);
    groups.textContent = "";
    groups.appendChild(el("div", "loading", t.loading));
    try {
      const payload = pathInput.value.trim() ? { path: pathInput.value.trim() } : {};
      const status = await bridge("git.status", payload);
      diffCache = { path: pathInput.value };
      groups.textContent = "";

      const buckets = [
        { title: t.staged, entries: status.staged },
        { title: t.unstaged, entries: status.unstaged },
        { title: t.untracked, entries: status.untracked },
        { title: t.conflicts, entries: status.conflicts },
      ];
      let any = false;
      for (const bucket of buckets) {
        if (!bucket.entries.length) continue;
        any = true;
        groups.appendChild(sectionTitle(bucket.title, bucket.entries.length));
        const rows = bucket.entries.map((entry) => {
          const untracked = entry.x === "?" && entry.y === "?";
          const file = {
            path: entry.path,
            origPath: entry.origPath,
            untracked,
            status: untracked ? "U" : entry.y !== " " ? entry.y : entry.x,
          };
          return fileRow(file, () => openFileSheet(view, file));
        });
        groups.appendChild(grouped(rows));
      }
      if (!any) groups.appendChild(emptyState(t.noChanges));
    } catch (error) {
      groups.textContent = "";
      groups.appendChild(emptyState(error.message || String(error)));
    }
  };

  pathInput.addEventListener("keydown", (e) => { if (e.key === "Enter") run(); });
  run();
  renderStashBox(listPane, run);
}

function renderCommitBox(listPane) {
  const existing = listPane.querySelector(".commit-box");
  if (existing) existing.remove();

  const box = el("div", "commit-box");
  const textarea = el("textarea", "input");
  textarea.rows = 2;
  textarea.placeholder = t.commitMessage;

  const row = el("div", "toolbar");
  const stageLabel = el("label", "", "");
  // The checkbox means what it says: checked stages every change first, unchecked
  // commits only what is already in the index (stage: "none" -> plain
  // `git commit -m`). It used to send "tracked", which still staged and
  // committed every tracked modification.
  stageLabel.title = t.stageAllHint;
  const stageCheck = el("input");
  stageCheck.type = "checkbox";
  stageCheck.checked = true;
  stageLabel.append(stageCheck, el("span", "", ` ${t.stageAll}`));
  const amendLabel = el("label", "", "");
  const amendCheck = el("input");
  amendCheck.type = "checkbox";
  // `--amend` rewrites the whole outer commit, so the plugin only offers it
  // where the open project is the repository root.
  if (repoIsRoot === false) amendCheck.disabled = true;
  amendLabel.append(amendCheck, el("span", "", ` ${t.amend}`));
  const commitBtn = el("button", "button primary", t.commit);
  row.append(stageLabel, amendLabel, el("div", "spacer"), commitBtn);
  box.append(textarea, row);
  listPane.appendChild(box);

  commitBtn.addEventListener("click", async () => {
    const message = textarea.value.trim();
    if (!message) {
      toast(t.commitMessage, "error");
      return;
    }
    commitBtn.disabled = true;
    try {
      const result = await bridge("git.commit", {
        message,
        // Unchecked means "commit the index as it is", never `git add -u`.
        stage: stageCheck.checked ? stageMode() : "none",
        amend: amendCheck.checked,
      });
      toast(`${t.committed} ${result.sha} · ${result.subject}`, "ok");
      textarea.value = "";
      amendCheck.checked = false;
      renderChanges();
    } catch (error) {
      const msg = error.message || String(error);
      toast(msg.includes("nothing to commit") ? t.nothingCommitted : msg, "error");
    } finally {
      commitBtn.disabled = false;
    }
  });
}

/**
 * "all" stages the whole repository; when the opened project is a repository
 * subdirectory the plugin only stages inside it ("project"), so a commit can
 * never sweep files the user did not open.
 */
function stageMode() {
  // git.state reports isRepoRoot; fall back to comparing the two paths.
  if (repoIsRoot === false) return "project";
  if (repoIsRoot === true) return "all";
  if (!repoRoot || !workspace?.path) return "all";
  const strip = (value) => String(value).replace(/[\\/]+$/, "");
  return strip(repoRoot) === strip(workspace.path) ? "all" : "project";
}

/* ---- view: changes — stashes --------------------------------------------- */

function renderStashBox(listPane, refreshChanges) {
  const existing = listPane.querySelector(".stash-box");
  if (existing) existing.remove();

  const box = el("div", "stash-box");
  const toolbar = el("div", "toolbar");
  const messageInput = el("input", "input");
  messageInput.placeholder = t.stashMessage;
  const untrackedLabel = el("label", "", "");
  const untrackedCheck = el("input");
  untrackedCheck.type = "checkbox";
  untrackedLabel.append(untrackedCheck, el("span", "", ` ${t.includeUntracked}`));
  const stashBtn = el("button", "button primary", t.pushStash);
  toolbar.append(messageInput, untrackedLabel, stashBtn);
  const listBox = el("div");
  // Persistent inline error area: a toast disappears after 2.6 s, and a failed
  // mutation (a conflicted pop leaves one file conflicted and another staged
  // while the stash survives) still changes the worktree, so the failure has to
  // stay on screen next to a retry.
  const errorBox = el("div", "stash-error");
  errorBox.hidden = true;
  box.append(toolbar, errorBox, listBox);

  // Keep the composer at the very bottom of the pane.
  const commitBox = listPane.querySelector(".commit-box");
  if (commitBox) listPane.insertBefore(box, commitBox);
  else listPane.appendChild(box);

  const setError = (message) => {
    errorBox.hidden = false;
    errorBox.textContent = "";
    errorBox.appendChild(el("p", "stash-error-body", message));
    const retryBtn = el("button", "button", t.retry);
    retryBtn.type = "button";
    retryBtn.addEventListener("click", () => loadList());
    errorBox.appendChild(retryBtn);
  };
  const clearError = () => {
    errorBox.hidden = true;
    errorBox.textContent = "";
  };

  /**
   * `failure` is set when the read failed: "No stashes." is only true when the
   * listing succeeded with no entries.
   */
  const renderList = (stashes, failure) => {
    listBox.textContent = "";
    if (failure) {
      setError(`${t.stashListFailed} ${failure.message || String(failure)}`.trim());
      return;
    }
    clearError();
    if (!stashes || !stashes.length) {
      listBox.appendChild(emptyState(t.noStashes));
      return;
    }
    const rows = stashes.map((stash, index) => {
      const row = el("div", "stash-row");
      row.append(
        el("span", "ref", stash.ref),
        el("span", "msg", stash.message || ""),
      );
      const actions = el("div", "actions");
      const popBtn = el("button", "button", t.popStash);
      popBtn.type = "button";
      // The row index is only its position in this list; the stash sha is what
      // still identifies the stash after another terminal pushes or pops one.
      popBtn.addEventListener("click", () => runStash("pop", { index, sha: stash.sha }, t.popped));
      const dropBtn = el("button", "button danger", t.dropStash);
      dropBtn.type = "button";
      dropBtn.addEventListener("click", () => runStash("drop", { index, sha: stash.sha }, t.dropped));
      actions.append(popBtn, dropBtn);
      row.appendChild(actions);
      return row;
    });
    listBox.appendChild(grouped(rows));
  };

  const loadList = () => {
    bridge("git.stash", { action: "list" })
      .then((result) => renderList(result ? result.stashes : []))
      .catch((error) => renderList(null, error || new Error(t.stashListFailed)));
  };

  const runStash = async (action, stash, okLabel) => {
    const payload = { action };
    if (stash && stash.sha) payload.sha = stash.sha;
    else if (stash && typeof stash.index === "number") payload.index = stash.index;
    try {
      const result = await bridge("git.stash", payload);
      toast(`${okLabel} ${result.stashRef || ""}`.trim(), "ok");
      renderList(result.stashes);
      if (typeof refreshChanges === "function") refreshChanges();
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      // A failed pop/drop can still have changed the worktree; show the new
      // state and keep the reason visible until the user retries.
      toast(message, "error");
      setError(message);
      if (typeof refreshChanges === "function") refreshChanges();
    }
  };

  stashBtn.addEventListener("click", async () => {
    const payload = { action: "push" };
    const message = messageInput.value.trim();
    if (message) payload.message = message;
    if (untrackedCheck.checked) payload.includeUntracked = true;
    stashBtn.disabled = true;
    try {
      const result = await bridge("git.stash", payload);
      toast(result.created ? t.stashed : result.message, result.created ? "ok" : "");
      messageInput.value = "";
      untrackedCheck.checked = false;
      renderList(result.stashes);
      if (typeof refreshChanges === "function") refreshChanges();
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      toast(message, "error");
      setError(message);
      if (typeof refreshChanges === "function") refreshChanges();
    } finally {
      stashBtn.disabled = false;
    }
  });

  loadList();
}

/* ---- view: branches ------------------------------------------------------ */

async function renderBranches() {
  const view = $("view-branches");
  closeSheet(view);
  view.textContent = "";

  const listPane = el("div", "list-pane");
  const formRow = el("div", "toolbar");
  const nameInput = el("input", "input");
  nameInput.placeholder = t.branchName;
  nameInput.style.flex = "1";
  const startInput = el("input", "input");
  startInput.placeholder = t.startPoint;
  startInput.style.flex = "1";
  const createBtn = el("button", "button primary", t.create);
  formRow.append(nameInput, startInput, createBtn);
  const listBox = el("div");
  listPane.append(formRow, listBox);
  view.appendChild(listPane);

  const run = async () => {
    listBox.textContent = "";
    listBox.appendChild(el("div", "loading", t.loading));
    try {
      const result = await bridge("git.branch", { action: "list" });
      listBox.textContent = "";
      if (!result.branches.length) {
        listBox.appendChild(emptyState(t.noBranches));
        return;
      }
      const rows = [];
      for (const branch of result.branches) {
        const row = el("div", "branch-row");
        row.append(el("span", "name", branch.name));
        if (branch.name === result.current) row.appendChild(el("span", "current-badge", t.current));
        const last = branch.committerDate
          ? `${fmtDate(branch.committerDate)}${branch.subject ? " · " + branch.subject : ""}`
          : "";
        row.appendChild(el("span", "last", last));
        const actions = el("div", "actions");
        if (branch.name !== result.current) {
          const switchBtn = el("button", "button", t.switchBranch);
          switchBtn.addEventListener("click", async () => {
            try {
              const result = await bridge("git.branch", { action: "switch", name: branch.name });
              toast(`${t.switched} ${branch.name}`, "ok");
              // A switch rewrites the worktree wherever the branches differ; if
              // that includes paths outside the opened project, say so.
              const outside = (result && result.outsideProject) || [];
              if (outside.length) {
                toast(`${t.switchTouchedOutside} ${outside.slice(0, 5).join(", ")}`, "error");
              }
              run();
            } catch (error) {
              toast(error.message || String(error), "error");
            }
          });
          actions.appendChild(switchBtn);
          const deleteBtn = el("button", "button danger", t.deleteBranch);
          let arming = false;
          deleteBtn.addEventListener("click", async () => {
            // Two-step confirmation: the sandboxed panel window does not get a
            // reliable window.confirm, so the first click arms the button.
            if (!arming) {
              arming = true;
              deleteBtn.textContent = `${t.deleteBranchConfirm}: ${branch.name}?`;
              setTimeout(() => {
                arming = false;
                deleteBtn.textContent = t.deleteBranch;
              }, 3000);
              return;
            }
            arming = false;
            deleteBtn.disabled = true;
            try {
              await bridge("git.branch", { action: "delete", name: branch.name });
              toast(`${t.deleted} ${branch.name}`, "ok");
              run();
            } catch (error) {
              toast(error.message || String(error), "error");
              deleteBtn.disabled = false;
              deleteBtn.textContent = t.deleteBranch;
            }
          });
          actions.appendChild(deleteBtn);
        }
        row.appendChild(actions);
        rows.push(row);
      }
      listBox.appendChild(grouped(rows));
    } catch (error) {
      listBox.textContent = "";
      listBox.appendChild(emptyState(error.message || String(error)));
    }
  };

  createBtn.addEventListener("click", async () => {
    const name = nameInput.value.trim();
    if (!name) {
      toast(t.branchName, "error");
      return;
    }
    createBtn.disabled = true;
    try {
      const payload = { action: "create", name };
      if (startInput.value.trim()) payload.startPoint = startInput.value.trim();
      await bridge("git.branch", payload);
      toast(`${t.created} ${name}`, "ok");
      nameInput.value = "";
      startInput.value = "";
      run();
    } catch (error) {
      toast(error.message || String(error), "error");
    } finally {
      createBtn.disabled = false;
    }
  });

  run();
}

/* ---- view: blame --------------------------------------------------------- */

async function renderBlame() {
  const view = $("view-blame");
  closeSheet(view);
  view.textContent = "";

  const listPane = el("div", "list-pane");
  const toolbar = el("div", "toolbar");
  const pathInput = el("input", "input");
  pathInput.placeholder = t.blamePath;
  pathInput.value = blameCache?.path || "";
  pathInput.style.flex = "1";
  const go = el("button", "button primary", t.blame);
  toolbar.append(pathInput, go);
  const out = el("div");
  listPane.append(toolbar, out);
  view.appendChild(listPane);

  const run = async () => {
    const pathValue = pathInput.value.trim();
    if (!pathValue) {
      out.textContent = "";
      out.appendChild(emptyState(t.noBlame));
      return;
    }
    out.textContent = "";
    out.appendChild(el("div", "loading", t.loading));
    try {
      const result = await bridge("git.blame", { path: pathValue, limit: 5000 });
      blameCache = { path: pathValue };
      out.textContent = "";
      const table = el("table", "blame-table");
      const headRow = el("tr");
      for (const label of [t.line, t.commit, t.author, t.date, t.summary, t.lineSource]) {
        headRow.appendChild(el("th", "", label));
      }
      table.appendChild(headRow);
      for (const line of result.lines) {
        const tr = el("tr");
        tr.append(
          el("td", "num", String(line.finalLine)),
          el("td", "sha", line.sha.slice(0, 7)),
          el("td", "author", line.author),
          el("td", "subject", fmtDate(line.authorTime ? new Date(line.authorTime * 1000).toISOString() : "")),
          el("td", "subject", line.summary),
          el("td", "line", line.content),
        );
        table.appendChild(tr);
      }
      out.appendChild(table);
      if (result.truncated) {
        out.appendChild(el("div", "empty", t.truncated.replace("{n}", String(result.lines.length))));
      }
    } catch (error) {
      out.textContent = "";
      out.appendChild(emptyState(error.message || String(error)));
    }
  };

  go.addEventListener("click", run);
  pathInput.addEventListener("keydown", (e) => { if (e.key === "Enter") run(); });
  run();
}

/* ---- shared --------------------------------------------------------------- */

function refreshButton() {
  const button = el("button", "icon-button");
  button.title = t.refresh;
  button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/></svg>';
  button.addEventListener("click", () => renderCurrentView());
  return button;
}

function renderCurrentView() {
  const showBannerMessage = () => {
    if (!repoRoot) showBanner(workspace ? t.noRepo : t.noWorkspace);
    else showBanner(null);
  };
  showBannerMessage();
  const view = $("view-" + currentView);
  closeSheet(view);
  view.textContent = "";
  if (!repoRoot) {
    view.appendChild(emptyState(workspace ? t.noRepo : t.noWorkspace));
    return;
  }
  const renderers = {
    overview: renderOverview,
    history: renderHistory,
    diff: renderChanges,
    branches: renderBranches,
    blame: renderBlame,
  };
  (renderers[currentView] || renderOverview)().catch((error) => {
    view.textContent = "";
    view.appendChild(emptyState(error.message || String(error)));
  });
}

let lastOpenedAt = null;

function applyRequestedState(state) {
  if (!state || !state.view) return false;
  const stamp = state.openedAt || 0;
  if (stamp === lastOpenedAt) return false;
  lastOpenedAt = stamp;
  initialPanelState = state;
  if (state.path) {
    if (state.view === "blame") blameCache = { path: state.path };
    if (state.view === "diff") diffCache = { path: state.path };
    if (state.view === "history") {
      historyCache = historyCache || {};
      historyCache.path = state.path;
    }
  }
  if (state.view === "history" && state.ref) {
    historyCache = historyCache || {};
    historyCache.focusSha = state.ref;
  }
  activateView(state.view);
  return true;
}

function applyHostAppearance(appearance) {
  if (!appearance || typeof appearance !== "object") return;
  if (
    appearance.base !== "light" &&
    appearance.base !== "dark" &&
    appearance.theme !== "light" &&
    appearance.theme !== "dark"
  ) {
    return;
  }
  const adapter = window.__appearance;
  if (adapter && typeof adapter.apply === "function") adapter.apply(appearance);
}

async function syncHostState() {
  const state = await bridge("git.state");
  const repoChanged = repoRoot !== state.repoRoot;
  const workspaceChanged = workspace?.path !== state.workspace?.path || workspace?.name !== state.workspace?.name;
  repoRoot = state.repoRoot;
  repoIsRoot = state.isRepoRoot;
  workspace = state.workspace;
  applyHostAppearance(state.appearance);
  const switched = applyRequestedState(state.state);
  if (repoChanged && !switched) renderCurrentView();
  if (repoChanged || workspaceChanged || switched) updateStatus();
}

async function init() {
  setLocale(document.documentElement.lang || document.documentElement.dataset.lang);
  buildNav();
  const refresh = $("refreshAll");
  if (refresh) {
    refresh.title = t.refresh;
    refresh.setAttribute("aria-label", t.refresh);
    refresh.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/></svg>';
    refresh.addEventListener("click", () => {
      updateStatus();
      renderCurrentView();
    });
  }
  const appearance = window.__appearance;
  if (appearance && typeof appearance.init === "function") appearance.init(window.pluginBridge);
  if (appearance && typeof appearance.current === "function") {
    const current = appearance.current();
    if (current && current.locale) setLocale(current.locale);
  }
  if (appearance && typeof appearance.onLocaleChange === "function") {
    appearance.onLocaleChange((next) => {
      setLocale(next);
      buildNav();
      updateStatus();
      renderCurrentView();
    });
  }

  try {
    const state = await bridge("git.state");
    repoRoot = state.repoRoot;
    repoIsRoot = state.isRepoRoot;
    workspace = state.workspace;
    applyHostAppearance(state.appearance);
    if (!applyRequestedState(state.state)) activateView("overview");
    updateStatus();
  } catch (error) {
    showBanner(error.message || String(error));
    activateView("overview");
  } finally {
    document.documentElement.dataset.booting = "false";
  }

  window.setInterval(() => {
    if (document.hidden) return;
    syncHostState().catch(() => {});
  }, 1000);
}

function updateStatus() {
  const repo = $("repoChip");
  const branch = $("branchChip");
  if (!repo || !branch) return;
  if (!repoRoot) {
    branch.textContent = workspace ? workspace.name : "—";
    repo.textContent = workspace ? t.noRepo : t.noWorkspace;
    repo.title = "";
    return;
  }
  branch.textContent = "…";
  repo.textContent = workspace ? workspace.name : "";
  repo.title = repoRoot || "";
  bridge("git.status").then((status) => {
    branch.textContent = status.branch || "HEAD";
    const bits = [];
    if (workspace?.name) bits.push(workspace.name);
    if (status.upstream) bits.push(status.upstream);
    if (status.ahead) bits.push(`↑${status.ahead}`);
    if (status.behind) bits.push(`↓${status.behind}`);
    repo.textContent = bits.join(" · ") || repoRoot;
    repo.title = status.upstream ? `${status.branch} ↔ ${status.upstream}` : repoRoot;
  }).catch(() => {
    branch.textContent = "—";
  });
}

init().catch((error) => {
  showBanner(error.message || String(error));
});
