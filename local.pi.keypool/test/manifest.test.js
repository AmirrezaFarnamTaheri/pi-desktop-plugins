"use strict";

/**
 * Manifest conformance.
 *
 * The host validates a plugin manifest strictly and refuses to load a plugin
 * whose declaration breaks any of these rules. They are re-stated here (with the
 * message the host would print) so `manifest.json` cannot drift away from the
 * host's contract without a failing test.
 *
 * Source of the rules: the host's `validateManifest` / `validateContributions`
 * implementation in this PI-Desktop build.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8"));

const PLUGIN_PROVIDER_API_STYLES = [
  "chat_completions",
  "opencode_go",
  "responses",
  "anthropic_messages",
  "google_generative_ai",
  "openai_codex_responses",
  "pi_messages",
];
const PLUGIN_PROVIDER_AUTH_KINDS = ["api_key", "none", "oauth"];
const MAX_PLUGIN_PROVIDER_MODELS = 64;
const PLUGIN_PERMISSIONS = [
  "ui.panel",
  "ui.view",
  "ui.contextCards",
  "ui.microphone",
  "ui.theme",
  "ui.settings",
  "ui.window.appearance",
  "clipboard.read",
  "clipboard.write",
  "notify",
  "fs.read",
  "fs.write",
  "fs.delete",
  "agent.tool.register",
  "agent.prompt.inject",
  "agent.complete",
  "agent.modelContext",
  "composer.transform",
  "composer.suggest",
  "agent.extension",
  "renderer.extension",
  "provider.register",
  "provider.oauth",
  "desktop.control",
  "models.list",
  "project.create",
  "session.read",
  "session.observe",
  "session.import",
  "session.read.own",
  "session.update.own",
  "session.delete.own",
  "session.read.all",
  "session.update.all",
  "session.delete.all",
  "session.autoTitle",
  "usage.read",
  "net.fetch",
  "net.anyHost",
  "shell.openExternal",
  "mcp.server.local",
  "mcp.server.remote",
  "background.service",
  "bus.publish",
  "bus.subscribe",
  "browser.cdp",
  "audio.capture.background",
  "audio.playback.background",
  "speech.adapter.register",
  "keyboard.globalShortcut",
  "net.websocket",
];

const relativePath = (value) => !/^[a-zA-Z]:[\\/]/.test(value) && !value.startsWith("/") && !value.split(/[\\/]/).includes("..");

/* --------------------------------------------------------------------- basic */

test("identity fields are present and well formed", () => {
  assert.equal(manifest.schemaVersion, 1);
  assert.match(manifest.id, /^[A-Za-z0-9._-]+$/, "manifest.id may only contain letters, digits, '.', '-' and '_'");
  assert.ok(!manifest.id.endsWith("."));
  assert.ok(!/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(manifest.id), "no Windows device names");
  assert.ok(manifest.name.length > 0);
  assert.match(manifest.version, /^\d+\.\d+\.\d+/);
  assert.ok(relativePath(manifest.main), "manifest.main must be a package-relative path");
  assert.ok(fs.existsSync(path.join(__dirname, "..", manifest.main)), "manifest.main exists");
  assert.equal(typeof manifest.enabledByDefault === "undefined" || typeof manifest.enabledByDefault === "boolean", true);
});

test("the panel entry exists and stays inside the package", () => {
  assert.ok(relativePath(manifest.ui.panel));
  assert.ok(fs.existsSync(path.join(__dirname, "..", manifest.ui.panel)));
  const title = manifest.ui.title;
  assert.ok(typeof title === "string" || (title && typeof title.en === "string"));
});

test("declared permissions are all real host permissions", () => {
  for (const permission of manifest.permissions) {
    assert.ok(PLUGIN_PERMISSIONS.includes(permission), `unknown permission: ${permission}`);
  }
});

/* ------------------------------------------------------------------ commands */

test("every command has an id, a title and a category", () => {
  const ids = new Set();
  for (const command of manifest.contributes.commands) {
    assert.match(command.id, /^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/);
    assert.ok(!ids.has(command.id), `duplicate command id ${command.id}`);
    ids.add(command.id);
    assert.ok(typeof command.title === "string" && command.title.trim().length > 0);
  }
  for (const event of manifest.activationEvents) {
    if (event.startsWith("onCommand:")) {
      assert.ok(ids.has(event.slice("onCommand:".length)), `activation event references an undeclared command: ${event}`);
    }
  }
});

/* ----------------------------------------------------------------- providers */

test("provider declarations match the host validator", () => {
  const providers = manifest.contributes.providers;
  assert.ok(Array.isArray(providers) && providers.length > 0);
  const ids = new Set();

  for (const provider of providers) {
    assert.match(provider.id, /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/, `bad provider id: ${provider.id}`);
    assert.ok(!ids.has(provider.id), `duplicate provider id ${provider.id}`);
    ids.add(provider.id);

    assert.ok(typeof provider.name === "string" && provider.name.trim(), `${provider.id} needs a name`);

    if (typeof provider.category === "string") {
      assert.ok(provider.category.trim(), `${provider.id} category must not be empty`);
      assert.ok(provider.category.length <= 128, `${provider.id} category is too long`);
    }
    if (typeof provider.description === "string") {
      assert.ok(provider.description.trim(), `${provider.id} description must not be empty`);
      assert.ok(provider.description.length <= 280, `${provider.id} description is ${provider.description.length} chars`);
    }

    assert.ok(
      typeof provider.baseUrl === "string" &&
        (provider.baseUrl.startsWith("http://") || provider.baseUrl.startsWith("https://")),
      `${provider.id} baseUrl must be an http(s) URL`,
    );
    assert.ok(PLUGIN_PROVIDER_API_STYLES.includes(provider.apiStyle), `${provider.id} has an unsupported apiStyle`);
    assert.ok(PLUGIN_PROVIDER_AUTH_KINDS.includes(provider.authKind), `${provider.id} has an unsupported authKind`);
    assert.equal(provider.authKind, "oauth", "a pool supplies credentials through the OAuth hook");

    if (provider.oauth !== undefined) {
      assert.equal(provider.authKind, "oauth", `${provider.id} oauth metadata requires authKind "oauth"`);
      for (const key of Object.keys(provider.oauth)) {
        assert.ok(["loginLabel", "isSubscription"].includes(key), `${provider.id} oauth has unsupported field ${key}`);
      }
      if (provider.oauth.loginLabel !== undefined) {
        assert.ok(provider.oauth.loginLabel.length <= 128);
      }
    }

    assert.ok(provider.baseUrl, `${provider.id} requires baseUrl for OAuth`);
    assert.ok(Array.isArray(provider.models), `${provider.id} requires models`);
    assert.ok(provider.models.length <= MAX_PLUGIN_PROVIDER_MODELS);

    const modelIds = new Set();
    for (const model of provider.models) {
      const id = typeof model.id === "string" ? model.id.trim() : "";
      assert.ok(id && id.length <= 256, `${provider.id} has a model without a valid id`);
      assert.ok(!modelIds.has(id), `${provider.id} declares model ${id} twice`);
      modelIds.add(id);
      for (const field of ["contextWindow", "maxTokens"]) {
        const value = model[field];
        if (value !== undefined) {
          assert.ok(Number.isInteger(value) && value > 0, `${provider.id} model ${id} ${field} must be a positive integer`);
        }
      }
      if (model.supportsImages !== undefined) assert.equal(typeof model.supportsImages, "boolean");
    }
  }
});

test("the pool plugin asks for the permissions its declarations need", () => {
  assert.ok(manifest.permissions.includes("provider.register"), "contributes.providers requires provider.register");
  assert.ok(manifest.permissions.includes("provider.oauth"), "OAuth providers require provider.oauth");
  assert.ok(manifest.permissions.includes("ui.panel"), "the panel needs ui.panel");
  assert.ok(manifest.permissions.includes("agent.tool.register"), "the agent tools need agent.tool.register");
});

/* ---------------------------------------------------------------- agent tools */

test("each declared agent tool has a name, description, risk and schema", () => {
  for (const tool of manifest.contributes.agentTools) {
    assert.match(tool.name, /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/);
    assert.ok(tool.description.length > 20);
    assert.ok(["low", "medium", "high"].includes(tool.risk));
    assert.equal(tool.schema.type, "object");
  }
  const manage = manifest.contributes.agentTools.find((tool) => tool.name === "keypool_manage");
  assert.deepEqual(Object.keys(manage.schema.properties).sort(), ["action", "keyId", "providerId", "strategy"]);
  assert.ok(
    !Object.values(manage.schema.properties).some((property) => /secret|key$/i.test(String(property.description || ""))),
    "no tool may accept a secret",
  );
});

/* --------------------------------------------------------------------- net */

test("net access is declared in a form the host accepts", () => {
  // The host rejects a wildcard domain outright; a user-configured provider
  // endpoint cannot be known ahead of time, so this plugin asks for anyHost and
  // pays for it with an explicit permission.
  assert.ok(Array.isArray(manifest.net.domains));
  for (const domain of manifest.net.domains) {
    assert.ok(typeof domain === "string" && domain.trim());
    assert.notEqual(domain.trim(), "*", 'net.domains must not contain "*"');
    assert.ok(!/[:/?#]/.test(domain), "net.domains entries must be bare hostnames");
  }
  assert.equal(manifest.net.anyHost, true);
  assert.ok(manifest.permissions.includes("net.fetch"));
  assert.ok(manifest.permissions.includes("net.anyHost"));
});

/* ------------------------------------------------------------------ engines */

test("the declared engine range is a version constraint", () => {
  assert.match(manifest.engines.piDesktop, /^[><=^~]*\s*\d+\.\d+\.\d+/);
});

test("the manifest carries no CJK text", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8");
  assert.ok(
    !/[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/.test(text),
    "the manifest must be English only",
  );
});

/* --------------------------------------------------------------------- views */

const PLUGIN_VIEW_PLACEMENTS = ["workPanel", "sidebar"];
const PLUGIN_VIEW_SCOPES = ["global", "project", "session"];

test("view declarations match the host validator", () => {
  const views = manifest.contributes.views ?? [];
  assert.ok(Array.isArray(views) && views.length > 0, "the sidebar dock declares itself here");
  const ids = new Set();

  for (const view of views) {
    assert.match(view.id, /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/, `bad view id: ${view.id}`);
    assert.ok(!ids.has(view.id), `duplicate view id ${view.id}`);
    ids.add(view.id);

    const title = view.title;
    assert.ok(typeof title === "string" || (title && typeof title.en === "string"), `view ${view.id} requires a title`);
    if (typeof title === "string") assert.ok(title.trim().length > 0);

    assert.ok(typeof view.entry === "string" && view.entry.trim(), `view ${view.id} requires an entry`);
    assert.ok(relativePath(view.entry), `view ${view.id} entry must be package-relative`);
    assert.ok(fs.existsSync(path.join(__dirname, "..", view.entry)), `view ${view.id} entry exists`);

    if (view.order !== undefined) assert.ok(Number.isFinite(view.order), `view ${view.id} order must be a number`);
    if (view.placement !== undefined) {
      assert.ok(
        PLUGIN_VIEW_PLACEMENTS.includes(view.placement),
        `view ${view.id} placement must be one of: ${PLUGIN_VIEW_PLACEMENTS.join(", ")}`,
      );
    }
    if (view.scope !== undefined) {
      assert.ok(
        PLUGIN_VIEW_SCOPES.includes(view.scope),
        `view ${view.id} scope must be one of: ${PLUGIN_VIEW_SCOPES.join(", ")}`,
      );
    }
    assert.ok(
      !(view.placement === "sidebar" && view.acceptsTranscriptSelection === true),
      `view ${view.id} cannot accept transcript selection in the sidebar`,
    );
  }

  assert.ok(manifest.permissions.includes("ui.view"), "views require the ui.view permission");
});

test("the dock is a work-panel view and its assets ship with the plugin", () => {
  const dock = manifest.contributes.views.find((view) => view.id === "dock");
  // `workPanel` is the tab strip beside the conversation. `sidebar` would put
  // the view in the left rail, where the host renders it as a full page.
  assert.equal(dock.placement, "workPanel");
  assert.equal(dock.scope, "global");
  for (const asset of [dock.entry, "views/dock.css", "views/dock.js"]) {
    assert.ok(fs.existsSync(path.join(__dirname, "..", asset)), `${asset} is present`);
  }
});

/* --------------------------------------------------------- localized strings */

/**
 * The host's rule, which this plugin obeys by never using the object form:
 * `localizedStringError` accepts a plain string, but an object must carry BOTH
 * `en` and `zh-CN` — "…zh-CN is required for localized titles". Since this
 * plugin is English-only by design, every title and label is a plain string.
 */
test("no localized object is missing the locale the host demands", () => {
  const offenders = [];
  const walk = (node, trail, parentKey) => {
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${trail}[${index}]`, parentKey));
      return;
    }
    if (!node || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      if (parentKey === "i18n") continue; // locale map, not a localized string
      const here = trail ? `${trail}.${key}` : key;
      if (
        value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        typeof value.en === "string" &&
        !("zh-CN" in value)
      ) {
        offenders.push(here);
        continue;
      }
      walk(value, here, key);
    }
  };
  walk(manifest, "", null);
  assert.deepEqual(offenders, [], "use a plain string, or provide both en and zh-CN");
});

test("titles are plain strings, not partial locale objects", () => {
  assert.equal(typeof manifest.ui.title, "string");
  assert.equal(typeof manifest.contributes.views[0].title, "string");
  for (const provider of manifest.contributes.providers) {
    assert.equal(typeof provider.category, "string");
    assert.equal(typeof provider.description, "string");
  }
});

/**
 * True when this plugin directory is part of a git checkout, i.e. when manifest.json is a
 * committed file rather than the installation's live copy.
 */
function isCommittedCheckout() {
  let dir = __dirname;
  for (let depth = 0; depth < 6; depth += 1) {
    try {
      fs.statSync(path.join(dir, ".git"));
      return true;
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) return false;
      dir = parent;
    }
  }
  return false;
}

/* ------------------------------------------------------ a shipping manifest */

test("the committed manifest declares the curated catalogue only", (t) => {
  // The provider block is rewritten from the live catalogue at every sync, so it is
  // easy to commit the list one machine's provider table produced. A provider that
  // exists only in *that* table is not in this install's runtime catalogue, and
  // connecting it fails with "Unknown key pool provider" — so a synced provider
  // stays runtime-only and the committed file describes the curated starters.
  // This assertion is about the *committed* file. An installed copy is rewritten from
  // the live provider table by the running app — measured: 9 -> 11 providers within 75 s
  // of idling, with no test running — so a healthy install cannot satisfy it. Only a git
  // checkout can.
  if (!isCommittedCheckout()) {
    t.skip("not a git checkout: this manifest is the running app's runtime state");
    return;
  }

  const curated = require("../lib/catalogue.json");
  const syncLib = require("../lib/sync");
  const expected = syncLib.providerDeclarations(curated).map((provider) => provider.id);
  const declared = manifest.contributes.providers.map((provider) => provider.id);
  assert.deepEqual(declared, expected, "the committed providers are exactly the curated catalogue");
  assert.deepEqual(
    declared.filter((id) => /^p_[0-9a-f]{32}$/.test(id)),
    [],
    "no installation-specific provider id is committed",
  );
});
