"use strict";

/**
 *
 *
 *
 *
 *
 *
 */

const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createAuth } = require("./lib/oauth");
const { recommendAccounts } = require("./lib/recommendations");
const { nextDelayMs, backoffDelayMs } = require("./lib/refresh-policy.cjs");
const crypto = require("node:crypto");
const { createCooldownLedger } = require("./lib/cooldown-ledger.cjs");

// Only digests and deadlines are retained; credentials never become map keys or diagnostics.
const cooldowns = new Map();
const pendingRequests = new Map();
const MAX_TRACKED_REQUESTS = 1024;
function requestDigest(request) {
  const headers = Object.entries(request.headers || {}).map(([key, value]) => [key.toLowerCase(), String(value)]).sort((a, b) => a[0].localeCompare(b[0]));
  return crypto.createHash("sha256").update(JSON.stringify([request.url, request.method, headers, request.body ?? null])).digest("hex");
}
function retryAfterMs(headers, now) {
  const item = Object.entries(headers || {}).find(([name]) => name.toLowerCase() === "retry-after");
  const value = item && String(item[1]).trim();
  if (!value) return null;
  if (/^\d+$/.test(value)) {
    const ms = Number(value) * 1000;
    return Number.isFinite(ms) ? Math.min(ms, Number.MAX_SAFE_INTEGER - now) : null;
  }
  const time = Date.parse(value);
  return Number.isFinite(time) ? Math.max(0, time - now) : null;
}
function cooldownError(retryAt, status = 429) {
  return Object.assign(new Error("Provider cooldown is active; retry after the server deadline."), { code: "HTTP_ERROR", status, retryAt });
}

const REQUEST_TIMEOUT_MS = 8_000;
const CACHE_TTL_MS = 60_000;
const MAX_CREDENTIAL_BYTES = 256 * 1024;
const MIN_REFRESH_SECONDS = 30;
const MAX_REFRESH_SECONDS = 3600;

let cache = null; // { at: number, snapshot: object }
let cacheEpoch = 0;
let auth;
function invalidateCache() { cache = null; cacheEpoch += 1; }
function getAuth() {
  if (!auth) auth = createAuth({
    plugin: { getDataPath: () => pi.plugin.getDataPath() },
    net: { fetch: (input) => pi.net.fetch(input) },
    shell: { openExternal: (url) => pi.shell.openExternal(url) },
  }, { onChange: invalidateCache });
  return auth;
}

async function resolveCredential(settings, vendor, cli) {
  const supplied = settingsToken(settings, vendor);
  if (supplied) {
    const entry = settings.credentials?.[vendor];
    const accountId = typeof entry?.accountId === "string" ? entry.accountId : null;
    return { token: supplied, accountId, source: "settings" };
  }
  return settings.autoDetect ? await cli() : null;
}


const DEFAULT_SETTINGS = {
  autoDetect: true,
  demoMode: false,
  refreshSeconds: 300,
  adaptiveRefresh: false,
  credentials: {},
  sources: [],
  accounts: [],
};

function parseJsonSetting(value, fallback) {
  if (value == null) return fallback;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

async function getSettings() {
  let raw = {};
  try {
    raw = (await pi.plugin.getSettings()) ?? {};
  } catch {
    raw = {};
  }
  const seconds = Number(raw.refreshSeconds);
  const refreshSeconds =
    Number.isFinite(seconds) && seconds >= MIN_REFRESH_SECONDS && seconds <= MAX_REFRESH_SECONDS
      ? Math.round(seconds)
      : DEFAULT_SETTINGS.refreshSeconds;
  const credentials = parseJsonSetting(raw.credentials, {});
  const sources = parseJsonSetting(raw.sources, []);
  const accounts = parseJsonSetting(raw.accounts, []);
  return {
    autoDetect: raw.autoDetect !== false,
    demoMode: raw.demoMode === true,
    refreshSeconds,
    adaptiveRefresh: raw.adaptiveRefresh === true,
    credentials: credentials && typeof credentials === "object" ? credentials : {},
    sources: Array.isArray(sources) ? sources : [],
    accounts: Array.isArray(accounts) ? accounts : [],
  };
}

function settingsToken(settings, vendorId) {
  const entry = settings.credentials?.[vendorId];
  if (typeof entry === "string" && entry.trim()) return entry.trim();
  if (entry && typeof entry === "object") {
    const t = entry.token ?? entry.apiKey ?? entry.accessToken;
    if (typeof t === "string" && t.trim()) return t.trim();
  }
  return null;
}


function num(value) {
  // `Number(null)` and `Number("")` are both 0, so an absent value would be
  // published as a real zero: a window with no usage shows "0 % used /
  // 100 % remaining", a missing reset reads as "resets now", an unknown
  // duration becomes 0 minutes. Absent must stay absent and reach the callers
  // as `null`, so each one can decide what "unknown" means.
  if (value === null || value === undefined) return null;
  if (typeof value === "string" && !value.trim()) return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function clampPercent(value) {
  const n = num(value);
  if (n === null) return null;
  return Math.min(100, Math.max(0, n));
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function isoOrNull(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof value !== "string" || !value.trim()) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

async function readJsonFile(file) {
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > MAX_CREDENTIAL_BYTES) return null;
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return null;
  }
}

function hasFetch() {
  return typeof pi?.net?.fetch === "function";
}

/**
 * The host refuses a request whose host is not in `manifest.net.domains`, and
 * that refusal reaches us as a thrown `net.fetch` error. Reporting it as a
 * generic network failure sends the user hunting for an offline problem instead
 * of fixing the source URL, so the host's own code/message decides the wording.
 */
const ALLOWLIST_HINT =
  /domain|host not|allow-?list|not allowed|not permitted|permission|eacces|eperm|白名单|域名|权限/i;

function hostOf(url) {
  try {
    return new URL(String(url)).host || null;
  } catch {
    return null;
  }
}

function fetchError(url, cause) {
  const detail = `${cause?.code ?? ""} ${cause?.message ?? ""}`.trim();
  if (ALLOWLIST_HINT.test(detail)) {
    const host = hostOf(url);
    return Object.assign(
      new Error(
        `自定义来源${host ? ` ${host}` : ""}不在本插件的网络白名单内，请改用 manifest.json（net.domains）里声明过的域名`,
      ),
      { code: "DOMAIN_NOT_ALLOWED", host },
    );
  }
  return Object.assign(new Error("额度网络请求失败，请检查网络及插件权限后重试"), { code: "NETWORK" });
}

async function httpJson(url, headers, init) {
  if (!hasFetch()) {
    const error = new Error("宿主未提供 net.fetch");
    error.code = "UNSUPPORTED";
    throw error;
  }
  const options = init && typeof init === "object" ? init : {};
  const method = typeof options.method === "string" && options.method ? options.method.toUpperCase() : "GET";
  const request = { url, method, headers, timeoutMs: REQUEST_TIMEOUT_MS };
  if (options.body !== undefined) {
    // A body is sent as text, and only for a non-GET request; a GET carrying a body
    // is rejected by the host, and silently dropping it would look like an empty
    // response rather than a misconfiguration.
    if (method === "GET") throw Object.assign(new Error("GET 请求不能携带 body"), { code: "UNSUPPORTED" });
    request.body = typeof options.body === "string" ? options.body : JSON.stringify(options.body);
    if (!headers || !Object.keys(headers).some((key) => key.toLowerCase() === "content-type")) {
      request.headers = { ...(headers || {}), "content-type": "application/json" };
    }
  }
  const digest = requestDigest(request);
  let ledger = null;
  if (typeof pi?.plugin?.getDataPath === "function") {
    const dir = await pi.plugin.getDataPath();
    if (typeof dir !== "string" || !path.isAbsolute(dir)) throw new Error("Quota cooldown ledger location is invalid.");
    ledger = createCooldownLedger(path.join(dir, "quota-cooldowns.json"));
  }
  // Scope process-local state by the private data directory; the file contains
  // only bounded request digests, statuses and deadlines.
  const key = JSON.stringify([ledger?.file ?? null, digest]);
  const now = Date.now();
  for (const [id, entry] of cooldowns) if (entry.retryAt <= now) cooldowns.delete(id);
  const persisted = ledger?.lookup(digest, now);
  const local = cooldowns.get(key);
  const cooling = persisted && (!local || persisted.retryAt > local.retryAt) ? persisted : local;
  if (cooling) throw cooldownError(cooling.retryAt, cooling.status);
  if (pendingRequests.has(key)) return pendingRequests.get(key);
  if (cooldowns.size + pendingRequests.size >= MAX_TRACKED_REQUESTS) {
    throw Object.assign(new Error("Quota request capacity reached; retry later."), { code: "BUSY" });
  }
  const task = (async () => {
    let response;
    try {
      response = await pi.net.fetch(request);
    } catch (cause) {
      throw fetchError(request.url, cause);
    }
    let retryAt;
    const hint = retryAfterMs(response.headers, Date.now());
    if (response.status === 429 || (response.status === 503 && hint !== null)) {
      retryAt = Math.min(Number.MAX_SAFE_INTEGER, Date.now() + backoffDelayMs(0, undefined, hint));
      cooldowns.set(key, { retryAt, status: response.status });
      if (ledger) {
        try { ledger.record(digest, { retryAt, status: response.status }, Date.now()); }
        catch {
          throw Object.assign(new Error("Quota cooldown ledger could not be saved; polling remains blocked in this process."), { code: "COOLDOWN_STORE", retryAt, status: response.status });
        }
      }
    }
    let data = null;
    try { data = JSON.parse(response.bodyText); } catch { data = null; }
    return { status: response.status, data, bodyText: response.bodyText ?? "", retryAt };
  })();
  pendingRequests.set(key, task);
  try { return await task; }
  finally { if (pendingRequests.get(key) === task) pendingRequests.delete(key); }
}

function friendlyHttpError(label, status, bodyText) {
  if (status === 401 || status === 403) return `${label}: 凭据已失效或无权访问（HTTP ${status}），请重新登录该服务`;
  if (status === 404) return `${label}: 额度接口不存在（HTTP 404）`;
  if (status === 429) return `${label}: 请求过于频繁（HTTP 429），稍后重试`;
  if (status >= 500) return `${label}: 服务端错误（HTTP ${status}）`;
  // Never surface upstream bodies: they may echo an Authorization header.
  return `${label}: 请求失败（HTTP ${status}）`;
}

function errorMessage(error) {
  if (!error) return "未知错误";
  const code = error.code ? `[${error.code}] ` : "";
  const text = typeof error.message === "string" ? error.message : String(error);
  return `${code}${text}`;
}

function httpError(label, response) {
  return Object.assign(new Error(friendlyHttpError(label, response.status, response.bodyText)), {
    code: "HTTP_ERROR",
    status: response.status,
    retryAt: response.retryAt,
  });
}

//

function periodFromMinutes(minutes) {
  const m = num(minutes);
  if (m === null || m <= 0) return "other";
  if (m <= 360) return "session"; // ≤6 小时：5 小时窗口
  if (m <= 1440) return "day";
  if (m <= 11_000) return "week"; // 7 天
  return "month";
}

const PERIOD_LABEL_KEY = {
  session: "window.session",
  day: "window.day",
  week: "window.week",
  month: "window.month",
  credit: "window.credit",
  other: "window.other",
};

/**
 * Period names accepted from a user setting. The panel has a label for each
 * canonical value; the aliases are what people (and the manifest used to) write
 * by hand, so `weekly`/`monthly` must land on `week`/`month` instead of falling
 * through to `other`.
 */
const PERIOD_ALIASES = {
  session: "session",
  day: "day",
  week: "week",
  month: "month",
  credit: "credit",
  other: "other",
  hourly: "session",
  "5h": "session",
  "5-hour": "session",
  "5 hour": "session",
  daily: "day",
  "24h": "day",
  "24-hour": "day",
  weekly: "week",
  "7d": "week",
  "7-day": "week",
  "7 day": "week",
  monthly: "month",
  "30d": "month",
  "30-day": "month",
};

function normalizePeriod(value) {
  if (typeof value !== "string") return null;
  const key = value.trim().toLowerCase();
  if (!key) return null;
  return PERIOD_ALIASES[key] ?? null;
}

function windowFrom({ period, labelKey, windowMinutes, usedPercent, resetsAt, used, limit, unit }) {
  // A window that reports no usage value stays unknown. `windowFrom` returns
  // null so the caller drops it, instead of publishing 0 % used / 100 %
  // remaining for an account that answered with nothing.
  const usedPct = clampPercent(usedPercent);
  if (usedPct === null) return null;
  const shape = {
    period,
    labelKey: labelKey ?? PERIOD_LABEL_KEY[period] ?? PERIOD_LABEL_KEY.other,
    windowMinutes: num(windowMinutes),
    usedPercent: round1(usedPct),
    // The complement is derived from the rounded value so the pair can never sum
    // above 100 (0.05 % used rounds to 0.1 and must leave 99.9, not 100).
    remainingPercent: round1(100 - round1(usedPct)),
    resetsAt: isoOrNull(resetsAt),
  };
  const usedNum = num(used);
  const limitNum = num(limit);
  if (usedNum !== null && limitNum !== null && limitNum > 0) {
    shape.used = round1(usedNum);
    shape.limit = round1(limitNum);
    shape.unit = typeof unit === "string" && unit ? unit : null;
  }
  return shape;
}


const ANTHROPIC_WINDOW_FIELDS = [
  ["five_hour", "session", "window.session", 300],
  ["seven_day", "week", "window.week", 10080],
  ["seven_day_sonnet", "week", "window.week.sonnet", 10080],
  ["seven_day_opus", "week", "window.week.opus", 10080],
  ["seven_day_oauth_apps", "week", "window.week.oauth", 10080],
  ["monthly", "month", "window.month", 43200],
];

function anthropicWindows(data) {
  if (!data || typeof data !== "object") return [];
  const out = [];
  for (const [field, period, labelKey, minutes] of ANTHROPIC_WINDOW_FIELDS) {
    const entry = data[field];
    if (!entry || typeof entry !== "object") continue;
    const built = windowFrom({
      period,
      labelKey,
      windowMinutes: minutes,
      usedPercent: entry.utilization ?? entry.used_percent,
      resetsAt: entry.resets_at ?? entry.resetsAt,
    });
    if (built) {
      built.key = field;
      out.push(built);
    }
  }
  return out;
}

/**
 *   rate_limit.primary_window / secondary_window =
 *   { used_percent, limit_window_seconds, reset_after_seconds, reset_at }
 */
function openAiWindows(data) {
  if (!data || typeof data !== "object") return [];
  const container = data.rate_limit ?? data.rate_limits ?? data.rateLimit ?? data;
  const out = [];
  const push = (raw, fallbackPeriod) => {
    if (!raw || typeof raw !== "object") return;
    const minutes = minutesFrom(raw);
    const period = minutes !== null ? periodFromMinutes(minutes) : fallbackPeriod;
    const resetAtRaw = raw.resets_at ?? raw.resetsAt ?? raw.reset_at ?? raw.resetAt ?? null;
    const afterSeconds = num(
      raw.resets_in_seconds ?? raw.reset_after_seconds ?? raw.reset_in_seconds,
    );
    const resetsAt =
      resetAtRaw === null || resetAtRaw === undefined
        ? afterSeconds !== null
          ? resetRelativeToNow(afterSeconds)
          : null
        : resetAtRaw;
    const built = windowFrom({
      period,
      labelKey: PERIOD_LABEL_KEY[period],
      windowMinutes: minutes,
      usedPercent: raw.used_percent ?? raw.usedPercent ?? raw.utilization,
      resetsAt,
      used: raw.used ?? null,
      limit: raw.limit ?? null,
      unit: raw.unit ?? null,
    });
    if (built) {
      built.key = `${period}-${minutes ?? "x"}`;
      out.push(built);
    }
  };

  push(container.primary_window ?? container.primaryWindow, "session");
  push(container.secondary_window ?? container.secondaryWindow, "week");
  return dedupeWindows(out);
}

function resetRelativeToNow(seconds) {
  // `null * 1000` is 0, which turned a missing reset into "resets now" — and an
  // account whose reset already passed is never recommended again.
  const n = num(seconds);
  return n === null ? null : Date.now() + n * 1000;
}

/**
 * Reset units belong to the leaf field, never to its parents. `quota.reset_in_seconds`
 * is a relative duration, but `quota_seconds.reset_at` is an absolute epoch and
 * used to be published decades into the future because the *parent* name matched
 * the relative heuristic. Only the final path segment decides.
 */
function isRelativeResetField(field) {
  const leaf = String(field ?? "").split(".").pop();
  return /seconds|_in_|_after_/.test(leaf);
}

function dedupeWindows(windows) {
  const seen = new Set();
  return windows.filter((w) => (seen.has(w.key) ? false : (seen.add(w.key), true)));
}

const COPILOT_WINDOW_META = [
  ["premium_interactions", "高级请求", "window.month"],
  ["chat", "聊天", "window.month"],
  ["completions", "代码补全", "window.month"],
];

function copilotWindows(data) {
  if (!data || typeof data !== "object") return [];
  const snapshots = data.quota_snapshots ?? data.quotaSnapshots ?? null;
  if (!snapshots || typeof snapshots !== "object") return [];
  const resetAt = data.quota_reset_date_utc ?? data.quota_reset_date ?? null;
  const out = [];
  for (const [field, label, labelKey] of COPILOT_WINDOW_META) {
    const snap = snapshots[field];
    if (!snap || typeof snap !== "object") continue;
    const remainingPercent = num(snap.percent_remaining ?? snap.percentRemaining);
    const entitlement = num(snap.entitlement);
    const remaining = num(snap.remaining);
    const usedPercent =
      remainingPercent !== null
        ? 100 - remainingPercent
        : entitlement !== null && entitlement > 0 && remaining !== null
          ? ((entitlement - remaining) / entitlement) * 100
          : null;
    if (usedPercent === null) continue;
    const built = windowFrom({
      period: "month",
      labelKey,
      windowMinutes: 43200,
      usedPercent,
      resetsAt: resetAt,
      used: entitlement !== null && remaining !== null ? entitlement - remaining : null,
      limit: entitlement,
      unit: null,
    });
    if (built) {
      built.key = `copilot-${field}`;
      built.customLabel = label;
      out.push(built);
    }
  }
  return out;
}

function openRouterWindows(data) {
  const info = data?.data ?? data;
  if (!info || typeof info !== "object") return [];
  const usage = num(info.usage);
  const limit = num(info.limit);
  const limitRemaining = num(info.limit_remaining ?? info.limitRemaining);
  if (limit === null || limit <= 0) {
    return [];
  }
  const usedPercent = usage !== null ? (usage / limit) * 100 : null;
  const built = windowFrom({
    period: "credit",
    labelKey: "window.credit",
    usedPercent,
    used: usage,
    limit,
    unit: "USD",
  });
  if (!built) return [];
  built.key = "openrouter-credit";
  if (limitRemaining !== null) built.remainingValue = round1(limitRemaining);
  return [built];
}


const USED_FIELDS = ["used_percent", "usedPercent", "utilization", "percent_used", "used_pct"];
const REMAINING_FIELDS = ["percent_remaining", "percentRemaining", "remaining_percent"];
/**
 */
function minutesFrom(source, field) {
  // A field mapped by the user resolves dotted paths exactly like `path` and
  // `remainingField` do; reading `source[field]` dropped `quota.windowMinutes`.
  if (field) return num(pickPath(source, field));
  const minutes = num(source.window_minutes ?? source.windowMinutes);
  if (minutes !== null) return minutes;
  const seconds = num(source.limit_window_seconds ?? source.window_seconds);
  return seconds !== null ? seconds / 60 : null;
}
const RESET_FIELDS = [
  "resets_at",
  "resetsAt",
  "reset_at",
  "resetAt",
  "reset_after_seconds",
  "resets_in_seconds",
  "quota_reset_date_utc",
];

function pickPath(root, dotted) {
  if (!dotted) return root;
  let node = root;
  for (const part of String(dotted).split(".")) {
    if (node == null || typeof node !== "object") return null;
    node = node[part];
  }
  return node ?? null;
}

function firstNumber(source, fields) {
  for (const field of fields) {
    const value = num(source[field]);
    if (value !== null) return value;
  }
  return null;
}

function firstValue(source, fields) {
  for (const field of fields) {
    if (source[field] !== undefined && source[field] !== null) return source[field];
  }
  return null;
}

function periodFromKey(key) {
  const k = String(key ?? "").toLowerCase();
  if (/five|5h|session|primary/.test(k)) return "session";
  if (/seven|7d|week|secondary/.test(k)) return "week";
  if (/month|30d/.test(k)) return "month";
  if (/day|24h/.test(k)) return "day";
  return null;
}

function autoWindows(data, options = {}) {
  const out = [];
  const cap = options.cap ?? 12;
  const walk = (node, keyPath, depth) => {
    if (depth > 4 || out.length >= cap || node == null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${keyPath}.${index}`, depth + 1));
      return;
    }
    const used = firstNumber(node, USED_FIELDS);
    const remaining = firstNumber(node, REMAINING_FIELDS);
    if (used !== null || remaining !== null) {
      const minutes = minutesFrom(node);
      const period =
        (minutes !== null ? periodFromMinutes(minutes) : null) ??
        periodFromKey(keyPath) ??
        periodFromKey(node.type ?? node.name ?? node.id) ??
        "other";
      const resetRaw = firstValue(node, RESET_FIELDS);
      const resetsAt =
        typeof resetRaw === "number" &&
        isRelativeResetField(RESET_FIELDS.find((f) => node[f] === resetRaw))
          ? resetRelativeToNow(resetRaw)
          : resetRaw;
      const built = windowFrom({
        period,
        labelKey: PERIOD_LABEL_KEY[period],
        windowMinutes: minutes,
        usedPercent: used !== null ? used : remaining !== null ? 100 - remaining : null,
        resetsAt,
        used: node.used ?? node.usage ?? null,
        limit: node.limit ?? node.entitlement ?? null,
        unit: node.unit ?? null,
      });
      if (built) {
        built.key = keyPath || `${period}-${out.length}`;
        out.push(built);
        return;
      }
    }
    for (const [childKey, child] of Object.entries(node)) {
      walk(child, keyPath ? `${keyPath}.${childKey}` : childKey, depth + 1);
    }
  };
  walk(data, "", 0);
  return dedupeWindows(out);
}

/**
 * Identity of a mapped window: the selector role and field that produced it,
 * the scale a `remainingField` is read at, and the period it lands in.
 *
 * Keying on the field names alone collided: `usedField: "pct"` and
 * `remainingField: "pct", remainingScale: 100` both became `limits#0|pct`, so
 * dedupe dropped one of them and the panel published the survivor's figure —
 * 80 % remaining for a window that had 20 % left. Nothing here reads another
 * spec, so a key stays stable when an unrelated mapping is added or removed.
 */
function windowIdentity(spec, period) {
  const parts = [];
  const add = (role, field) => {
    if (typeof field !== "string" || !field.trim()) return;
    parts.push(`${role}=${field.trim()}`);
  };
  add("used", spec.usedField);
  add("remaining", spec.remainingField);
  add("usedCount", spec.usedCountField);
  add("limit", spec.limitField);
  add("minutes", spec.minutesField);
  add("reset", spec.resetField);
  // The scale only means something with a remaining field; 1 is the default.
  if (typeof spec.remainingField === "string" && spec.remainingField.trim()) {
    parts.push(`remainingScale=${num(spec.remainingScale) ?? 1}`);
  }
  parts.push(`period=${period}`);
  return parts.join(";");
}

function mappedWindows(data, specs) {
  const out = [];
  for (const spec of specs) {
    if (!spec || typeof spec !== "object") continue;
    const node = pickPath(data, spec.path);
    if (node == null) continue;
    const items = Array.isArray(node) ? node : [node];
    // The window key is the mapping that produced it, not a global running
    // count, so adding or removing a window in an earlier spec no longer renames
    // every later one.
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (!item || typeof item !== "object") continue;
      const minutes = minutesFrom(item, spec.minutesField);
      const period =
        normalizePeriod(spec.period) ?? (minutes !== null ? periodFromMinutes(minutes) : "other");
      const resetField = spec.resetField ?? "reset_at";
      // `resetRelativeToNow` returns null for a missing value, so an absent reset
      // stays absent instead of being published as "resets now".
      const resetRaw = pickPath(item, resetField);
      const resetsAt = isRelativeResetField(resetField) ? resetRelativeToNow(resetRaw) : resetRaw;
      // A quota may be published as what is *left* rather than what was used.
      // Antigravity's language server reports remainingFraction, so reading it as
      // "used" would render the card exactly backwards.
      const remainingRaw = spec.remainingField ? pickPath(item, spec.remainingField) : undefined;
      // Every field resolves dotted paths, like `path` and `remainingField`
      // already did; reading `item[field]` dropped `quota.used_percent`.
      let usedPercent = pickPath(item, spec.usedField ?? "used_percent");
      // A missing field is unknown, not 0 % used: exclude it before the numeric test.
      if (usedPercent == null && remainingRaw != null && num(remainingRaw) !== null) {
        const scale = num(spec.remainingScale) ?? 1;
        usedPercent = (1 - num(remainingRaw) / scale) * 100;
      }
      const built = windowFrom({
        period,
        labelKey: PERIOD_LABEL_KEY[period],
        windowMinutes: minutes,
        usedPercent,
        resetsAt,
        used: pickPath(item, spec.usedCountField ?? "used"),
        limit: pickPath(item, spec.limitField ?? "limit"),
        unit: spec.unit ?? null,
      });
      if (built) {
        built.key = `${spec.path || "root"}#${index}|${windowIdentity(spec, period)}`;
        if (typeof spec.label === "string" && spec.label.trim()) built.customLabel = spec.label.trim();
        out.push(built);
      }
    }
  }
  return dedupeWindows(out);
}

function genericSourceFor(settings, vendorId) {
  return (
    settings.sources.find(
      (s) => s && typeof s === "object" && s.vendor === vendorId && typeof s.url === "string" && s.url,
    ) ?? null
  );
}

async function collectGeneric(settings, vendor) {
  const source = genericSourceFor(settings, vendor.id);
  if (!source) return null;
  const headers = { accept: "application/json", ...(source.headers ?? {}) };
  const token = (typeof source.token === "string" && source.token) || settingsToken(settings, vendor.id);
  if (token) headers.authorization = `${source.authScheme ?? "Bearer"} ${token}`;
  const response = await httpJson(source.url, headers, {
    method: typeof source.method === "string" ? source.method : undefined,
    body: source.body,
  });
  if (response.status < 200 || response.status >= 300) {
    throw httpError(source.label || vendor.name, response);
  }
  const windows =
    Array.isArray(source.windows) && source.windows.length
      ? mappedWindows(response.data, source.windows)
      : autoWindows(response.data);
  const planValue = source.planPath ? pickPath(response.data, source.planPath) : null;
  return {
    id: vendor.id,
    provider: vendor.id,
    label: typeof source.label === "string" && source.label ? source.label : vendor.name,
    plan: typeof planValue === "string" ? planValue : null,
    status: windows.length ? "ok" : "empty",
    windows,
    hint: windows.length
      ? null
      : "接口有响应，但没有识别到额度窗口；可在设置的 sources 里补充字段映射",
  };
}


function homePath(...parts) {
  const home = os.homedir();
  return home ? path.join(home, ...parts) : null;
}

function envPath(envName, ...parts) {
  const base = process.env[envName];
  return base ? path.join(base, ...parts) : null;
}

async function claudeCliCredentials() {
  const files = [
    envPath("CLAUDE_CONFIG_DIR", ".credentials.json"),
    homePath(".claude", ".credentials.json"),
  ].filter(Boolean);
  for (const file of files) {
    const data = await readJsonFile(file);
    if (!data) continue;
    const oauth = data.claudeAiOauth ?? data.claudeAiOauthTokens ?? null;
    const token =
      typeof oauth?.accessToken === "string"
        ? oauth.accessToken
        : typeof oauth?.access_token === "string"
          ? oauth.access_token
          : null;
    if (!token) continue;
    const expiresAt = num(oauth?.expiresAt);
    return {
      token,
      plan:
        (typeof oauth?.subscriptionType === "string" && oauth.subscriptionType) ||
        (typeof oauth?.rateLimitTier === "string" && oauth.rateLimitTier) ||
        null,
      expired: expiresAt !== null && expiresAt > 0 && expiresAt < Date.now(),
      email: typeof oauth?.emailAddress === "string" ? oauth.emailAddress : null,
      source: file,
    };
  }
  return null;
}

async function codexCliCredentials() {
  const file = homePath(".codex", "auth.json");
  if (!file) return null;
  const data = await readJsonFile(file);
  if (!data) return null;
  const tokens = data.tokens ?? {};
  const token =
    (typeof tokens.access_token === "string" && tokens.access_token) ||
    (typeof data.access_token === "string" && data.access_token) ||
    null;
  if (!token) return null;
  const profile = openAiProfile(tokens.id_token);
  return {
    token,
    accountId: typeof tokens.account_id === "string" ? tokens.account_id : null,
    email: profile.email,
    name: profile.name,
    source: file,
  };
}

/**
 */
async function copilotCliCredentials() {
  const files = [
    homePath(".config", "github-copilot", "hosts.json"),
    homePath(".config", "github-copilot", "apps.json"),
    envPath("APPDATA", "github-copilot", "hosts.json"),
    envPath("LOCALAPPDATA", "github-copilot", "hosts.json"),
    envPath("APPDATA", "Code", "User", "globalStorage", "github.copilot", "hosts.json"),
  ].filter(Boolean);
  for (const file of files) {
    const data = await readJsonFile(file);
    if (!data || typeof data !== "object") continue;
    for (const value of Object.values(data)) {
      if (!value || typeof value !== "object") continue;
      const token = value.oauth_token ?? value.oauthToken ?? value.token;
      if (typeof token === "string" && token) {
        return {
          token,
          user: typeof value.user === "string" ? value.user : null,
          source: file,
        };
      }
    }
  }
  return null;
}


function jwtClaims(token) {
  if (typeof token !== "string") return null;
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const data = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? data : null;
  } catch { return null; }
}

/**
 */
function openAiProfile(token) {
  const claims = jwtClaims(token);
  const profile = claims?.["https://api.openai.com/profile"];
  const pick = (value) => (typeof value === "string" && value.trim() && [...value.trim()].length <= 80 ? value.trim() : null);
  return {
    name: pick(profile?.name) ?? pick(claims?.name),
    email: pick(profile?.email) ?? pick(claims?.email),
  };
}

async function anthropicEmail(token) {
  try {
    const response = await httpJson("https://api.anthropic.com/api/oauth/profile", {
      accept: "application/json",
      authorization: `Bearer ${token}`,
      "cache-control": "no-cache",
      "user-agent": "claude-cli/2.1.251",
    });
    if (response.status < 200 || response.status >= 300) return null;
    const account = response.data?.account ?? {};
    const raw = typeof account.email === "string" ? account.email : account.email_address;
    const email = typeof raw === "string" ? raw.trim() : "";
    return email && [...email].length <= 80 ? email : null;
  } catch { return null; }
}

/**
 */
function pluginAccountDisplay(vendor, identity, email) {
  const identityText = typeof identity === "string" ? identity.trim() : "";
  const emailText = typeof email === "string" ? email.trim() : "";
  return {
    identity: identityText || null,
    email: emailText || null,
    vendorName: vendor.name,
    label: identityText ? `${vendor.name} · ${identityText}` : vendor.name,
  };
}

//

async function collectAnthropic(settings, _vendor, provided) {
  const vendor = "anthropic";
  const name = "Anthropic (Claude Pro/Max)";
  const credential = provided ?? await resolveCredential(settings, vendor, claudeCliCredentials);
  if (!credential) return null;
  const response = await httpJson("https://api.anthropic.com/api/oauth/usage", {
    accept: "application/json",
    authorization: `Bearer ${credential.token}`,
    "anthropic-beta": "oauth-2025-04-20",
    "user-agent": "claude-cli/2.1.251",
  });
  if (response.status < 200 || response.status >= 300) throw httpError(name, response);
  const windows = anthropicWindows(response.data ?? {});
  const identity = credential.email ?? await anthropicEmail(credential.token);
  const email = identity;
  return {
    id: vendor,
    provider: vendor,
    source: credential.source === "plugin" ? "plugin" : credential.source === "settings" ? "settings" : "cli",
    label: identity ? `${name} · ${identity}` : name,
    identity,
    email,
    plan: credential.plan ?? null,
    status: windows.length ? "ok" : "empty",
    windows,
    note: credential.expired ? "本机凭据显示已过期，若数值异常请重新登录" : null,
    hint: windows.length ? null : "该账号未返回任何额度窗口",
  };
}

async function collectOpenAiCodex(settings, _vendor, provided) {
  const vendor = "openai-codex";
  const name = "OpenAI (ChatGPT Plus/Pro)";
  const credential = provided ?? await resolveCredential(settings, vendor, codexCliCredentials);
  if (!credential) return null;

  const headers = {
    accept: "application/json",
    authorization: `Bearer ${credential.token}`,
    "user-agent": "pi-desktop-subscription-quota/0.1.0",
  };
  if (credential.accountId) headers["chatgpt-account-id"] = credential.accountId;

  let firstError = null;
  for (const url of [
    "https://chatgpt.com/backend-api/wham/usage",
    "https://chatgpt.com/backend-api/codex/usage",
  ]) {
    try {
      const response = await httpJson(url, headers);
      if (response.status < 200 || response.status >= 300) {
        if (response.status !== 404) throw httpError(name, response);
        if (!firstError) firstError = httpError(name, response);
        continue;
      }
      const windows = openAiWindows(response.data ?? {});
      const who = openAiProfile(credential.token);
      const identity = who.name ?? credential.email ?? who.email;
      const plan = response.data?.plan_type ?? response.data?.planType ?? response.data?.plan ?? null;
      return {
        id: vendor,
        provider: vendor,
        source: credential.source === "plugin" ? "plugin" : credential.source === "settings" ? "settings" : "cli",
        label: identity ? `${name} · ${identity}` : name,
        identity,
        email: who.email ?? credential.email ?? null,
        plan: typeof plan === "string" ? plan : null,
        status: windows.length ? "ok" : "empty",
        windows,
        hint: windows.length ? null : "该账号未返回任何额度窗口",
      };
    } catch (error) {
      throw error;
    }
  }
  throw firstError ?? Object.assign(new Error(`${name}: 额度接口不可达`), { code: "NETWORK" });
}

async function collectCopilot(settings, _vendor, provided) {
  const vendor = "github-copilot";
  const name = "GitHub Copilot";
  const credential = provided ?? await resolveCredential(settings, vendor, copilotCliCredentials);
  if (!credential) return null;
  const response = await httpJson("https://api.github.com/copilot_internal/user", {
    accept: "application/json",
    authorization: `token ${credential.token}`,
    "editor-version": "vscode/1.104.0",
    "editor-plugin-version": "copilot-chat/0.26.0",
    "x-github-api-version": "2026-06-01",
    "user-agent": "GitHubCopilotChat/0.26.0",
  });
  if (response.status < 200 || response.status >= 300) throw httpError(name, response);
  const windows = copilotWindows(response.data ?? {});
  const plan = response.data?.copilot_plan ?? response.data?.copilotPlan ?? null;
  return {
    id: vendor,
    provider: vendor,
    source: credential.source === "plugin" ? "plugin" : credential.source === "settings" ? "settings" : "cli",
    label: typeof response.data?.login === "string" ? `${name} · ${response.data.login}` : name,
    identity: typeof response.data?.login === "string" ? response.data.login : null,
    plan: typeof plan === "string" ? plan : null,
    status: windows.length ? "ok" : "empty",
    windows,
    hint: windows.length ? null : "该账号未返回任何额度快照",
  };
}

async function collectOpenRouter(settings) {
  const vendor = "openrouter";
  const name = "OpenRouter";
  const token = settingsToken(settings, vendor);
  if (!token) return null;
  const response = await httpJson("https://openrouter.ai/api/v1/key", {
    accept: "application/json",
    authorization: `Bearer ${token}`,
  });
  if (response.status < 200 || response.status >= 300) throw httpError(name, response);
  const info = response.data?.data ?? response.data ?? {};
  const windows = openRouterWindows(response.data ?? {});
  const label = typeof info.label === "string" && info.label ? `${name} · ${info.label}` : name;
  return {
    id: vendor,
    provider: vendor,
    label,
    plan: info.is_free_tier === true ? "free" : null,
    status: windows.length ? "ok" : "empty",
    windows,
    hint: windows.length
      ? null
      : "该密钥没有设置额度上限（OpenRouter 只对设了 limit 的密钥给出剩余比例）",
  };
}

const VENDORS = [
  {
    id: "anthropic",
    name: "Anthropic (Claude Pro/Max)",
    collect: collectAnthropic,
  },
  {
    id: "openai-codex",
    name: "OpenAI (ChatGPT Plus/Pro)",
    collect: collectOpenAiCodex,
  },
  {
    id: "github-copilot",
    name: "GitHub Copilot",
    collect: collectCopilot,
  },
  {
    id: "kimi-coding",
    name: "Kimi Code (subscription)",
    collect: (settings, vendor) => collectGeneric(settings, vendor),
  },
  {
    id: "meta",
    name: "Meta (Muse subscription)",
    collect: (settings, vendor) => collectGeneric(settings, vendor),
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    collect: collectOpenRouter,
  },
  {
    id: "radius",
    name: "Radius",
    collect: (settings, vendor) => collectGeneric(settings, vendor),
  },
  {
    id: "xai",
    name: "xAI (Grok/X subscription)",
    collect: (settings, vendor) => collectGeneric(settings, vendor),
  },
];


function manualAccounts(rawAccounts) {
  const out = [];
  const list = Array.isArray(rawAccounts) ? rawAccounts : [];
  for (let index = 0; index < list.length; index += 1) {
    const entry = list[index];
    if (!entry || typeof entry !== "object" || entry.enabled === false) continue;
    const windows = [];
    const rawWindows = Array.isArray(entry.windows) ? entry.windows : [];
    for (const item of rawWindows) {
      if (!item || typeof item !== "object") continue;
      // `period: "weekly"` / `"monthly"` are accepted as aliases of `week` /
      // `month`; an unrecognised value falls back to the duration, then `other`.
      const period =
        normalizePeriod(item.period) ??
        periodFromMinutes(item.windowMinutes ?? num(item.minutes));
      let usedPercent = item.usedPercent ?? item.used_percent ?? null;
      const usedNum = num(item.used);
      const limitNum = num(item.limit);
      if (usedPercent === null && usedNum !== null && limitNum !== null && limitNum > 0) {
        usedPercent = (usedNum / limitNum) * 100;
      }
      const built = windowFrom({
        period,
        labelKey: typeof item.label === "string" && item.label.trim() ? null : PERIOD_LABEL_KEY[period],
        windowMinutes: item.windowMinutes ?? item.minutes,
        usedPercent,
        resetsAt: item.resetsAt ?? item.resets_at,
        used: item.used,
        limit: item.limit,
        unit: item.unit,
      });
      if (built) {
        built.key = typeof item.key === "string" ? item.key : `${period}-${windows.length}`;
        if (typeof item.label === "string" && item.label.trim()) built.customLabel = item.label.trim();
        windows.push(built);
      }
    }
    out.push({
      id: typeof entry.id === "string" && entry.id ? entry.id : `manual-${index + 1}`,
      provider: typeof entry.provider === "string" ? entry.provider : "manual",
      label: typeof entry.label === "string" && entry.label ? entry.label : `手动账号 ${index + 1}`,
      plan: typeof entry.plan === "string" ? entry.plan : null,
      status: windows.length ? "ok" : "empty",
      windows,
      manual: true,
      hint: windows.length ? null : "该手动账号没有可用的窗口（需要 period + usedPercent，或 used + limit）",
    });
  }
  return out;
}


function demoSample() {
  const now = Date.now();
  const at = (ms) => new Date(now + ms).toISOString();
  const hour = 3_600_000;
  const day = 86_400_000;
  return [
    {
      id: "demo-anthropic",
      provider: "anthropic",
      label: "Anthropic (Claude Pro/Max)",
      plan: "max",
      status: "ok",
      demo: true,
      windows: [
        { key: "five_hour", period: "session", labelKey: "window.session", windowMinutes: 300, usedPercent: 23.5, remainingPercent: 76.5, resetsAt: at(2.4 * hour) },
        { key: "seven_day", period: "week", labelKey: "window.week", windowMinutes: 10080, usedPercent: 58.1, remainingPercent: 41.9, resetsAt: at(3.4 * day) },
        { key: "seven_day_sonnet", period: "week", labelKey: "window.week.sonnet", windowMinutes: 10080, usedPercent: 88.6, remainingPercent: 11.4, resetsAt: at(3.4 * day) },
      ],
    },
    {
      id: "demo-openai",
      provider: "openai-codex",
      label: "OpenAI (ChatGPT Plus/Pro)",
      plan: "plus",
      status: "ok",
      demo: true,
      windows: [
        { key: "session-300", period: "session", labelKey: "window.session", windowMinutes: 300, usedPercent: 12, remainingPercent: 88, resetsAt: at(4.1 * hour) },
        { key: "week-10080", period: "week", labelKey: "window.week", windowMinutes: 10080, usedPercent: 41.7, remainingPercent: 58.3, resetsAt: at(5.2 * day) },
      ],
    },
    {
      id: "demo-copilot",
      provider: "github-copilot",
      label: "GitHub Copilot",
      plan: "business",
      status: "ok",
      demo: true,
      windows: [
        { key: "copilot-premium", period: "month", labelKey: "window.month", customLabel: "高级请求", windowMinutes: 43200, usedPercent: 32, remainingPercent: 68, resetsAt: at(12 * day) },
        { key: "copilot-chat", period: "month", labelKey: "window.month", customLabel: "聊天", windowMinutes: 43200, usedPercent: 7.5, remainingPercent: 92.5, resetsAt: at(12 * day) },
      ],
    },
    {
      id: "demo-openrouter",
      provider: "openrouter",
      label: "OpenRouter",
      status: "ok",
      demo: true,
      windows: [
        { key: "openrouter-credit", period: "credit", labelKey: "window.credit", usedPercent: 27.4, remainingPercent: 72.6, used: 2.74, limit: 10, unit: "USD" },
      ],
    },
  ];
}


function errorAccount(vendor, error) {
  return {
    id: vendor.id,
    provider: vendor.id,
    label: vendor.name,
    status: "error",
    windows: [],
    error: errorMessage(error),
    ...(Number.isFinite(error?.retryAt) ? { retryAt: error.retryAt } : {}),
  };
}

/**
 * Next poll delay for the whole panel. The panel polls every account on one
 * timer, so the most urgent per-account plan wins. Only consulted when the
 * `adaptiveRefresh` setting is on; `refreshSeconds` stays the user's cadence and
 * is passed in as the base interval rather than being overridden elsewhere.
 */
function refreshPlanFor(accounts, now, refreshSeconds) {
  const baseIntervalMs = Math.max(MIN_REFRESH_SECONDS, num(refreshSeconds) ?? 0) * 1000;
  let plan = null;
  for (const account of Array.isArray(accounts) ? accounts : []) {
    if (Number.isFinite(account?.retryAt) && account.retryAt > now) {
      const candidate = { delayMs: account.retryAt - now, reason: "server-cooldown" };
      if (!plan || candidate.delayMs < plan.delayMs) plan = candidate;
      continue;
    }
    if (!Array.isArray(account?.windows) || !account.windows.length || !account.windows.some(w => w && (num(w.usedPercent) !== null || w.resetsAt))) {
      const candidate = { delayMs: baseIntervalMs, reason: "base" };
      if (!plan || candidate.delayMs < plan.delayMs) plan = candidate;
      continue;
    }
    let candidate;
    try {
      // `refresh-policy` caps the short interval by the base and keeps hostile
      // input away from the arithmetic, so nothing here may throw.
      candidate = nextDelayMs(
        { windows: account.windows, active: account.status === "ok" },
        now,
        { baseIntervalMs },
      );
    } catch {
      candidate = { delayMs: baseIntervalMs, reason: "base" };
    }
    if (!plan || candidate.delayMs < plan.delayMs) plan = candidate;
  }
  return plan ?? { delayMs: baseIntervalMs, reason: "base" };
}

function refreshPlanOf(settings, accounts, now) {
  return settings.adaptiveRefresh
    ? refreshPlanFor(accounts, now, settings.refreshSeconds)
    : null;
}

async function buildSnapshot({ force = false } = {}) {
  const now = Date.now();
  const snapshotEpoch = cacheEpoch;
  const settings = await getSettings();
  if (!force && cache && cache.snapshot?.demo === settings.demoMode && now - cache.at < CACHE_TTL_MS) {
    const cachedAccounts = recommendAccounts(cache.snapshot.accounts, now);
    // The plan is cheap arithmetic over the cached windows, so it is re-derived
    // for this `now` instead of reusing a stale delay.
    return {
      ...cache.snapshot,
      accounts: cachedAccounts,
      refreshPlan: refreshPlanOf(settings, cachedAccounts, now),
      cached: true,
    };
  }

  const accounts = [];

  if (settings.demoMode) {
    for (const account of demoSample()) accounts.push(account);
  } else {
    let saved = [], authError = null;
    try { saved = await getAuth().listAccounts(); } catch (error) { authError = error; }
    const collected = await Promise.all(VENDORS.map(async (vendor) => {
      const pluginAccounts = saved.filter((account) => account.vendor === vendor.id)
        .sort((a, b) => a.priority - b.priority);
      const rows = await Promise.all(pluginAccounts.map(async (account) => {
        let row;
        try {
          const credential = await getAuth().credential(account.id);
          if (!credential) throw Object.assign(new Error("账号已删除，请刷新"), { code: "AUTH_CHANGED" });
          row = await vendor.collect(settings, vendor, credential);
        } catch (error) { row = errorAccount(vendor, error); }
        const display = pluginAccountDisplay(vendor, row?.identity, row?.email);
        return { ...row, id: `plugin:${account.id}`, source: "plugin", priority: account.priority,
          identity: display.identity, email: display.email, vendorName: display.vendorName, label: display.label };
      }));
      const oauthVendor = ["anthropic", "openai-codex", "github-copilot"].includes(vendor.id);
      if (authError && oauthVendor) rows.push({ ...errorAccount(vendor, authError), id: `auth:${vendor.id}` });
      // Explicit manual credentials remain visible; CLI is only a fallback.
      if (!pluginAccounts.length || settingsToken(settings, vendor.id)) {
        try {
          const external = await vendor.collect(settings, vendor);
          if (external) rows.push(external);
        } catch (error) { rows.push(errorAccount(vendor, error)); }
      }
      return rows;
    }));
    accounts.push(...collected.flat());
    for (const account of manualAccounts(settings.accounts)) accounts.push(account);
  }

  const recommended = recommendAccounts(accounts);
  const snapshot = {
    ok: true,
    generatedAt: new Date().toISOString(),
    demo: settings.demoMode,
    autoDetect: settings.autoDetect,
    refreshSeconds: settings.refreshSeconds,
    // Null unless `adaptiveRefresh` is on, so the default fixed cadence is
    // reported exactly as before.
    refreshPlan: refreshPlanOf(settings, recommended, now),
    accounts: recommended,
  };
  if (snapshotEpoch !== cacheEpoch) {
    // Refresh/login/logout occurred while fetching: never cache another epoch.
    throw Object.assign(new Error("账号授权已更新，请刷新额度"), { code: "AUTH_CHANGED" });
  }
  cache = { at: now, snapshot };
  return snapshot;
}


const CHANNELS = {
  "quota.auth.status": () => getAuth().status(),
  "quota.auth.start": async (payload) => {
    if ((await getSettings()).demoMode) return { ok: false, code: "DEMO_MODE", message: "请先关闭演示模式再登录" };
    return getAuth().start(payload.vendor, { accountId: payload.accountId, label: payload.label });
  },
  "quota.auth.open": (payload) => getAuth().open(payload.id),
  "quota.auth.submit": (payload) => getAuth().submit(payload.id, payload.input),
  "quota.auth.cancel": (payload) => getAuth().cancel(payload.id),
  "quota.auth.logout": (payload) => getAuth().logout(payload.accountId),
  "quota.auth.move": (payload) => getAuth().move(payload.accountId, payload.direction),
  "quota.snapshot": (payload) => buildSnapshot({ force: payload?.force === true }),
  "quota.refresh": () => buildSnapshot({ force: true }),
  "quota.setDemo": async (payload) => {
    const enabled = payload?.enabled === true;
    if (enabled && auth) {
      const current = await auth.status();
      if (current.login) await auth.cancel(current.login.id);
    }
    try {
      await pi.plugin.setSettings({ demoMode: enabled });
    } catch {
    }
    invalidateCache();
    return buildSnapshot({ force: true });
  },
};

async function onPanelInvoke(channel, payload) {
  const handler = CHANNELS[channel];
  if (!handler) return { ok: false, code: "UNSUPPORTED", message: `unknown channel: ${channel}` };
  try {
    return await handler(payload ?? {});
  } catch (error) {
    return { ok: false, code: error?.code ?? "ERROR", message: errorMessage(error) };
  }
}


async function onLoad() {
  try {
    await pi.commands.register({
      id: "quota.open",
      title: "Subscription Quotas: Open Panel",
      keywords: ["quota", "usage", "额度", "剩余"],
      run: async () => {
        await pi.ui.openPanel({ title: "订阅额度" });
      },
    });
  } catch {
  }
  void buildSnapshot({ force: true }).catch(() => {});
}

async function onUnload() {
  invalidateCache();
  if (auth) await auth.stop();
  auth = null;
  try {
    await pi.commands.unregister("quota.open");
  } catch {
  }
}

module.exports = {
  onLoad,
  onUnload,
  onPanelInvoke,
  collectGeneric,
  refreshPlanFor,
  // Exposed for the tests: the mapping layer is where "unknown" used to turn
  // into a concrete number, so it has to be reachable without a host.
  num,
  clampPercent,
  windowFrom,
  resetRelativeToNow,
  normalizePeriod,
  minutesFrom,
  pickPath,
  mappedWindows,
  autoWindows,
  manualAccounts,
  anthropicWindows,
  openAiWindows,
  fetchError,
};
