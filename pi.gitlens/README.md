# Git Lens

A [GitLens](https://www.gitkraken.com/gitlens)-inspired local Git management
plugin for PI-Desktop. It turns the current workspace's repository into a
visual dashboard in the right work panel. Human UI only — it does not register
agent tools.

## Features

- **Work panel view** (`pi.gitlens`): docks in the app's right work panel
  (no separate window). Open the work panel (`Mod+J`) and choose **Git Lens**.
  The dashboard follows the app language (en / zh-CN) and color mode live,
  including light/dark switches while the view stays open (command palette
  titles and toasts too):
  - **Overview** — compact staged / unstaged / untracked / conflict counts
    plus recent commits (click a commit to open it).
  - **History** — searchable commit log; click a commit to open a full-page
    sheet (files and patch) with Back.
  - **Changes** — working-tree changes grouped by stage state (limited to the
    project you opened); click a file to open its diff in a full-page sheet;
    compact commit box and a stash list (stash / pop / drop).
  - **Branches** — list with current badge, create / switch / safe delete.
  - **Blame** — GitLens-style per-line attribution for any repo-relative file.
- **Commands** — `Git Lens: Open`, `Open History`, `Open Changes`,
  `Open Branches`, `Open Blame` from the command palette.

## How it works

- The repository root and the project's prefix inside it are resolved from the
  current workspace in one `git rev-parse --show-toplevel --show-prefix` call;
  every command runs with `-C <repoRoot>` and is scoped with `-- <prefix>`, so
  a project that is a repository subdirectory never reads or stages files
  outside it (a bare `git add -A` is refused there — the commit box stages
  inside the project instead). The resolved pair is cached per workspace and
  dropped on unload.
- Git is executed through `execFile` with argument arrays — no shell, no
  string interpolation — so paths and refs cannot become commands.
- `GIT_TERMINAL_PROMPT=0` is set, so git never blocks waiting for
  credentials; the UI cannot push, pull or fetch.
- Paths must be repo-relative (no absolute paths, no `..` escapes); refs and
  branch names are validated against a safe charset.
- The UI is a `contributes.views` surface docked in the work panel. It talks
  to the plugin process only through the host bridge, with the same isolation
  as a panel window (sandboxed page, per-plugin partition) but no detached
  window chrome.

## Safety decisions (why some operations are refused)

There is no CHANGELOG for this plugin, so the calls that had to be made are
recorded here.

- **A commit is refused, not isolated, when the index holds changes outside the
  open project.** `git commit` always commits the whole index, so staging and
  committing the project alone would require rewriting the index around the
  commit (stash/unstage the outside entries, commit, restore them) — a sequence
  that can lose the user's staged work if anything fails in between. The plugin
  therefore refuses with the offending paths and leaves the index untouched;
  the user commits or unstages those files themselves first.
- **A stash that touches paths outside the open project is refused for both
  `pop` and `drop`.** Popping it would write files the user did not open, and
  dropping it would destroy those changes, which is the same edit to state
  outside the project. The refusal names the stash sha so it can be handled in
  a terminal.
- **A stale stash index plus a disagreeing sha is refused.** Rows carry the
  stash commit sha; `stash@{n}` is only a position, so when a caller sends both
  and they disagree the plugin refuses instead of guessing which one it means.
- **Mutations revalidate the repository instead of trusting the 30 s cache.**
  A repository created inside the project (or the project becoming its own
  repository) would otherwise make a commit or a stash land in the parent
  repository the user never opened.

## Permissions

| Permission | Why |
| --- | --- |
| `ui.view` | Reveal the docked Git Lens view from the five commands |

No `fs.*`, `net.fetch`, clipboard, shell, notify or agent-tool permissions
are requested. All repository access happens through the system `git` binary
inside the plugin process.

## Commands

| Command | Opens |
| --- | --- |
| `Git Lens: Open` | Overview |
| `Git Lens: Open History` | History |
| `Git Lens: Open Changes` | Changes |
| `Git Lens: Open Branches` | Branches |
| `Git Lens: Open Blame` | Blame |

## Requirements

- PI-Desktop `>= 0.8.0`
- `git` available on `PATH`
- The current workspace must be inside a git repository

## Development

```bash
python3 scripts/pack_plugin.py plugins/pi.gitlens
python3 scripts/rebuild_catalog.py
node --test tests/gitlens.test.js
```

Install the packed `.piplug` via **Plugins → Install plugin package**, or load
the folder as a development plugin.

## Changelog

### 0.2.8

Localised command titles fall back to English instead of registering blank,
every git call is scoped to the opened project (so a repository subdirectory
never stages files outside it), non-ASCII paths survive the show → diff →
blame round-trip, the resolved repository root is cached per workspace,
renames get +/- counts, blame reports the range git actually returned, stashes
have a UI in the Changes view, and the five commands reveal the work panel
through `ui.revealView`.

### 0.2.7

Follow the app color mode only. Do not snap to the OS palette — that flashed
when the app and the system disagreed.

### 0.2.6

Follows the app light/dark mode live in the work-panel view.

### 0.2.5

Drop agent tools and the Git workflow skill. Git Lens is a human work-panel
UI only — the AI does not get `git_status` / `git_commit` / `git_open_panel`.
AI Git workflow skill Git Lens

### 0.2.4

Command palette titles, work-panel copy and toasts follow the app language
(en / zh-CN) from the first paint.


### 0.2.3

Compact work-panel UI: overview is a single count row (not 2×2 cards).
Clicking a changed file or commit opens a full-page sheet with Back,
instead of dumping the patch under the list.

### 0.2.2

Premium docked UI: iOS-style segmented control, large-title identity,
inset grouped lists, and a 2×2 metric widget. Feishu/iOS density on the
host's neutral gray ramp.

### 0.2.1

Restyles the docked view to match the PI-Desktop work panel and Files plugin:
text tabs, a quiet branch/repo status line, list rows instead of chips and
colored tiles, and the host's neutral gray accent (no purple).

### 0.2.0

Docks only in the right work panel (`contributes.views` + `ui.view`) and no
longer opens a separate window. Commands still switch the live page; if the
view is not visible, a toast points at the work-panel switcher (`Mod+J`).
Requires PI-Desktop `>= 0.8.0`.

### 0.1.4

Keeps the first view toolbar clear of the host window-control capsule and
re-tints the capsule when the panel palette changes.

### 0.1.1

Restyles the panel to mirror the PI-Desktop design system: the purple accent
and bespoke palette are replaced by the app's neutral monochrome accent and
`--ds-*` tokens, and git semantics now use the app's success / warning / error
colors. A contributed app theme re-skins the panel exactly as it re-skins the
shell. No behavior, tool, command or permission changes.

### 0.1.0

First release: multi-view panel (Overview / History / Changes / Branches /
Blame) with app language & theme following and five palette commands. All git
operations run through the system git binary against the resolved repository
root of the current workspace.
