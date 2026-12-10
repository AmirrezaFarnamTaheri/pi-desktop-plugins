# Usage Dashboard

A native PI-Desktop usage dashboard. It is the first consumer of the host's
official read-only usage contract `pi.usage.listTurns` (PI-Desktop host
PR #503) and renders that fact stream as a local board: metric cards, a
365-day activity heatmap, a model-share donut, per-model daily trend lines,
top sessions and activity streaks — in a light and a dark palette.

## Scope and differentiation

- **Official contract only.** All data comes from `pi.usage.listTurns`. The
  plugin never reads transcript files, the host database, or any other AI
  tool's local data. It covers PI-Desktop's native usage only.
- Differs from `pi.token-insights`, which aggregates multiple tools and reads
  host records directly: this plugin is a thin, permission-minimal renderer of
  the official fact interface.

## Data channel

The panel bridge is read-only, so the plugin process does all host access
(the pattern `pi.token-insights` established):

1. `onLoad` (and the `usageDashboard.open` command) walks the full history:
   windows of 365 days walked backwards from now (`toMs = previous fromMs − 1`),
  each window paged by cursor until `nextCursor = null`; two consecutive
  fully empty windows end the walk (one empty window is a legitimate
  >1-year gap, so it must not truncate older history); a `turnId` set dedupes
  across window seams. The walk is bounded at 8 windows and 64 pages per
  window: a bound that stops it early publishes the turns already read and
  marks the scan truncated, with `scan.coverageFrom` saying how far back the
  board reaches — so the panel never prints "all history" for a partial board.
2. The deduped turns go through the pure aggregator `lib/aggregate.js`
   (`aggregateCube(turns, nowMs)`, clock injected for testability).
3. The cube is published via `pi.plugin.setSettings({ usageCube, scanState })`;
   the panel polls plugin settings and renders. Range switching (7/30/90/365
   days) is a renderer-side filter over the cube's daily rows — no second walk.

## Accounting (v3.1)

- **Headline tokens = `inputTokens + outputTokens`.** Cache read, cache write
  and reasoning tokens appear only in a diagnostics line and never enter the
  headline.
- Cards: total tokens, turn count, session count (deduped `sessionId`),
  peak day (max daily headline + its date), current/longest streak.
- Daily keys are **local-calendar days** built from `endedAt`, so the heatmap
  is not shifted by timezone conversion.
- Streaks (v1, simple): a day is active when its headline > 0; the current
  streak anchors on today and falls back to yesterday; any one-day gap breaks
  a run. This is the simplest possible definition; see the comments in
  `lib/aggregate.js`.
- The panel recomputes everything that *can* be derived from daily rows for
  the selected range (totals, turns, peak, model shares, trend). Session count,
  the diagnostics line and the Top-sessions list are all-history figures and
  labelled as such — a session spans days, so it cannot be counted from daily
  rows without lying.

## Privacy

Read-only aggregation over the official interface. Counts only — never message
text, tool arguments, project paths or credentials. Only a short session id
prefix is kept (8 characters, longer only when two sessions share it), and
session titles and model ids are clamped to 120 characters. Nothing is written
outside this plugin's own settings, and no network request is made. Every
number stays on this device.

## Permissions

- `ui.panel` — the dashboard panel
- `usage.read` — read aggregate token usage through the host's official interface
- `notify` — one warning toast when a scan walk fails (`scanState` carries the
  same message for the panel)

## Panel

- 7/30/90/365-day range switch (renderer-side filtering), language follows the
  system with an EN override, theme follows `prefers-color-scheme` with a
  light/dark override (both persisted locally).
- Charts are hand-rolled SVG: week-column heatmap with month axis and legend,
  donut with center total and a two-column legend, daily trend with per-model
  toggleable lines.
- Accessibility: `sr-only` data tables twin the heatmap and the trend chart,
  the donut carries an aria-label summarizing the shares, and all controls are
  focusable buttons.

## Host requirement

`pi.usage.listTurns` is provided by PI-Desktop (host PR #503). On builds
without it the panel shows an explicit "host interface not available" state
instead of an empty board, rather than pretending there was no usage.

## Development

```bash
node --check plugins/io.github.muzimu217.usage-dashboard/main.js
node --check plugins/io.github.muzimu217.usage-dashboard/lib/aggregate.js
node --test tests/usage-dashboard.test.mjs
```
