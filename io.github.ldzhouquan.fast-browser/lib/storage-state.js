/**
 * Storage state for the work-panel browser: cookies, localStorage,
 * sessionStorage and IndexedDB, in both directions.
 *
 * The technique comes from Steel's `api/src/utils/context.ts`. One deliberate
 * difference: Steel reads DOMStorage and IndexedDB through those CDP domains,
 * and this plugin cannot assume the host's allowlist carries them — so everything
 * except cookies runs as page script through `Runtime.evaluate`, which is
 * allowlisted. Cookies try `Network.*` first and fall back to `document.cookie`,
 * which cannot see HttpOnly ones; the result says so rather than pretending the
 * capture was complete.
 *
 * Secrets stay out of the agent's context unless asked for: cookie values and
 * credential-shaped storage keys are redacted on export by default.
 */

"use strict";

const MAX_KEYS = 500;
const MAX_RECORDS = 200;
const MAX_STORES = 40;
const MAX_DATABASES = 10;
const MAX_REAPPLY = 8;
const VERSION = 1;

/** Keys whose value is a credential, not page state. */
const SECRET_KEY = /(token|secret|passw|auth|sess|cookie|api[_-]?key|csrf)/i;

function toText(value) {
  if (typeof value === "string") return value;
  if (value == null) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

function redactValue(value) {
  const text = toText(value);
  return text ? `<redacted ${text.length} chars>` : "<redacted>";
}

/** True only for a serialized, non-opaque origin (opaque origins serialize to "null"). */
function isVerifiedOrigin(origin) {
  if (typeof origin !== "string" || !origin || origin === "null") return false;
  try {
    const url = new URL(origin);
    return ["http:", "https:"].includes(url.protocol) && url.origin === origin;
  } catch {
    return false;
  }
}

/** Hostname of an origin, or "" when it cannot be parsed. */
function hostOf(origin) {
  try {
    return new URL(String(origin || "")).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** A cookie domain applies to a host when it is that host or one of its parents. */
function hostMatches(domain, host) {
  const bare = String(domain || "").replace(/^\./, "").toLowerCase();
  if (!bare) return false;
  return host === bare || host.endsWith(`.${bare}`);
}

/**
 * Page script: read the current origin's storage into a plain JSON object.
 * Every read is guarded — a page with a poisoned `localStorage` getter or an
 * IndexedDB that refuses to open must still yield whatever else was readable.
 */
function exportScript() {
  return `(async () => {
  const MAX_KEYS = ${MAX_KEYS}, MAX_RECORDS = ${MAX_RECORDS};
  const MAX_STORES = ${MAX_STORES}, MAX_DATABASES = ${MAX_DATABASES};
  const out = { version: ${VERSION}, origin: location.origin, cookies: [], localStorage: [], sessionStorage: [], indexedDB: [], notes: [] };
  const json = (value) => {
    try { return JSON.parse(JSON.stringify(value === undefined ? null : value)); } catch { return null; }
  };
  for (const pair of String(document.cookie || "").split(";")) {
    const text = pair.trim();
    if (!text) continue;
    const cut = text.indexOf("=");
    out.cookies.push({ name: cut < 0 ? text : text.slice(0, cut), value: cut < 0 ? "" : text.slice(cut + 1), httpOnly: false });
  }
  for (const area of ["localStorage", "sessionStorage"]) {
    let store = null;
    try { store = window[area]; } catch { out.notes.push(area + ":unreadable"); continue; }
    if (!store) { out.notes.push(area + ":unavailable"); continue; }
    let total = 0;
    try { total = store.length; } catch { out.notes.push(area + ":length-threw"); }
    if (total > MAX_KEYS) out.notes.push(area + ":truncated " + total + ">" + MAX_KEYS);
    for (let i = 0; i < Math.min(total, MAX_KEYS); i += 1) {
      let key = null;
      try { key = store.key(i); } catch { /* keep walking */ }
      if (key == null) continue;
      let value = null;
      try { value = store.getItem(key); } catch { out.notes.push(area + ":getItem-threw"); continue; }
      out[area].push([String(key), json(value)]);
    }
  }
  let names = [];
  try {
    names = typeof indexedDB.databases === "function" ? await indexedDB.databases() : [];
  } catch { out.notes.push("indexedDB:databases-threw"); }
  if (!names.length) out.notes.push("indexedDB:no-databases-listed");
  for (const info of names.slice(0, MAX_DATABASES)) {
    if (!info || !info.name) continue;
    let db = null;
    try {
      db = await new Promise((resolve, reject) => {
        const request = indexedDB.open(info.name);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error("blocked"));
      });
    } catch { out.notes.push("indexedDB:" + info.name + ":open-failed"); continue; }
    const entry = { name: db.name, version: db.version, stores: [] };
    const storeNames = [...db.objectStoreNames].slice(0, MAX_STORES);
    if (db.objectStoreNames.length > MAX_STORES) out.notes.push("indexedDB:" + db.name + ":truncated-stores");
    for (const storeName of storeNames) {
      const meta = { name: storeName, keyPath: null, autoIncrement: false, records: [] };
      try {
        const tx = db.transaction(storeName, "readonly");
        const objectStore = tx.objectStore(storeName);
        meta.keyPath = objectStore.keyPath ?? null;
        meta.autoIncrement = Boolean(objectStore.autoIncrement);
        await new Promise((resolve) => {
          const request = objectStore.openCursor();
          request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) { resolve(); return; }
            if (meta.records.length >= MAX_RECORDS) { out.notes.push("indexedDB:" + db.name + "/" + storeName + ":truncated"); resolve(); return; }
            meta.records.push({ key: json(cursor.primaryKey), value: json(cursor.value) });
            cursor.continue();
          };
          request.onerror = () => resolve();
        });
      } catch { out.notes.push("indexedDB:" + db.name + "/" + storeName + ":read-failed"); }
      entry.stores.push(meta);
    }
    try { db.close(); } catch { /* nothing to close */ }
    out.indexedDB.push(entry);
  }
  return out;
})()`;
}

/** One cookie as `Network.setCookie` wants it; unknown fields are dropped. */
function cookieParams(cookie, origin) {
  const params = { name: String(cookie.name), value: String(cookie.value == null ? "" : cookie.value) };
  if (origin) params.url = origin + "/";
  if (cookie.domain) params.domain = String(cookie.domain);
  if (cookie.path) params.path = String(cookie.path);
  if (typeof cookie.httpOnly === "boolean") params.httpOnly = cookie.httpOnly;
  if (typeof cookie.secure === "boolean") params.secure = cookie.secure;
  if (cookie.sameSite) {
    const sameSite = String(cookie.sameSite).toLowerCase();
    params.sameSite = sameSite.charAt(0).toUpperCase() + sameSite.slice(1);
  }
  if (Number.isFinite(Number(cookie.expires)) && Number(cookie.expires) > 0) params.expires = Number(cookie.expires);
  return params;
}

/**
 * Page script: write localStorage / sessionStorage / IndexedDB.
 * Cookies are written through CDP when available, so they are not here — the
 * fallback path below handles the non-HttpOnly remainder.
 */
function importScript(state, options) {
  const clear = options && options.clear === true;
  const expected = options && options.expectedOrigin;
  return `(async () => {
  const expectedOrigin = ${JSON.stringify(expected || null)};
  if (expectedOrigin && location.origin !== expectedOrigin) return { ok: false, notes: ["origin changed before page storage write"] };
  const state = ${JSON.stringify(state)};
  const clear = ${clear ? "true" : "false"};
  const MAX_RECORDS = ${MAX_RECORDS};
  const result = { localStorage: 0, sessionStorage: 0, indexedDB: 0, notes: [] };
  for (const area of ["localStorage", "sessionStorage"]) {
    let store = null;
    try { store = window[area]; } catch { result.notes.push(area + ":unreadable"); continue; }
    if (!store) { result.notes.push(area + ":unavailable"); continue; }
    try { if (clear) store.clear(); } catch { result.notes.push(area + ":clear-failed"); }
    for (const pair of state[area] || []) {
      try { store.setItem(String(pair[0]), pair[1] == null ? "" : String(pair[1])); result[area] += 1; }
      catch { result.notes.push(area + ":write-failed:" + String(pair[0]).slice(0, 40)); }
    }
  }
  for (const database of state.indexedDB || []) {
    let db = null;
    try {
      db = await new Promise((resolve, reject) => {
        const request = indexedDB.open(database.name, Number(database.version) || undefined);
        request.onupgradeneeded = () => {
          const handle = request.result;
          for (const store of database.stores || []) {
            if (handle.objectStoreNames.contains(store.name)) continue;
            const storeOptions = {};
            if (store.keyPath != null) storeOptions.keyPath = store.keyPath;
            if (store.autoIncrement === true) storeOptions.autoIncrement = true;
            handle.createObjectStore(store.name, storeOptions);
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error("blocked"));
      });
    } catch { result.notes.push("indexedDB:" + database.name + ":open-failed"); continue; }
    for (const store of database.stores || []) {
      if (!db.objectStoreNames.contains(store.name)) {
        result.notes.push("indexedDB:" + database.name + "/" + store.name + ":missing");
        continue;
      }
      try {
        const tx = db.transaction(store.name, "readwrite");
        const objectStore = tx.objectStore(store.name);
        let written = 0;
        for (const record of (store.records || []).slice(0, MAX_RECORDS)) {
          if (store.keyPath == null && record.key != null) objectStore.put(record.value, record.key);
          else objectStore.put(record.value);
          written += 1;
        }
        const committed = await new Promise((resolve) => { tx.oncomplete = () => resolve(true); tx.onerror = () => resolve(false); tx.onabort = () => resolve(false); });
        if (committed) result.indexedDB += written;
        else result.notes.push("indexedDB:" + database.name + "/" + store.name + ":transaction-failed");
      } catch { result.notes.push("indexedDB:" + database.name + "/" + store.name + ":write-failed"); }
    }
    try { db.close(); } catch { /* nothing to close */ }
  }
  return result;
})()`;
}

/** Page script: the non-HttpOnly cookie fallback when `Network.setCookie` is denied. */
function cookieScript(cookies, expectedOrigin) {
  return `(() => {
  const expectedOrigin = ${JSON.stringify(expectedOrigin || null)};
  if (expectedOrigin && location.origin !== expectedOrigin) return { ok: false, written: [], skipped: [] };
  const cookies = ${JSON.stringify(cookies)};
  const written = [], skipped = [];
  for (const cookie of cookies) {
    if (cookie.httpOnly) { skipped.push(cookie.name); continue; }
    try {
      let text = encodeURIComponent(cookie.name) + "=" + encodeURIComponent(cookie.value || "");
      if (cookie.path) text += "; path=" + cookie.path;
      if (cookie.domain) text += "; domain=" + cookie.domain;
      if (cookie.secure) text += "; secure";
      if (cookie.sameSite) text += "; samesite=" + String(cookie.sameSite).toLowerCase();
      document.cookie = text;
      const pair = encodeURIComponent(cookie.name) + "=" + encodeURIComponent(cookie.value || "");
      if (document.cookie.split(";").some(item => item.trim() === pair)) written.push(cookie.name);
      else skipped.push(cookie.name);
    } catch { skipped.push(cookie.name); }
  }
  return { written: written, skipped: skipped };
})()`;
}

/**
 * Accept whatever a caller supplies and return a state this module can inject.
 * Unknown fields are dropped, counts are capped, and nothing throws — a state
 * file is untrusted input like any other.
 */
function normalizeState(raw) {
  const notes = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { state: null, notes: ["state is not an object"] };
  }
  const state = { version: VERSION, origin: "", cookies: [], localStorage: [], sessionStorage: [], indexedDB: [] };
  if (typeof raw.origin === "string") state.origin = raw.origin;
  if (Array.isArray(raw.cookies)) {
    for (const cookie of raw.cookies.slice(0, MAX_KEYS)) {
      if (!cookie || typeof cookie !== "object" || typeof cookie.name !== "string" || !cookie.name) continue;
      state.cookies.push({ ...cookie, name: cookie.name, value: toText(cookie.value) });
    }
  } else if (raw.cookies != null) notes.push("cookies dropped: not a list");
  for (const area of ["localStorage", "sessionStorage"]) {
    if (!Array.isArray(raw[area])) {
      if (raw[area] != null) notes.push(area + " dropped: not a list");
      continue;
    }
    if (raw[area].length > MAX_KEYS) notes.push(area + " truncated " + raw[area].length + ">" + MAX_KEYS);
    for (const pair of raw[area].slice(0, MAX_KEYS)) {
      if (!Array.isArray(pair) || pair.length < 2) continue;
      if (typeof pair[0] !== "string" || !pair[0]) continue;
      state[area].push([pair[0], toText(pair[1])]);
    }
  }
  if (Array.isArray(raw.indexedDB)) {
    for (const database of raw.indexedDB.slice(0, MAX_DATABASES)) {
      if (!database || typeof database.name !== "string" || !database.name) continue;
      const entry = { name: database.name, version: Number(database.version) || 1, stores: [] };
      const stores = Array.isArray(database.stores) ? database.stores.slice(0, MAX_STORES) : [];
      for (const store of stores) {
        if (!store || typeof store.name !== "string" || !store.name) continue;
        entry.stores.push({
          name: store.name,
          keyPath: typeof store.keyPath === "string" ? store.keyPath : null,
          autoIncrement: store.autoIncrement === true,
          records: (Array.isArray(store.records) ? store.records : [])
            .slice(0, MAX_RECORDS)
            .filter((record) => record && typeof record === "object"),
        });
      }
      state.indexedDB.push(entry);
    }
  } else if (raw.indexedDB != null) notes.push("indexedDB dropped: not a list");
  return { state, notes };
}

/** Counts for a result the agent can read without the whole payload. */
function summarize(state) {
  const records = state.indexedDB.reduce(
    (total, database) => total + database.stores.reduce((sum, store) => sum + store.records.length, 0),
    0,
  );
  return {
    origin: state.origin || null,
    cookies: state.cookies.length,
    localStorage: state.localStorage.length,
    sessionStorage: state.sessionStorage.length,
    indexedDB: { databases: state.indexedDB.length, records },
  };
}

/**
 * Redact credential-shaped properties *inside* a value, not only the value's own key.
 * IndexedDB records arrive as `{ key, value }`, and the secret is almost never the
 * key — keying on the primary key alone let `{ key: "u1", value: { token } }` through.
 */
function redactDeep(value) {
  if (Array.isArray(value)) return value.map(redactDeep);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [name, item] of Object.entries(value)) {
    out[name] = SECRET_KEY.test(name) ? redactValue(toText(item)) : redactDeep(item);
  }
  return out;
}

/** Replace secret-looking values; the key stays, so the shape is still visible. */
function redactState(state, includeValues) {
  if (includeValues) return state;
  const copy = JSON.parse(JSON.stringify(state));
  for (const cookie of copy.cookies) cookie.value = redactValue(cookie.value);
  for (const area of ["localStorage", "sessionStorage"]) {
    copy[area] = copy[area].map((pair) => [pair[0], SECRET_KEY.test(pair[0]) ? redactValue(pair[1]) : pair[1]]);
  }
  for (const database of copy.indexedDB) {
    for (const store of database.stores) {
      store.records = store.records.map((record) => {
        const primary = toText(record.key);
        // A record's secret usually sits under an opaque primary key —
        // `{ key: "u1", value: { token: "…" } }` — so the key's name alone is not
        // enough evidence to decide whether the value is safe to hand over.
        if (SECRET_KEY.test(primary)) {
          return { key: record.key, value: redactValue(toText(record.value)) };
        }
        return { ...record, value: redactDeep(record.value) };
      });
    }
  }
  return copy;
}

/**
 * Read the attached target's storage.
 *
 * `deps` is `{ evaluate(expression), cdp({ method, params }) }` — both come from
 * the host in production and are stubbed in tests.
 */
async function exportState(deps, options) {
  const settings = options || {};
  const raw = await deps.evaluate(exportScript());
  const { state, notes } = normalizeState(raw);
  if (!state) return { ok: false, error: "Page returned no storage state", notes };
  if (!isVerifiedOrigin(state.origin)) return { ok: false, error: "Cannot verify the captured page origin.", notes };

  // Cookies with flags (HttpOnly, domain, expiry) only exist on the Network side;
  // document.cookie is the fallback and cannot see the HttpOnly ones.
  let httpOnly = false;
  try {
    const response = await deps.cdp({ method: "Network.getAllCookies", params: {} });
    if (Array.isArray(response && response.cookies)) {
      // getAllCookies answers for the whole browser, not for this page, so an
      // unfiltered set would hand the agent another site's session. Keep only what a
      // request to this origin would actually send.
      const pageHost = hostOf(state.origin);
      const scoped = pageHost
        ? response.cookies.filter((cookie) => hostMatches(cookie.domain, pageHost))
        : response.cookies;
      if (pageHost && scoped.length !== response.cookies.length) {
        notes.push(`dropped ${response.cookies.length - scoped.length} cookie(s) belonging to other sites`);
      }
      state.cookies = scoped.map((cookie) => ({ ...cookie, httpOnly: cookie.httpOnly === true }));
      httpOnly = true;
    }
  } catch {
    notes.push("Network.getAllCookies unavailable: HttpOnly cookies were not captured");
  }
  const includeValues = settings.includeValues === true;
  return {
    ok: true,
    summary: summarize(state),
    httpOnly,
    redacted: !includeValues,
    notes: [...new Set([...notes, ...(Array.isArray(raw && raw.notes) ? raw.notes : [])])],
    state: redactState(state, includeValues),
  };
}

/**
 * Write a state into the attached target. Cookies go through CDP when allowed,
 * then everything else through one page script.
 */
let importActive = false;

async function verifiedTarget(deps) {
  if (typeof deps.targetId !== "function") return null;
  try {
    const id = await deps.targetId();
    return typeof id === "string" && id.length > 0 && id.length <= 256 ? id : null;
  } catch { return null; }
}

async function importState(rawState, deps, options) {
  if (importActive) return { ok: false, error: "A storage import is already active.", notes: [] };
  importActive = true;
  try { return await importStateOnce(rawState, deps, options); }
  finally { importActive = false; }
}

async function importStateOnce(rawState, deps, options) {
  const settings = options || {};
  const { state, notes } = normalizeState(rawState);
  if (!state) return { ok: false, error: "state is not an object", notes };
  const guarded = settings.allowCrossOrigin !== true;
  let pageOrigin = null;
  if (guarded) {
    try { pageOrigin = await deps.evaluate("location.origin"); } catch { /* fail closed */ }
    if (!isVerifiedOrigin(state.origin) || !isVerifiedOrigin(pageOrigin)) {
      return { ok: false, error: !isVerifiedOrigin(state.origin)
        ? "Cannot verify the captured state origin. Capture a new state on its original page before importing."
        : "Cannot verify the attached page origin. Open the matching origin and retry.",
        notes: [...notes, "origin guard refused the import"] };
    }
    if (state.origin !== pageOrigin || (settings.pageOrigin && settings.pageOrigin !== pageOrigin)) {
      return { ok: false, error: `state was captured on ${state.origin} but the attached page is ${pageOrigin}. Open that origin first and retry.`,
        notes: [...notes, "origin guard refused the import"] };
    }
  }
  const expectedOrigin = guarded ? pageOrigin : null;
  const expectedTarget = settings.targetId || null;
  const targetMatches = async () => !expectedTarget || await verifiedTarget(deps) === expectedTarget;
  const cookieResult = { written: 0, skipped: 0 };
  let pageWriteStarted = false;
  const fail = (error) => ({ ok: false, error, partial: cookieResult.written > 0 || pageWriteStarted, cookies: cookieResult, notes });
  if (!await targetMatches()) return fail("Browser target changed before import.");

  const pending = [];
  for (const cookie of state.cookies) {
    if (expectedOrigin && cookie.domain && !hostMatches(cookie.domain, hostOf(expectedOrigin))) {
      cookieResult.skipped += 1;
      continue;
    }
    if (!await targetMatches()) return fail("Browser target changed during import.");
    try {
      const result = await deps.cdp({ method: "Network.setCookie", params: cookieParams(cookie, expectedOrigin) });
      if (result?.success !== true && result?.result?.success !== true) throw new Error("Unconfirmed cookie write");
      cookieResult.written += 1;
    } catch {
      pending.push(cookie);
    }
  }
  if (pending.length) {
    if (!await targetMatches()) return fail("Browser target changed before cookie fallback.");
    let fallback;
    try { fallback = await deps.evaluate(cookieScript(pending, expectedOrigin)); }
    catch { /* report failed fallback */ }
    if (fallback?.ok === false) return fail("Page origin changed before cookie fallback.");
    const written = Array.isArray(fallback?.written) ? Math.min(pending.length, fallback.written.length) : 0;
    cookieResult.written += written;
    cookieResult.skipped += pending.length - written;
    notes.push("Network.setCookie refused or unconfirmed; used document.cookie, HttpOnly cookies skipped");
  }

  if (!await targetMatches()) return fail("Browser target changed before page storage write.");
  let page;
  pageWriteStarted = true;
  try { page = await deps.evaluate(importScript(state, { clear: settings.clear === true, expectedOrigin })); }
  catch { return fail("Page storage write failed."); }
  if (!page || typeof page !== "object" || page.ok === false) {
    return fail("Page storage write was not confirmed; the page may have navigated.");
  }
  if (Array.isArray(page.notes)) notes.push(...page.notes);
  const localStorage = Number(page.localStorage) || 0;
  const sessionStorage = Number(page.sessionStorage) || 0;
  const indexedDB = Number(page.indexedDB) || 0;
  const partial = cookieResult.skipped > 0 || localStorage < state.localStorage.length ||
    sessionStorage < state.sessionStorage.length || indexedDB < summarize(state).indexedDB.records ||
    (Array.isArray(page.notes) && page.notes.length > 0);
  return { ok: true, partial, origin: state.origin || null, cookies: cookieResult,
    localStorage, sessionStorage, indexedDB, notes: [...new Set(notes)] };
}

/**
 * Re-apply an armed state after navigation.
 *
 * Steel hooks Chrome's `framenavigated`; this plugin has no event surface, so the
 * re-application happens at the start of the next tool call instead. A state is
 * origin-scoped: writing `example.com` localStorage on another site would be
 * both useless and wrong, so a navigated origin that does not match is ignored
 * rather than written. Inside the armed origin it is rewritten once per new URL
 * — a single-page app that drops storage on a route change is what this exists
 * for — and at most MAX_REAPPLY times, so a redirect loop cannot spin.
 */
const armedByTarget = new Map();
const ARM_TTL_MS = 15 * 60 * 1000;
const MAX_ARMED_TARGETS = 8;

function pruneArmed(now = Date.now()) {
  for (const [id, entry] of armedByTarget) if (entry.expiresAt <= now) armedByTarget.delete(id);
}

function arm(rawState, targetId) {
  const { state, notes } = normalizeState(rawState);
  pruneArmed();
  if (typeof targetId !== "string" || !targetId || !isVerifiedOrigin(state?.origin)) {
    return { armed: false, notes: [...notes, "Verified browser target and origin are required for automatic reapplication."] };
  }
  armedByTarget.delete(targetId);
  while (armedByTarget.size >= MAX_ARMED_TARGETS) armedByTarget.delete(armedByTarget.keys().next().value);
  const expiresAt = Date.now() + ARM_TTL_MS;
  armedByTarget.set(targetId, { state, lastUrl: "", applied: 0, running: false, expiresAt });
  return { armed: true, origin: state.origin, expiresAt, notes };
}

function disarm(targetId) {
  if (typeof targetId === "string" && targetId) armedByTarget.delete(targetId);
  else if (arguments.length === 0) armedByTarget.clear();
}

function armedOrigin(targetId) {
  pruneArmed();
  return armedByTarget.get(targetId)?.state.origin || null;
}

async function syncFrom(url, deps) {
  pruneArmed();
  if (!armedByTarget.size) return null;
  const targetId = await verifiedTarget(deps);
  const entry = armedByTarget.get(targetId);
  if (!entry || entry.running) return null;
  const href = String(url || "");
  let origin;
  try { origin = new URL(href).origin; } catch { return null; }
  if (origin !== entry.state.origin || href === entry.lastUrl) return null;
  if (entry.applied >= MAX_REAPPLY) return { ok: false, origin,
    reason: "re-applied " + MAX_REAPPLY + " times; not again until the state is re-armed", notes: [] };
  entry.running = true;
  entry.applied += 1;
  try {
    const result = await importState(entry.state, deps, { clear: false, pageOrigin: origin, targetId });
    if (result.ok && !result.partial) entry.lastUrl = href;
    return { ...result, reapplied: result.ok && !result.partial };
  } finally { entry.running = false; }
}

module.exports = {
  exportState,
  importState,
  verifiedTarget,
  normalizeState,
  redactState,
  summarize,
  arm,
  disarm,
  armedOrigin,
  syncFrom,
  exportScript,
  importScript,
};
