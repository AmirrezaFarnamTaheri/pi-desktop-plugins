/**
 * Trajectory — message tables (zh-CN / en).
 *
 * The host does not localize plugin-owned UI: `manifest.i18n` only covers
 * name / description / safetyNotes, and the docked view draws itself. So every
 * user-visible string in this panel lives here, in both languages, and
 * trajectory.js picks one at runtime from `app.getAppearance().locale`.
 *
 * Rules:
 *   - Keys are `domain.meaning`, never the Chinese sentence.
 *   - Both tables carry the SAME key set. A missing key falls back to zh-CN,
 *     then to the key itself (so a typo is visible, not silent).
 *   - `{name}` placeholders are interpolated by `t(key, vars)`.
 *   - English needs plurals; zh-CN does not. `tn(key, n, vars)` picks
 *     `<key>_one` / `<key>_other` when they exist, otherwise `<key>`.
 */
globalThis.TrajectoryMessages = {  en: {
    // ---------------------------------------------------------------- chrome
    "app.title": "Trajectory",
    "app.heading": "Trajectory",
    "filter.placeholder": "Filter records…",
    "filter.label": "Filter records",
    "inspector.label": "Inspector",
    "inspector.empty": "Select a record to inspect it.",

    // ----------------------------------------------------------- diagnostics
    "diag.scriptError": "Script error",
    "diag.rejection": "Unhandled promise rejection",
    "diag.loading": "Reading the current session…",
    "diag.noBridge": "Bridge unavailable",
    "diag.noBridgeDetail": "window.pluginBridge is missing",
    "diag.noInvokeDetail": "pluginBridge.invoke is not a function",
    "diag.invokeUnavailable": "pluginBridge.invoke is unavailable",
    "diag.channelTimeout": "Channel {channel} timed out after {ms}ms (the plugin process did not answer onPanelInvoke)",
    "diag.timeout": "{label} timed out",

    // ---------------------------------------------------------------- status
    "status.projecting": "Projecting the session…",
    "status.loading": "Loading…",
    "status.projectFailed": "Projection failed: {message}",
    "status.noMessages": "This session has no messages.",
    "status.noSession": "No session in view. Open a conversation to see its trajectory.",
    "status.unnamed": "(untitled session)",

    // -------------------------------------------------------------- identity
    "identity.messages": "{n} messages",
    "identity.messages_one": "{n} message",

    // ----------------------------------------------------------------- facts
    "facts.records": "{n} records",
    "facts.records_one": "{n} record",
    "facts.tools": "{n} tool calls",
    "facts.tools_one": "{n} tool call",
    "facts.turns": "{n} turns",
    "facts.turns_one": "{n} turn",
    "facts.input": "{n} input tok",
    "facts.output": "{n} output tok",
    "facts.toolDuration": "tool time {value}",
    "facts.prompts": "{n} prompt snapshots",
    "facts.prompts_one": "{n} prompt snapshot",
    "facts.compactions": "{n} compactions",
    "facts.compactions_one": "{n} compaction",
    "count.total": " (of {n})",

    // ----------------------------------------------------------------- pager
    "pager.label": "Page {page} of {pages} · records {from}–{to}",
    "pager.first": "First",
    "pager.prev": "Previous",
    "pager.next": "Next",
    "pager.last": "Last",
    "pager.firstTitle": "Go to the first page",
    "pager.prevTitle": "Previous page",
    "pager.nextTitle": "Next page",
    "pager.lastTitle": "Go to the last page",

    // ----------------------------------------------------------------- kinds
    "kind.user": "user",
    "kind.assistant": "model",
    "kind.tool": "tool",
    "kind.system": "system",
    "kind.compacted": "compact",

    // -------------------------------------------------------------- timeline
    "lane.user": "user",
    "lane.assistant": "model",
    "lane.tool": "tools",
    "group.tooltip": "{label} · {total} total · {start} → {end} (click to expand)",
    "group.tooltipSingle": "{label} · {total} · {start} → {end}",
    "group.meta": "{total} total · {start} → {end}",
    "group.collapse": "Collapse",
    "timeline.note": "Span {span}{concurrency}; tool lanes use real start and end times — click a block to jump to its record.",
    "timeline.concurrency": " · peak {peak} concurrent",

    // ------------------------------------------------------------- inspector
    "inspector.record": "Record",
    "field.index": "#",
    "field.type": "Type",
    "field.time": "Time",
    "field.turn": "Turn",
    "field.recordId": "Record id",
    "inspector.toolCall": "Tool call",
    "field.name": "Name",
    "field.status": "Status",
    "field.duration": "Duration",
    "inspector.args": "Arguments",
    "inspector.result": "Result",
    "inspector.messageUsage": "Message usage",
    "field.response": "Response time",
    "field.model": "Model",
    "usage.input": "input",
    "usage.output": "output",
    "usage.cacheRead": "cache read",
    "usage.cacheWrite": "cache write",
    "usage.reasoning": "reasoning",
    "unit.tok": "{n} tok",
    "inspector.thinking": "Thinking",
    "inspector.error": "Error",
    "inspector.content": "Content",
    "inspector.emptyContent": "(empty)",
    "inspector.loading": "Loading the full record…",
    "inspector.contentTruncated": "Capped before it left the plugin; the full text stays in the session log.",
    "inspector.turnUsage": "Turn usage",
    "inspector.turnMissing": "No matching turn record (usage may not cover this time window).",
    "inspector.prompt": "Prompt anatomy",
    "field.snapshot": "Snapshot",
    "field.length": "Length",
    "field.chars": "{n} chars",
    "inspector.section": "{label} · {n} chars",

    // ----------------------------------------------------------------- notes
    "note.usageTruncated": "usage covers only the {turns} turns read in {pages} page(s); the walk stopped at its page limit, so further turns were not requested.",
    "note.usageStalled": "The host repeated the usage cursor after {pages} page(s); the {turns} turns read so far are shown.",
    "note.usageUnavailable": "usage unavailable: {message}",
    "note.fileUnreadable": "session file unreadable: {message}",
    "note.truncated": "The session exceeds the configured limit ({max}); only the oldest {kept} messages were projected.",
    "note.detailUnavailable": "The session file is unreadable: per-message timing and prompt anatomy are unavailable; only per-turn counters are shown.",
    "note.pagingStalled": "The host stopped returning new messages (cursor {cursor} repeated after {pages} page(s)); only what was read is projected.",
    "note.pageLimit": "Stopped after {pages} page(s) — the {maxPages}-page limit — without reaching the message limit ({maxMessages}); {kept} messages projected.",
  },
};
globalThis.TrajectoryMessages["zh-CN"] = globalThis.TrajectoryMessages.en;

