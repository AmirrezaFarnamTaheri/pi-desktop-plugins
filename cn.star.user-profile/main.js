"use strict";

/**
 * Plugin process: settings → config.json under ~/.pi/agent/user-profile/.
 * Profile files are written by the sidecar (Node fs). Host fs.write cannot
 * target that directory.
 */

const store = require("./src/memory-store.js");

function root() {
  return store.defaultRoot();
}

/**
 * `0` means "no nudges", so it has to survive a trip through a number input:
 * `Number(value || 10)` turned the documented off switch back into 10. Only a
 * finite, non-negative number is accepted; anything else keeps the default.
 */
function nudgeIntervalSetting(value) {
  if (value === null || value === undefined || value === "") return 10;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 10;
}

let settingsListener = null;

async function syncConfigFromSettings() {
  const settings = await pi.plugin.getSettings();
  store.ensureDir(root());
  store.saveConfig(root(), {
    enabled: settings.enabled !== false,
    userProfileEnabled: settings.userProfileEnabled !== false,
    memoryEnabled: settings.memoryEnabled !== false,
    userCharLimit: Number(settings.userCharLimit || store.DEFAULT_USER_LIMIT),
    memoryCharLimit: Number(settings.memoryCharLimit || store.DEFAULT_MEMORY_LIMIT),
    nudgeInterval: nudgeIntervalSetting(settings.nudgeInterval),
    memoryScope: settings.memoryScope === "project" ? "project" : "global",
    writeApproval: settings.writeApproval === "off" ? "off" : "notify",
  });
}

function statusText() {
  const cfg = store.loadConfig(root());
  const user = store.snapshot(root(), "user", cfg);
  const mem = store.snapshot(root(), "memory", cfg);
  const configState = store.configStatus(root());
  // A config that exists but cannot be parsed is not "the defaults you saved".
  const configNote = configState === "unreadable" ? " · config.json unreadable, defaults in use" : "";
  return `user ${user.usageLabel} · memory ${mem.usageLabel} · ${cfg.enabled ? "on" : "off"}${configNote}`;
}

async function onLoad() {
  await syncConfigFromSettings();

  await pi.commands.register({
    id: "user-profile.status",
    title: "User Profile: Status",
    keywords: ["memory", "profile", "user"],
    run: async () => {
      await pi.ui.showToast(statusText());
    },
  });

  if (pi.events && typeof pi.events.on === "function") {
    // Keep the disposer: dropping it left a listener that outlived the plugin
    // and kept rewriting config.json from the settings of a dead instance.
    const off = pi.events.on("plugin:settingsChanged", () => {
      void syncConfigFromSettings();
    });
    settingsListener = typeof off === "function" ? off : null;
  }
}

async function onUnload() {
  if (settingsListener) {
    try {
      settingsListener();
    } catch {
      /* ignore */
    }
    settingsListener = null;
  }
  try {
    await pi.commands.unregister("user-profile.status");
  } catch {
    /* ignore */
  }
}

module.exports = { onLoad, onUnload };
