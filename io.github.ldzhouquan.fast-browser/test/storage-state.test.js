"use strict";

const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");

const storage = require(path.join(__dirname, "..", "lib", "storage-state.js"));

/* ------------------------------------------------------------------ stubs */

/** A transport whose evaluate returns whatever the test queued. */
function stubDeps({ evaluated = [], cdpImpl } = {}) {
  const calls = { evaluate: [], cdp: [] };
  const queue = [...evaluated];
  return {
    calls,
    targetId: async () => "fixture-target",
    async evaluate(expression) {
      calls.evaluate.push(expression);
      return queue.length > 1 ? queue.shift() : queue[0];
    },
    async cdp(args) {
      calls.cdp.push(args);
      return cdpImpl ? cdpImpl(args) : { success: true };
    },
  };
}

const PAGE_STATE = {
  version: 1,
  origin: "https://example.com",
  cookies: [{ name: "sid", value: "abc", httpOnly: false }],
  localStorage: [["theme", "dark"], ["auth_token", "super-secret-value"]],
  sessionStorage: [["draft", "hello"]],
  indexedDB: [{
    name: "app-db",
    version: 2,
    stores: [{ name: "kv", keyPath: "id", autoIncrement: false, records: [{ key: "a", value: { id: "a", n: 1 } }] }],
  }],
  notes: ["indexedDB:no-databases-listed"],
};

/* --------------------------------------------------------------- normalize */

test("normalizeState rejects anything that is not an object", () => {
  for (const bad of [null, undefined, 42, "state", []]) {
    const { state } = storage.normalizeState(bad);
    assert.equal(state, null);
  }
});

test("normalizeState drops malformed entries instead of throwing", () => {
  const { state, notes } = storage.normalizeState({
    cookies: [{ name: "ok", value: "1" }, { value: "no-name" }, null, "string"],
    localStorage: [["keep", "v"], ["", "empty-key"], ["only-one"], { not: "a pair" }],
    sessionStorage: "not-a-list",
    indexedDB: [{ name: "db", stores: [{ name: "s", records: [{ key: 1, value: 2 }, null] }] }, {}],
  });
  assert.equal(state.cookies.length, 1);
  assert.deepEqual(state.localStorage, [["keep", "v"]]);
  assert.deepEqual(state.sessionStorage, []);
  assert.equal(state.indexedDB.length, 1);
  assert.equal(state.indexedDB[0].stores[0].records.length, 1);
  assert.ok(notes.some((note) => note.includes("sessionStorage dropped")));
});

test("normalizeState caps counts and says so", () => {
  const many = Array.from({ length: 900 }, (_, i) => [`k${i}`, "v"]);
  const { state, notes } = storage.normalizeState({ localStorage: many });
  assert.equal(state.localStorage.length, 500);
  assert.ok(notes.some((note) => note.includes("truncated 900>500")));
});

/* --------------------------------------------------------------- redaction */

test("export redacts cookie values and credential-shaped keys by default", async () => {
  const deps = stubDeps({ evaluated: [PAGE_STATE], cdpImpl: () => { throw new Error("not allowlisted"); } });
  const result = await storage.exportState(deps);
  assert.equal(result.ok, true);
  assert.equal(result.redacted, true);
  assert.match(result.state.cookies[0].value, /redacted/);
  assert.match(result.state.localStorage[1][1], /redacted/);
  // A non-secret key keeps its value, so the shape stays usable.
  assert.equal(result.state.localStorage[0][1], "dark");
  assert.equal(result.state.sessionStorage[0][1], "hello");
});

test("includeValues returns the real values and only then", async () => {
  const deps = stubDeps({ evaluated: [PAGE_STATE] });
  const result = await storage.exportState(deps, { includeValues: true });
  assert.equal(result.redacted, false);
  assert.equal(result.state.cookies[0].value, "abc");
  assert.equal(result.state.localStorage[1][1], "super-secret-value");
});

/* ------------------------------------------------------------------ export */

test("export falls back to document.cookie and reports the HttpOnly gap", async () => {
  const deps = stubDeps({ evaluated: [PAGE_STATE], cdpImpl: () => { throw new Error("denied by allowlist"); } });
  const result = await storage.exportState(deps, { includeValues: true });
  assert.equal(result.httpOnly, false);
  assert.ok(result.notes.some((note) => note.includes("HttpOnly cookies were not captured")));
  assert.equal(result.summary.cookies, 1);
  assert.deepEqual(result.summary.indexedDB, { databases: 1, records: 1 });
});

test("export prefers Network.getAllCookies when the domain is allowed", async () => {
  const cookies = [{ name: "sid", value: "abc", httpOnly: true, domain: "example.com", path: "/" }];
  const deps = stubDeps({ evaluated: [PAGE_STATE], cdpImpl: () => ({ cookies }) });
  const result = await storage.exportState(deps, { includeValues: true });
  assert.equal(result.httpOnly, true);
  assert.equal(result.state.cookies[0].httpOnly, true);
  assert.equal(deps.calls.cdp[0].method, "Network.getAllCookies");
});

test("export refuses a page that returns nothing", async () => {
  const deps = stubDeps({ evaluated: [null] });
  const result = await storage.exportState(deps);
  assert.equal(result.ok, false);
});

/* ------------------------------------------------------------------ import */

test("import writes cookies over CDP when allowed", async () => {
  const deps = stubDeps({
    evaluated: ["https://example.com", { localStorage: 2, sessionStorage: 1, indexedDB: 1, notes: [] }],
    cdpImpl: () => ({ success: true }),
  });
  const result = await storage.importState(PAGE_STATE, deps);
  assert.equal(result.ok, true);
  assert.equal(result.cookies.written, 1);
  assert.equal(deps.calls.cdp[0].method, "Network.setCookie");
  assert.equal(deps.calls.evaluate.length, 2, "origin lookup, then the page script - CDP accepted the cookie");
  assert.match(deps.calls.evaluate[1], /setItem/);
  assert.match(deps.calls.evaluate[1], /createObjectStore/);
});

test("import falls back to document.cookie and counts what it could not write", async () => {
  const state = {
    origin: "https://example.com",
    cookies: [
      { name: "sid", value: "abc", httpOnly: true },
      { name: "prefs", value: "1", httpOnly: false },
    ],
  };
  const deps = stubDeps({
    evaluated: [
      "https://example.com", // origin lookup
      { written: ["prefs"], skipped: ["sid"] }, // cookie fallback
      { localStorage: 0, sessionStorage: 0, indexedDB: 0, notes: ["indexedDB:db:open-failed"] },
    ],
    cdpImpl: () => { throw new Error("method not in allowlist"); },
  });
  const result = await storage.importState(state, deps);
  assert.equal(result.cookies.written, 1);
  assert.equal(result.cookies.skipped, 1);
  assert.ok(result.notes.some((note) => note.includes("HttpOnly cookies skipped")));
  assert.ok(result.notes.some((note) => note.includes("open-failed")));
  assert.equal(deps.calls.evaluate.length, 3, "origin lookup, cookie fallback, then the page script");
});

test("import never throws on a hostile state", async () => {
  const deps = stubDeps({ evaluated: [{ notes: [] }] });
  for (const bad of [null, 7, "text", []]) {
    const result = await storage.importState(bad, deps);
    assert.equal(result.ok, false);
  }
});

test("import passes clear through to the page script", async () => {
  const deps = stubDeps({ evaluated: ["https://example.com", { notes: [] }] });
  await storage.importState({ origin: "https://example.com" }, deps, { clear: true });
  assert.match(deps.calls.evaluate[1], /const clear = true/);
});

/* ------------------------------------------------------------- re-apply */

test("an armed state is re-applied once per new URL in its origin", async () => {
  storage.disarm();
  const deps = stubDeps({ evaluated: [PAGE_STATE.origin, { localStorage: 2, sessionStorage: 1, indexedDB: 1, notes: [] }, PAGE_STATE.origin, { localStorage: 2, sessionStorage: 1, indexedDB: 1, notes: [] }] });
  assert.equal(storage.arm(PAGE_STATE, "fixture-target").armed, true);

  assert.equal((await storage.syncFrom("https://example.com/cart", deps)).reapplied, true);
  assert.equal(await storage.syncFrom("https://example.com/cart", deps), null, "the same URL is not rewritten");
  assert.equal(
    (await storage.syncFrom("https://example.com/checkout", deps)).reapplied,
    true,
    "a route change rewrites it",
  );
  assert.equal(await storage.syncFrom("https://other.example.net/", deps), null, "another origin is never written");
  storage.disarm();
});

test("a state without an origin is not armed, so nothing is re-applied", async () => {
  storage.disarm();
  const deps = stubDeps({ evaluated: [{ notes: [] }] });
  const armed = storage.arm({ localStorage: [["a", "b"]] });
  assert.equal(armed.armed, false);
  assert.equal(await storage.syncFrom("https://example.com/", deps), null);
  assert.equal(storage.armedOrigin(), null);
});

test("re-application stops after the cap", async () => {
  storage.disarm();
  const deps = stubDeps({ evaluated: Array.from({ length: 8 }, () => [PAGE_STATE.origin, { localStorage: 2, sessionStorage: 1, indexedDB: 1, notes: [] }]).flat() });
  storage.arm(PAGE_STATE, "fixture-target");
  for (let i = 0; i < 8; i += 1) {
    await storage.syncFrom(`https://example.com/p${i}`, deps);
  }
  const capped = await storage.syncFrom("https://example.com/again", deps);
  assert.equal(capped.ok, false);
  assert.match(capped.reason, /re-applied 8 times/);
  storage.disarm();
});

test("export redacts a credential nested inside an IndexedDB record", async () => {
  const state = {
    origin: "https://example.com",
    indexedDB: [{
      name: "app",
      version: 1,
      stores: [{
        name: "auth",
        keyPath: "id",
        autoIncrement: false,
        records: [{ key: "u1", value: { id: "u1", token: "live-secret", theme: "dark" } }],
      }],
    }],
  };
  const result = await storage.exportState(stubDeps({ evaluated: [state] }));
  const record = result.state.indexedDB[0].stores[0].records[0];
  // The primary key is opaque, which is the normal case — so keying redaction on it
  // alone handed the token to the model.
  assert.match(record.value.token, /redacted/);
  assert.equal(record.value.theme, "dark", "a non-secret field survives, so the shape stays usable");

  const raw = await storage.exportState(stubDeps({ evaluated: [state] }), { includeValues: true });
  assert.equal(raw.state.indexedDB[0].stores[0].records[0].value.token, "live-secret");
});

test("export keeps only the cookies this page would send", async () => {
  const cookies = [
    { name: "sid", value: "ours", httpOnly: true, domain: "example.com", path: "/" },
    { name: "other", value: "theirs", httpOnly: false, domain: ".other.test", path: "/" },
    { name: "parent", value: "ours", httpOnly: false, domain: ".example.com", path: "/" },
  ];
  const deps = stubDeps({ evaluated: [PAGE_STATE], cdpImpl: () => ({ cookies }) });
  const result = await storage.exportState(deps, { includeValues: true });
  // getAllCookies answers for the whole browser, so an unfiltered set would hand the
  // agent another site's session.
  assert.deepEqual(result.state.cookies.map((cookie) => cookie.name), ["sid", "parent"]);
  assert.ok(result.notes.some((note) => note.includes("belonging to other sites")));
});

test("import refuses a state captured on a different origin", async () => {
  const deps = stubDeps({ evaluated: ["https://elsewhere.test"] });
  const result = await storage.importState({ origin: "https://example.com", localStorage: [["a", "b"]] }, deps);
  assert.equal(result.ok, false);
  assert.match(result.error, /captured on https:\/\/example\.com but the attached page is https:\/\/elsewhere\.test/);
  assert.equal(deps.calls.cdp.length, 0, "nothing is written when the guard refuses");
});

test("import fails closed when the captured state has no origin", async () => {
  const deps = stubDeps({ evaluated: ["https://example.com", { notes: [] }] });
  const result = await storage.importState({ ...PAGE_STATE, origin: undefined }, deps);
  assert.equal(result.ok, false);
  assert.equal(deps.calls.cdp.length, 0);
  assert.ok(deps.calls.evaluate.every((expression) => expression === "location.origin"));
});

test("import fails closed when the attached origin is unavailable", async () => {
  for (const origin of [undefined, "", null]) {
    const deps = stubDeps({ evaluated: [origin, { notes: [] }] });
    const result = await storage.importState(PAGE_STATE, deps);
    assert.equal(result.ok, false);
    assert.equal(deps.calls.cdp.length, 0);
    assert.deepEqual(deps.calls.evaluate, ["location.origin"]);
  }
  const deps = stubDeps();
  deps.evaluate = async (expression) => {
    deps.calls.evaluate.push(expression);
    if (expression === "location.origin") throw new Error("target detached");
    return { notes: [] };
  };
  const result = await storage.importState(PAGE_STATE, deps);
  assert.equal(result.ok, false);
  assert.equal(deps.calls.cdp.length, 0);
  assert.deepEqual(deps.calls.evaluate, ["location.origin"]);
});

test("matching opaque or malformed origins are not verified origins", async () => {
  for (const origin of ["null", "not-an-origin", "https://example.com/path"]) {
    const deps = stubDeps({ evaluated: [origin, { notes: [] }] });
    const result = await storage.importState({ ...PAGE_STATE, origin }, deps);
    assert.equal(result.ok, false);
    assert.equal(deps.calls.cdp.length, 0);
    assert.ok(deps.calls.evaluate.every((expression) => expression === "location.origin"));
  }
});

test("only an explicit boolean override allows unverified origins", async () => {
  const state = { ...PAGE_STATE, origin: undefined };
  const refused = stubDeps({ evaluated: ["", { notes: [] }] });
  assert.equal((await storage.importState(state, refused, { allowCrossOrigin: "true" })).ok, false);
  assert.equal(refused.calls.cdp.length, 0);
  const allowed = stubDeps({ evaluated: [{ notes: [] }] });
  assert.equal((await storage.importState(state, allowed, { allowCrossOrigin: true })).ok, true);
  assert.equal(allowed.calls.cdp.length, 1);
  assert.equal(allowed.calls.evaluate.length, 1);
});

test("origin refusal gives actionable guidance without advertising an unsupported tool option", async () => {
  const cases = [
    { state: { ...PAGE_STATE, origin: undefined }, pageOrigin: "https://example.com", guidance: /capture a new state/i },
    { state: PAGE_STATE, pageOrigin: undefined, guidance: /open the matching origin/i },
    { state: PAGE_STATE, pageOrigin: "https://elsewhere.test", guidance: /open that origin/i },
  ];
  for (const { state, pageOrigin, guidance } of cases) {
    const deps = stubDeps({ evaluated: [pageOrigin, { notes: [] }] });
    const result = await storage.importState(state, deps);
    assert.equal(result.ok, false);
    assert.doesNotMatch(result.error, /allowCrossOrigin/i);
    assert.match(result.error, guidance);
    assert.equal(deps.calls.cdp.length, 0);
    assert.deepEqual(deps.calls.evaluate, ["location.origin"]);
  }
});

test("caller origin is an expectation, never proof of live document identity", async () => {
  const deps = stubDeps({ evaluated: ["https://other.example.net", { notes: [] }] });
  const result = await storage.importState(PAGE_STATE, deps, { pageOrigin: PAGE_STATE.origin });
  assert.equal(result.ok, false);
  assert.equal(deps.calls.cdp.length, 0);
});

test("explicit protocol failure is not counted as a cookie write", async () => {
  const deps = stubDeps({ evaluated: [PAGE_STATE.origin, { written: [], skipped: ["sid"] }, { notes: [] }], cdpImpl: () => ({ success: false }) });
  const result = await storage.importState(PAGE_STATE, deps);
  assert.equal(result.cookies.written, 0);
  assert.equal(result.cookies.skipped, 1);
});

test("armed storage is isolated by verified browser target", async () => {
  storage.disarm();
  const deps = stubDeps({ evaluated: [PAGE_STATE.origin, { notes: [] }] });
  deps.targetId = async () => "target-b";
  assert.equal(storage.arm(PAGE_STATE, "target-a").armed, true);
  assert.equal(await storage.syncFrom(PAGE_STATE.origin + "/next", deps), null);
  assert.equal(deps.calls.evaluate.length, 0);
  assert.equal(storage.arm(PAGE_STATE, "").armed, false);
  storage.disarm();
});

test("export does not collect browser-wide cookies when the captured origin is unknown", async () => {
  const deps = stubDeps({ evaluated: [{ ...PAGE_STATE, origin: "" }], cdpImpl: () => ({ cookies: [{ name: "unrelated", value: "fixture", domain: "other.example" }] }) });
  const result = await storage.exportState(deps, { includeValues: true });
  assert.equal(result.ok, false);
  assert.equal(deps.calls.cdp.length, 0);
});

test("page storage script checks the receiving origin before mutation", async () => {
  const vm = require("node:vm");
  const calls = [];
  const sandbox = { location: { origin: "https://other.example" }, window: {
    localStorage: { setItem: (...args) => calls.push(args) },
    sessionStorage: { setItem: (...args) => calls.push(args) },
  } };
  const result = await vm.runInNewContext(storage.importScript({ ...PAGE_STATE, indexedDB: [] }, { expectedOrigin: PAGE_STATE.origin }), sandbox);
  assert.equal(result.ok, false);
  assert.equal(calls.length, 0);
});

test("unconfirmed page storage execution reports possible partial mutation without cookies", async () => {
  for (const response of [null, { ok: false }, new Error("evaluation disconnected")]) {
    const result = await storage.importState({ origin: "https://example.com", localStorage: [["a","b"]] }, {
      targetId: async () => "fixture-target",
      async evaluate(expression) {
        if (expression === "location.origin") return "https://example.com";
        if (response instanceof Error) throw response;
        return response;
      },
      async cdp() { throw new Error("no cookies"); },
    }, { targetId: "fixture-target" });
    assert.equal(result.ok, false);
    assert.equal(result.partial, true);
    assert.equal(result.cookies.written, 0);
  }
});

/* ------------------------------------------------------- audit regressions */

/** Run a page script against a minimal sandbox. */
function runScript(script, sandbox) {
  const vm = require("node:vm");
  return vm.runInNewContext(script, sandbox);
}

function storageStub(entries) {
  const keys = Object.keys(entries);
  return {
    length: keys.length,
    key: (index) => keys[index] ?? null,
    getItem: (key) => (Object.prototype.hasOwnProperty.call(entries, key) ? entries[key] : null),
    setItem: () => {},
    clear: () => {},
  };
}

test("a redacted export is refused instead of writing the placeholder", async () => {
  const deps = stubDeps({ evaluated: ["https://example.com", { notes: [] }] });
  const result = await storage.importState(
    { origin: "https://example.com", localStorage: [["token", "<redacted 42 chars>"]] },
    deps,
  );
  assert.equal(result.ok, false);
  assert.match(result.error, /redacted|without values|includeValues/i);
  assert.equal(deps.calls.evaluate.length, 0, "nothing is evaluated once the state is known to be redacted");
  assert.equal(deps.calls.cdp.length, 0, "nothing is written");
});

test("redaction matches value shapes, not only key names", async () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
  const state = {
    origin: "https://example.com",
    localStorage: [
      ["jwt", jwt],
      ["credentials", "{\"user\":\"a\"}"],
      ["oidc.user:https://issuer.test", jwt],
      ["gh", "ghp_0123456789abcdefghijABCDEFGHIJ012345"],
      ["plain", "Bearer abcdef0123456789"],
      ["blobkey", "-----BEGIN PRIVATE KEY-----"],
      ["awsish", "AKIAIOSFODNN7EXAMPLE"],
      ["nested", `{"id_token":"${jwt}"}`],
      ["theme", "dark"],
    ],
  };
  const result = await storage.exportState(stubDeps({ evaluated: [state], cdpImpl: () => ({ cookies: [] }) }));
  const values = Object.fromEntries(result.state.localStorage);
  for (const key of ["jwt", "credentials", "oidc.user:https://issuer.test", "gh", "plain", "blobkey", "awsish", "nested"]) {
    assert.match(values[key], /redacted/, `${key} must be redacted`);
  }
  assert.equal(values.theme, "dark", "an ordinary value survives");
  const raw = await storage.exportState(stubDeps({ evaluated: [state], cdpImpl: () => ({ cookies: [] }) }), {
    includeValues: true,
  });
  assert.equal(Object.fromEntries(raw.state.localStorage).gh, state.localStorage[3][1]);
});

test("export caps the serialized state inside the page script", async () => {
  const big = "x".repeat(1_500_000);
  const sandbox = {
    window: {
      localStorage: storageStub({ a: big, b: big, c: big, keep: "small" }),
      sessionStorage: storageStub({ draft: "ok" }),
    },
    document: { cookie: "" },
    location: { origin: "https://example.com" },
    indexedDB: { databases: async () => [] },
  };
  const out = await runScript(storage.exportScript(), sandbox);
  const size = JSON.stringify(out).length;
  assert.ok(size <= 2_200_000, `serialized export is ${size} bytes; the page script must cap it`);
  assert.ok(out.notes.some((note) => /truncat/i.test(note)), `truncation is reported: ${JSON.stringify(out.notes)}`);
});

test("import caps the embedded state before it reaches Runtime.evaluate", async () => {
  const deps = stubDeps({ evaluated: ["https://example.com", { localStorage: 1, sessionStorage: 0, indexedDB: 0, notes: [] }] });
  const result = await storage.importState(
    { origin: "https://example.com", localStorage: [["huge", "y".repeat(3_000_000)]] },
    deps,
  );
  const expression = deps.calls.evaluate[1] || "";
  assert.ok(
    expression.length < 2_400_000,
    `the embedded import script is ${expression.length} chars; it must be capped`,
  );
  assert.ok(result.notes.some((note) => /truncat/i.test(note)), `truncation is reported: ${JSON.stringify(result.notes)}`);
});

test("page identity comes from an allowlisted signal instead of Target.getTargetInfo", async () => {
  assert.equal(await storage.verifiedTarget({ pageIdentity: async () => "https://example.com#1024" }), "https://example.com#1024");
  assert.equal(await storage.verifiedTarget({}), null, "no identity source means no identity, not a throw");
  assert.equal(await storage.verifiedTarget({ pageIdentity: async () => { throw new Error("PERMISSION_DENIED"); } }), null);
  assert.equal(await storage.verifiedTarget({ pageIdentity: async () => "" }), null);
});

test("cookie attributes cannot be injected through the document.cookie fallback", async () => {
  const written = [];
  const sandbox = {
    document: {
      get cookie() {
        return written.map((text) => text.split(";")[0]).join("; ");
      },
      set cookie(text) {
        written.push(text);
      },
    },
    location: { origin: "https://example.com" },
  };
  const result = await runScript(
    storage.cookieScript(
      [
        { name: "sid", value: "v", path: "/; domain=evil.test", sameSite: "evil;" },
        { name: "__Host-locked", value: "1", secure: true, path: "/" },
      ],
      "https://example.com",
    ),
    sandbox,
  );
  const text = written[0] || "";
  assert.equal(text.split(";").includes(" domain=evil.test"), false, `injected attribute: ${text}`);
  assert.doesNotMatch(text, /samesite=evil/i, "an unknown SameSite value is dropped, not passed through");
  assert.ok(result.skipped.includes("__Host-locked"), "a __Host- cookie cannot be written without its flags");
  assert.ok(result.notes.some((note) => /__Host-/.test(note)), `the skip is explained: ${JSON.stringify(result.notes)}`);
});

test("the IndexedDB note only fires when the browser lists no databases", async () => {
  const base = {
    window: { localStorage: storageStub({}), sessionStorage: storageStub({}) },
    document: { cookie: "" },
    location: { origin: "https://example.com" },
  };
  const noApi = await runScript(storage.exportScript(), { ...base, indexedDB: {} });
  assert.equal(noApi.notes.some((note) => note.includes("no-databases-listed")), false, "indexedDB.databases is absent, not empty");
  const empty = await runScript(storage.exportScript(), { ...base, indexedDB: { databases: async () => [] } });
  assert.ok(empty.notes.some((note) => note.includes("no-databases-listed")), "a browser that lists none gets the note");
});

test("a denied cookie read is reported with its protocol error code", async () => {
  const deps = stubDeps({
    evaluated: [PAGE_STATE],
    cdpImpl: () => {
      const error = new Error("PERMISSION_DENIED: Network.getAllCookies is not in the allowlist");
      error.code = "PERMISSION_DENIED";
      throw error;
    },
  });
  const result = await storage.exportState(deps);
  assert.ok(
    result.notes.some((note) => note.includes("PERMISSION_DENIED")),
    `the protocol reason is kept: ${JSON.stringify(result.notes)}`,
  );
});

test("a document.cookie-only export says which attributes it could not see", async () => {
  const deps = stubDeps({ evaluated: [PAGE_STATE], cdpImpl: () => { throw new Error("not allowlisted"); } });
  const result = await storage.exportState(deps, { includeValues: true });
  assert.ok(
    result.notes.some((note) => /path|domain|secure|expiry|attributes/i.test(note)),
    `the attribute gap is stated: ${JSON.stringify(result.notes)}`,
  );
});

test("the export page script stops itself before the host's 30 s CDP kill", async () => {
  // The host kills a Runtime.evaluate after 30 s and detaches the shared
  // debugger session with it, so a big IndexedDB walk used to fail opaquely and
  // take the session down. The page script keeps its own time budget.
  let clock = 0;
  const opened = [];
  const request = (name) => {
    const value = { name, version: 1, objectStoreNames: { length: 0, contains: () => false }, close() {} };
    const req = { result: value };
    Object.defineProperty(req, "onsuccess", { set: (fn) => fn() });
    Object.defineProperty(req, "onerror", { set: () => {} });
    Object.defineProperty(req, "onblocked", { set: () => {} });
    return req;
  };
  const sandbox = {
    Date: { now: () => (clock += 5000) },
    window: { localStorage: storageStub({}), sessionStorage: storageStub({}) },
    document: { cookie: "" },
    location: { origin: "https://example.com" },
    indexedDB: {
      databases: async () => [{ name: "one" }, { name: "two" }, { name: "three" }],
      open: (name) => {
        opened.push(name);
        return request(name);
      },
    },
  };
  const out = await runScript(storage.exportScript(), sandbox);
  assert.ok(
    out.notes.some((note) => /time budget|ms budget/i.test(note)),
    `the time budget is reported: ${JSON.stringify(out.notes)}`,
  );
  assert.ok(opened.length < 3, `the walk stopped early; opened ${JSON.stringify(opened)}`);
});
