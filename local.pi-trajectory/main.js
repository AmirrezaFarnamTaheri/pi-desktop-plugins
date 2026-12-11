/**
 * Trajectory — PI-Desktop (piplug) port.
 *
 * What changed versus the pi CLI package (ktappdev/pi-Trajectory):
 *   - No HTTP server on 127.0.0.1:8787. The projection runs in this plugin
 *     process and answers the view over plugin-owned bridge channels.
 *   - No JSONL parsing for the message rows: those come from the host session
 *     API (`pi.session.list` / `.get` / `.listMessages`, session.read.all) and
 *     timing from `pi.usage.listTurns` (usage.read).
 *   - Per-record usage, per-tool duration, compaction rows and prompt anatomy
 *     come from the session *log*, which exists in two shapes: the in-memory
 *     log on the workbench host (`pi.session.getLog` / `.getLogStamp`) and the
 *     JSONL file on the native host (`lib/jsonl.js`). See the runtime adapters
 *     below — a file-only lookup silently disabled both in one runtime.
 *   - No separate browser. The same HTML is a docked work-panel view and a
 *     floating panel window.
 *
 * Honest limit of this port: the host's plugin message projection returns only
 * { id, role, content, createdAt, origin, tool }, so per-message usage and
 * per-message duration do not exist on this surface. Timing and token counters
 * are therefore reported per *turn* from `pi.usage.listTurns`, and each record
 * is attributed to the turn whose [startedAt, endedAt] window contains it.
 *
 * Channels (view -> onPanelInvoke):
 *   traj.snapshot { sessionId } -> one conversation, projected: list rows carry
 *                                  a summary only, never a message body
 *   traj.record   { sessionId, recordId } -> the full text of one record
 *                                  (message, thinking, tool args/result, the
 *                                  prompt anatomy in force), each field capped
 *   traj.stamp    { sessionId } -> { sessionId, stamp: { size, mtimeMs } | null }
 *                                  (the view's 800ms probe reads `result.stamp`)
 *
 * Every channel is scoped to one explicit sessionId: the panel only ever shows
 * the conversation the user is looking at.
 */

const { readSessionDetails, parseSessionDetails, readStamp, primeDataPath } = require("./lib/jsonl.js");
const DEFAULT_MAX_MESSAGES = 5000;
const DEFAULT_PAGE_SIZE = 250;
// Hard cap on `listMessages` pages, on top of the empty-page / repeated-cursor
// guard: the 10 000-message budget needs at most 20 pages at 500 per page.
const MAX_LIST_PAGES = 200;
/** One `listMessages` page, the host maximum. */
const LIST_PAGE_LIMIT = 500;
/** One `usage.listTurns` page, the host maximum. */
const USAGE_PAGE_LIMIT = 500;
/**
 * Pages of usage turns. `listTurns` answers with a cursor, so the old single
 * capped request silently dropped every turn older than the newest 500; the
 * walk is bounded here instead (40 pages = 20 000 turns).
 */
const MAX_USAGE_PAGES = 40;
/**
 * Hard cap on every free-text field that leaves the plugin process (the
 * snapshot is re-sent on every turn end, so nothing unbounded may ride in it).
 */
const MAX_FIELD_CHARS = 20000;
/** A record this far outside a turn window still belongs to that turn. */
const NEAREST_TURN_GAP_MS = 2000;

// The host localizes manifest strings (name / description / safetyNotes, view
// titles) but a command title is a required plain string, so the locale has to
// be applied at registration time. `app.getLocale` is on the plugin surface.
async function pluginLocale() {
  try {
    const value = await pi.app?.getLocale?.();
    if (typeof value === "string" && value !== "") return value;
  } catch {
    // fall through
  }
  try {
    const appearance = await pi.app?.getAppearance?.();
    if (typeof appearance?.locale === "string" && appearance.locale !== "") return appearance.locale;
  } catch {
    // fall through
  }
  return "en";
}

function isZh(locale) {
  return String(locale).toLowerCase().startsWith("zh");
}

async function onLoad() {
  const locale = await pluginLocale();
  await pi.commands.register({
    id: "trajectory.openView",
    title: isZh(locale)
      ? "Trajectory: 在右侧面板打开会话轨迹"
      : "Trajectory: Open session trajectory",
    keywords: ["trajectory", "session", "timeline", "轨迹"],
    run: async () => {
      const active = await safeActiveSession();
      await pi.ui.revealView({
        viewId: "trajectory",
        ...(active === null ? {} : { location: active.sessionId }),
      });
    },
  });
  // Auto-reveal is a setting (`autoReveal`, on by default) rather than a
  // constant: revealing a panel on every conversation switch is an opinion, and
  // the reveal itself can only ever show the session it was opened for.
  const settings = await readSettings();
  if (!settings.autoReveal) {
    log("auto-reveal is disabled by the autoReveal setting");
    return;
  }
  pi.events.on("session:activated", onSessionActivated);
  // The panel may already be open for a conversation from before this load.
  void revealForActiveSession();
}

async function onUnload() {
  pi.events.off?.("session:activated", onSessionActivated);
  await pi.commands.unregister("trajectory.openView");
}

/** Sessions this process already opened, so one conversation opens one panel. */
const autoOpenedSessions = new Set();

/** Reveal the trajectory of whatever session the user is currently looking at. */
async function revealForActiveSession() {
  try {
    const active = await safeActiveSession();
    const sessionId = typeof active?.sessionId === "string" ? active.sessionId.trim() : "";
    if (sessionId === "" || autoOpenedSessions.has(sessionId)) return;
    autoOpenedSessions.add(sessionId);
    await pi.ui.revealView({ viewId: "trajectory", location: sessionId });
  } catch (error) {
    log(`initial reveal skipped: ${messageOf(error)}`);
  }
}

/**
 * Reveal this session's trajectory when the user opens a conversation.
 *
 * Only the session that was just activated is passed as the subject, and the
 * view itself never lists other conversations, so the panel can only ever show
 * the trajectory of the conversation the user is looking at.
 */
async function onSessionActivated(event) {
  const sessionId = typeof event?.sessionId === "string" ? event.sessionId.trim() : "";
  if (sessionId === "") return;
  if (autoOpenedSessions.has(sessionId)) return;
  autoOpenedSessions.add(sessionId);
  if (autoOpenedSessions.size > 200) autoOpenedSessions.clear();
  try {
    await pi.ui.revealView({ viewId: "trajectory", location: sessionId });
    log(`auto-open revealed trajectory for ${sessionId}`);
  } catch (error) {
    log(`auto-open failed for ${sessionId}: ${messageOf(error)}`);
  }
}

async function safeActiveSession() {
  try {
    return await pi.session.getActive();
  } catch {
    return null;
  }
}

async function readSettings() {
  try {
    const settings = await pi.plugin.getSettings();
    return {
      maxMessages: clampInt(settings.maxMessages, 100, 10000, DEFAULT_MAX_MESSAGES),
      pageSize: clampInt(settings.pageSize, 50, 500, DEFAULT_PAGE_SIZE),
      // On unless explicitly disabled: the documented default.
      autoReveal: settings.autoReveal !== false,
    };
  } catch {
    return { maxMessages: DEFAULT_MAX_MESSAGES, pageSize: DEFAULT_PAGE_SIZE, autoReveal: true };
  }
}

function clampInt(value, min, max, fallback) {
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(numeric)));
}

// ---------------------------------------------------------------------------
// Session-log adapters: workbench (in memory) vs native (JSONL file)
// ---------------------------------------------------------------------------
// The two hosts expose the same session *rows* but keep the log differently:
// the workbench store answers `pi.session.getLog` / `getLogStamp` from memory
// (`shared/workbench-sessions.cjs`), the native app only writes
// `<userData>/sessions/<id>.jsonl` and has neither method. Hard-wiring the file
// made workbench sessions look unchanged forever (a `null` stamp) and dropped
// their response durations, tool durations and prompt anatomy, so each caller
// picks the adapter for the runtime it is in and the file stays the fallback.

/** True only on the workbench host, the one with an in-memory session log. */
function isWorkbenchRuntime() {
  return globalThis.pi?.app?.runtime === "workbench";
}

/** The workbench log APIs, or null when this runtime does not have them. */
function workbenchLogApi() {
  if (!isWorkbenchRuntime()) return null;
  const session = pi.session;
  if (session === null || typeof session !== "object") return null;
  const stamp = typeof session.getLogStamp === "function" ? session.getLogStamp.bind(session) : null;
  const log = typeof session.getLog === "function" ? session.getLog.bind(session) : null;
  if (stamp === null && log === null) return null;
  return { stamp, log };
}

/**
 * The view compares `{ size, mtimeMs }`, so an in-memory stamp is reported in
 * the same shape: the store's `size` is the log length and its `mtimeMs` is the
 * per-session revision counter.
 */
function normalizeStamp(value) {
  if (value === null || typeof value !== "object") return null;
  const size = typeof value.size === "number" && Number.isFinite(value.size) ? value.size : null;
  const mtimeMs =
    typeof value.mtimeMs === "number" && Number.isFinite(value.mtimeMs) ? value.mtimeMs : null;
  if (size === null && mtimeMs === null) return null;
  return { size: size ?? 0, mtimeMs: mtimeMs ?? 0 };
}

/**
 * Cheap change probe: the workbench stamp when this runtime has one, the file
 * stat otherwise. Never throws — a missing session is `null`, which the view
 * already treats as "nothing to compare".
 */
async function readSessionStamp(sessionId) {
  const api = workbenchLogApi();
  if (api?.stamp !== null && api?.stamp !== undefined) {
    let stamp;
    try {
      stamp = normalizeStamp(await api.stamp({ sessionId }));
    } catch {
      stamp = null;
    }
    // A workbench session has no file behind it, so falling through to
    // `readStamp` here would report null again and stop the poll for good.
    return stamp;
  }
  // The log directory is the host's data directory, resolved once and cached:
  // hard-coding `~/.pi-desktop/sessions` missed every non-default profile.
  await primeDataPath();
  return readStamp(sessionId);
}

/**
 * Per-record details: the workbench in-memory log when this runtime has one,
 * the session JSONL otherwise. Both hold the same entry shapes, so the same
 * projection parses them and the tag in `parseSessionDetails` records which
 * one answered.
 */
async function readSessionLogDetails(sessionId) {
  const api = workbenchLogApi();
  if (api?.log !== null && api?.log !== undefined) {
    const log = await api.log({ sessionId });
    if (log !== null && typeof log === "object" && Array.isArray(log.entries)) {
      return parseSessionDetails(log.entries, "workbench-log");
    }
  }
  await primeDataPath();
  return readSessionDetails(sessionId);
}

async function onPanelInvoke(channel, payload) {
  const startedAt = Date.now();
  log(`invoke ${String(channel)} start`);
  try {
    const result = await dispatch(channel, payload);
    log(`invoke ${String(channel)} ok in ${Date.now() - startedAt}ms`);
    return result;
  } catch (error) {
    log(`invoke ${String(channel)} FAILED after ${Date.now() - startedAt}ms: ${messageOf(error)}`);
    throw error;
  }
}

async function dispatch(channel, payload) {
  if (channel === "traj.snapshot") return loadSnapshot(payload);
  // The full text of one record, for the inspector: the snapshot itself carries
  // summaries only, so it can be re-sent on every turn end without re-sending
  // every message body in the conversation.
  if (channel === "traj.record") return loadRecord(payload);
  // Cheap change probe for the view's fallback refresh: a stamp, never a parse.
  if (channel === "traj.stamp") {
    const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId.trim() : "";
    if (sessionId === "") throw new Error("traj.stamp requires a non-empty sessionId");
    // Workbench sessions answer from memory, native sessions from the file.
    return { sessionId, stamp: await readSessionStamp(sessionId) };
  }
  throw new Error(`unknown channel: ${String(channel)}`);
}

/** Diagnostics go to the host plugin log; a view cannot see them otherwise. */
function log(message) {
  console.log(`[trajectory] ${message}`);
}

// ---------------------------------------------------------------------------
// Session picker
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// Host contracts and the snapshot projection (the local replacement for
// server/src/replay/buildReplaySnapshot.ts)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Host contracts
// ---------------------------------------------------------------------------
// Every `pi.*` call below is validated before its result is read. A payload of
// the wrong shape used to be read as an empty history, which publishes an empty
// panel that looks like "this session has no messages" — a lie, not an error.

/** The shape an unexpected host payload had, for the error message. */
function shapeOf(value) {
  if (Array.isArray(value)) return "a bare array";
  if (value === null) return "null";
  return typeof value;
}

/** An `INVALID_RESPONSE` error: the host broke the contract we rely on. */
function contractError(what, expected, received) {
  const error = new Error(
    `${what} returned an unrecognised payload (expected ${expected}); refusing to project it. Received ${shapeOf(received)}.`,
  );
  error.code = "INVALID_RESPONSE";
  return error;
}

function isContractError(error) {
  return error !== null && typeof error === "object" && error.code === "INVALID_RESPONSE";
}

/**
 * A cursor is a non-empty string or nothing at all. `""` used to pass the
 * `typeof c === "string"` test and then act as a live cursor: one extra request,
 * a duplicated page, and a false "paging stalled / truncated" note.
 */
function normalizeCursor(value, what) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw contractError(what, "{ nextCursor: string }", value);
  return value === "" ? undefined : value;
}

/**
 * `pi.session.get`. The facade returns the row itself; the app's internal
 * `session.get` wraps it in `.session`, and reads `meta.sessionId ?? meta.id`.
 */
async function readSessionMeta(sessionId) {
  const response = await pi.session.get({ sessionId });
  // A deleted or unknown session resolves to null.
  if (response === null || response === undefined) {
    throw Object.assign(new Error(`session not found: ${sessionId}`), { code: "NOT_FOUND" });
  }
  if (typeof response !== "object" || Array.isArray(response)) {
    throw contractError("pi.session.get", "{ sessionId, ... }", response);
  }
  const meta = response.session !== null && typeof response.session === "object" ? response.session : response;
  const key =
    typeof meta.sessionId === "string" && meta.sessionId !== ""
      ? meta.sessionId
      : typeof meta.id === "string" && meta.id !== ""
        ? meta.id
        : "";
  if (key === "") throw contractError("pi.session.get", "{ sessionId, ... }", response);
  if (key !== sessionId) {
    throw contractError("pi.session.get", `the row of ${sessionId}`, { sessionId: key });
  }
  return meta;
}

/** One `pi.session.listMessages` page: `{ items: [...], nextCursor }`. */
async function readMessagePage(request) {
  const response = await pi.session.listMessages(request);
  if (response === null || typeof response !== "object" || Array.isArray(response) || !Array.isArray(response.items)) {
    throw contractError("pi.session.listMessages", "{ items: [...], nextCursor }", response);
  }
  return { items: response.items, nextCursor: normalizeCursor(response.nextCursor, "pi.session.listMessages") };
}

/**
 * One `pi.usage.listTurns` page: `{ turns: [...], nextCursor }`, and every turn
 * has to belong to the session that was asked for. Two plugins query this host
 * with different shapes (`{ sessionId, limit }` here, `{ fromMs, toMs }` in
 * usage-dashboard), so a page that is not filtered by the request would put
 * another conversation's counters into this ledger.
 */
async function readTurnPage(request, sessionId) {
  const response = await pi.usage.listTurns(request);
  if (response === null || typeof response !== "object" || Array.isArray(response) || !Array.isArray(response.turns)) {
    throw contractError("pi.usage.listTurns", "{ turns: [...], nextCursor }", response);
  }
  for (const turn of response.turns) {
    if (turn === null || typeof turn !== "object" || Array.isArray(turn)) {
      throw contractError("pi.usage.listTurns", "turns of objects", turn);
    }
    const owner = typeof turn.sessionId === "string" ? turn.sessionId : "";
    if (owner !== "" && owner !== sessionId) {
      throw contractError("pi.usage.listTurns", `turns of ${sessionId}`, { sessionId: owner });
    }
  }
  return { turns: response.turns, nextCursor: normalizeCursor(response.nextCursor, "pi.usage.listTurns") };
}

/**
 * Every turn of this session, paged to the end. The old single request asked for
 * 500 and dropped the rest while claiming they were "the newest" ones; the host
 * never promised an order, so the walk pages and reports what it actually read.
 */
async function readUsageTurns(sessionId) {
  const usage = pi.usage;
  if (usage === null || typeof usage !== "object" || typeof usage.listTurns !== "function") {
    throw new Error("pi.usage.listTurns is not available on this host");
  }
  const turns = [];
  const seen = new Set();
  let cursor;
  let pages = 0;
  for (;;) {
    if (pages >= MAX_USAGE_PAGES) return { turns, pages, truncated: true, stalled: false };
    const request = { sessionId, limit: USAGE_PAGE_LIMIT };
    if (cursor !== undefined) request.cursor = cursor;
    const page = await readTurnPage(request, sessionId);
    pages += 1;
    for (const turn of page.turns) {
      const id = String(turn.turnId ?? "");
      if (id !== "") {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      turns.push(turn);
    }
    const next = page.nextCursor;
    if (next === undefined) return { turns, pages, truncated: false, stalled: false };
    if (next === cursor) return { turns, pages, truncated: false, stalled: true };
    cursor = next;
  }
}

async function loadSnapshot(payload) {
  const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId.trim() : "";
  if (sessionId === "") throw new Error("traj.snapshot requires a non-empty sessionId");

  const { maxMessages, pageSize } = await readSettings();

  const meta = await readSessionMeta(sessionId);

  const notes = [];

  // The host caps one page at 500 messages, so a long conversation needs several
  // pages. `maxMessages` bounds the total: read until the budget is spent, then
  // report that it was truncated instead of silently dropping the tail.
  //
  // The loop is bounded by progress as well (a host echoing the same cursor, or
  // answering with empty pages, used to spin forever: 20 000 pages in 38 ms
  // until the plugin process died at 4 GB) and by an absolute page count.
  //
  // Rows are deduped by id: an inclusive page boundary serves the same record
  // twice, which drew identical ledger rows in the probe.
  const messages = [];
  const seenIds = new Set();
  let duplicates = 0;
  let cursor;
  let truncated = false;
  let pages = 0;
  while (messages.length < maxMessages) {
    if (pages >= MAX_LIST_PAGES) {
      // `MAX_LIST_PAGES` bounds *pages*, not messages: a configured 500-message
      // budget must not be reported as a 200-message limit.
      notes.push({
        code: "pageLimit",
        params: { pages, maxPages: MAX_LIST_PAGES, maxMessages, kept: messages.length },
      });
      truncated = true;
      break;
    }
    const want = Math.min(LIST_PAGE_LIMIT, maxMessages - messages.length);
    const request = { sessionId, limit: want, order: "asc" };
    if (cursor !== undefined) request.cursor = cursor;
    const page = await readMessagePage(request);
    pages += 1;
    for (const item of page.items) {
      const id = item !== null && typeof item === "object" && typeof item.id === "string" ? item.id : "";
      if (id !== "") {
        if (seenIds.has(id)) {
          duplicates += 1;
          continue;
        }
        seenIds.add(id);
      }
      messages.push(item);
    }
    const next = page.nextCursor;
    if (next === undefined) break;
    if (page.items.length === 0 || next === cursor) {
      notes.push({ code: "pagingStalled", params: { pages, cursor: next } });
      truncated = true;
      break;
    }
    cursor = next;
  }
  if (duplicates > 0) notes.push({ code: "duplicateRecords", params: { count: duplicates } });

  let turns = [];
  try {
    const usage = await readUsageTurns(sessionId);
    turns = usage.turns;
    if (usage.truncated) {
      notes.push({ code: "usageTruncated", params: { turns: turns.length, pages: usage.pages } });
    }
    if (usage.stalled) {
      notes.push({ code: "usageStalled", params: { turns: turns.length, pages: usage.pages } });
    }
  } catch (error) {
    // A contract violation is not a degraded host: it cannot be projected.
    if (isContractError(error)) throw error;
    notes.push({ code: "usageUnavailable", params: { message: messageOf(error) } });
  }

  // Per-message duration, per-message usage, per-tool duration, compaction rows
  // and prompt anatomy only exist in the session *log*. Missing log is not an
  // error: the view simply falls back to the per-turn host numbers.
  //
  // The log has two shapes and the adapter above picks the one this runtime
  // has: the workbench host serves it from memory, the native host only writes
  // the JSONL file. Reading only the file left workbench sessions with no
  // durations and no prompt anatomy at all.
  let details, stamp;
  try {
    details = await readSessionLogDetails(sessionId);
    stamp = await readSessionStamp(sessionId);
  } catch (error) {
    notes.push({ code: "fileUnreadable", params: { message: messageOf(error) } });
    details = undefined;
  }
  if (truncated) {
    notes.push({ code: "truncated", params: { max: maxMessages, kept: messages.length } });
  }
  if (details !== undefined && details.available !== true) {
    notes.push({ code: "detailUnavailable" });
  }

  return project(meta, messages, turns, {
    moreMessages: truncated,
    pageSize,
    notes,
    details,
    stamp,
  });
}

// ---------------------------------------------------------------------------
// Per-record detail channel
// ---------------------------------------------------------------------------

/** A string field cut to `limit`, with the flag the view needs to say so. */
function capText(value, limit) {
  const text = value === null || value === undefined ? "" : String(value);
  if (text.length <= limit) return { text, truncated: false };
  return { text: text.slice(0, limit), truncated: true };
}

/**
 * A structured field (tool args / result) cut to `limit` characters of JSON.
 * A capped value comes back as the JSON *text* it was cut from, so nothing is
 * silently reshaped into a partial object.
 */
function capJson(value, limit) {
  if (value === null || value === undefined) return { value, truncated: false };
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (typeof text !== "string" || text.length <= limit) return { value, truncated: false };
  return { value: text.slice(0, limit), truncated: true };
}

/**
 * The prompt anatomy in force for one record: the last snapshot at or before
 * its timestamp, else the first one. Bodies are capped here, not in the
 * snapshot, which only carries the metadata.
 */
function promptForRecord(details, timestamp) {
  const prompts = details !== undefined && details.available === true ? details.prompts : [];
  if (prompts.length === 0) return null;
  let active;
  if (Number.isFinite(timestamp)) {
    for (const prompt of prompts) {
      if (Number.isFinite(prompt.timestamp) && prompt.timestamp <= timestamp) active = prompt;
    }
  }
  if (active === undefined) active = prompts[0];
  const body = capText(active.prompt, MAX_FIELD_CHARS);
  const sections = (Array.isArray(active.sections) ? active.sections : []).map((section) => {
    const content = capText(section.content, MAX_FIELD_CHARS);
    return {
      id: section.id,
      label: section.label,
      length: section.length,
      content: content.text,
      truncated: content.truncated,
    };
  });
  return {
    messageId: active.messageId,
    timestamp: Number.isFinite(active.timestamp) ? active.timestamp : null,
    beforeMessageId: active.beforeMessageId ?? null,
    length: active.length,
    sections,
    prompt: body.text,
    truncated: body.truncated || sections.some((section) => section.truncated),
  };
}

/**
 * `traj.record`: the full text of one record, capped. The inspector asks for
 * this when a row is selected, so the snapshot stays small enough to be re-sent
 * on every turn end.
 */
async function loadRecord(payload) {
  const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId.trim() : "";
  if (sessionId === "") throw new Error("traj.record requires a non-empty sessionId");
  const recordId = typeof payload?.recordId === "string" ? payload.recordId.trim() : "";
  if (recordId === "") throw new Error("traj.record requires a non-empty recordId");

  const details = await readSessionLogDetails(sessionId);
  if (details === undefined || details.available !== true) {
    return { sessionId, recordId, available: false };
  }

  // A compaction row lives in `extra`, everything else in `byId`.
  const extra = Array.isArray(details.extra)
    ? details.extra.find((row) => row.recordId === recordId)
    : undefined;
  if (extra !== undefined) {
    const content = capText(extra.content, MAX_FIELD_CHARS);
    return {
      sessionId,
      recordId,
      available: true,
      kind: extra.kind,
      content: content.text,
      contentTruncated: content.truncated,
      thinking: "",
      thinkingTruncated: false,
      tool: null,
      error: null,
      prompt: promptForRecord(details, extra.timestamp),
    };
  }

  const detail = details.byId.get(recordId);
  if (detail === undefined) {
    return { sessionId, recordId, available: false };
  }

  const content = capText(detail.text, MAX_FIELD_CHARS);
  const thinking = capText(detail.thinking, MAX_FIELD_CHARS);
  const errorText =
    detail.error === null || detail.error === undefined ? "" : JSON.stringify(detail.error);
  const error = capText(errorText, MAX_FIELD_CHARS);
  const call = Array.isArray(detail.tools) && detail.tools.length > 0 ? detail.tools[0] : undefined;
  let tool = null;
  if (call !== undefined) {
    const args = capJson(call.args, MAX_FIELD_CHARS);
    const result = capJson(call.result, MAX_FIELD_CHARS);
    tool = {
      callId: call.callId ?? null,
      name: call.name ?? null,
      status: call.status ?? null,
      durationMs: call.durationMs ?? null,
      completedAt: call.completedAt ?? null,
      args: args.value,
      argsTruncated: args.truncated,
      result: result.value,
      resultTruncated: result.truncated,
    };
  }
  return {
    sessionId,
    recordId,
    available: true,
    kind: String(detail.role ?? ""),
    content: content.text,
    contentTruncated: content.truncated,
    thinking: thinking.text,
    thinkingTruncated: thinking.truncated,
    tool,
    error: error.text === "" ? null : error.text,
    prompt: promptForRecord(details, detail.timestamp),
  };
}

/**
 * Prompt anatomy without the prompts: id, time, length and the section labels.
 * The inspector renders this immediately and fills in the body from
 * `traj.record`.
 */
function promptMetadata(details) {
  if (details === undefined || details.available !== true) return [];
  return (Array.isArray(details.prompts) ? details.prompts : []).map((prompt) => ({
    messageId: prompt.messageId,
    timestamp: Number.isFinite(prompt.timestamp) ? prompt.timestamp : null,
    beforeMessageId: prompt.beforeMessageId ?? null,
    length: num(prompt.length),
    hash: String(prompt.hash ?? ""),
    sections: (Array.isArray(prompt.sections) ? prompt.sections : []).map((section) => ({
      id: section.id,
      label: section.label,
      length: num(section.length),
    })),
  }));
}

/**
 * Project host rows into the ledger shapes the view renders, enriched with
 * whatever the session JSONL could tell us about each record.
 *
 * @param meta     `pi.session.get` result
 * @param messages `pi.session.listMessages` items, ascending
 * @param turns    `pi.usage.listTurns` rows
 * @param extra    { notes, moreMessages, details } from the JSONL reader
 */
function project(meta, messages, turns, extra = {}) {
  // `session.get` returns `{ sessionId, ... }` on the facade this plugin talks
  // to, but the app's internal one returns `{ id, ... }`; String(undefined) then
  // rendered as the literal "undefined" in the header.
  const sessionKey = String(meta?.sessionId ?? meta?.id ?? "");
  const sortedTurns = [...turns].sort((left, right) => left.startedAt - right.startedAt);
  const details = extra.details;
  const byId = details !== undefined && details.available === true ? details.byId : new Map();

  const records = messages.map((message, index) => {
    const messageId = String(message.id ?? `${index}`);
    const detail = byId.get(messageId);
    // Host row first, then the JSONL: the old ternary read `message.createdAt`
    // in both arms, so the per-record JSONL time was never considered.
    const timestamp = hostTimestamp(message.createdAt) ?? detail?.timestamp ?? null;
    const role = String(message.role ?? detail?.role ?? "unknown");
    const tool = message.tool;
    const turn = findTurn(sortedTurns, timestamp);

    // Fall back to the host projection when the JSONL has nothing for this id.
    // The body only feeds the one-line summary here and is never carried on the
    // row: it leaves the process through `traj.record`, on demand, capped.
    const content = detail !== undefined && detail.text !== ""
      ? detail.text
      : String(message.content ?? "");

    const toolCall = detail !== undefined && detail.tools.length > 0 ? detail.tools[0] : undefined;
    // Cheap facts only. `args` / `result` are the biggest fields in the log and
    // they belong to `traj.record`, not to the row that is refetched every turn.
    const toolInfo = tool === undefined && toolCall === undefined
      ? undefined
      : {
          name: tool?.name ?? toolCall?.name ?? detail?.toolName ?? null,
          callId: tool?.callId ?? toolCall?.callId ?? null,
          status: tool?.status ?? toolCall?.status ?? detail?.status ?? null,
          durationMs: toolCall?.durationMs ?? null,
          completedAt: toolCall?.completedAt ?? null,
        };

    return {
      index: index + 1,
      recordId: messageId,
      kind: role === "tool" ? "tool" : role,
      role,
      timestamp: Number.isFinite(timestamp) ? timestamp : null,
      summary: summarize(role, content, toolInfo),
      contentTruncated: message.contentTruncated === true,
      turnId: turn === undefined ? null : String(turn.turnId),
      // Per-record facts, only available from the session JSONL.
      durationMs: detail?.durationMs ?? null,
      usage: detail?.usage ?? null,
      modelId: detail?.modelId ?? null,
      providerId: detail?.providerId ?? null,
      // Booleans, so the inspector knows there is more to fetch.
      hasThinking: typeof detail?.thinking === "string" && detail.thinking !== "",
      hasError: detail?.error !== null && detail?.error !== undefined,
      agentName: detail?.agentName ?? null,
      ...(toolInfo === undefined ? {} : { tool: toolInfo }),
    };
  });

  // Compaction rows live only in the log; splice them into the ledger.
  if (details !== undefined && details.available === true) {
    for (const row of details.extra) {
      records.push({
        index: 0,
        recordId: row.recordId,
        kind: row.kind,
        role: "system",
        timestamp: row.timestamp,
        summary: row.summary,
        contentTruncated: false,
        turnId: null,
        durationMs: null,
        usage: null,
        modelId: null,
        providerId: null,
        hasThinking: false,
        hasError: false,
        agentName: null,
      });
    }
  }

  // Chronological order and the 1-based index are not a detail of the log
  // adapter: a host-only snapshot has to come out in the same order, with the
  // undated rows last (README: "undated rows come last"). Sorting only when
  // details were available left host-only ledgers with undated rows first and
  // an index that no longer matched the order on screen.
  // `Array.prototype.sort` is stable, so equal timestamps keep host order.
  records.sort(compareTimestamps);
  records.forEach((record, index) => {
    record.index = index + 1;
  });

  const turnRows = sortedTurns.map((turn, index) => ({
    index: index + 1,
    turnId: String(turn.turnId),
    startedAt: turn.startedAt,
    endedAt: turn.endedAt,
    durationMs: Math.max(0, turn.endedAt - turn.startedAt),
    model:
      turn.providerId === null || turn.providerId === undefined ||
      turn.modelId === null || turn.modelId === undefined
        ? null
        : `${turn.providerId}/${turn.modelId}`,
    usage: {
      input: num(turn.inputTokens),
      output: num(turn.outputTokens),
      cacheRead: num(turn.cacheReadTokens),
      cacheWrite: num(turn.cacheWriteTokens),
      reasoning: num(turn.reasoningTokens),
    },
  }));

  const totals = turnRows.reduce(
    (accumulator, turn) => {
      accumulator.input += turn.usage.input;
      accumulator.output += turn.usage.output;
      accumulator.cacheRead += turn.usage.cacheRead;
      accumulator.cacheWrite += turn.usage.cacheWrite;
      accumulator.reasoning += turn.usage.reasoning;
      accumulator.durationMs += turn.durationMs;
      return accumulator;
    },
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, durationMs: 0 },
  );

  // Reconstruct every tool call's real [start, end] interval. `createdAt` is the
  // dispatch time (verified: it equals completedAt - durationMs), so two calls
  // that overlap in the data were genuinely concurrent — which is why "reading
  // 9 files" can append several rows in the same instant.
  const spans = collectToolSpans(records);

  return {
    header: {
      sessionId: sessionKey,
      title: String(meta.title ?? ""),
      source: String(meta.source ?? ""),
      originKind: String(meta.originKind ?? ""),
      projectPath: meta.projectPath ?? null,
      messageCount: num(meta.messageCount),
      createdAt: String(meta.createdAt ?? ""),
      updatedAt: String(meta.updatedAt ?? ""),
    },
    records,
    turns: turnRows,
    // Metadata only. Every prompt body is the whole system prompt, repeated for
    // each snapshot, and it is re-sent on every turn end; the inspector asks
    // `traj.record` for the body of the record it is showing instead.
    prompts: promptMetadata(details),
    totals: {
      records: records.length,
      tools: records.filter((record) => record.kind === "tool").length,
      turns: turnRows.length,
      compactions: details !== undefined && details.available === true ? details.extra.length : 0,
      prompts: details !== undefined && details.available === true ? details.prompts.length : 0,
      usage: totals,
      recordUsage: records.reduce(
        (accumulator, record) => {
          if (record.usage === null) return accumulator;
          accumulator.input += record.usage.input ?? 0;
          accumulator.output += record.usage.output ?? 0;
          accumulator.cacheRead += record.usage.cacheRead ?? 0;
          accumulator.cacheWrite += record.usage.cacheWrite ?? 0;
          accumulator.reasoning += record.usage.reasoning ?? 0;
          if (record.usage.cost !== null) {
            accumulator.cost += record.usage.cost?.total ?? 0;
          }
          return accumulator;
        },
        { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0 },
      ),
      toolDurationMs: records.reduce(
        (accumulator, record) => accumulator + (record.tool?.durationMs ?? 0),
        0,
      ),
      // Concurrency accounting. Each tool call knows when it started (its
      // message's createdAt) and how long it ran, so overlapping calls can be
      // reconstructed exactly instead of inferred from write order.
      toolSpans: spans,
      peakToolConcurrency: peakConcurrency(spans),
    },
    notes: Array.isArray(extra.notes) ? extra.notes : [],
    truncated: extra.moreMessages === true,
    pageSize: Number(extra.pageSize) > 0 ? Number(extra.pageSize) : 250,
    // Which log answered: the workbench keeps it in memory, the native host on
    // disk. Reporting "jsonl" for the in-memory log made diagnostics lie.
    source:
      details === undefined || details.available !== true
        ? "host"
        : details.file === "workbench-log"
          ? "workbench"
          : "jsonl",
    stamp: extra.stamp !== undefined ? extra.stamp : readStamp(sessionKey),
  };
}

/**
 * Turn tool records into real time intervals.
 *
 * `record.timestamp` is the tool call's dispatch time and `durationMs` is how
 * long it ran, so [start, start + duration] is the call's actual occupancy.
 *
 * @returns {Array<{recordId:string,name:string,start:number,end:number,durationMs:number,lane:number}>}
 */
function collectToolSpans(records) {
  const spans = [];
  for (const record of records) {
    const tool = record.tool;
    if (tool === undefined || tool === null) continue;
    const duration = typeof tool.durationMs === "number" && tool.durationMs >= 0 ? tool.durationMs : 0;
    const start = typeof record.timestamp === "number" && record.timestamp > 0 ? record.timestamp : null;
    if (start === null) continue;
    spans.push({
      recordId: record.recordId,
      name: tool.name ?? "tool",
      status: tool.status ?? null,
      start,
      end: start + duration,
      durationMs: duration,
      lane: 0,
    });
  }
  spans.sort((left, right) => left.start - right.start || left.end - right.end);

  // Assign each span to the first lane whose previous span already ended. Two
  // spans in one lane never overlap; spans sharing a time window land in
  // different lanes, which is exactly the parallel structure of the run.
  const laneEnds = [];
  for (const span of spans) {
    let lane = laneEnds.findIndex((end) => end <= span.start);
    if (lane === -1) {
      lane = laneEnds.length;
      laneEnds.push(span.end);
    } else {
      laneEnds[lane] = span.end;
    }
    span.lane = lane;
  }
  return spans;
}

/**
 * Largest number of tool calls running at the same instant.
 *
 * Sweep line over the sorted event points: `+1` at a span's start, `-1` at its
 * end, ends before starts at the same millisecond so the interval stays
 * half-open like the `start <= t < end` definition it replaces. The pairwise
 * scan this replaces was O(n^2) — 156 ms of a 364 ms snapshot at 5000 spans.
 */
function peakConcurrency(spans) {
  if (!Array.isArray(spans) || spans.length === 0) return 0;
  const events = [];
  for (const span of spans) {
    if (!Number.isFinite(span.start) || !Number.isFinite(span.end)) continue;
    events.push({ at: span.start, delta: 1 }, { at: span.end, delta: -1 });
  }
  // Ends first at an equal timestamp: a span that ends at t is not running at t.
  events.sort((left, right) => left.at - right.at || left.delta - right.delta);
  let running = 0;
  let peak = 0;
  for (const event of events) {
    running += event.delta;
    if (running > peak) peak = running;
  }
  return peak;
}

/**
 * The turn a record belongs to: the one whose [startedAt, endedAt] window
 * contains it, else the nearest one within `maxGapMs`. pi writes the user
 * message a few milliseconds before the turn opens, so an exact-window-only
 * match left the first record of every conversation unattributed.
 */
function findTurn(turns, timestamp, maxGapMs = NEAREST_TURN_GAP_MS) {
  if (!Number.isFinite(timestamp) || timestamp === 0) return undefined;
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    if (timestamp >= turn.startedAt && timestamp <= turn.endedAt) return turn;
  }
  let nearest;
  let nearestGap = Number.POSITIVE_INFINITY;
  for (const turn of turns) {
    const gap =
      timestamp < turn.startedAt
        ? turn.startedAt - timestamp
        : timestamp - turn.endedAt;
    if (gap >= 0 && gap < nearestGap) {
      nearestGap = gap;
      nearest = turn;
    }
  }
  return nearestGap <= maxGapMs ? nearest : undefined;
}

/** Milliseconds for a host timestamp field, or null when it has none. */
function hostTimestamp(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value === "string" && value !== "") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

/** Chronological order, with records that have no usable timestamp last. */
function compareTimestamps(left, right) {
  const a = Number.isFinite(left.timestamp) ? left.timestamp : Number.POSITIVE_INFINITY;
  const b = Number.isFinite(right.timestamp) ? right.timestamp : Number.POSITIVE_INFINITY;
  return a - b;
}

function num(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function summarize(role, content, tool) {
  if (role === "tool" && tool !== undefined) {
    const name = tool?.name ?? "tool";
    const status = tool?.status ?? "?";
    const duration = typeof tool?.durationMs === "number" && tool.durationMs > 0
      ? ` · ${formatDuration(tool.durationMs)}`
      : "";
    return `${name} · ${status}${duration}`;
  }
  const text = String(content ?? "").replace(/\s+/g, " ").trim();
  if (text === "") return "(empty)";
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.round((ms % 60000) / 1000);
  return `${minutes}m${String(seconds).padStart(2, "0")}s`;
}

module.exports = { onLoad, onUnload, onPanelInvoke, project, peakConcurrency, MAX_LIST_PAGES };