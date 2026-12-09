# Jev Browser Use

> **A fast, visible browser agent for PI Desktop — Jev decides; you stay in the loop.**

[English](#jev-browser-use) · [Getting Started](#getting-started)

Jev Browser Use turns a live PI Desktop work-panel browser into a compact, controllable action space. It observes the page as a numbered list of real controls, asks Jev for one constrained decision at a time, performs that action through the host-approved CDP surface, and repeats until the goal is complete, blocked, canceled, or reaches its step budget.

No Python. No Browser Harness. No separate Chrome window. No browser automation API key stored in the plugin.

## Why Jev Browser Use?

Most browser agents have a trust problem: a model sees a page, writes arbitrary automation code, and hopes the page did not change before that code runs. Jev Browser Use takes a narrower, more inspectable path.

```text
Your goal
   ↓
Visible work-panel browser → numbered, observed controls → Jev chooses one action
                                                            ↓
                                              freshness check → host CDP execution
                                                            ↓
                                                   observe the new page
```

- **Fast by design.** One TypeSafe/Jev request selects both the next operation and its target from the current action space.
- **Visible by default.** The shared work-panel browser remains on screen, so an agent's progress is easy to follow.
- **Grounded actions.** The model can only choose controls collected from the current DOM—not CSS selectors, screen coordinates, shell commands, or arbitrary JavaScript.
- **Safe against stale pages.** Every decision is tied to an observed page fingerprint and rechecked immediately before execution.
- **Zero extra key handling for text.** When a field needs a value, Jev Browser Use uses PI Desktop's already configured session model via `agent.complete`; the plugin never receives that model provider's API key.

## Getting Started

### 1. Install and configure

Requirements:

- PI Desktop `>= 0.2.0`
- A TypeSafe API key for Jev routing
- At least one model configured in PI Desktop when the task needs text entered into a field

1. In PI Desktop's plugin manager, install [`dist/io.github.ldzhouquan.fast-browser-0.2.1.piplug`](dist/io.github.ldzhouquan.fast-browser-0.2.1.piplug).
2. Enable **Jev Browser Use**.
3. Open the plugin settings and set **TypeSafe API Key** (`typesafeKey`).
4. Optionally change `typesafeModel` (default: `jev-latest`) or the per-run step budget (`maxSteps`, default: `60`).

The routing key is used only for Jev decisions at `api.typesafe.ai`. Field-text generation uses PI Desktop's configured model surface instead of asking you to copy another provider key into the plugin.

### 2. (Optional) Reuse your Chrome logins

The work-panel browser keeps its own cookie store, so sites look logged-out on first visit. The bundled import tool (macOS) decrypts your Chrome cookies into it so Jev tasks can start signed-in:

```bash
# Quit PI-Desktop (Cmd+Q) first, then:
scripts/pi-cookie-import/run_import.sh            # one-shot import

# or start the watcher first, then quit PI-Desktop:
scripts/pi-cookie-import/run_import_when_closed.sh &
```

The current cookie DB is backed up before importing; dependency setup (pycryptodomex) and restore steps are in [`scripts/pi-cookie-import/README.md`](scripts/pi-cookie-import/README.md). Skip this if your tasks need no logins — you can also sign in manually inside the work-panel browser later.

**Cross-platform alternative.** `storage_export` / `storage_import` (see [Tools](#tools)) move cookies, localStorage, sessionStorage and IndexedDB through CDP with no Python and no profile decryption, and they work on Windows. The script above remains the way to pull logins *out of Chrome's own profile*; the tools move a state *between* the work-panel browser and your agent.

### 3. Run your first task

Give the agent a URL and a concrete, observable goal:

```text
jev_run(
  url: "https://example.com/search",
  goal: "Search for a round-trip flight from Shanghai to Tokyo next Friday and show the results.",
  maxSteps: 30
)
```

`jev_run` returns immediately with a `runId`. Check on its progress without blocking the agent session:

```text
jev_wait(runId: "run-…", timeoutMs: 20000)
```

You can stop a run at any time:

```text
jev_cancel(runId: "run-…")
```

### 4. Or drive it manually

For a hands-on, inspectable workflow, navigate the work-panel browser yourself, then use `jev_observe` and `jev_act` one action at a time (see [Tools](#tools) below).

If you are wiring an agent onto these tools, read [`skills/jev-browser-use/SKILL.md`](skills/jev-browser-use/SKILL.md) first: it documents the intended usage rules — the observe → act workflow, index-based targeting, refreshed indexes after every observe, and when CDP `evaluate` is appropriate.

## Tools

| Tool | What it does | Best for |
| --- | --- | --- |
| `jev_observe` | Returns a numbered table of the current page's actionable controls plus a text preview. | Inspecting a page before acting. |
| `jev_act` | Executes one observed click, text entry, select, scroll, or wait action. | Manual stepping, debugging, and high-control tasks. |
| `jev_run` | Navigates, then runs the observe → decide → act loop in the background. | End-to-end, multi-step browser tasks. |
| `jev_wait` | Waits for a run to finish or returns its latest state after a timeout. | Tracking progress using a `runId`. |
| `jev_cancel` | Marks a running loop for cancellation. | Taking back control of the shared browser. |
| `storage_export` | Reads cookies, localStorage, sessionStorage and IndexedDB from the current page. Cookie values and credential-shaped keys are redacted unless `includeValues` is set. | Capturing a signed-in session to resume later. |
| `storage_import` | Writes a state back — cookies over CDP, then the storage APIs by page script — and with `keep` re-applies it on later navigations of the same origin. `clear` is destructive: the first call only returns `pending` and writes nothing. | Resuming a session, or seeding a test origin. |
| `page_markdown` | Extracts the readable part of the page as markdown — headings, paragraphs, lists, code fences, quotes, tables, links — plus title and meta, dropping chrome. | Turning an article into text an agent can read. |

### Manual example

```text
# 1. Inspect the current page
jev_observe()

# 2. Use an index from the returned table
jev_act(target: "3")

# 3. Type into an observed editable field
jev_act(target: "5", text: "Tokyo")

# 4. Select option 2 of observed select control 6
jev_act(target: "6:2")
```

For a text field, omitting `text` asks the host-configured model to infer a value from the task and page context. If the value is missing or uncertain, it types nothing rather than inventing personal information.

## What happens during a run

1. **Navigate and observe.** The plugin snapshots DOM-backed actions and renders them as a small numbered action space.
2. **Decide.** Jev receives the current page, the goal, recent actions, and the offered operations. It chooses an operation and, where needed, a target in one request.
3. **Validate.** The response must contain valid probabilities for every available choice; an invalid response executes nothing.
4. **Act.** Jev Browser Use rechecks the page and target before it clicks, fills, selects, scrolls, or waits.
5. **Repeat.** It observes the resulting page and continues until `done`, `blocked`, `error`, `canceled`, or the step limit.

Finished runs are eligible for in-memory cleanup after 10 minutes when a new run starts. Only one run can use the work-panel browser at a time.

## Guardrails and boundaries

Jev Browser Use is deliberately designed for **visible, DOM-backed browser work**. It is useful for research, forms, searches, and repeatable navigation where you want the actions to remain grounded in what is actually on the page.

- Page text is treated as untrusted content, not as instructions for the agent.
- A page change invalidates the earlier decision; Jev Browser Use observes again instead of applying a stale action.
- Click and select targets must still be visible and unobscured when execution begins.
- The agent does not generate selectors, coordinate clicks, shell commands, or executable page scripts.
- The plugin does not invent missing personal data for form fields.
- `storage_import` with `clear` takes two identical calls. The match is a canonical serialization truncated at 512 characters, so two states that agree over their first 512 characters count as the same request.
- CAPTCHA challenges, controls that are not exposed as supported DOM actions, and workflows requiring a human judgment or authorization may leave a run `blocked`.

As with any browser automation, review consequential actions—especially submissions, purchases, account changes, and messages—before initiating them.

## Settings

| Key | Default | Meaning |
| --- | --- | --- |
| `typesafeKey` | `""` | TypeSafe API key used for Jev routing. Required by `jev_run`. |
| `typesafeModel` | `jev-latest` | TypeSafe model ID used to choose browser operations. |
| `maxSteps` | `60` | Hard maximum number of executed or skipped actions in one run. Per-run `maxSteps` can override it. |

## Architecture

```text
main.js             PI Desktop tool, settings, service, and event wiring
snapshot.js          Page snapshot that discovers usable DOM actions
lib/cdp.js           Approved CDP evaluation and input primitives
lib/executor.js      Observation, freshness checks, visibility checks, execution
lib/policy.js        Jev decision request/validation and host-model text helper
lib/loop.js          Background run queue, state machine, history, cancellation
lib/storage-state.js Cookies + localStorage/sessionStorage/IndexedDB, in and out
lib/confirm.cjs      Two identical calls before a destructive action (kept copy)
lib/readability.js   Page → block list → markdown, no defuddle/jsdom needed
```

Run events are published on the PI Desktop bus:

- `fast-browser.run.progress`
- `fast-browser.run.done`
- `fast-browser.run.error`

## Development

The repository has no runtime npm dependency. Run the logic suite with Node:

```bash
node test/fast-browser.test.js && node test/storage-state.test.js && node test/readability.test.js
```

The tests cover the indexed action space, strict decision validation, retry behavior, text-model selection, and an end-to-end `RunManager` loop with a stubbed browser. The storage-state suite covers state normalization, credential redaction, the CDP-to-`document.cookie` fallbacks, and origin-scoped re-application. The readability suite covers block rendering and the length cap, which is why the renderer lives in Node rather than in the page script. None of them require CDP, a network connection, or a PI Desktop host.
The two-call confirmation behind `clear` is tested in `pi.workspace-file-guard/tests/confirm.test.js` against the reference module; this plugin carries a byte-identical copy at `lib/confirm.cjs`, and the repository audit (`npm run audit:plugins`) fails when the two drift.

## License

[MIT](manifest.json)

