/**
 * Shared aggregation layer for the Usage Dashboard plugin.
 *
 * The same file is required by the plugin process (main.js) and loaded as a
 * plain script by the panel, so a number shown on screen and a number computed
 * in the plugin can never drift apart. The module is a pure function layer:
 * turns in, cube out, no host access, no clock reads (time is always injected).
 *
 * Aggregation contract (v3.1, this plugin's own accounting):
 *   - Headline tokens = inputTokens + outputTokens. Cache reads, cache writes
 *     and reasoning are diagnostic figures only and never enter the headline.
 *   - Day keys are local-calendar days (YYYY-MM-DD) taken from `endedAt`,
 *     because the reader runs on the same machine as the conversations. An
 *     ISO-UTC key would shift early-morning turns into the previous column.
 *   - A day is "active" when its headline total is > 0. Streaks (v1, simple):
 *     the current streak counts consecutive active days ending today, or
 *     ending yesterday when today is not active yet; the longest streak is the
 *     longest run anywhere in history. Any gap of one day breaks a run.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.UsageDashboardAggregate = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const SCHEMA_VERSION = 1;
  const DAY_MS = 86_400_000;
  /** Model id used when a turn arrives without one. Localized in the panel. */
  const UNKNOWN_MODEL = "unknown";
  /** Sessions ranked in the panel; the cube keeps the top 8 by headline. */
  const TOP_SESSIONS = 8;
  /** Donut slices drawn before everything else collapses into "other". */
  const TOP_MODELS_DRAWN = 6;
  /**
   * Ceiling for every counter. An absurd figure must not push a total past
   * Number.MAX_SAFE_INTEGER: that serialises to `null` in plugin settings, and
   * the panel's `isCube` then rejects the whole cube.
   */
  const MAX_COUNT = Math.floor(Number.MAX_SAFE_INTEGER / 4);
  /**
   * Ceiling for timestamps (2100-01-01T00:00:00Z). Anything beyond it would
   * yield a day key such as "NaN-NaN-NaN" and land in `daily`/`peakDay`.
   */
  const MAX_TIMESTAMP = 4_102_444_800_000;
  /** Longest text field copied out of a turn into the published cube. */
  const MAX_TEXT = 120;
  /** Session-id prefix used in the Top-sessions list, grown only on collision. */
  const SESSION_PREFIX = 8;

  function count(value) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) return 0;
    return parsed > MAX_COUNT ? MAX_COUNT : parsed;
  }

  /**
   * Saturating sum for accumulated totals. Clamping each turn is not enough:
   * three turns at the per-field ceiling add up past 2^53, where a double can
   * no longer count by one (`total + 1 - total` was 2), so the published
   * headline stopped being an exact count of the turns behind it.
   */
  function addCount(total, value) {
    return count(total + value);
  }

  /** Epoch-ms timestamp from a source field; 0 when it cannot be a real date. */
  function timestamp(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 && parsed <= MAX_TIMESTAMP ? Math.floor(parsed) : 0;
  }

  /** Trimmed, length-bounded text copied out of a source field. */
  function text(value, limit = MAX_TEXT) {
    const trimmed = String(value ?? "").trim();
    return trimmed.length > limit ? trimmed.slice(0, limit) : trimmed;
  }

  /** Generated-id prefix; the budget below reserves room for it. */
  const TURN_ID_PREFIX = "turn:";

  /** Deterministic 32-bit FNV-1a digest, base36 — a short session fingerprint. */
  function digest(value) {
    let hash = 0x811c9dc5;
    const source = String(value ?? "");
    for (let index = 0; index < source.length; index += 1) {
      hash ^= source.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(36);
  }

  /**
   * Identity for a turn the host did not identify, built from source fields
   * only: a page or window index shifts whenever a host re-serves a turn at a
   * seam, which is exactly what this id has to survive.
   *
   * The result is bounded by MAX_TEXT because `aggregateCube` normalises the
   * turn once more. An id longer than the text ceiling lost its timestamps in
   * that second pass, so two turns of a long-named session collapsed onto one
   * id and the duplicate was dropped. The session part is budgeted instead, and
   * a digest of the full id keeps two sessions that share a prefix apart.
   */
  function fallbackTurnId(sessionId, startedAt, endedAt) {
    const suffix = `:${startedAt}:${endedAt}:${digest(sessionId)}`;
    const budget = MAX_TEXT - TURN_ID_PREFIX.length - suffix.length;
    const head = budget > 0 ? sessionId.slice(0, budget) : "";
    return `${TURN_ID_PREFIX}${head}${suffix}`;
  }

  /**
   * Labels for the Top-sessions list: an 8-character session-id prefix, grown
   * in 4-character steps only as far as needed when several ids share it, so
   * two rows can never render as the same label.
   */
  function sessionLabels(ids) {
    const lengths = new Map();
    for (const id of ids) {
      let length = Math.min(SESSION_PREFIX, id.length);
      while (
        length < id.length &&
        ids.some((other) => other !== id && other.startsWith(id.slice(0, length)))
      ) {
        length += 4;
      }
      lengths.set(id, Math.min(length, id.length));
    }
    return (id) => id.slice(0, lengths.get(id) ?? SESSION_PREFIX);
  }

  function pad2(value) {
    return String(value).padStart(2, "0");
  }

  /** Local-calendar day key from an epoch-ms timestamp. */
  function dayKeyFromTimestamp(timestamp) {
    const date = new Date(timestamp);
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  }

  function dayKeyFromDate(date) {
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  }

  /** Parse `YYYY-MM-DD` into a local-midnight Date (never `new Date(key)`,
   *  which parses as UTC midnight and re-shifts through the local zone). */
  function dateFromDayKey(key) {
    const [year, month, day] = String(key).split("-").map(Number);
    return new Date(year, (month || 1) - 1, day || 1);
  }

  /** Local-timezone day shift; `setDate` normalises month/year rollover. */
  function shiftDayKey(key, days) {
    const date = dateFromDayKey(key);
    date.setDate(date.getDate() + days);
    return dayKeyFromDate(date);
  }

  function todayKey() {
    return dayKeyFromDate(new Date());
  }

  /** Whole days between two day keys (positive when `toKey` is later). */
  function daysBetweenKeys(fromKey, toKey) {
    const from = dateFromDayKey(fromKey);
    const to = dateFromDayKey(toKey);
    return Math.round((to.getTime() - from.getTime()) / DAY_MS);
  }

  /**
   * Streaks over daily rows. v1 rule: activity is a day with headline > 0;
   * the current streak anchors on today and falls back to yesterday, so a
   * morning check does not read "streak broken" before the first coffee.
   */
  function streakFromDays(daily, today) {
    const active = new Set(
      (Array.isArray(daily) ? daily : [])
        .filter((day) => count(day && day.tokens) > 0)
        .map((day) => day.date),
    );
    if (!active.size) return { current: 0, longest: 0, includesToday: false };

    let current = 0;
    let includesToday = false;
    const cursor = dateFromDayKey(today);
    if (active.has(dayKeyFromDate(cursor))) {
      includesToday = true;
    } else {
      cursor.setDate(cursor.getDate() - 1);
    }
    while (active.has(dayKeyFromDate(cursor))) {
      current += 1;
      cursor.setDate(cursor.getDate() - 1);
    }

    const keys = [...active].sort();
    let longest = 0;
    let run = 0;
    let previous = null;
    for (const key of keys) {
      run = previous && daysBetweenKeys(previous, key) === 1 ? run + 1 : 1;
      if (run > longest) longest = run;
      previous = key;
    }
    return { current, longest, includesToday };
  }

  /** Headline figure for one turn: input + output, nothing else. */
  function headlineOf(turn) {
    return count(turn && turn.inputTokens) + count(turn && turn.outputTokens);
  }

  /** Defensive copy of one host turn; hostile or missing fields become 0/"".
   *  Text is trimmed and bounded, timestamps must be plausible, and counters
   *  are clamped — everything in the result ends up in the published cube. */
  function normalizeTurn(turn) {
    const source = turn && typeof turn === "object" ? turn : {};
    const sessionId = text(source.sessionId);
    const startedAt = timestamp(source.startedAt);
    const endedAt = timestamp(source.endedAt) || startedAt;
    const turnId = text(source.turnId);
    return {
      // The fallback identity is generated from source fields and already
      // fits the text ceiling, so the second normalisation pass leaves it
      // untouched; see `fallbackTurnId`.
      turnId: turnId || fallbackTurnId(sessionId, startedAt, endedAt),
      sessionId,
      sessionTitle: text(source.sessionTitle),
      projectId: text(source.projectId),
      providerId: text(source.providerId),
      modelId: text(source.modelId),
      startedAt,
      endedAt,
      inputTokens: count(source.inputTokens),
      outputTokens: count(source.outputTokens),
      cacheReadTokens: count(source.cacheReadTokens),
      cacheWriteTokens: count(source.cacheWriteTokens),
      reasoningTokens: count(source.reasoningTokens),
    };
  }

  function emptyCube(nowMs) {
    return {
      schemaVersion: SCHEMA_VERSION,
      generatedAt: nowMs,
      cards: {
        totalTokens: 0,
        turnCount: 0,
        sessionCount: 0,
        peakDay: null,
        currentStreak: 0,
        longestStreak: 0,
        streakIncludesToday: false,
      },
      daily: [],
      dailyByModel: [],
      models: [],
      topSessions: [],
      diagnostics: { cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
      depth: { firstEndedAt: 0, lastEndedAt: 0, activeDays: 0 },
    };
  }

  function isCube(value) {
    return Boolean(
      value &&
        typeof value === "object" &&
        Number(value.schemaVersion) === SCHEMA_VERSION &&
        Array.isArray(value.daily) &&
        Array.isArray(value.models) &&
        value.cards &&
        typeof value.cards.totalTokens === "number",
    );
  }

  /**
   * Aggregate normalized turns into the published cube.
   *
   * @param turns raw turn objects from the host's listTurns (deduped already,
   *   but a second belt-and-braces dedupe by turnId happens here)
   * @param nowMs injected clock so "today" and the streaks are testable
   */
  function aggregateCube(turns, nowMs) {
    const cube = emptyCube(nowMs);
    const rows = (Array.isArray(turns) ? turns : []).map(normalizeTurn);
    const seen = new Set();

    const dailyMap = new Map(); // date -> { tokens, turns }
    const dailyModelMap = new Map(); // date -> Map(modelId -> tokens)
    const modelMap = new Map(); // modelId -> tokens
    const sessions = new Map(); // sessionId -> aggregate

    for (const turn of rows) {
      if (seen.has(turn.turnId)) continue;
      seen.add(turn.turnId);
      if (turn.endedAt <= 0) continue;

      const headline = headlineOf(turn);
      cube.cards.turnCount += 1;
      cube.cards.totalTokens = addCount(cube.cards.totalTokens, headline);
      cube.diagnostics.cacheReadTokens = addCount(cube.diagnostics.cacheReadTokens, turn.cacheReadTokens);
      cube.diagnostics.cacheWriteTokens = addCount(cube.diagnostics.cacheWriteTokens, turn.cacheWriteTokens);
      cube.diagnostics.reasoningTokens = addCount(cube.diagnostics.reasoningTokens, turn.reasoningTokens);
      if (cube.depth.firstEndedAt === 0 || turn.endedAt < cube.depth.firstEndedAt) {
        cube.depth.firstEndedAt = turn.endedAt;
      }
      if (turn.endedAt > cube.depth.lastEndedAt) cube.depth.lastEndedAt = turn.endedAt;

      const date = dayKeyFromTimestamp(turn.endedAt);
      const day = dailyMap.get(date) || { tokens: 0, turns: 0 };
      day.tokens = addCount(day.tokens, headline);
      day.turns += 1;
      dailyMap.set(date, day);

      const modelId = turn.modelId || UNKNOWN_MODEL;
      modelMap.set(modelId, addCount(modelMap.get(modelId) || 0, headline));
      const byModel = dailyModelMap.get(date) || new Map();
      byModel.set(modelId, addCount(byModel.get(modelId) || 0, headline));
      dailyModelMap.set(date, byModel);

      const sessionKey = turn.sessionId || `turn:${turn.turnId}`;
      const session = sessions.get(sessionKey) || {
        sessionId: sessionKey,
        sessionTitle: turn.sessionTitle,
        tokens: 0,
        turnCount: 0,
        lastEndedAt: 0,
      };
      session.tokens = addCount(session.tokens, headline);
      session.turnCount += 1;
      if (!session.sessionTitle && turn.sessionTitle) session.sessionTitle = turn.sessionTitle;
      if (turn.endedAt > session.lastEndedAt) session.lastEndedAt = turn.endedAt;
      sessions.set(sessionKey, session);
    }

    cube.cards.sessionCount = sessions.size;
    cube.depth.activeDays = dailyMap.size;

    // Daily series, ascending. Local day keys compare correctly as strings.
    cube.daily = [...dailyMap.entries()]
      .map(([date, day]) => ({ date, tokens: day.tokens, turns: day.turns }))
      .sort((left, right) => (left.date < right.date ? -1 : left.date > right.date ? 1 : 0));

    cube.dailyByModel = [...dailyModelMap.entries()]
      .flatMap(([date, byModel]) =>
        [...byModel.entries()].map(([modelId, tokens]) => ({ date, modelId, tokens })),
      )
      .sort((left, right) =>
        left.date < right.date ? -1 : left.date > right.date ? 1 : left.modelId < right.modelId ? -1 : 1,
      );

    const total = cube.cards.totalTokens;
    cube.models = [...modelMap.entries()]
      .map(([modelId, tokens]) => ({
        modelId,
        tokens,
        share: total > 0 ? Math.round((tokens / total) * 1000) / 10 : 0,
      }))
      .sort((left, right) => right.tokens - left.tokens);

    const ranked = [...sessions.values()]
      .sort((left, right) => right.tokens - left.tokens)
      .slice(0, TOP_SESSIONS);
    const label = sessionLabels(ranked.map((session) => session.sessionId));
    cube.topSessions = ranked.map((session) => ({
      sessionId: label(session.sessionId),
      sessionTitle: session.sessionTitle,
      tokens: session.tokens,
      turnCount: session.turnCount,
      lastEndedAt: session.lastEndedAt,
    }));

    const peak = cube.daily.reduce(
      (best, day) => (day.tokens > best.tokens ? { date: day.date, tokens: day.tokens } : best),
      { date: null, tokens: 0 },
    );
    cube.cards.peakDay = peak.tokens > 0 ? peak : null;

    const streak = streakFromDays(cube.daily, dayKeyFromTimestamp(nowMs));
    cube.cards.currentStreak = streak.current;
    cube.cards.longestStreak = streak.longest;
    cube.cards.streakIncludesToday = streak.includesToday;

    return cube;
  }

  return {
    SCHEMA_VERSION,
    DAY_MS,
    UNKNOWN_MODEL,
    TOP_SESSIONS,
    TOP_MODELS_DRAWN,
    MAX_COUNT,
    MAX_TEXT,
    MAX_TIMESTAMP,
    SESSION_PREFIX,
    aggregateCube,
    count,
    dayKeyFromDate,
    dayKeyFromTimestamp,
    dateFromDayKey,
    daysBetweenKeys,
    headlineOf,
    isCube,
    normalizeTurn,
    sessionLabels,
    shiftDayKey,
    streakFromDays,
    text,
    timestamp,
    todayKey,
  };
});
