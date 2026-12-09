"use strict";

/**
 * Retention — which entry should leave first.
 *
 * A budget rejection says "consolidate", but consolidating needs an *order*. The
 * store already keeps the metadata that order depends on: when an entry was
 * written, when it was last touched, how often it was used. This module turns
 * that metadata into one comparable number per entry so a caller can name a
 * candidate instead of asking the user to guess.
 *
 * The score is the decay model used by `ai-memory` (MIT, © its authors):
 *
 *   salience · e^(−λ · ageDays)
 *     + σ · ln(1 + accessCount) · e^(−μ · daysSinceAccess) · breadth
 *
 * with `λ = ln2 / halfLifeDays` and `breadth = 1 + w · ln(1 + distinctActors)`.
 * Only the *idea* of that formula was taken; this file is an independent
 * JavaScript re-implementation against the metadata this store actually keeps
 * (no code was copied from that project).
 *
 * Two properties matter more than the exact weights:
 *
 *   - **Missing metadata is not zero.** An entry with no timestamps scores as
 *     fresh, because the worst possible eviction is the newest thing first.
 *   - **Nothing here deletes anything.** The output is an order and a label;
 *     the caller decides what to do with it.
 *
 * Pure by construction: no fs, no timers, no clock. `now` is always a parameter
 * and every input that could throw (NaN, null, negative counts, a non-object
 * entry) is coerced instead. See the comments on each fallback.
 */

const MS_PER_DAY = 86400000;
const LN2 = Math.log(2);

/** Salience window shared by the scorer and by feedback: keeps one entry bounded. */
const SALIENCE_MIN = 0.25;
const SALIENCE_MAX = 2;

/**
 * Defaults, all overridable through `options`.
 *
 * - `halfLifeDays: 35` — a month-ish fact loses half its weight in a month; the
 *   horizon is short enough that a stale preference falls out on its own.
 * - `sigma: 0.6` (σ) — the access term is a bonus, never the main signal, so one
 *   noisy day of re-use cannot rescue a fact nobody wants.
 * - `mu: 0.04` (μ) — about a 25-day half-life on the bonus itself: re-use counts
 *   only while it is recent.
 * - `w: 0.25` — distinct actors widen an entry logarithmically; a fact known to
 *   five people is not five times as important.
 * - `salience: 1` — the neutral weight when an entry carries none.
 * - `coldThreshold: 0.2` — below this an entry is a candidate for consolidation.
 * - `hardDeleteAfterDays: 180` — past this age an entry is retireable whatever it
 *   scores, so a self-consistent but ancient entry cannot live forever.
 */
const DEFAULTS = Object.freeze({
  halfLifeDays: 35,
  sigma: 0.6,
  mu: 0.04,
  w: 0.25,
  salience: 1,
  coldThreshold: 0.2,
  hardDeleteAfterDays: 180,
});

function isObject(value) {
  return Boolean(value) && typeof value === "object";
}

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

/**
 * Numbers only. A `null`, a boolean, an object or an empty string is *missing*,
 * not zero — the caller's default is used instead. Numeric strings ("3") are
 * accepted because JSON round-trips commonly store counters that way.
 */
function finiteNumber(value, fallback) {
  if (typeof value === "number") return Number.isFinite(value) ? value : fallback;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

/**
 * Timestamp coercion. Accepts Date, epoch milliseconds, epoch seconds and
 * parseable strings; anything else is `null` (missing). Values below 1e11 are
 * read as seconds — as milliseconds that would be before 1973, which is never a
 * real timestamp for this store, and as seconds 1e11 is far past any real date.
 */
function asMillis(value) {
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : null;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return value < 1e11 ? value * 1000 : value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Future timestamps are skew, not negative age: clamp at 0 rather than reward them. */
function daysSince(nowMs, thenMs) {
  return Math.max(0, (nowMs - thenMs) / MS_PER_DAY);
}

/**
 * Options, normalised once.
 *
 * Unusable values fall back to the default instead of producing Infinity or NaN:
 * a half-life of 0 would divide by zero, and a negative weight would make a
 * *more* used entry colder, which is the opposite of the intent.
 */
function normalizeOptions(options) {
  const raw = isObject(options) ? options : {};
  const halfLifeDays = finiteNumber(raw.halfLifeDays, DEFAULTS.halfLifeDays);
  const sigma = finiteNumber(raw.sigma, DEFAULTS.sigma);
  const mu = finiteNumber(raw.mu, DEFAULTS.mu);
  const breadthWeight = finiteNumber(raw.w, DEFAULTS.w);
  const salience = finiteNumber(raw.salience, DEFAULTS.salience);
  const coldThreshold = finiteNumber(raw.coldThreshold, DEFAULTS.coldThreshold);
  const hardDeleteAfterDays = finiteNumber(raw.hardDeleteAfterDays, DEFAULTS.hardDeleteAfterDays);
  return {
    halfLifeDays: halfLifeDays > 0 ? halfLifeDays : DEFAULTS.halfLifeDays,
    sigma: sigma >= 0 ? sigma : DEFAULTS.sigma,
    mu: mu >= 0 ? mu : DEFAULTS.mu,
    w: breadthWeight >= 0 ? breadthWeight : DEFAULTS.w,
    salience: salience > 0 ? salience : DEFAULTS.salience,
    coldThreshold: coldThreshold >= 0 ? coldThreshold : DEFAULTS.coldThreshold,
    hardDeleteAfterDays: hardDeleteAfterDays > 0 ? hardDeleteAfterDays : DEFAULTS.hardDeleteAfterDays,
  };
}

/**
 * Distinct actors behind an entry. Accepts an array of ids, a Set, or a plain
 * count; absent actor data means `0`, which makes `breadth` exactly 1 (not 0 —
 * an entry known to nobody is not penalised, it is simply not widened).
 */
function distinctActorsOf(entry) {
  const raw = isObject(entry)
    ? entry.actors ?? entry.actorIds ?? entry.distinctActors ?? entry.actorsCount
    : undefined;
  if (Array.isArray(raw)) {
    const seen = new Set();
    for (const value of raw) if (value != null) seen.add(String(value));
    return seen.size;
  }
  if (raw instanceof Set) return raw.size;
  const count = finiteNumber(raw, NaN);
  if (!Number.isFinite(count) || count <= 0) return 0;
  return Math.floor(count);
}

function newestStamp(entry) {
  if (!isObject(entry)) return null;
  let newest = null;
  for (const field of ["lastAccessAt", "updatedAt", "createdAt"]) {
    const ms = asMillis(entry[field]);
    if (ms !== null && (newest === null || ms > newest)) newest = ms;
  }
  return newest;
}

/**
 * `now` when the caller supplied one. This module has no clock of its own, so a
 * missing `now` degrades to the entry's own newest timestamp (it is then as fresh
 * as it can claim to be) and to 0 as a last resort.
 */
function referenceTime(entry, now) {
  const direct = asMillis(now);
  if (direct !== null) return direct;
  const own = newestStamp(entry);
  return own === null ? 0 : own;
}

/** The one place the formula lives; everything else reads this. */
function describeEntry(entry, nowMs, options) {
  const opts = normalizeOptions(options);
  const record = isObject(entry) ? entry : {};

  const createdAt = asMillis(record.createdAt);
  const updatedAt = asMillis(record.updatedAt);
  const lastAccessAt = asMillis(record.lastAccessAt);

  // Documented fallbacks, never zeros: age anchors on creation, then the last
  // update, then the last access; recency anchors on access, then update, then
  // creation. An entry with no timestamps ends up at `now` — i.e. fresh.
  const ageAnchor = createdAt ?? updatedAt ?? lastAccessAt ?? nowMs;
  const accessAnchor = lastAccessAt ?? updatedAt ?? createdAt ?? nowMs;

  const ageDays = daysSince(nowMs, ageAnchor);
  const daysSinceAccess = daysSince(nowMs, accessAnchor);
  const accessCount = Math.floor(clamp(finiteNumber(record.accessCount, 0), 0, Number.MAX_SAFE_INTEGER));

  // Salience is clamped into the window the retention model defines, so a
  // hand-written `salience: 1e9` cannot dominate the order.
  const rawSalience = finiteNumber(record.salience, opts.salience);
  const salience = clamp(rawSalience > 0 ? rawSalience : opts.salience, SALIENCE_MIN, SALIENCE_MAX);

  const breadth = 1 + opts.w * Math.log(1 + distinctActorsOf(record));
  const lambda = LN2 / opts.halfLifeDays;
  const decay = Math.exp(-lambda * ageDays);
  const accessTerm =
    opts.sigma * Math.log(1 + accessCount) * Math.exp(-opts.mu * daysSinceAccess) * breadth;
  const raw = salience * decay + accessTerm;
  // Last line of defence: a score is a number, always.
  const score = Number.isFinite(raw) ? raw : 0;

  return { score, ageDays, daysSinceAccess, accessCount, salience, breadth, decay, accessTerm };
}

/**
 * How strongly should this entry be kept? Higher is more valuable.
 *
 * Never throws: a non-object entry, `NaN` fields, `null`, negative counts and
 * future timestamps all resolve to the documented defaults or a 0 clamp.
 */
function retentionScore(entry, now, options) {
  return describeEntry(entry, referenceTime(entry, now), options).score;
}

/**
 * The list-wide reference time. Same rule as `referenceTime`, but the fallback
 * looks at every entry: without an explicit `now` the newest timestamp in the
 * store becomes "the present", so no entry is aged against the 1970 epoch.
 */
function referenceTimeForList(entries, now) {
  const direct = asMillis(now);
  if (direct !== null) return direct;
  let newest = null;
  for (const entry of entries) {
    const own = newestStamp(entry);
    if (own !== null && (newest === null || own > newest)) newest = own;
  }
  return newest === null ? 0 : newest;
}

/*
 * Deliberately absent: moving salience on user feedback.
 *
 * `ai-memory` scores an entry by support minus contradiction, and the half worth
 * having was the contradiction count — a fact the user called wrong twice should
 * not outrank a corroborated one merely because it was read recently. It is not
 * implemented because this store has no feedback signal to count: the only
 * correction a user can make is replace or remove, and both delete the entry the
 * penalty would attach to, so the count would always be zero.
 *
 * A previous revision shipped `salienceAfterFeedback(salience, feedback)` here.
 * Nothing called it — the markdown store carries no per-entry salience field, so
 * only a caller inventing one could have invoked it. An API with no caller is a
 * promise, not a feature, so it was removed rather than kept warm. If a feedback
 * field is ever added, restore the upstream shape: keep/used +0.25, stale -0.25,
 * wrong to the floor, clamped into [SALIENCE_MIN, SALIENCE_MAX].
 */

function entryIdOf(entry, index) {
  if (isObject(entry) && entry.id != null) return entry.id;
  return index + 1;
}

function entryTextOf(entry) {
  if (isObject(entry)) {
    if (entry.text != null) return String(entry.text);
    if (entry.content != null) return String(entry.content);
    return "";
  }
  return entry == null ? "" : String(entry);
}

/**
 * Entries, coldest first, each with the score and the facts behind it.
 *
 * Ties break towards the older entry and then towards original order, so the
 * order is stable run to run instead of depending on sort internals. Strings are
 * accepted as entries for callers that only have text; they then score from the
 * defaults (fresh, no access history) and simply rank last among cold entries.
 */
function evictionOrder(entries, now, options) {
  const list = Array.isArray(entries) ? entries : [];
  const opts = normalizeOptions(options);
  const nowMs = referenceTimeForList(list, now);

  const scored = list.map((entry, index) => {
    const facts = describeEntry(entry, nowMs, opts);
    return {
      index,
      id: entryIdOf(entry, index),
      text: entryTextOf(entry),
      score: facts.score,
      ageDays: facts.ageDays,
      daysSinceAccess: facts.daysSinceAccess,
      accessCount: facts.accessCount,
      cold: facts.score < opts.coldThreshold,
      pastHorizon: facts.ageDays > opts.hardDeleteAfterDays,
    };
  });

  scored.sort((a, b) => a.score - b.score || b.ageDays - a.ageDays || a.index - b.index);
  return scored;
}

/**
 * The subset that may be retired: below `coldThreshold`, or older than
 * `hardDeleteAfterDays`. Still coldest-first, still nothing deleted — this is a
 * list a caller can act on, not an action.
 */
function retireable(entries, now, options) {
  return evictionOrder(entries, now, options).filter((item) => item.cold || item.pastHorizon);
}

/** A keep token is a short piece of residue, not a paragraph. */
const KEEP_TOKEN_LIMIT = 48;
const KEEP_TOKEN_MIN = 2;
const KEEP_TOKEN_MAX = 128;

const SOURCE_EXTENSIONS = [
  "js", "cjs", "mjs", "jsx", "ts", "tsx", "json", "md", "mdx",
  "py", "rs", "go", "java", "kt", "kts", "c", "h", "cpp", "hpp", "cs",
  "rb", "php", "swift", "sh", "ps1", "bat", "cmd", "toml", "yaml", "yml",
  "ini", "cfg", "conf", "sql", "html", "css", "scss", "less", "vue",
  "svelte", "lua", "pl", "r", "scala", "dart", "ex", "exs", "erl", "hs",
  "clj", "zig", "nim",
].join("|");

/** POSIX errno *names* — what tool output carries, unlike the numeric return codes. */
const ERRNO_NAMES = [
  "ENOENT", "EACCES", "EPERM", "EEXIST", "EISDIR", "ENOTDIR", "ENOSPC", "EBUSY",
  "EMFILE", "ENFILE", "ETIMEDOUT", "ECONNREFUSED", "ECONNRESET", "ECONNABORTED",
  "EADDRINUSE", "EADDRNOTAVAIL", "EPIPE", "EAGAIN", "EINTR", "EINVAL", "EIO",
  "ELOOP", "ENAMETOOLONG", "ENOTEMPTY", "EROFS", "ESPIPE", "ESRCH", "EXDEV",
  "EHOSTUNREACH", "ENETUNREACH", "ENODEV", "ENXIO", "EOVERFLOW",
].join("|");

/**
 * Ordered pattern list: earlier patterns describe the most specific residue, so
 * they win a token before a looser pattern can claim part of it.
 */
const KEEP_PATTERNS = [
  { id: "url", re: /\b(?:https?|ftp|file):\/\/[^\s<>"'`)\]]+/gi },
  { id: "windows-path", re: /\b[A-Za-z]:\\[^\s<>"'`|]+/g },
  { id: "path", re: /(?<![\w.-])(?:\.{1,2}\/|\/)[\w.@%+~-]+(?:\/[\w.@%+~-]+)*\/?/g },
  { id: "filename", re: new RegExp(`\\b[\\w.-]+\\.(?:${SOURCE_EXTENSIONS})\\b`, "gi") },
  { id: "errno", re: /\bE\d{2,4}\b/g },
  // Numeric errnos are the POSIX *return* codes; the names (`ENOENT`, `EACCES`)
  // are what tool output and this plugin's own failure recall actually carry, so
  // they are matched from a closed list rather than by a loose `E[A-Z]+` shape.
  { id: "errno-name", re: new RegExp(`\\b(?:${ERRNO_NAMES})\\b`, "g") },
  { id: "http-status", re: /\bHTTP[ /]?\d{3}\b/gi },
  { id: "code-span", re: /`([^`\n]{1,160})`/g, group: 1 },
  { id: "upper-snake", re: /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g },
  { id: "snake", re: /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g },
  { id: "camel", re: /\b[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*\b/g },
];

/**
 * The residue a fact needs when the prose around it is dropped: URLs, paths,
 * filenames, error codes, HTTP statuses, inline code spans and identifiers.
 *
 * Port of the *idea* behind `mine_keep_tokens` (ai-memory, MIT). First occurrence
 * wins, duplicates collapse, a token already contained in a kept token is
 * skipped (the container carries it), tokens shorter than 2 or longer than 128
 * characters are dropped, and the list is capped at 48.
 */
function keepTokens(text) {
  const source = typeof text === "string" ? text : String(text == null ? "" : text);
  const kept = [];
  const seen = new Set();

  const push = (raw) => {
    if (raw == null) return;
    const token = String(raw).trim().replace(/[.,;:!?]+$/, "");
    if (token.length < KEEP_TOKEN_MIN || token.length > KEEP_TOKEN_MAX) return;
    if (seen.has(token)) return;
    for (const already of kept) if (already.includes(token)) return;
    seen.add(token);
    kept.push(token);
  };

  for (const pattern of KEEP_PATTERNS) {
    if (kept.length >= KEEP_TOKEN_LIMIT) break;
    const re = new RegExp(pattern.re.source, pattern.re.flags);
    let match = re.exec(source);
    while (match !== null) {
      push(pattern.group ? match[pattern.group] : match[0]);
      if (kept.length >= KEEP_TOKEN_LIMIT) break;
      // A zero-length match would spin forever; step past it instead.
      if (match.index === re.lastIndex) re.lastIndex += 1;
      match = re.exec(source);
    }
  }

  return kept.slice(0, KEEP_TOKEN_LIMIT);
}

module.exports = {
  DEFAULTS,
  SALIENCE_MIN,
  SALIENCE_MAX,
  KEEP_TOKEN_LIMIT,
  KEEP_TOKEN_MIN,
  KEEP_TOKEN_MAX,
  retentionScore,
  evictionOrder,
  retireable,
  keepTokens,
};
