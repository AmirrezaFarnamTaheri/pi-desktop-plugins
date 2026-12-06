"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execSync } = require("node:child_process");
const store = require("./src/skill-store.js");

const DATA_DIR = path.join(__dirname, "data");
const CONFIG_FILE = path.join(DATA_DIR, "config.json");
const DB_FILE = path.join(os.homedir(), ".pi-desktop", "pi.sqlite");

function loadConfig() {
  store.ensureDir(DATA_DIR);
  if (!fs.existsSync(CONFIG_FILE)) {
    const initial = {
      schemaVersion: 1,
      enabledSkills: {},
      directInjections: {},
      projectBindings: {},
      sessionBindings: {}
    };
    store.atomicWrite(CONFIG_FILE, JSON.stringify(initial, null, 2));
    return initial;
  }
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
  } catch {
    return { enabledSkills: {}, directInjections: {}, projectBindings: {}, sessionBindings: {} };
  }
}

function saveConfig(cfg) {
  store.ensureDir(DATA_DIR);
  store.atomicWrite(CONFIG_FILE, JSON.stringify(cfg, null, 2));
}

function getHostPi() {
  if (typeof pi !== "undefined" && pi) return pi;
  if (typeof globalThis !== "undefined" && globalThis.pi) return globalThis.pi;
  return null;
}

/**
 * Resolve the currently active workspace path.
 */
async function resolveWorkspacePath(payloadWorkspace) {
  if (payloadWorkspace && typeof payloadWorkspace === "string" && fs.existsSync(payloadWorkspace)) {
    return payloadWorkspace;
  }

  // 1. Prefer the official API.
  const p = getHostPi();
  if (p && p.workspace && typeof p.workspace.get === "function") {
    try {
      const ws = await p.workspace.get();
      if (ws && ws.path && fs.existsSync(ws.path)) {
        return String(ws.path).trim();
      }
    } catch {}
  }

  // 2. Query the host local database for the most recently active project path.
  if (fs.existsSync(DB_FILE)) {
    try {
      const out = execSync(`sqlite3 "${DB_FILE}" "SELECT path FROM projects ORDER BY rowid DESC LIMIT 1;" 2>/dev/null`)
        .toString()
        .trim();
      if (out && fs.existsSync(out)) {
        return out;
      }
    } catch {}
  }

  // 3. Fallback.
  return process.cwd();
}

/**
 * Host panel RPC forwarding entry point.
 */
async function onPanelInvoke(channel, payload = {}) {
  const cfg = loadConfig();
  const currentWorkspace = await resolveWorkspacePath(payload && payload.workspace);

  switch (channel) {
    case "skills.list": {
      const globalSkills = store.scanAllGlobalSkills();
      const projectSkills = currentWorkspace 
        ? store.scanSkillsInDir(store.getProjectSkillsDir(currentWorkspace), "project")
        : [];
      
      const all = [...globalSkills, ...projectSkills];
      const skills = all.map(s => ({
        ...s,
        enabled: cfg.enabledSkills[s.id] !== false,
        injectionType: cfg.directInjections[s.id] ? "direct" : "index"
      }));

      return {
        ok: true,
        skills,
        config: cfg,
        globalDir: store.getPrimaryGlobalDir(),
        projectDir: store.getProjectSkillsDir(currentWorkspace),
        currentWorkspace
      };
    }

    case "skills.save": {
      const saved = store.saveSkill(payload.skill, currentWorkspace);
      if (payload.enabled !== undefined) {
        cfg.enabledSkills[saved.id] = Boolean(payload.enabled);
      }
      if (payload.injectionType !== undefined) {
        cfg.directInjections[saved.id] = payload.injectionType === "direct";
      }
      saveConfig(cfg);
      return { ok: true, skill: saved };
    }

    case "skills.toggle": {
      cfg.enabledSkills[payload.id] = Boolean(payload.enabled);
      saveConfig(cfg);
      return { ok: true };
    }

    case "skills.delete": {
      const ok = store.deleteSkill(payload.id, payload.scope, currentWorkspace);
      delete cfg.enabledSkills[payload.id];
      delete cfg.directInjections[payload.id];
      saveConfig(cfg);
      return { ok };
      return { ok };
    }

    case "skills.organize": {
      const globalSkills = store.scanAllGlobalSkills();
      const projectSkills = currentWorkspace 
        ? store.scanSkillsInDir(store.getProjectSkillsDir(currentWorkspace), "project")
        : [];
      const all = [...globalSkills, ...projectSkills];
      let updatedCount = 0;

      const dictionary = {
        "pi-plugin-theme-adaptation": "Purpose-built for native PI-Desktop panels: automatic host light/dark theme adaptation, zero external CDN dependencies and reliable IPC.",
        "sparkle-release-workflow": "Standard workflow for macOS client Sparkle 2 update releases, Ed25519 signing and CDN cache busting.",
        "find-skills": "Skill discovery and recommendation assistant: automatically finds and installs applicable skill extensions.",
        "skill-creator": "Agent skill development and evaluation assistant: purpose-built for writing, debugging and fine-tuning brand-new skills from scratch.",
        "skill-forge": "[CC] production-grade skill forging master: expert in skill architecture design, prompt engineering and fine-grained trigger tuning.",
        "skill-review": "Skill quality review and lint expert: audits a skill's structural integrity, description clarity and workflow soundness.",
        "grill-me": "Rigorous plan interrogation and stress testing: challenges and sharpens a design from every angle to surface hidden blind spots and boundary gaps."
      };

      for (const s of all) {
        let clean = (s.desc || "")
          .replace(/\\+"/g, '"')
          .replace(/^["\s\\]+|["\s\\]+$/g, "")
          .trim();

        if (dictionary[s.id]) {
          clean = dictionary[s.id];
        } else if (/^use when\b/i.test(clean) || /^[a-zA-Z\s,.:'-]+$/.test(clean)) {
          clean = clean
            .replace(/^use when authoring\b/i, "Use when authoring")
            .replace(/^use when releasing\b/i, "Use when releasing")
            .replace(/^use when\b/i, "Use when")
            .replace(/^a skill for\b/i, "A skill for");
          if (!clean.endsWith(".")) clean += ".";
        }

        clean = clean.replace(/\\+"/g, "").replace(/^["']|["']$/g, "").trim();

        if (clean && clean !== s.desc && s.path) {
          const ok = store.updateSkillDescription(s.path, clean);
          if (ok) updatedCount += 1;
        }
      }

      return { ok: true, updatedCount, total: all.length };
    }
    default:
      return { ok: false, error: `unknown channel ${channel}` };
  }
}

async function onLoad(ctx) {
  loadConfig();
  const p = getHostPi() || (ctx && ctx.commands ? ctx : null);

  if (p && p.commands && typeof p.commands.register === "function") {
    try {
      await p.commands.register({
        id: "skill-hub.open",
        title: "Skill Hub: Open the skill workspace",
        keywords: ["skill", "hub"],
        run: async () => {
          if (p.ui && typeof p.ui.openPanel === "function") {
            await p.ui.openPanel("renderer/index.html");
          }
        }
      });
    } catch {}
  }
}

async function onUnload() {
  const p = getHostPi();
  if (p && p.commands && typeof p.commands.unregister === "function") {
    try {
      await p.commands.unregister("skill-hub.open");
    } catch {}
  }
}

module.exports = {
  onLoad,
  onUnload,
  onPanelInvoke,
  activate: onLoad,
  deactivate: onUnload
};
