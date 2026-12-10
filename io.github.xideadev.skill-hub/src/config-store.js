"use strict";

/**
 * The ONE config source, shared by the plugin process (main.js) and the agent
 * extension (src/extension.js).
 *
 * The panel wrote `getDataPath()/config.json` while the extension read
 * `<plugin>/data/config.json` whenever `PI_SKILL_HUB_DATA_DIR` was unset — which
 * is every production install. Toggles, direct injections and deletes therefore
 * never reached the agent. Resolution order, stated once:
 *
 *   1. `pi.plugin.getDataPath()` — the host owns plugin state, so this wins.
 *   2. `PI_SKILL_HUB_DATA_DIR` — a test seam, honoured only when the host
 *      facade cannot answer.
 *   3. `<plugin>/data` — last resort for hosts with no data-path facade.
 */

const fs = require("node:fs");
const path = require("node:path");
const store = require("./skill-store.js");

const FALLBACK_DATA_DIR = path.join(__dirname, "..", "data");

/** Resolve the data directory for `pi` (may be undefined outside the host). */
async function resolveDataDir(pi) {
  const host = pi && typeof pi === "object" ? pi : null;
  if (host && host.plugin && typeof host.plugin.getDataPath === "function") {
    try {
      // A promise on the real facade, a bare string on the workbench shim.
      const dir = await host.plugin.getDataPath();
      if (typeof dir === "string" && dir.trim()) return dir.trim();
    } catch {
      /* fall through to the seam */
    }
  }
  const seam = process.env.PI_SKILL_HUB_DATA_DIR;
  if (typeof seam === "string" && seam.trim()) return seam.trim();
  return FALLBACK_DATA_DIR;
}

function defaultConfig() {
  return {
    schemaVersion: 1,
    enabledSkills: {},
    directInjections: {},
    projectBindings: {},
    sessionBindings: {},
  };
}

/** A config read from disk may be partial or legacy; every reader assumes all four maps. */
function normalizeConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const map = (value) => (value && typeof value === "object" ? value : {});
  return {
    ...defaultConfig(),
    ...src,
    enabledSkills: map(src.enabledSkills),
    directInjections: map(src.directInjections),
    projectBindings: map(src.projectBindings),
    sessionBindings: map(src.sessionBindings),
  };
}

async function loadConfig(pi) {
  const dataDir = await resolveDataDir(pi);
  const configFile = path.join(dataDir, "config.json");
  try {
    store.ensureDir(dataDir);
  } catch {
    /* a read-only data dir still lets us read an existing config */
  }
  if (!fs.existsSync(configFile)) {
    const legacyFile = path.join(FALLBACK_DATA_DIR, "config.json");
    if (path.resolve(configFile) !== path.resolve(legacyFile) && fs.existsSync(legacyFile)) {
      try {
        const legacy = normalizeConfig(JSON.parse(fs.readFileSync(legacyFile, "utf8")));
        store.atomicWrite(configFile, JSON.stringify(legacy, null, 2));
        return legacy;
      } catch {
        /* fall through to defaults */
      }
    }
    const initial = defaultConfig();
    try {
      store.atomicWrite(configFile, JSON.stringify(initial, null, 2));
    } catch {
      /* a read-only location must not break a turn */
    }
    return initial;
  }
  try {
    return normalizeConfig(JSON.parse(fs.readFileSync(configFile, "utf8")));
  } catch {
    return defaultConfig();
  }
}

async function saveConfig(pi, cfg) {
  const dataDir = await resolveDataDir(pi);
  store.ensureDir(dataDir);
  store.atomicWrite(path.join(dataDir, "config.json"), JSON.stringify(normalizeConfig(cfg), null, 2));
}

module.exports = {
  FALLBACK_DATA_DIR,
  resolveDataDir,
  defaultConfig,
  normalizeConfig,
  loadConfig,
  saveConfig,
};
