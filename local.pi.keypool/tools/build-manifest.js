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

const VERSION = "0.3.5";

/**
 * One release note, kept next to the version so a regenerated manifest cannot
 * drop it. Plain text: the manifest is English-only, and this field is prose.
 */
const CHANGELOG =
  "0.3.5: A probe result is committed only to the credential it was measured against. Replacing a key's secret clears its cooldown, backoff and quota because those described the old key, but a probe already in flight against the old secret used to land afterwards and write that failure, cooldown and quota onto the new credential, benching a key nobody had probed. `probeOne` now snapshots the key id, a SHA-256 digest of the secret and the cooldown/backoff level before the request, and discards the result when the key is gone or its secret changed; the discard is reported on the result (`applied: false`, a `discarded` reason), counted, and logged. What a committed result writes onto a key is unchanged. Also: an unreadable pool file no longer disables the pool. lib/storage.js quarantines it to `<name>.corrupt-<timestamp>`, recovers from `<name>.bak` when there is one, and otherwise starts from an empty document, reporting which path it took; every save keeps one `.bak` of the file it replaces. The atomic replace is retried up to 5 times at about 50 ms when Windows reports EPERM, EACCES or EBUSY — an indexer or antivirus holding the file open is the usual cause — then fails with the original error, and a successful write fsyncs the file and, where the platform allows it, the containing directory.";

const AGENT_TOOLS = [
  {
    name: "keypool_status",
    description:
      "Report the state of the configured API key pools: how many keys each provider holds, which are ready, benched or disabled, whether PI-Desktop holds a credential for the pool (connected), the remaining rate-limit budget the last probe saw, and when the next key recovers. Pass providerId to report one pool only. Read-only; never returns key material.",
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
      "Change key pool state: enable or disable a key, clear a key's cooldown, or switch a provider's rotation strategy. Adding or revealing a key is deliberately impossible from a tool.",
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
    net: { domains: [], anyHost: true },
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
  fs.writeFileSync(path.join(pluginDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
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
  const run = async () => {
    const dbPath = path.join(require("node:os").homedir(), ".pi-desktop", "pi.sqlite");
    const { rows, error } = sync.readAppProviders(dbPath);
    if (error) console.log("provider sync skipped:", error);
    const entries = rows.map(sync.entryFromRow).filter(Boolean);
    presets.setSynced(entries);
    const result = writeManifestIfChanged(pluginDir);
    console.log(
      `catalogue: ${presets.PRESETS.length} providers (${entries.length} synced), manifest ${result.changed ? "rewritten" : "unchanged"}`,
    );
  };
  run().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
