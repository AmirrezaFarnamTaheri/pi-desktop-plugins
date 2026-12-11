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
/**
 * Byte budget for one CDP payload, in both directions.
 *
 * The host kills a `Runtime.evaluate` at 30 s and detaches the debugger session
 * when it does, so a page holding tens of megabytes of storage would fail
 * opaquely. Both scripts therefore cap what they serialize.
 */
/**
 * Wall-clock budget for one page script.
 *
 * The host kills any `Runtime.evaluate` at 30 s (`BROWSER_CDP_TIMEOUT_MS`) and
 * detaches the shared debugger session with it, so a page whose IndexedDB walk
 * runs long fails opaquely AND takes the session down. The script stops itself
 * first and reports what it did not read.
 */
const MAX_SCRIPT_MS = 8000;
const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
const MAX_VALUE_BYTES = 256 * 1024;
/** What `redactValue` writes; a state full of these must never be imported. */
const REDACTED_MARKER = /^<redacted( \d+ chars)?>$/;

/** Key names whose value is a credential, not page state. */
const SECRET_KEY = /(token|secret|passw|auth|sess|cookie|api[_-]?key|csrf|jwt|bearer|credentials?|private[_-]?key|signature|nonce|otp|oidc|(^|[_\-.:])pat([_\-.:]|$))/i;

/** Value shapes that are a credential whatever the key is called. */
const SECRET_VALUE = [
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, // JWT
  /\bBearer\s+[A-Za-z0-9._-]{8,}/i,
  /\b(ghp_|gho_|ghu_|ghs_|ghr_|github_pat_)[A-Za-z0-9_]{10,}/, // GitHub
  /\bAKIA[0-9A-Z]{12,}/, // AWS access key id
  /\bxox[baprs]-[A-Za-z0-9-]{8,}/, // Slack
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /"(id_token|access_token|refresh_token|client_secret|password)"\s*:/i,
];

/** True when a value carries a credential even though its key does not say so. */
function looksSecret(text) {
  const value = String(text == null ? "" : text);
  return SECRET_VALUE.some((pattern) => pattern.test(value));
}

/** Redaction decision for one key/value pair. */
function isSecret(name, value) {
  return SECRET_KEY.test(String(name)) || looksSecret(toText(value));
}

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
  const MAX_PAYLOAD_BYTES = ${MAX_PAYLOAD_BYTES}, MAX_VALUE_BYTES = ${MAX_VALUE_BYTES};
  const deadline = Date.now() + ${MAX_SCRIPT_MS};
  const outOfTime = () => Date.now() > deadline;
  const out = { version: ${VERSION}, origin: location.origin, cookies: [], localStorage: [], sessionStorage: [], indexedDB: [], notes: [] };
  const json = (value) => {
    try { return JSON.parse(JSON.stringify(value === undefined ? null : value)); } catch { return null; }
  };
  let valueTruncated = false;
  const cap = (value) => {
    const text = typeof value === "string" ? value : (() => { try { return JSON.stringify(value); } catch { return ""; } })();
    if (text && text.length > MAX_VALUE_BYTES) {
      valueTruncated = true;
      return text.slice(0, MAX_VALUE_BYTES) + "…truncated";
    }
    return value;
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
      out[area].push([String(key), cap(json(value))]);
    }
  }
  let names = [];
  // The note is only useful when the browser can answer the question: an older
  // page with no indexedDB.databases at all is not "no databases".
  const listsDatabases = typeof indexedDB !== "undefined" && typeof indexedDB.databases === "function";
  try {
    if (listsDatabases) names = await indexedDB.databases();
  } catch { out.notes.push("indexedDB:databases-threw"); }
  names = Array.isArray(names) ? names : [];
  if (!listsDatabases) out.notes.push("indexedDB:databases-unavailable");
  else if (!names.length) out.notes.push("indexedDB:no-databases-listed");
  // A DOMStringList is iterable in a real browser but an embedder may hand back
  // only its length/contains surface, so read it defensively.
  const storeNamesOf = (list) => {
    if (!list) return [];
    try { if (typeof list[Symbol.iterator] === "function") return [...list]; } catch { /* not iterable */ }
    const names = [];
    try {
      const total = Number(list.length) || 0;
      for (let i = 0; i < total; i += 1) {
        const name = typeof list.item === "function" ? list.item(i) : list[i];
        if (name != null) names.push(String(name));
      }
    } catch { /* unreadable store list */ }
    return names;
  };
  for (const info of names.slice(0, MAX_DATABASES)) {
    if (!info || !info.name) continue;
    if (outOfTime()) { out.notes.push("export stopped at its " + ${MAX_SCRIPT_MS} + " ms budget (the host kills a CDP call at 30 s and detaches the session); the rest of IndexedDB was not read"); break; }
    let db = null;
    try {
      db = await new Promise((resolve, reject) => {
        const request = indexedDB.open(info.name);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error("blocked"));
      });
    } catch { out.notes.push("indexedDB:" + info.name + ":open-failed"); continue; }
    const entry = { name: db.name || info.name, version: db.version, stores: [] };
    const allStores = storeNamesOf(db.objectStoreNames);
    const storeNames = allStores.slice(0, MAX_STORES);
    if (allStores.length > MAX_STORES) out.notes.push("indexedDB:" + entry.name + ":truncated-stores");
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
            if (outOfTime()) { out.notes.push("indexedDB:" + db.name + "/" + storeName + ":time-budget"); resolve(); return; }
            if (meta.records.length >= MAX_RECORDS) { out.notes.push("indexedDB:" + db.name + "/" + storeName + ":truncated"); resolve(); return; }
            meta.records.push({ key: json(cursor.primaryKey), value: cap(json(cursor.value)) });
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
  if (valueTruncated) out.notes.push("a stored value was truncated to " + MAX_VALUE_BYTES + " bytes");
  const size = () => { try { return JSON.stringify(out).length; } catch { return 0; } };
  if (size() > MAX_PAYLOAD_BYTES) {
    out.notes.push("export truncated: serialized state exceeded " + MAX_PAYLOAD_BYTES + " bytes");
    const shed = { indexedDB: 0, sessionStorage: 0, localStorage: 0, cookies: 0 };
    const halve = (list) => {
      const keep = list.slice(0, Math.max(1, Math.floor(list.length / 2)));
      const dropped = list.length - keep.length;
      list.length = 0;
      for (const item of keep) list.push(item);
      return dropped;
    };
    let guard = 0;
    while (size() > MAX_PAYLOAD_BYTES && guard < 40) {
      guard += 1;
      if (out.indexedDB.length > 1) { shed.indexedDB += halve(out.indexedDB); continue; }
      if (out.sessionStorage.length > 1) { shed.sessionStorage += halve(out.sessionStorage); continue; }
      if (out.localStorage.length > 1) { shed.localStorage += halve(out.localStorage); continue; }
      if (out.cookies.length > 1) { shed.cookies += halve(out.cookies); continue; }
      if (out.indexedDB.length) { shed.indexedDB += out.indexedDB.length; out.indexedDB.length = 0; continue; }
      if (out.sessionStorage.length) { shed.sessionStorage += out.sessionStorage.length; out.sessionStorage.length = 0; continue; }
      if (out.localStorage.length) { shed.localStorage += out.localStorage.length; out.localStorage.length = 0; continue; }
      if (out.cookies.length) { shed.cookies += out.cookies.length; out.cookies.length = 0; continue; }
      break;
    }
    out.notes.push("export shed indexedDB=" + shed.indexedDB + " sessionStorage=" + shed.sessionStorage + " localStorage=" + shed.localStorage + " cookies=" + shed.cookies);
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

/**
 * Page script: the non-HttpOnly cookie fallback when `Network.setCookie` is denied.
 *
 * Two rules protect the write: every attribute value is stripped of `;` and CR/LF
 * so an untrusted state cannot append attributes of its own, and a `__Host-` /
 * `__Secure-` cookie is skipped with a note instead of being silently dropped by
 * the browser for missing its required flags.
 */
function cookieScript(cookies, expectedOrigin) {
  return `(() => {
  const expectedOrigin = ${JSON.stringify(expectedOrigin || null)};
  const cookies = ${JSON.stringify(cookies)};
  const written = [], skipped = [], notes = [];
  if (expectedOrigin && location.origin !== expectedOrigin) return { ok: false, written: written, skipped: skipped, notes: notes };
  const clean = (value) => String(value == null ? "" : value).replace(/[;\\r\\n]/g, "").trim();
  const sameSite = (value) => {
    const text = clean(value).toLowerCase();
    return ["strict", "lax", "none"].includes(text) ? text : "";
  };
  for (const cookie of cookies) {
    const name = String(cookie.name || "");
    if (cookie.httpOnly) { skipped.push(name); continue; }
    if (/^__(Host|Secure)-/i.test(name)) {
      notes.push("skipped " + name + ": a cookie with that prefix needs attributes document.cookie cannot guarantee here");
      skipped.push(name);
      continue;
    }
    try {
      let text = encodeURIComponent(name) + "=" + encodeURIComponent(cookie.value || "");
      const path = clean(cookie.path);
      const domain = clean(cookie.domain);
      const site = sameSite(cookie.sameSite);
      if (path) text += "; path=" + path;
      if (domain) text += "; domain=" + domain;
      if (cookie.secure === true) text += "; secure";
      if (site) text += "; samesite=" + site;
      document.cookie = text;
      const pair = encodeURIComponent(name) + "=" + encodeURIComponent(cookie.value || "");
      if (document.cookie.split(";").some(item => item.trim() === pair)) written.push(name);
      else skipped.push(name);
    } catch { skipped.push(name); }
  }
  return { written: written, skipped: skipped, notes: notes };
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
  // A redacted export carries `<redacted N chars>` where the values were. Writing
  // those into a page destroys the real credentials silently, so refuse it here.
  if (containsRedaction(state)) {
    return {
      state: null,
      redacted: true,
      notes: [...notes, "state carries redaction markers"],
    };
  }
  return { state, notes };
}

/** True when a value is a redaction placeholder rather than a real value. */
function isRedaction(value) {
  return REDACTED_MARKER.test(toText(value));
}

/** True when any part of a normalized state still holds a placeholder. */
function containsRedaction(state) {
  for (const cookie of state.cookies) if (isRedaction(cookie.value)) return true;
  for (const area of ["localStorage", "sessionStorage"]) {
    for (const pair of state[area]) if (isRedaction(pair[1])) return true;
  }
  for (const database of state.indexedDB) {
    for (const store of database.stores) {
      for (const record of store.records) if (isRedaction(record.value)) return true;
    }
  }
  return false;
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
    out[name] = isSecret(name, item) ? redactValue(toText(item)) : redactDeep(item);
  }
  return out;
}

/** Replace secret-looking values; the key stays, so the shape is still visible. */
function redactState(state, includeValues) {
  if (includeValues) return state;
  const copy = JSON.parse(JSON.stringify(state));
  for (const cookie of copy.cookies) cookie.value = redactValue(cookie.value);
  for (const area of ["localStorage", "sessionStorage"]) {
    copy[area] = copy[area].map((pair) => [pair[0], isSecret(pair[0], pair[1]) ? redactValue(pair[1]) : pair[1]]);
  }
  for (const database of copy.indexedDB) {
    for (const store of database.stores) {
      store.records = store.records.map((record) => {
        const primary = toText(record.key);
        // A record's secret usually sits under an opaque primary key —
        // `{ key: "u1", value: { token: "…" } }` — so the key's name alone is not
        // enough evidence to decide whether the value is safe to hand over.
        if (isSecret(primary, record.value)) {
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
  } catch (error) {
    const code = protocolCode(error);
    // document.cookie never reports path/domain/secure/sameSite/expiry, so an
    // export that falls back to it cannot round-trip those attributes.
    notes.push(
      `Network.getAllCookies unavailable${code ? ` (${code})` : ""}: HttpOnly cookies were not captured, and document.cookie cannot report path, domain, secure, sameSite or expiry for the rest`,
    );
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

/**
 * The pinned bug: identity used to come from `Target.getTargetInfo`, which is not
 * in the host's CDP allowlist, so it always threw PERMISSION_DENIED and every
 * caller saw `null`. Identity now comes from an allowlisted `Runtime.evaluate`
 * (`deps.pageIdentity`); `deps.targetId` is still honoured for old callers, and a
 * missing source is a plain `null` instead of a swallowed exception.
 */
async function verifiedTarget(deps) {
  const source = deps && (typeof deps.pageIdentity === "function" ? deps.pageIdentity : deps.targetId);
  if (typeof source !== "function") return null;
  try {
    const id = await source();
    return typeof id === "string" && id.length > 0 && id.length <= 256 ? id : null;
  } catch { return null; }
}

/** Protocol error code from a host CDP failure, for an honest note. */
function protocolCode(error) {
  if (error && typeof error.code === "string" && error.code) return error.code;
  const text = String((error && error.message) || error || "");
  const match = /\b([A-Z][A-Z_]{3,})\b/.exec(text);
  return match ? match[1] : "";
}

async function importState(rawState, deps, options) {
  if (importActive) return { ok: false, error: "A storage import is already active.", notes: [] };
  importActive = true;
  try { return await importStateOnce(rawState, deps, options); }
  finally { importActive = false; }
}

async function importStateOnce(rawState, deps, options) {
  const settings = options || {};
  const { state, notes, redacted } = normalizeState(rawState);
  if (redacted) {
    return {
      ok: false,
      error:
        "This state was exported with redacted values (`<redacted N chars>`); importing it would overwrite the real " +
        "storage with placeholders. Re-export with includeValues:true, then import that state.",
      notes,
    };
  }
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
    if (Array.isArray(fallback?.notes)) notes.push(...fallback.notes);
    notes.push("Network.setCookie refused or unconfirmed; used document.cookie, HttpOnly cookies skipped");
  }

  if (!await targetMatches()) return fail("Browser target changed before page storage write.");
  let page;
  pageWriteStarted = true;
  // A multi-megabyte state embedded in one Runtime.evaluate is what makes the host
  // time the call out (30 s) and detach the shared debugger session.
  const bounded = enforceByteBudget(state, notes);
  try { page = await deps.evaluate(importScript(bounded, { clear: settings.clear === true, expectedOrigin })); }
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
  const href = String(url || "");
  let origin;
  try { origin = new URL(href).origin; } catch { return null; }
  // The armed map is keyed by a stable key the caller supplies (the plugin keys it
  // by origin); an old caller falls back to the page identity.
  const key = typeof deps?.syncKey === "function" ? await deps.syncKey(href) : await verifiedTarget(deps);
  const entry = armedByTarget.get(key);
  if (!entry || entry.running) return null;
  if (origin !== entry.state.origin || href === entry.lastUrl) return null;
  if (entry.applied >= MAX_REAPPLY) return { ok: false, origin,
    reason: "re-applied " + MAX_REAPPLY + " times; not again until the state is re-armed", notes: [] };
  entry.running = true;
  entry.applied += 1;
  try {
    const result = await importState(entry.state, deps, { clear: false, pageOrigin: origin, targetId: await verifiedTarget(deps) });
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
  cookieScript,
};


/**
 * Keep one import payload under the byte budget.
 *
 * The whole state is embedded in the evaluated script, so an oversized one is
 * truncated here — biggest sections first, then oversized values — and the
 * truncation is reported rather than silently pretending the import was complete.
 */
function enforceByteBudget(state, notes) {
  const measure = () => {
    try { return JSON.stringify(state).length; } catch { return 0; }
  };
  if (measure() <= MAX_PAYLOAD_BYTES) return state;
  const shed = { indexedDB: 0, sessionStorage: 0, localStorage: 0, cookies: 0, values: 0 };
  const halve = (list) => {
    const keep = list.slice(0, Math.max(1, Math.floor(list.length / 2)));
    const dropped = list.length - keep.length;
    list.length = 0;
    for (const item of keep) list.push(item);
    return dropped;
  };
  const capValues = () => {
    let changed = 0;
    for (const area of ["localStorage", "sessionStorage"]) {
      for (const pair of state[area]) {
        if (typeof pair[1] === "string" && pair[1].length > MAX_VALUE_BYTES) {
          pair[1] = `${pair[1].slice(0, MAX_VALUE_BYTES)}…truncated`;
          changed += 1;
        }
      }
    }
    for (const database of state.indexedDB) {
      for (const store of database.stores) {
        for (const record of store.records) {
          const text = toText(record.value);
          if (text.length > MAX_VALUE_BYTES) {
            record.value = `${text.slice(0, MAX_VALUE_BYTES)}…truncated`;
            changed += 1;
          }
        }
      }
    }
    shed.values += changed;
    return changed;
  };
  let guard = 0;
  while (measure() > MAX_PAYLOAD_BYTES && guard < 64) {
    guard += 1;
    if (state.indexedDB.length > 1) { shed.indexedDB += halve(state.indexedDB); continue; }
    if (state.sessionStorage.length > 1) { shed.sessionStorage += halve(state.sessionStorage); continue; }
    if (state.localStorage.length > 1) { shed.localStorage += halve(state.localStorage); continue; }
    if (state.cookies.length > 1) { shed.cookies += halve(state.cookies); continue; }
    if (capValues() > 0) continue;
    if (state.indexedDB.length) { shed.indexedDB += state.indexedDB.length; state.indexedDB = []; continue; }
    if (state.sessionStorage.length) { shed.sessionStorage += state.sessionStorage.length; state.sessionStorage = []; continue; }
    if (state.localStorage.length) { shed.localStorage += state.localStorage.length; state.localStorage = []; continue; }
    if (state.cookies.length) { shed.cookies += state.cookies.length; state.cookies = []; continue; }
    break;
  }
  notes.push(
    `import payload truncated to stay under ${MAX_PAYLOAD_BYTES} bytes ` +
      `(indexedDB=${shed.indexedDB} sessionStorage=${shed.sessionStorage} localStorage=${shed.localStorage} ` +
      `cookies=${shed.cookies} values=${shed.values})`,
  );
  return state;
}
