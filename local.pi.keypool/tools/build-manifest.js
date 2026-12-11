"use strict";

/**
 * Manifest builder.
 *
 * The provider list is the only part of the manifest that changes at runtime, so
 * it is generated rather than hand-edited: `main.js` rebuilds the manifest from
 * the live catalogue whenever the set of providers changes, and the host's dev
 * watcher reloads the plugin from the new file.
 *
 * Everything else here is fixed and deliberately plain-string-titled: a
 * localized *object* must carry both `en` and `zh-CN`, and this plugin is
 * English-only, so `title` values are strings.
 */

const fs = require("node:fs");
const path = require("node:path");
const sync = require("../lib/sync");
const presets = require("../lib/presets");
// The same durable writer every pool file uses: a manifest that is half written
// when the process dies is a plugin that no longer loads.
const durable = require("../lib/durable-file.cjs");
const VERSION = "0.3.6";

/**
 * One release note, kept next to the version so a regenerated manifest cannot
 * drop it. Plain text: the manifest is English-only, and this field is prose.
 */
const CHANGELOG =
  "0.3.6: The pool now follows the app's provider table while the plugin is running, not only at load. A provider configured in Settings after the plugin had started never reached the catalogue: its models were missing from the pool card for that endpoint and its own card never appeared, because `syncProviders` ran from `onLoad` alone and a packaged host re-reads a plugin manifest only on (re)load. A sync now compares a cheap fingerprint of the provider table (provider ids, `updated_at` and each row's model count, hashed) and returns the previous result with `changed: false` without touching any file when nothing moved. It runs from `onLoad`, from the panel's overview poll and from a timer (about 15 s while a panel is open, 60 s otherwise; the timer is cleared on unload). The merged catalogue is also declared to the running host through `pi.provider.register(name, declaration)` — positional, guarded with a `typeof` check on `pi.provider.register` and wrapped per call in try/catch — once per provider at load, where the host drains its pending declarations; the manifest write stays as the fallback and as what a restart reads. The sync result carries `fingerprint`, `modelsMerged`, `registered`, `registerErrors` and `needsReload`, and the panel adds one line, provider list updated — reload PI-Desktop to select the new models, only while the running host is still on the list it read at startup — which is every mid-session change, since a new list cannot be handed to a host already running.";

const AGENT_TOOLS = [
  {
    name: "keypool_status",
    description:
      "Report the state of the configured API key pools: how many keys each provider holds, which are ready, benched or disabled, whether PI-Desktop holds a credential for the pool (connected), the remaining rate-limit budget the last probe saw, and when the next key recovers. Pass providerId to report one pool only. Read-only; each key appears as a short sha256 digest, so no prefix, suffix or length of any key is ever returned.",
    risk: "low",
    schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        providerId: { type: "string", description: "Pool provider id, e.g. openai or anthropic." },
      },
    },
  },
  {
    name: "keypool_manage",
    description:
      "Change key pool state: enable or disable a key, clear a key's cooldown, or switch a provider's rotation strategy (round_robin, least_recently_used, least_used, weighted). Adding or revealing a key is deliberately not possible from a tool — the user enters keys in the Key Pool panel.",
    risk: "medium",
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["providerId", "action"],
      properties: {
        providerId: { type: "string" },
        action: {
          type: "string",
          enum: ["status", "enable", "disable", "resetCooldown", "setStrategy"],
        },
        keyId: { type: "string" },
        strategy: {
          type: "string",
          enum: ["round_robin", "least_recently_used", "least_used", "weighted"],
        },
      },
    },
  },
];

const DESCRIPTION =
  "Rotate several API keys behind one provider. The pool follows the providers you configured in PI-Desktop, custom endpoints included: per-request round-robin, least-recently-used, fewest-requests or weighted selection, cooldowns with exponential backoff, and the remaining rate-limit budget read from each provider's own headers.";

/** The manifest for a given provider list. Pure: no filesystem, no clock. */
function buildManifest(providers) {
  return {
    schemaVersion: 1,
    id: "local.pi.keypool",
    name: "Key Pool",
    version: VERSION,
    changelog: CHANGELOG,
    author: "local",
    main: "main.js",
    i18n: {
      en: {
        name: "Key Pool",
        description:
          "Rotate several API keys behind one provider, with cooldowns, per-key budget tracking and load distribution. Follows the providers configured in PI-Desktop.",
        safetyNotes:
          "Stores the API keys you paste in its own plugin data directory (plain text, mode 0600) and sends them only to the provider endpoint printed on its card. Reads the app's provider table read-only, one SELECT, to learn which endpoints you use — never the secret reference. Probes each key with a cheap GET /models request. Never writes keys into transcripts, logs or settings, and the agent tools can read pool state but never a key.",
      },
    },
    ui: {
      panel: "renderer/index.html",
      title: "Key Pool",
      width: 900,
      height: 720,
    },
    contributes: {
      commands: [
        {
          id: "keypool.open",
          title: "Key Pool: Manage API keys",
          keywords: ["key", "keys", "pool", "rotate", "rotation", "quota", "rate limit", "sync"],
          category: "Key Pool",
        },
      ],
      views: [
        {
          id: "dock",
          title: "Key Pools",
          icon: "key",
          entry: "views/index.html",
          placement: "workPanel",
          scope: "global",
          order: 20,
        },
      ],
      providers: providers.map((provider) => ({ ...provider, models: provider.models.map((model) => ({ ...model })) })),
      agentTools: AGENT_TOOLS.map((tool) => ({ ...tool, schema: JSON.parse(JSON.stringify(tool.schema)) })),
    },
    permissions: [
      "provider.register",
      "provider.oauth",
      "ui.panel",
      "ui.view",
      "agent.tool.register",
      "net.fetch",
      "net.anyHost",
    ],
    // The hosts the catalogue actually names. `anyHost` stays true — a provider the
    // operator adds in Settings after this manifest was written must still work —
    // but an empty `domains` next to it declared nothing at all, so nothing about
    // this plugin's outbound traffic was auditable from the manifest.
    net: { domains: sync.providerDomains(providers), anyHost: true },
    engines: { piDesktop: ">=0.20.1" },
    activationEvents: ["onStartup", "onCommand:keypool.open"],
  };
}

/** The provider block of a manifest on disk, or null when it cannot be read. */
function readManifestProviders(pluginDir) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "manifest.json"), "utf8"));
    return manifest.contributes && Array.isArray(manifest.contributes.providers)
      ? manifest.contributes.providers
      : null;
  } catch {
    return null;
  }
}

function sameProviders(left, right) {
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
}

/** The version field of the manifest on disk, or null when it cannot be read. */
function readManifestVersion(pluginDir) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "manifest.json"), "utf8"));
    return typeof manifest.version === "string" ? manifest.version : null;
  } catch {
    return null;
  }
}

/**
 * Write `manifest.json` when the provider block differs from what is on disk, or
 * when the file still carries an older version — otherwise a release that only
 * changes `main.js` would leave the declared version behind forever.
 * Returns `{ changed, providers }`; `changed: false` on a no-op so a sync that
 * finds nothing new cannot trigger a reload loop.
 */
function writeManifestIfChanged(pluginDir, providers) {
  const next = providers || presets.manifestProviders();
  const current = readManifestProviders(pluginDir);
  const sameVersion = readManifestVersion(pluginDir) === VERSION;
  if (current && sameVersion && sameProviders(current, next)) return { changed: false, providers: next };
  const manifest = buildManifest(next);
  // Atomic, like every other file this plugin writes. The manifest is published
  // from a panel poll and from a five-second timer in each window, so a plain
  // `writeFileSync` could be interrupted by a crash or read half-written by the
  // host's file watcher — and a plugin whose manifest does not parse does not load.
  durable.atomicWrite(path.join(pluginDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644 });
  return { changed: true, providers: next };
}

module.exports = {
  VERSION,
  buildManifest,
  writeManifestIfChanged,
  readManifestProviders,
  sameProviders,
};

// CLI: node tools/build-manifest.js [pluginDir]
if (require.main === module) {
  const pluginDir = process.argv[2] || path.join(__dirname, "..");
  try {
    // Built from `lib/catalogue.json` alone. It used to open the developer's own
    // ~/.pi-desktop/pi.sqlite and merge whatever providers happened to be
    // configured on that machine into the shipped manifest, so a released plugin
    // could declare an endpoint that only existed on the author's laptop.
    const result = writeManifestIfChanged(pluginDir, presets.manifestProviders());
    console.log(
      `catalogue: ${presets.PRESETS.length} providers, manifest ${result.changed ? "rewritten" : "unchanged"}`,
    );
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
