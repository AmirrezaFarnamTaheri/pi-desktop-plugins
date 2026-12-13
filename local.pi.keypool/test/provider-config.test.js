"use strict";

/**
 * Provider configuration, in both surfaces.
 *
 * Two things the operator could not do from this plugin:
 *
 *   1. add a pool from the dock — it only ever offered "add keys", so a provider
 *      that is neither in PI-Desktop's table nor in the starter catalogue had no
 *      way into a pool from the surface they had open;
 *   2. configure a provider that came from the pool — its model list, its name,
 *      its endpoint, or remove it. "Providers added from the pool cannot be
 *      edited anywhere" was the complaint, and it was literally true: the card
 *      printed the endpoint and nothing could change it.
 *
 * Everything here runs the real `renderer/panel.js` / `views/dock.js` inside the
 * DOM stub from `./panel-dom.js`, which is built by parsing the shipped
 * templates. A dialog these tests can open is therefore a dialog the page really
 * has. The bridges answer with the payloads the plugin contract specifies:
 *
 *   keypool.listModels     { providerId }             → { providerId, models:[{id}], source, message? }
 *   keypool.setModels      { providerId, models }     → { providerId, models:[{id}], needsReload }
 *   keypool.updateProvider { providerId, name?, … }   → { providerId, needsReload }
 *   keypool.removeProvider { providerId }             → { providerId, removed }
 *   keypool.addProvider    { providerId, name, … }    → { providerId, needsReload }
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadPage, flush, settle } = require("./panel-dom");

const PANEL = { html: "renderer/index.html", script: "renderer/panel.js" };
const DOCK = { html: "views/index.html", script: "views/dock.js" };

const PROVIDER_ID = "openai";
const CUSTOM_ID = "my-gateway";

const DECLARED_MESSAGE =
  "Could not read https://gateway.example/v1/models (HTTP 404). The ids this pool already declares are shown instead.";

function keyRowFixture(overrides = {}) {
  return {
    id: "k1",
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

/** A provider that exists only because someone added it from this plugin. */
function customFixture(overrides = {}) {
  return providerFixture({
    providerId: CUSTOM_ID,
    name: "My gateway",
    baseUrl: "https://gateway.example/v1",
    apiStyle: "chat_completions",
    origin: "custom",
    models: ["model-a"],
    ...overrides,
  });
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
  await settle(() => !api.state || api.state.status !== "loading");
  await flush();
  return { page, api };
}

function payloadOf(call) {
  return JSON.parse(JSON.stringify(call.payload));
}

/**
 * Count what a browser would count.
 *
 * The harness searches the parsed root *and* the `body` handle, which are the
 * same tree, so every node inside `<body>` is handed back twice. Deduplicating
 * by identity keeps a "two rows are listed" assertion honest.
 */
function nodes(page, selector) {
  const all = page.selectors(selector);
  return all.filter((node, index) => all.indexOf(node) === index);
}

function modelsDialog(page) {
  return page.selectors(".models-dialog")[0] || null;
}

function checksOf(dialog) {
  return dialog.querySelectorAll(".models-check");
}

function idsOf(dialog) {
  return checksOf(dialog).map((box) => String(box.value));
}

function setTick(box, on) {
  box.checked = on;
  box.fire("change");
}

function statusText(page) {
  return page.element("statusLine").textContent;
}

/* =============================================================== panel: Models */

test("the panel's Models action opens a dialog with the provider's current ids ticked", async () => {
  const { page } = await openPage(PANEL);
  const card = page.selectors(".card")[0];
  assert.ok(card, "the provider card rendered");

  const open = card.querySelector(".models-open");
  assert.ok(open, "the card offers no Models action: the model list can only be changed in Settings");

  open.click();
  await flush();

  const dialog = modelsDialog(page);
  assert.ok(dialog, "clicking Models must open a dialog");
  assert.equal(dialog.getAttribute("role"), "dialog");
  assert.deepEqual(idsOf(dialog), ["gpt-4o"], "the dialog lists the provider's declared model ids");
  assert.equal(checksOf(dialog)[0].checked, true, "the current selection starts ticked");
});

test("Reload from provider asks keypool.listModels for the card's provider", async () => {
  const { page } = await openPage(PANEL, {
    answers: {
      "keypool.listModels": () => ({
        ok: true,
        data: { providerId: PROVIDER_ID, models: [{ id: "gpt-4o" }, { id: "gpt-4.1" }], source: "upstream" },
      }),
    },
  });
  page.selectors(".card")[0].querySelector(".models-open").click();
  await flush();

  const dialog = modelsDialog(page);
  const reload = dialog.querySelector(".models-reload");
  assert.ok(reload, "the dialog offers Reload from provider");
  reload.click();
  await settle(() => page.callsTo("keypool.listModels").length > 0);
  await settle(() => idsOf(dialog).length === 2);

  const [call] = page.callsTo("keypool.listModels");
  assert.deepEqual(payloadOf(call), { providerId: PROVIDER_ID }, "the reload names the card's provider");
  assert.deepEqual(idsOf(dialog), ["gpt-4o", "gpt-4.1"], "the list is what the provider answered");
});

test("ticking two ids and saving posts exactly those ids to keypool.setModels", async () => {
  const { page } = await openPage(PANEL, {
    answers: {
      "keypool.listModels": () => ({
        ok: true,
        data: {
          providerId: PROVIDER_ID,
          models: [{ id: "model-a" }, { id: "model-b" }, { id: "model-c" }],
          source: "upstream",
        },
      }),
      "keypool.setModels": () => ({ ok: true, data: { providerId: PROVIDER_ID, models: [], needsReload: true } }),
    },
  });
  page.selectors(".card")[0].querySelector(".models-open").click();
  await flush();
  const dialog = modelsDialog(page);
  dialog.querySelector(".models-reload").click();
  await settle(() => idsOf(dialog).length === 3);

  for (const box of checksOf(dialog)) setTick(box, ["model-a", "model-c"].includes(String(box.value)));

  dialog.querySelector(".models-save").click();
  await settle(() => page.callsTo("keypool.setModels").length > 0);

  const [call] = page.callsTo("keypool.setModels");
  assert.ok(call, "Save must call keypool.setModels");
  assert.deepEqual(
    payloadOf(call),
    { providerId: PROVIDER_ID, models: ["model-a", "model-c"] },
    "exactly the ticked ids, nothing else",
  );
});

test("Escape closes the Models dialog without a channel call", async () => {
  const { page } = await openPage(PANEL, {
    answers: { "keypool.listModels": () => ({ ok: true, data: { models: [], source: "upstream" } }) },
  });
  page.selectors(".card")[0].querySelector(".models-open").click();
  await flush();
  const dialog = modelsDialog(page);
  assert.ok(dialog, "the dialog opened");

  dialog.fire("keydown", { key: "Escape" });
  await flush();

  assert.ok(!modelsDialog(page), "Escape must close the dialog");
  assert.equal((page.document.listeners.get("keydown") || []).length, 0, "the closed modal releases its keyboard listener");
  assert.equal(page.callsTo("keypool.listModels").length, 0, "closing is not a request");
  assert.equal(page.callsTo("keypool.setModels").length, 0, "closing never saves");
});

test("a failed listModels shows its message and leaves the dialog open", async () => {
  const { page } = await openPage(PANEL, {
    answers: {
      "keypool.listModels": () => ({ ok: false, error: "The provider answered 502 Bad Gateway." }),
    },
  });
  page.selectors(".card")[0].querySelector(".models-open").click();
  await flush();
  const dialog = modelsDialog(page);
  dialog.querySelector(".models-reload").click();
  await settle(() => !dialog.querySelector(".dialog-message").hidden);

  const message = dialog.querySelector(".dialog-message");
  assert.equal(message.hidden, false, "the failure is shown inside the dialog");
  assert.match(message.textContent, /502/, "and it names what went wrong");
  assert.ok(modelsDialog(page), "a failed reload must not close the dialog");
});

test("a declared fallback prints the plugin's message verbatim", async () => {
  const { page } = await openPage(PANEL, {
    answers: {
      "keypool.listModels": () => ({
        ok: true,
        data: { providerId: PROVIDER_ID, models: [{ id: "gpt-4o" }], source: "declared", message: DECLARED_MESSAGE },
      }),
    },
  });
  page.selectors(".card")[0].querySelector(".models-open").click();
  await flush();
  const dialog = modelsDialog(page);
  dialog.querySelector(".models-reload").click();
  await settle(() => !dialog.querySelector(".dialog-message").hidden);

  assert.equal(
    dialog.querySelector(".dialog-message").textContent,
    DECLARED_MESSAGE,
    "when the fetch fell back, the operator is told why — the plugin's own sentence, unedited",
  );
});

test("a reload that came from the provider does not read like a failed fetch", async () => {
  // `source` is the difference between "this is what the endpoint offers" and
  // "the endpoint could not be reached, so here is what the pool already had".
  // If both looked the same, the operator would save a stale list believing it
  // came from the provider.
  const { page } = await openPage(PANEL, {
    answers: {
      "keypool.listModels": () => ({
        ok: true,
        data: { providerId: PROVIDER_ID, models: [{ id: "gpt-4o" }, { id: "gpt-4.1" }], source: "upstream" },
      }),
    },
  });
  page.selectors(".card")[0].querySelector(".models-open").click();
  await flush();
  const dialog = modelsDialog(page);
  dialog.querySelector(".models-reload").click();
  await settle(() => !dialog.querySelector(".dialog-message").hidden);

  const message = dialog.querySelector(".dialog-message").textContent;
  assert.match(message, /from the provider/i, "a successful fetch says where the list came from");
  assert.notEqual(message, DECLARED_MESSAGE, "and it is not the fallback sentence");
  assert.doesNotMatch(message, /could not read/i);
});

test("a listModels refusal with an object error shows its message, not [object Object]", async () => {
  // `keypool.listModels` refuses with `{ code, message }` while every other
  // channel refuses with a string. Passing the object straight into `new Error`
  // printed "[object Object]" at the operator, which is worse than silence.
  const { page } = await openPage(PANEL, {
    answers: {
      "keypool.listModels": () => ({
        ok: false,
        error: { code: "no_key", message: "This pool has no enabled key, so the provider cannot be asked for its models." },
      }),
    },
  });
  page.selectors(".card")[0].querySelector(".models-open").click();
  await flush();
  const dialog = modelsDialog(page);
  dialog.querySelector(".models-reload").click();
  await settle(() => !dialog.querySelector(".dialog-message").hidden);

  const message = dialog.querySelector(".dialog-message").textContent;
  assert.match(message, /no enabled key/, "the code's own message is what the operator reads");
  assert.doesNotMatch(message, /\[object Object\]/, "never the stringified object");
  assert.ok(modelsDialog(page), "and the dialog stays open");
});

test("Save is disabled while keypool.setModels is in flight, and a refusal keeps the dialog open", async () => {
  let finish = null;
  const { page } = await openPage(PANEL, {
    answers: {
      "keypool.listModels": () => ({
        ok: true,
        data: { providerId: PROVIDER_ID, models: [{ id: "model-a" }], source: "upstream" },
      }),
      "keypool.setModels": () => new Promise((resolve) => {
        finish = resolve;
      }),
    },
  });
  page.selectors(".card")[0].querySelector(".models-open").click();
  await flush();
  const dialog = modelsDialog(page);
  const save = dialog.querySelector(".models-save");
  save.click();
  await flush();

  assert.equal(save.disabled, true, "a second Save click must not post the list twice");

  finish({ ok: false, error: "models must be a list of ids" });
  await settle(() => save.disabled === false);

  assert.ok(modelsDialog(page), "a refused save leaves the dialog open so the list can be fixed");
  assert.match(dialog.querySelector(".dialog-message").textContent, /list of ids/);
});

/* ======================================================== panel: edit / remove */

test("Edit and Remove are offered only for a provider this pool created", async () => {
  const app = await openPage(PANEL);
  const appCard = app.page.selectors(".card")[0];
  const appEdit = appCard.querySelector(".provider-edit");
  const appRemove = appCard.querySelector(".provider-remove");
  assert.ok(!appEdit || appEdit.hidden === true, "a provider that came from PI-Desktop is configured in Settings, not here");
  assert.ok(!appRemove || appRemove.hidden === true, "and it cannot be removed from this plugin");

  const custom = await openPage(PANEL, { overview: overviewFixture([customFixture()]) });
  const customCard = custom.page.selectors(".card")[0];
  const customEdit = customCard.querySelector(".provider-edit");
  const customRemove = customCard.querySelector(".provider-remove");
  assert.ok(customEdit && customEdit.hidden === false, "a provider added here must be editable here");
  assert.ok(customRemove && customRemove.hidden === false, "and removable here");
});

test("Remove asks in a dialog first, and cancelling removes nothing", async () => {
  const { page } = await openPage(PANEL, {
    overview: overviewFixture([customFixture()]),
    answers: {
      "keypool.removeProvider": () => ({ ok: true, data: { providerId: CUSTOM_ID, removed: true } }),
    },
  });
  const card = page.selectors(".card")[0];
  card.querySelector(".provider-remove").click();
  await flush();

  let dialog = nodes(page, ".remove-dialog")[0];
  assert.ok(dialog, "Remove must ask before it deletes a pool and its keys");
  assert.match(dialog.textContent, /remove every key from this pool first/i, "the operator is told to empty the pool before removing its provider");
  assert.doesNotMatch(dialog.textContent, /keys? .*goes? with it/i, "the confirmation never implies keys will be deleted");
  assert.equal(page.callsTo("keypool.removeProvider").length, 0, "opening the question removes nothing");

  dialog.querySelector(".remove-cancel").click();
  await flush();
  assert.equal(nodes(page, ".remove-dialog").length, 0, "Cancel closes the question");
  assert.equal(page.callsTo("keypool.removeProvider").length, 0, "and nothing was removed");

  card.querySelector(".provider-remove").click();
  await flush();
  dialog = nodes(page, ".remove-dialog")[0];
  dialog.querySelector(".remove-confirm").click();
  await settle(() => page.callsTo("keypool.removeProvider").length > 0);

  const [call] = page.callsTo("keypool.removeProvider");
  assert.deepEqual(payloadOf(call), { providerId: CUSTOM_ID });
  await settle(() => nodes(page, ".remove-dialog").length === 0);
});

test("a refusal to remove a pool that still holds keys is shown in the dialog and the card stays", async () => {
  // `main.js` will not delete a pool file that still has keys; it answers with a
  // sentence saying how many are left. That sentence has to land somewhere the
  // operator is looking, and the card must survive — a refused removal that
  // looked like a successful one is how a pool disappears by accident.
  const refusal = "The my-gateway pool still holds 3 keys. Remove them first, or keep the provider.";
  const { page } = await openPage(PANEL, {
    overview: overviewFixture([customFixture()]),
    answers: { "keypool.removeProvider": () => ({ ok: false, error: refusal }) },
  });
  page.selectors(".card")[0].querySelector(".provider-remove").click();
  await flush();
  const dialog = nodes(page, ".remove-dialog")[0];
  dialog.querySelector(".remove-confirm").click();
  await settle(() => !dialog.querySelector(".dialog-message").hidden);

  assert.equal(dialog.querySelector(".dialog-message").textContent, refusal, "the refusal is quoted, not swallowed");
  assert.ok(nodes(page, ".remove-dialog")[0], "the dialog stays open so the operator can read why");
  assert.equal(dialog.querySelector(".remove-confirm").disabled, false, "and the button can be tried again");
  const card = nodes(page, ".card")[0];
  assert.ok(card, "the provider card is still there");
  assert.equal(card.dataset.providerId, CUSTOM_ID);
});

test("Edit sends keypool.updateProvider with the typed name, endpoint and style, after a confirmation", async () => {
  const { page } = await openPage(PANEL, {
    overview: overviewFixture([customFixture()]),
    answers: {
      "keypool.updateProvider": () => ({ ok: true, data: { providerId: CUSTOM_ID, needsReload: true } }),
    },
  });
  const card = page.selectors(".card")[0];
  card.querySelector(".provider-edit").click();
  await flush();

  const dialog = page.selectors(".edit-dialog")[0];
  assert.ok(dialog, "Edit opens a dialog holding the provider's own values");
  assert.equal(dialog.querySelector(".edit-name").value, "My gateway");
  assert.equal(dialog.querySelector(".edit-url").value, "https://gateway.example/v1");
  assert.equal(dialog.querySelector(".edit-style").value, "chat_completions");

  dialog.querySelector(".edit-name").value = "Gateway, renamed";
  dialog.querySelector(".edit-url").value = "https://gateway2.example/v1";

  page.sandbox.confirm = () => false;
  dialog.querySelector(".edit-save").click();
  await flush();
  assert.equal(page.callsTo("keypool.updateProvider").length, 0, "a declined confirmation must not change the endpoint");

  page.sandbox.confirm = () => true;
  dialog.querySelector(".edit-save").click();
  await settle(() => page.callsTo("keypool.updateProvider").length > 0);

  const [call] = page.callsTo("keypool.updateProvider");
  assert.deepEqual(payloadOf(call), {
    providerId: CUSTOM_ID,
    name: "Gateway, renamed",
    baseUrl: "https://gateway2.example/v1",
    expectedDestination: { baseUrl: "https://gateway.example/v1", apiStyle: "chat_completions" },
  });
  await settle(() => /reload/i.test(statusText(page)));
  assert.match(statusText(page), /reload/i, "the operator is told a reload is what shows the change");
});

/* ==================================================================== dock: add */

test("the dock offers Add provider, and it sends keypool.addProvider", async () => {
  const { page } = await openPage(DOCK, {
    answers: {
      "keypool.addProvider": () => ({ ok: true, data: { providerId: CUSTOM_ID, needsReload: true } }),
    },
  });

  assert.ok(
    page.document.has("addProviderBtn"),
    "views/index.html has no Add provider control: from the dock a provider that is not already listed can never be pooled",
  );
  page.element("addProviderBtn").click();
  await flush();

  const dialog = page.selectors(".add-provider-dialog")[0];
  assert.ok(dialog, "clicking Add provider must open a dialog");

  dialog.querySelector(".provider-id-input").value = CUSTOM_ID;
  dialog.querySelector(".provider-name-input").value = "My gateway";
  dialog.querySelector(".provider-url-input").value = "https://gateway.example/v1";
  dialog.querySelector(".provider-style-select").value = "chat_completions";
  dialog.querySelector(".provider-models-input").value = "model-a, model-b";
  dialog.querySelector(".provider-submit").click();
  await settle(() => page.callsTo("keypool.addProvider").length > 0);
  // The call is recorded when it is made; the dialog closes when it comes back.
  await settle(() => nodes(page, ".add-provider-dialog").length === 0);

  const [call] = page.callsTo("keypool.addProvider");
  assert.deepEqual(payloadOf(call), {
    providerId: CUSTOM_ID,
    name: "My gateway",
    baseUrl: "https://gateway.example/v1",
    apiStyle: "chat_completions",
    models: ["model-a", "model-b"],
  });
  assert.equal(nodes(page, ".add-provider-dialog").length, 0, "the dialog closes once the provider exists");
  assert.match(statusText(page), /reload/i, "and the dock says a reload is needed to select its models");
});

test("a provider this pool added is visible in the dock, with Edit and Remove", async () => {
  // A custom provider is not part of PI-Desktop's table, so the dock's
  // "configured" list used to leave it out entirely: a provider added from this
  // plugin was invisible on the surface that added it.
  const { page } = await openPage(DOCK, {
    overview: overviewFixture([providerFixture(), customFixture({ pool: { ...customFixture().pool, total: 1, ready: 1 } })]),
  });
  const rows = nodes(page, ".provider");
  assert.equal(rows.length, 2, "both the app's provider and the one added here are listed");
  const customRow = rows[1];
  assert.ok(customRow.querySelector(".models-open"), "every pool offers its model list");
  assert.ok(customRow.querySelector(".provider-edit"), "a provider added here is editable here");
  assert.ok(customRow.querySelector(".provider-remove"), "and removable here");
});

/* =================================================================== dock: models */

test("the dock's Models action opens the same dialog and reloads through keypool.listModels", async () => {
  const { page } = await openPage(DOCK, {
    answers: {
      "keypool.listModels": () => ({
        ok: true,
        data: { providerId: PROVIDER_ID, models: [{ id: "gpt-4o" }, { id: "gpt-4.1" }], source: "upstream" },
      }),
    },
  });
  const row = page.selectors(".provider")[0];
  const open = row.querySelector(".models-open");
  assert.ok(open, "the dock's pool row offers no Models action");
  open.click();
  await flush();

  const dialog = modelsDialog(page);
  assert.ok(dialog, "clicking Models must open a dialog");
  assert.deepEqual(idsOf(dialog), ["gpt-4o"], "the current selection starts ticked");

  dialog.querySelector(".models-reload").click();
  await settle(() => page.callsTo("keypool.listModels").length > 0);
  await settle(() => idsOf(dialog).length === 2);

  const [call] = page.callsTo("keypool.listModels");
  assert.deepEqual(payloadOf(call), { providerId: PROVIDER_ID });
  assert.deepEqual(idsOf(dialog), ["gpt-4o", "gpt-4.1"]);
});

test("the dock ticks two ids and saves exactly those to keypool.setModels", async () => {
  const { page } = await openPage(DOCK, {
    answers: {
      "keypool.listModels": () => ({
        ok: true,
        data: { providerId: PROVIDER_ID, models: [{ id: "model-a" }, { id: "model-b" }, { id: "model-c" }], source: "upstream" },
      }),
      "keypool.setModels": () => ({ ok: true, data: { providerId: PROVIDER_ID, models: [], needsReload: true } }),
    },
  });
  page.selectors(".provider")[0].querySelector(".models-open").click();
  await flush();
  const dialog = modelsDialog(page);
  dialog.querySelector(".models-reload").click();
  await settle(() => idsOf(dialog).length === 3);

  for (const box of checksOf(dialog)) setTick(box, ["model-a", "model-c"].includes(String(box.value)));
  dialog.querySelector(".models-save").click();
  await settle(() => page.callsTo("keypool.setModels").length > 0);

  const [call] = page.callsTo("keypool.setModels");
  assert.deepEqual(payloadOf(call), { providerId: PROVIDER_ID, models: ["model-a", "model-c"] });
});

test("the dock's Models dialog closes on Escape without a call", async () => {
  const { page } = await openPage(DOCK);
  page.selectors(".provider")[0].querySelector(".models-open").click();
  await flush();
  const dialog = modelsDialog(page);
  assert.ok(dialog, "the dialog opened");

  dialog.fire("keydown", { key: "Escape" });
  await flush();

  assert.ok(!modelsDialog(page), "Escape must close the dialog");
  assert.equal((page.document.listeners.get("keydown") || []).length, 0, "the closed modal releases its keyboard listener");
  assert.equal(page.callsTo("keypool.setModels").length, 0, "closing never saves");
});

test("the dock's Remove asks in a dialog first, and a refusal leaves the row alone", async () => {
  const refusal = "The my-gateway pool still holds 1 key. Remove it first, or keep the provider.";
  const { page } = await openPage(DOCK, {
    overview: overviewFixture([customFixture()]),
    answers: {
      "keypool.removeProvider": () => ({ ok: false, error: refusal }),
    },
  });
  const row = page.selectors(".provider")[0];
  const remove = row.querySelector(".provider-remove");
  assert.ok(remove, "a provider added here is removable from the dock");

  remove.click();
  await flush();
  let dialog = nodes(page, ".remove-dialog")[0];
  assert.ok(dialog, "Remove must ask before it deletes a pool and its keys");
  assert.equal(page.callsTo("keypool.removeProvider").length, 0, "opening the question removes nothing");

  dialog.querySelector(".remove-cancel").click();
  await flush();
  assert.equal(nodes(page, ".remove-dialog").length, 0, "Cancel closes the question");
  assert.equal(page.callsTo("keypool.removeProvider").length, 0, "and nothing was removed");

  remove.click();
  await flush();
  dialog = nodes(page, ".remove-dialog")[0];
  dialog.querySelector(".remove-confirm").click();
  await settle(() => page.callsTo("keypool.removeProvider").length > 0);

  const [call] = page.callsTo("keypool.removeProvider");
  assert.deepEqual(payloadOf(call), { providerId: CUSTOM_ID });

  // Refused: the pool still holds a key. The sentence belongs in the dialog,
  // the dialog stays, and the row must still be there.
  await settle(() => !dialog.querySelector(".dialog-message").hidden);
  assert.equal(dialog.querySelector(".dialog-message").textContent, refusal);
  assert.ok(nodes(page, ".remove-dialog")[0], "the dialog stays open with the reason in it");
  assert.ok(nodes(page, ".provider")[0], "the provider is still listed");
});


test("manual model IDs can be saved when provider discovery returns no models", async () => {
  const { page } = await openPage(PANEL, {
    overview: overviewFixture([customFixture({ models: [] })]),
    answers: {
      "keypool.setModels": () => ({ ok: true, data: { providerId: CUSTOM_ID, models: [], needsReload: true } }),
    },
  });
  page.selectors(".card")[0].querySelector(".models-open").click();
  await flush();
  const dialog = modelsDialog(page);
  assert.equal(checksOf(dialog).length, 0, "the endpoint did not supply selectable models");
  dialog.querySelector(".models-manual").value = "manual-a, manual-b\nmanual-c";
  dialog.querySelector(".models-save").click();
  await settle(() => page.callsTo("keypool.setModels").length > 0);
  assert.deepEqual(payloadOf(page.callsTo("keypool.setModels")[0]), {
    providerId: CUSTOM_ID,
    models: ["manual-a", "manual-b", "manual-c"],
  });
});

test("the dock can manually enter model IDs when discovery has no result", async () => {
  const { page } = await openPage(DOCK, {
    overview: overviewFixture([customFixture({ models: [] })]),
    answers: {
      "keypool.setModels": () => ({ ok: true, data: { providerId: CUSTOM_ID, models: [], needsReload: true } }),
    },
  });
  page.selectors(".provider")[0].querySelector(".models-open").click();
  await flush();
  const dialog = modelsDialog(page);
  assert.equal(checksOf(dialog).length, 0);
  dialog.querySelector(".models-manual").value = "manual-x\nmanual-y";
  dialog.querySelector(".models-save").click();
  await settle(() => page.callsTo("keypool.setModels").length > 0);
  assert.deepEqual(payloadOf(page.callsTo("keypool.setModels")[0]), {
    providerId: CUSTOM_ID,
    models: ["manual-x", "manual-y"],
  });
});

test("Tab and Shift+Tab stay inside the panel and dock configuration modals", async () => {
  for (const config of [PANEL, DOCK]) {
    const { page } = await openPage(config);
    page.selectors(config === PANEL ? ".card" : ".provider")[0].querySelector(".models-open").click();
    await flush();
    const dialog = modelsDialog(page);
    const first = dialog.querySelector(".models-reload");
    const last = dialog.querySelector(".models-save");

    first.focus();
    page.document.dispatchEvent({ type: "keydown", key: "Tab", shiftKey: true, preventDefault() {} });
    assert.ok(page.document.activeElement === last, "Shift+Tab from the first control wraps to the last");
    last.focus();
    const wrapped = last.fire("keydown", { key: "Tab", shiftKey: false });
    assert.ok(wrapped.defaultPrevented, "the browser's default tab action is suppressed at the boundary");
    assert.ok(page.document.activeElement === first, "Tab from the last control wraps to the first");
    // Neither the textarea nor the checkbox is the final focusable control.
    const manual = dialog.querySelector(".models-manual");
    manual.focus();
    assert.equal(manual.fire("keydown", { key: "Tab" }).defaultPrevented, false);
    last.disabled = true;
    const cancel = dialog.querySelector(".models-cancel");
    cancel.focus();
    assert.ok(cancel.fire("keydown", { key: "Tab" }).defaultPrevented);
    assert.ok(page.document.activeElement === first, "disabled Save is not a tab stop");
  }
});

test("provider configuration fingerprints include models and endpoint fields", async () => {
  for (const config of [PANEL, DOCK]) {
    const { api } = await openPage(config, { overview: overviewFixture([customFixture()]) });
    const first = api.fingerprint(overviewFixture([customFixture({ models: ["model-a"] })]));
    const changedModels = api.fingerprint(overviewFixture([customFixture({ models: ["model-b"] })]));
    const changedEndpoint = api.fingerprint(overviewFixture([customFixture({ baseUrl: "https://new.example/v1" })]));
    assert.notEqual(first, changedModels, "model changes invalidate the render fingerprint");
    assert.notEqual(first, changedEndpoint, "endpoint changes invalidate the render fingerprint");
    const changedConnection = api.fingerprint(overviewFixture([customFixture({ connected: false })]));
    assert.notEqual(first, changedConnection, "connection changes invalidate the render fingerprint");
  }
});

test("a completed edit closes only its own dialog, not a newer dialog", async () => {
  let finish;
  const { page } = await openPage(PANEL, {
    overview: overviewFixture([customFixture()]),
    answers: {
      "keypool.updateProvider": () => new Promise((resolve) => { finish = resolve; }),
    },
  });
  const card = page.selectors(".card")[0];
  card.querySelector(".provider-edit").click();
  await flush();
  const edit = page.selectors(".edit-dialog")[0];
  page.sandbox.confirm = () => true;
  edit.querySelector(".edit-name").value = "Updated gateway";
  edit.querySelector(".edit-save").click();
  assert.ok(await settle(() => typeof finish === "function"), "the request is pending");

  edit.querySelector(".edit-cancel").click();
  card.querySelector(".models-open").click();
  await flush();
  const newer = modelsDialog(page);
  newer.querySelector(".models-manual").value = "keep-this-input";

  finish({ ok: true, data: { providerId: CUSTOM_ID, needsReload: true } });
  await flush();
  assert.ok(modelsDialog(page) === newer, "the older completion cannot close the newer dialog");
  assert.equal(newer.querySelector(".models-manual").value, "keep-this-input", "the newer unsaved input survives");
});

test("a completed dock add closes only the add dialog that submitted it", async () => {
  let finish;
  const { page } = await openPage(DOCK, {
    overview: overviewFixture([providerFixture()]),
    answers: {
      "keypool.addProvider": () => new Promise((resolve) => { finish = resolve; }),
    },
  });
  page.element("addProviderBtn").click();
  await flush();
  const add = page.selectors(".add-provider-dialog")[0];
  add.querySelector(".provider-id-input").value = "later-gateway";
  add.querySelector(".provider-name-input").value = "Later gateway";
  add.querySelector(".provider-url-input").value = "https://later.example/v1";
  add.querySelector(".provider-models-input").value = "later-model";
  add.querySelector(".provider-submit").click();
  assert.ok(await settle(() => typeof finish === "function"), "the request is pending");

  add.querySelector(".provider-cancel").click();
  page.selectors(".provider")[0].querySelector(".models-open").click();
  await flush();
  const newer = modelsDialog(page);
  newer.querySelector(".models-manual").value = "keep-this-dock-input";

  finish({ ok: true, data: { providerId: "later-gateway", needsReload: true, modelsDropped: 0 } });
  await flush();
  assert.ok(modelsDialog(page) === newer, "the older add completion cannot close the newer dialog");
  assert.equal(newer.querySelector(".models-manual").value, "keep-this-dock-input");
});

test("the dock reports model IDs dropped by the 64-model add limit", async () => {
  const models = Array.from({ length: 65 }, (_, index) => `model-${index}`);
  const { page } = await openPage(DOCK, {
    answers: {
      "keypool.addProvider": () => ({ ok: true, data: { providerId: "many-models", needsReload: true, modelsDropped: 1 } }),
    },
  });
  page.element("addProviderBtn").click();
  await flush();
  const dialog = page.selectors(".add-provider-dialog")[0];
  dialog.querySelector(".provider-id-input").value = "many-models";
  dialog.querySelector(".provider-name-input").value = "Many models";
  dialog.querySelector(".provider-url-input").value = "https://many.example/v1";
  dialog.querySelector(".provider-models-input").value = models.join(", ");
  dialog.querySelector(".provider-submit").click();
  await settle(() => page.callsTo("keypool.addProvider").length > 0);
  await settle(() => /1 model id\(s\) were not saved/.test(statusText(page)));
  assert.match(statusText(page), /1 model id\(s\) were not saved/);
});


test("name-only edits do not submit an older model selection in either surface", async () => {
  for (const config of [PANEL, DOCK]) {
    const { page } = await openPage(config, {
      overview: overviewFixture([customFixture()]),
      answers: {
        "keypool.updateProvider": () => ({ ok: true, data: { providerId: CUSTOM_ID, needsReload: true } }),
      },
    });
    page.selectors(config === PANEL ? ".card" : ".provider")[0].querySelector(".provider-edit").click();
    await flush();
    const dialog = page.selectors(".edit-dialog")[0];
    dialog.querySelector(".edit-name").value = "New name";
    page.sandbox.confirm = () => true;
    dialog.querySelector(".edit-save").click();
    await settle(() => page.callsTo("keypool.updateProvider").length > 0);
    const payload = payloadOf(page.callsTo("keypool.updateProvider")[0]);
    assert.deepEqual(payload, { providerId: CUSTOM_ID, name: "New name" });
  }
});

test("an API-style edit sends its opening destination and no unchanged fields in either surface", async () => {
  for (const config of [PANEL, DOCK]) {
    const { page } = await openPage(config, {
      overview: overviewFixture([customFixture()]),
      answers: { "keypool.updateProvider": () => ({ ok: true, data: { providerId: CUSTOM_ID, needsReload: true } }) },
    });
    page.selectors(config === PANEL ? ".card" : ".provider")[0].querySelector(".provider-edit").click();
    await flush();
    const dialog = page.selectors(".edit-dialog")[0];
    dialog.querySelector(".edit-style").value = "responses";
    let question = "";
    page.sandbox.confirm = text => { question = text; return true; };
    dialog.querySelector(".edit-save").click();
    await settle(() => page.callsTo("keypool.updateProvider").length > 0);
    assert.match(question, /every key/i);
    assert.deepEqual(payloadOf(page.callsTo("keypool.updateProvider")[0]), {
      providerId: CUSTOM_ID,
      apiStyle: "responses",
      expectedDestination: { baseUrl: "https://gateway.example/v1", apiStyle: "chat_completions" },
    });
  }
});

test("deferred panel refresh updates publication status immediately and renders after focus leaves", async () => {
  let overview = { ...overviewFixture([customFixture()]), sync: {
    at: Date.now(), synced: 1, providers: 1, needsReload: true,
  } };
  const { page, api } = await openPage(PANEL, { overview: () => overview });
  const card = page.selectors(".card")[0];
  card.querySelector(".add-key-open").click();
  const input = card.querySelector(".secrets-input");
  input.value = "unsaved-fixture";
  input.focus();
  overview = { ...overviewFixture([customFixture({ name: "Updated gateway" })]), sync: {
    at: Date.now(), synced: 1, providers: 1,
    publicationPending: true, publicationError: "fixture write failed", needsReload: false,
  } };
  await api.refresh(false);
  assert.match(page.element("syncLine").textContent, /publication failed.*fixture write failed/i);
  assert.equal(page.selectors(".card")[0], card, "typing must not trigger a card rebuild");
  assert.equal(input.value, "unsaved-fixture");
  page.element("addProviderBtn").focus();
  await api.refresh(false);
  assert.equal(page.selectors(".card")[0].querySelector(".provider-name").textContent, "Updated gateway");
});
