# pi-desktop-plugins

## Standalone workbench

Install Node.js 22+ and run `npm install`, then `npm start`. The server binds to 127.0.0.1 by default. Set `PI_WORKBENCH_HOST` only if you intentionally expose this trusted local development tool; it does not provide production authentication or a security sandbox for arbitrary plugin code. `PI_WORKBENCH_DATA_DIR` can select an isolated data directory.

The session selector, initial usage turns and trajectory fixtures are explicitly **demo data**, not native PI-Desktop history. Sessions and new prompt responses are process-local. Native desktop integration is not assumed.

### Optional real model completions

Set `PI_WORKBENCH_LLM_URL` to an OpenAI-compatible **full chat-completions endpoint**, `PI_WORKBENCH_LLM_MODEL` to the exact model ID, and optionally `PI_WORKBENCH_LLM_API_KEY` and `PI_WORKBENCH_LLM_TIMEOUT_MS`. Use HTTPS, or HTTP on localhost. No model is advertised if this is unconfigured. Keys stay in the host adapter, not plugin settings or browser payloads. Calls are text-only; provider-specific thinking controls and native model routing are not emulated.

`pi.desktop.invoke({operation:"agent/prompt", args:[{sessionId,content}]})` performs a real completion against the configured model and updates the **workbench demo conversation**, only when the plugin declares `desktop.control`. It never pretends to deliver to a native desktop chat. Canvas's default manifest intentionally does not grant that permission; the original explicit-consent requirement remains unchanged.

### Optional browser

Run `npm install --no-save playwright` and `npx playwright install chromium`, then set `PI_WORKBENCH_BROWSER=1`. The adapter uses a fresh headless browser context, HTTP(S) navigation, and a narrow CDP method allowlist. It requires the plugin's `browser.cdp` permission. Fast Browser additionally needs its own TypeSafe configuration. This adapter does not share the native browser's profile, credentials, or cookies.

### Extension dry-runs

Inspector simulations execute hook callbacks, not tools, in separate processes with disposable HOME and working directories. For stateful gate tests, pass the optional `calls` sequence and `fixtures` map (relative paths to text). Fixtures are capped, and processes time out. They do not automatically read production state or write back simulated reviews. This is **process/state isolation, not a hostile-code OS sandbox**.

Run `npm test` for plugin suites and shared-module drift checks. Run `npm run sync:shared` after changing canonical shared implementations.

### Integration verification

Install Playwright with `npm install --no-save playwright@1.56.1` and `npx playwright install chromium`, then run `npm run test:integration`. It exercises actual HTTP transport against a local test endpoint, Chromium CDP against a local form, server restart and settings persistence, Trajectory session switching, and Graph Dock appearance in Chromium. It never uses a real provider key or native desktop account. CI publishes screenshots as `workbench-ui-evidence` when available. This is browser-workbench acceptance, not native PI-Desktop acceptance.

### Native host transport compatibility

The workbench bus checks manifest publish/subscribe permissions and topic declarations, excludes the publisher, isolates subscriber context, and enforces bounded payloads and rate limits. `pi.net.fetch` checks declared network domains (or the explicit `net.anyHost` permission and manifest setting) on every redirect, limits response sizes, and does not forward recognized credential headers across origins. These are host-shim contracts for trusted local plugins, not an operating-system sandbox for arbitrary Node code. Reference: PI-Desktop host at `257e0ce1e6f45d8d2a5f2877e48629e33a9c0b28`, `packages/plugin-sdk/src/bus-topics.ts` and `apps/desktop/electron/main/plugin-runtime.ts`.

### Upgrade note: Superagent personas

Older workbench versions installed `superagent-writer.md` and `superagent-reader.md` into `~/.agents/subagents/`. The workbench now uses its plugin data directory. Inspect those two old files and remove them manually **only if you know they were created by the old workbench and are not used by native PI-Desktop**. They share names with the native plugin; no automatic deletion is performed. Network response limits apply to both the options-object and URL/init forms; the latter returns a buffered Fetch `Response`.
