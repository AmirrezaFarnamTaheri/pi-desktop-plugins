"use strict";

/**
 * The three things the operator could not do from the Key Pool panel:
 * add a provider, add a key to a provider, and sign a provider in.
 *
 * Each test drives the real `renderer/panel.js` (and `views/dock.js`) inside the
 * DOM stub from `./panel-dom.js`, which is built by parsing the shipped
 * `index.html` — so "there is no button" means the page really has no button,
 * not that the stub forgot one.
 *
 * The bridge answers the way `main.js` does today: a channel it does not
 * implement comes back as `{ ok: false, error: "unknown channel <name>" }`.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadPage, flush, settle } = require("./panel-dom");

const PANEL = { html: "renderer/index.html", script: "renderer/panel.js" };
const DOCK = { html: "views/index.html", script: "views/dock.js" };

const KEY_ID = "k1";
const PROVIDER_ID = "openai";

function keyRowFixture(overrides = {}) {
  return {
    id: KEY_ID,
    label: "primary",
    masked: "sha256:abcdef",
    weight: 1,
    enabled: true,
    state: "ready",
    health: "ok",
    cooldownMs: 0,
    cooldownUntil: null,
    backoffLevel: 0,
    assignedCount: 0,
    lastUsedAt: null,
    lastOutcome: null,
    quota: { limitRequests: null, remainingRequests: null, resetAt: null, limitTokens: null, remainingTokens: null },
    remainingShare: null,
    ...overrides,
  };
}

function providerFixture(overrides = {}) {
  const keys = overrides.keys || [keyRowFixture()];
  return {
    providerId: PROVIDER_ID,
    name: "OpenAI key pool",
    baseUrl: "https://api.openai.com/v1",
    apiStyle: "responses",
    origin: "app",
    appHasKey: false,
    connected: true,
    pinnedSessions: 0,
    strategies: ["round_robin", "least_recently_used", "least_used", "weighted"],
    error: null,
    recovery: null,
    models: ["gpt-4o"],
    pool: {
      providerId: PROVIDER_ID,
      strategy: "round_robin",
      total: keys.length,
      ready: keys.length,
      benched: 0,
      health: { ok: keys.length, cooldown: 0, dead: 0 },
      nextRecoveryAt: null,
      keys,
    },
    ...overrides,
    keys: undefined,
  };
}

function overviewFixture(providers = [providerFixture()]) {
  return {
    providers,
    probeSupported: true,
    dataDir: "C:\\fixture\\keypool",
    sync: null,
    limits: { maxKeysPerProvider: 50, minSecretLength: 8, maxWeight: 100 },
  };
}

async function openPage(config, options = {}) {
  const page = loadPage({
    ...config,
    overview: options.overview || overviewFixture(),
    answers: options.answers,
  });
  const api = page.sandbox.__keyPool || page.sandbox.__keyPoolDock;
  assert.ok(api, `${config.script} exposes its state for the harness`);
  await settle(() => api.state.status !== "loading");
  await flush();
  return { page, api };
}

/** The status line the operator actually reads. */
function statusText(page) {
  return page.element("statusLine").textContent;
}

/**
 * The payload as plain data. `main.js` runs in another realm, so an array the
 * renderer built has that realm's `Array.prototype` and a strict comparison
 * against a literal here would fail on the prototype, not on the value.
 */
function payloadOf(call) {
  return JSON.parse(JSON.stringify(call.payload));
}

/* ------------------------------------------- 1. adding a provider */

test("the panel offers a control to add a provider", async () => {
  const { page } = await openPage(PANEL);
  assert.ok(
    page.document.has("addProviderBtn"),
    "renderer/index.html has no Add provider control: a provider that is neither in PI-Desktop nor in the curated catalogue can never be pooled from this panel",
  );
});

test("Add provider sends keypool.addProvider with exactly what the operator typed", async () => {
  const { page } = await openPage(PANEL, {
    answers: {
      "keypool.addProvider": () => ({ ok: true, data: { providerId: "my-gateway", needsReload: true } }),
    },
  });

  const button = page.element("addProviderBtn");
  assert.ok(!button.synthetic, "the topbar has an Add provider button");
  button.click();
  await flush();

  const form = page.element("addProviderForm");
  assert.equal(form.hidden, false, "clicking Add provider must reveal the form");

  form.querySelector(".provider-id-input").value = "my-gateway";
  form.querySelector(".provider-name-input").value = "My gateway";
  form.querySelector(".provider-url-input").value = "https://gateway.example/v1";
  form.querySelector(".provider-style-select").value = "chat_completions";
  form.querySelector(".provider-models-input").value = "model-a, model-b";

  form.querySelector(".provider-submit").click();
  await settle(() => statusText(page).includes("reload"));

  const [call] = page.callsTo("keypool.addProvider");
  assert.ok(call, "the form must call keypool.addProvider");
  assert.deepEqual(
    payloadOf(call),
    {
      providerId: "my-gateway",
      name: "My gateway",
      baseUrl: "https://gateway.example/v1",
      apiStyle: "chat_completions",
      models: ["model-a", "model-b"],
    },
    "the channel payload is the form, field for field",
  );
  assert.equal(statusText(page).includes("reload"), true, "a new provider needs a reload and the panel says so");
});

test("an incomplete provider is refused in the form, with no channel call", async () => {
  const { page } = await openPage(PANEL, {
    answers: { "keypool.addProvider": () => ({ ok: true, data: {} }) },
  });
  page.element("addProviderBtn").click();
  await flush();
  const form = page.element("addProviderForm");
  form.querySelector(".provider-id-input").value = "My Gateway!";
  form.querySelector(".provider-name-input").value = "My gateway";
  form.querySelector(".provider-url-input").value = "not a url";
  form.querySelector(".provider-submit").click();
  await flush();

  assert.equal(page.callsTo("keypool.addProvider").length, 0, "a bad id or URL never reaches the plugin");
  const error = form.querySelector(".provider-error");
  assert.equal(error.hidden, false, "the form explains what is wrong");
  assert.match(error.textContent, /id|url/i);
});

test("a build that cannot create providers says what to do instead of \"unknown channel\"", async () => {
  // Today's main.js has no `keypool.addProvider`. The panel must not print a
  // channel name at a person: it has to name the route that does work.
  const { page } = await openPage(PANEL);
  page.element("addProviderBtn").click();
  await flush();
  const form = page.element("addProviderForm");
  form.querySelector(".provider-id-input").value = "my-gateway";
  form.querySelector(".provider-name-input").value = "My gateway";
  form.querySelector(".provider-url-input").value = "https://gateway.example/v1";
  form.querySelector(".provider-submit").click();
  await settle(() => form.querySelector(".provider-error").hidden === false);

  const error = form.querySelector(".provider-error");
  assert.equal(error.hidden, false, "the failure is shown in the form");
  assert.match(error.textContent, /Settings . AI providers/i, "and points at the route that works today");
  assert.doesNotMatch(error.textContent, /unknown channel/i, "never a raw channel name");
});

/* ------------------------------------------------ 2. adding a key */

test("a card's Add keys button reveals the paste form and submits keypool.addKeys", async () => {
  const { page } = await openPage(PANEL);
  const card = page.selectors(".card")[0];
  assert.ok(card, "the provider card rendered");

  const openButton = card.querySelector(".add-key-open");
  const form = card.querySelector(".add-form");
  assert.equal(form.hidden, true, "the form starts hidden");

  openButton.click();
  assert.equal(form.hidden, false, "Add keys reveals the form");

  form.querySelector(".secrets-input").value = "sk-fixture-aaaa1111";
  form.querySelector(".label-input").value = "second";
  form.querySelector(".weight-input").value = "2";
  form.querySelector(".add-submit").click();
  await settle(() => page.callsTo("keypool.addKeys").length > 0);

  const [call] = page.callsTo("keypool.addKeys");
  assert.ok(call, "the form must call keypool.addKeys");
  assert.deepEqual(payloadOf(call), { providerId: PROVIDER_ID, text: "sk-fixture-aaaa1111", label: "second", weight: 2 });
});

test("a refused paste is reported at the form, not only in the page header", async () => {
  // `main.js` throws `rejected[0].error` when nothing was accepted (a duplicate,
  // a pool at its 50-key cap, a key shorter than 8 characters). That error used
  // to land in the page-wide status line above the cards, off-screen while the
  // operator is looking at the form: the paste looked like a no-op.
  const { page } = await openPage(PANEL, {
    answers: {
      "keypool.addKeys": () => ({ ok: false, error: 'That key is already in the pool as "primary".' }),
    },
  });
  const card = page.selectors(".card")[0];
  card.querySelector(".add-key-open").click();
  const form = card.querySelector(".add-form");
  form.querySelector(".secrets-input").value = "sk-fixture-aaaa1111";
  form.querySelector(".add-submit").click();
  await settle(() => !form.querySelector(".form-error").hidden);

  const error = form.querySelector(".form-error");
  assert.equal(error.hidden, false, "the card's own error line is used");
  assert.match(error.textContent, /already in the pool/);
  assert.equal(form.hidden, false, "the form stays open so the paste can be corrected");
});

/* ----------------------------------------------- 3. signing a provider in */

test("a provider with no credential offers Sign in, and it calls keypool.authStart", async () => {
  const { page } = await openPage(PANEL, {
    overview: overviewFixture([providerFixture({ connected: false })]),
    answers: {
      "keypool.authStart": () => ({ ok: true, data: { state: "pending", message: "Finish signing in to OpenAI key pool." } }),
    },
  });

  const card = page.selectors(".card")[0];
  const auth = card.querySelector(".auth-start");
  assert.ok(auth, "the card has a sign-in control");
  assert.equal(auth.hidden, false, "a provider PI-Desktop holds no credential for shows it");

  auth.click();
  await settle(() => /signing in/i.test(statusText(page)));
  const [call] = page.callsTo("keypool.authStart");
  assert.ok(call, "signing in must call keypool.authStart");
  assert.deepEqual(payloadOf(call), { providerId: PROVIDER_ID });
  assert.match(statusText(page), /signing in/i);
});

test("a connected provider shows no sign-in control", async () => {
  const { page } = await openPage(PANEL);
  const card = page.selectors(".card")[0];
  const auth = card.querySelector(".auth-start");
  assert.ok(!auth || auth.hidden === true, "a connected provider must not nag for a login");
});

/* ------------------------------------------------- the dock's add dialog */

test("the dock's add-keys dialog still sends keypool.addKeys", async () => {
  const { page } = await openPage(DOCK);
  const providerRow = page.selectors(".provider")[0];
  assert.ok(providerRow, "the dock rendered a provider row");

  const addButton = providerRow.querySelector(".provider-actions .mini");
  assert.ok(addButton, "the dock offers add keys");
  addButton.click();
  await flush();

  const dialog = page.selectors(".add-card")[0];
  assert.ok(dialog, "the paste dialog opened");
  dialog.querySelector(".add-field").value = "sk-fixture-bbbb2222";
  dialog.querySelector(".add-submit").click();
  await settle(() => page.callsTo("keypool.addKeys").length > 0);

  const [call] = page.callsTo("keypool.addKeys");
  assert.deepEqual(payloadOf(call), { providerId: PROVIDER_ID, text: "sk-fixture-bbbb2222" });
});
