"use strict";

const fs = require("node:fs");
const path = require("node:path");
const store = require("./src/skill-store.js");
const learningStore = require("./src/learning-store.js");
const prompts = require("./src/review-prompt.js");
const apply = require("./src/review-apply.js");

const configStore = require("./src/config-store.js");

/**
 * One version, read from the manifest: package.json said 0.1.0 while
 * manifest.json said 0.3.0, and both processes carried their own literal.
 */
function readPluginVersion() {
  try {
    return String(require("./manifest.json").version || "0.0.0");
  } catch {
    return "0.0.0";
  }
}
const PLUGIN_VERSION = readPluginVersion();
const FALLBACK_DATA_DIR = configStore.FALLBACK_DATA_DIR;

let pollTimer;
let running = false;
/** The service record handed to the host, so unload can stop it without help. */
let serviceRecord;

function getHostPi() {
  if (typeof pi !== "undefined" && pi) return pi;
  if (typeof globalThis !== "undefined" && globalThis.pi) return globalThis.pi;
  return null;
}

/**
 * The host owns plugin state, so config lives in the host-provided data
 * directory. `getDataPath()` is a promise on the real facade (only the workbench
 * shim returns a bare string), so it must be awaited: an un-awaited promise is
 * not a path, and the old code silently fell back to the install directory.
 */
async function resolveDataDir() {
  return configStore.resolveDataDir(getHostPi());
}

/** Kept as thin wrappers so both processes share one definition (src/config-store.js). */
function defaultConfig() {
  return configStore.defaultConfig();
}

function normalizeConfig(raw) {
  return configStore.normalizeConfig(raw);
}

async function loadConfig() {
  return configStore.loadConfig(getHostPi());
}

async function saveConfig(cfg) {
  return configStore.saveConfig(getHostPi(), cfg);
}

function globalLearningRoot() {
  return learningStore.learnedRoot({ scope: "global" });
}

function rootForJob(job) {
  const cfg = learningStore.loadConfig(globalLearningRoot());
  return learningStore.learnedRoot(cfg, job && job.workspace);
}

async function syncLearningConfigFromSettings() {
  const p = getHostPi();
  const settings = (p && p.plugin && typeof p.plugin.getSettings === "function"
    ? await p.plugin.getSettings()
    : {}) || {};
  const root = globalLearningRoot();
  learningStore.ensureDir(root);
  learningStore.saveConfig(root, {
    enabled: settings.learningEnabled !== false,
    reviewEnabled: settings.reviewEnabled !== false,
    reviewAfterToolCalls: Number(settings.reviewAfterToolCalls || 10),
    maxSkills: learningStore.normalizeMaxSkills(settings.maxSkills),
    scope: settings.learningScope === "project" ? "project" : "global",
    writeApproval: settings.writeApproval || "notify",
    modelKey: String(settings.modelKey || ""),
  });
}

async function resolveModelKey(configured) {
  const p = getHostPi();
  if (configured && String(configured).includes("/")) return String(configured);
  const models = p && p.models && typeof p.models.list === "function" ? await p.models.list() : [];
  if (!Array.isArray(models) || !models.length) throw new Error("no authenticated model for review");
  const grok = models.find((m) => /grok/i.test(String(m.key || m.id || m.modelId || "")));
  return (grok && grok.key) || models[0].key;
}

function writeLastReview(root, summary) {
  try {
    learningStore.atomicWrite(
      path.join(learningStore.metaDir(root), "last-review.json"),
      `${JSON.stringify({ pluginVersion: PLUGIN_VERSION, ...summary }, null, 2)}\n`,
    );
  } catch {}
}

async function completeReview(modelKey, userContent) {
  const p = getHostPi();
  const completion = await p.agent.complete({
    modelKey,
    system: prompts.REVIEW_SYSTEM,
    messages: [{ role: "user", content: userContent }],
  });
  return apply.completionText(completion);
}

async function processJob(file) {
  const p = getHostPi();
  const raw = fs.readFileSync(file, "utf8");
  const job = JSON.parse(raw);
  const root = rootForJob(job);
  const cfg = learningStore.loadEffectiveConfig(root);
  if (!cfg.enabled || !cfg.reviewEnabled) {
    fs.renameSync(file, file.replace(/\.json$/, ".skip.json"));
    return;
  }
  const modelKey = await resolveModelKey(cfg.modelKey);
  const user = prompts.packReviewUser({ ...job, maxSkills: cfg.maxSkills });
  let text;
  try {
    text = await completeReview(modelKey, user);
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    if (!/timed out|timeout/i.test(msg)) throw err;
    text = await completeReview(modelKey, apply.shrinkReviewUser(user, 40000));
  }
  let parsed;
  try {
    parsed = apply.extractJson(text);
  } catch {
    text = await completeReview(
      modelKey,
      apply.shrinkReviewUser(`${user}\n\nPrevious output was not JSON. Return ONLY the JSON object.`, 40000),
    );
    parsed = apply.extractJson(text);
  }
  const normalized = apply.normalizeReview(parsed);
  const applied = normalized.ops.length
    ? learningStore.applyOps(root, normalized.ops, "agent", { maxSkills: cfg.maxSkills })
    : [];
  const summary = {
    id: job.id,
    decision: normalized.decision,
    reason: normalized.reason,
    applied,
    modelKey,
    pluginVersion: PLUGIN_VERSION,
    at: new Date().toISOString(),
  };
  learningStore.atomicWrite(file.replace(/\.json$/, ".done.json"), `${JSON.stringify(summary, null, 2)}\n`);
  writeLastReview(root, summary);
  try {
    fs.unlinkSync(file);
  } catch {}

  const wrote = applied.filter((r) => r.result && r.result.ok);
  const failed = applied.filter((r) => r.error);
  if (cfg.writeApproval !== "off" && p && p.ui && typeof p.ui.showToast === "function") {
    if (wrote.length) {
      await p.ui.showToast(`Learned skill: ${wrote.map((r) => r.result.name).join(", ")}`);
    } else if (failed.length) {
      await p.ui.showToast(`Skill review failed: ${failed[0].error}`, "warn");
    }
  }
}

async function pollQueue() {
  if (running) return { drained: 0 };
  running = true;
  let drained = 0;
  try {
    const p = getHostPi();
    const cfg = learningStore.loadConfig(globalLearningRoot());
    const roots = new Set([globalLearningRoot()]);
    if (cfg.scope === "project" && p && p.workspace && typeof p.workspace.get === "function") {
      try {
        const ws = await p.workspace.get();
        const wsRoot = workspacePathOf(ws);
        if (wsRoot) roots.add(learningStore.learnedRoot(cfg, wsRoot));
      } catch {}
    }
    for (const root of roots) {
      const qdir = learningStore.queueDir(root);
      if (!fs.existsSync(qdir)) continue;
      const jobs = fs
        .readdirSync(qdir)
        .filter((f) => f.endsWith(".json") && !f.includes(".done") && !f.includes(".err") && !f.includes(".skip"))
        .sort();
      for (const name of jobs) {
        const file = path.join(qdir, name);
        try {
          await processJob(file);
          drained += 1;
        } catch (err) {
          const msg = String(err && err.message ? err.message : err);
          try {
            learningStore.atomicWrite(
              file.replace(/\.json$/, ".err.json"),
              `${JSON.stringify({ error: msg, at: new Date().toISOString() }, null, 2)}\n`,
            );
            fs.unlinkSync(file);
          } catch {}
        }
      }
    }
  } finally {
    running = false;
  }
  return { drained };
}

/**
 * A workspace record as the two facades hand it back: the app's shape is
 * `{ path, name }` and the workbench shim's is `{ root, name }`. Read `path`
 * first, fall back to `root` — reading only one of them silently resolves to
 * process.cwd() on the other host.
 */
function workspacePathOf(ws) {
  if (!ws || typeof ws !== "object") return "";
  const dir = ws.path || ws.root || "";
  return typeof dir === "string" ? dir.trim() : "";
}

/**
 * Resolve the currently active workspace path.
 */
async function resolveWorkspacePath(payloadWorkspace) {
  if (payloadWorkspace && typeof payloadWorkspace === "string" && fs.existsSync(payloadWorkspace)) {
    return payloadWorkspace;
  }

  const p = getHostPi();
  if (p && p.workspace && typeof p.workspace.get === "function") {
    try {
      const ws = await p.workspace.get();
      const wsRoot = workspacePathOf(ws);
      if (wsRoot && fs.existsSync(wsRoot)) {
        return String(wsRoot).trim();
      }
    } catch {}
  }

  // `pi.workspace.get()` is the declared facade. The old code also opened the
  // host's own `~/.pi-desktop/pi.sqlite` with `node:sqlite` and guessed a
  // workspace from the newest `projects` row — an undeclared dependency on a
  // private implementation detail, and wrong whenever the open workspace was not
  // the newest one. No facade, no workspace: fall back to the process cwd.

  return process.cwd();
}

/**
 * Host panel RPC forwarding entry point.
 */
async function handlePanelInvoke(channel, payload) {
  // The renderer may send nothing (or an array); a default parameter only covers
  // `undefined`, so normalise once here instead of failing inside a case.
  const body = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
  const cfg = await loadConfig();
  const currentWorkspace = await resolveWorkspacePath(body.workspace);

  switch (channel) {
    case "skills.list": {
      const globalSkills = store.scanAllGlobalSkills();
      const projectSkills = currentWorkspace
        ? store.scanSkillsInDir(store.getProjectSkillsDir(currentWorkspace), "project")
        : [];

      const gRoot = globalLearningRoot();
      const gUsage = learningStore.loadUsage(gRoot);
      const pRoot = currentWorkspace ? store.getProjectSkillsDir(currentWorkspace) : null;
      const pUsage = pRoot ? learningStore.loadUsage(pRoot) : {};

      const mergedMap = new Map();
      for (const s of globalSkills) mergedMap.set(s.id, s);
      for (const s of projectSkills) mergedMap.set(s.id, s);
      const all = [...mergedMap.values()];
      const skills = all.map((s) => {
        const usageEntry = s.scope === "project" ? pUsage[s.id] : gUsage[s.id];
        const isLearned = Boolean(
          (usageEntry && !usageEntry.archived_at) ||
          /self-study/i.test(String(s.content || ""))
        );
        // Metadata only. `...s` shipped every skill body over IPC on every list —
        // 23 shipped plus up to 80 learned skills, each up to 128 KiB. The editor
        // now asks for the one body it is about to show, through `skills.read`.
        return {
          id: s.id,
          name: s.name,
          scope: s.scope,
          path: s.path,
          dir: s.dir,
          desc: s.desc,
          triggers: Array.isArray(s.triggers) ? s.triggers : [],
          updatedAt: s.updatedAt,
          contentBytes: Buffer.byteLength(String(s.content || ""), "utf8"),
          enabled: cfg.enabledSkills[s.id] !== false,
          injectionType: cfg.directInjections[s.id] ? "direct" : "index",
          learned: isLearned,
          createdBy: usageEntry?.created_by || null,
          patchCount: usageEntry?.patch_count || 0,
        };
      });

      return {
        ok: true,
        skills,
        config: cfg,
        learningConfig: learningStore.loadEffectiveConfig(
          learningStore.loadConfig(gRoot).scope === "project" && currentWorkspace
            ? learningStore.learnedRoot({ scope: "project" }, currentWorkspace)
            : gRoot,
        ),
        globalDir: store.getPrimaryGlobalDir(),
        projectDir: store.getProjectSkillsDir(currentWorkspace),
        currentWorkspace
      };
    }

    case "skills.read": {
      // The body on demand: one skill, one read, and only when the editor opens it.
      const id = String(body.id || "").trim();
      if (!store.isValidSkillId(id)) {
        return { ok: false, error: store.SKILL_ID_MESSAGE };
      }
      const wanted = body.scope === "global" || body.scope === "project" ? body.scope : null;
      const pool = wanted === "project"
        ? store.scanSkillsInDir(store.getProjectSkillsDir(currentWorkspace), "project")
        : wanted === "global"
          ? store.scanAllGlobalSkills()
          : [
              ...store.scanAllGlobalSkills(),
              ...(currentWorkspace ? store.scanSkillsInDir(store.getProjectSkillsDir(currentWorkspace), "project") : []),
            ];
      const found = pool.find((entry) => entry.id === id);
      if (!found) return { ok: false, error: `no skill "${id}"` };
      return {
        ok: true,
        id: found.id,
        name: found.name,
        scope: found.scope,
        path: found.path,
        content: found.content,
        contentBytes: Buffer.byteLength(String(found.content || ""), "utf8"),
      };
    }

    case "skills.save": {
      const saved = store.saveSkill(body.skill, currentWorkspace);
      if (body.enabled !== undefined) {
        cfg.enabledSkills[saved.id] = Boolean(body.enabled);
      }
      if (body.injectionType !== undefined) {
        cfg.directInjections[saved.id] = body.injectionType === "direct";
      }
      await saveConfig(cfg);
      return { ok: true, skill: saved };
    }

    case "skills.toggle": {
      // The key comes straight from the panel body, so it is validated: the old
      // code persisted any string as an enabledSkills key.
      if (!store.isValidSkillId(body.id)) {
        return { ok: false, error: store.SKILL_ID_MESSAGE };
      }
      cfg.enabledSkills[body.id] = Boolean(body.enabled);
      await saveConfig(cfg);
      return { ok: true };
    }

    case "skills.delete": {
      if (!store.isValidSkillId(body.id)) {
        return { ok: false, error: store.SKILL_ID_MESSAGE };
      }
      const ok = store.deleteSkill(body.id, body.scope, currentWorkspace);
      delete cfg.enabledSkills[body.id];
      delete cfg.directInjections[body.id];
      await saveConfig(cfg);
      return { ok };
    }

    case "skills.organize": {
      // Intent: organize reports, it never edits on its own. The proposed text is a
      // heuristic over someone else's frontmatter, so a rewrite happens only when
      // the caller asks for it with { apply: true }; every proposal (written or
      // not) comes back in `changes` with its path and the before/after text.
      const applyChanges = body.apply === true;
      // Scope confirmation. `apply` alone means "the workspace scope the panel is
      // looking at"; rewriting the global corpus needs an explicit scope: "global".
      const applyScope = body.scope === "global" ? "global" : body.scope === "all" ? "all" : "project";
      const globalSkills = store.scanAllGlobalSkills();
      const projectSkills = currentWorkspace
        ? store.scanSkillsInDir(store.getProjectSkillsDir(currentWorkspace), "project")
        : [];
      const all = [...globalSkills, ...projectSkills];
      const changes = [];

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

        // Report exactly what the writer below will store: it normalises the
        // description once more (internal double quotes become apostrophes), so
        // the preview must run that same normalisation instead of its own copy.
        clean = store.normalizeDescription(clean);

        if (clean && clean !== s.desc && s.path) {
          const scope = s.scope || "global";
          const inScope = applyScope === "all" || scope === applyScope;
          changes.push({
            id: s.id,
            scope,
            path: s.path,
            before: String(s.desc || ""),
            after: clean,
            // A global skill this plugin never created is only rewritten when the
            // caller names the global scope: the button used to rewrite every
            // scope at once and report it afterwards.
            applied: applyChanges && inScope ? store.updateSkillDescription(s.path, clean) === true : false
          });
        }
      }

      return {
        ok: true,
        apply: applyChanges,
        applyScope,
        updatedCount: changes.filter((entry) => entry.applied).length,
        proposedCount: changes.length,
        total: all.length,
        changes
      };
    }

    case "learning.list": {
      const gRoot = globalLearningRoot();
      const globalCfg = learningStore.loadConfig(gRoot);
      const root = globalCfg.scope === "project" && currentWorkspace
        ? learningStore.learnedRoot(globalCfg, currentWorkspace)
        : gRoot;
      const lcfg = learningStore.loadEffectiveConfig(root);
      return { ok: true, skills: learningStore.listSkills(root), config: lcfg, root };
    }

    case "learning.reviewNow": {
      const res = await pollQueue();
      return { ok: true, ...res };
    }

    case "learning.restore": {
      const gRoot = globalLearningRoot();
      const restored = learningStore.restoreSkill(gRoot, body.name);
      return { ok: true, ...restored };
    }

    default:
      return { ok: false, error: `unknown channel ${channel}` };
  }
}

/**
 * Panel entry point. The renderer must only ever handle `{ ok: false, error }`,
 * so any exception a case throws is turned into that shape instead of rejecting
 * the RPC.
 */
async function onPanelInvoke(channel, payload) {
  try {
    return await handlePanelInvoke(channel, payload);
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}

/**
 * The learn prompt is a *user* message, so it only means something on a facade
 * that can send one. The agent sidecar (src/extension.js) owns the documented
 * channel (`sendMessage`, or the older `sendUserMessage`); resolve whichever
 * this facade exposes instead of assuming a name.
 */
function messageChannel(p) {
  if (!p) return null;
  for (const name of ["sendMessage", "sendUserMessage"]) {
    if (typeof p[name] === "function") return (text) => p[name](text);
  }
  if (p.agent && typeof p.agent.sendMessage === "function") return (text) => p.agent.sendMessage(text);
  return null;
}

async function onLoad(ctx) {
  await loadConfig();
  await syncLearningConfigFromSettings();
  try {
    learningStore.migrateNestedLearned(globalLearningRoot());
  } catch {}

  const p = getHostPi() || (ctx && ctx.commands ? ctx : null);

  if (p && p.commands && typeof p.commands.register === "function") {
    try {
      await p.commands.register({
        id: "skill-hub.open",
        title: "Skill Hub: Open the skill workspace",
        keywords: ["skill", "hub", "learn"],
        run: async () => {
          if (p.ui && typeof p.ui.openPanel === "function") {
            await p.ui.openPanel("renderer/index.html");
          }
        }
      });
      await p.commands.register({
        id: "skill-hub.review-now",
        title: "Skill Hub: Drain skill learning review queue",
        keywords: ["skill", "review", "learn"],
        run: async () => {
          const res = await pollQueue();
          if (p.ui && typeof p.ui.showToast === "function") {
            await p.ui.showToast(`Skill review queue drained (${res.drained} processed)`);
          }
        }
      });
      // The manifest advertises `learn`, and a manifest command the plugin
      // process never registers is a dead entry: the host refuses to run it
      // ("Command learn is not registered or runnable"). Register the same id
      // here so selecting it does something, and say where the working entry
      // point is when this facade has no message channel to forward through.
      await p.commands.register({
        id: "learn",
        title: "Skill Hub: Distill a learned skill (/learn)",
        keywords: ["skill", "learn", "distill"],
        run: async () => {
          const prompt = prompts.buildLearnPrompt("");
          const send = messageChannel(p);
          if (send) {
            await send(prompt);
            return;
          }
          const message =
            "Typing /learn in the chat composer is the working entry point: the Skill Hub agent extension handles it there. Nothing was queued. To save a skill right now, call the skill_manage tool with action=create.";
          if (p.ui && typeof p.ui.showToast === "function") {
            await p.ui.showToast(message, "warn");
            return;
          }
          throw new Error(message);
        }
      });
    } catch {}
  }

  if (p && p.events && typeof p.events.on === "function") {
    p.events.on("plugin:settingsChanged", () => {
      void syncLearningConfigFromSettings();
      // The ranker mode is read once at load; re-read it here so toggling the
      // setting takes effect on the next turn instead of after a restart.
      try {
        const sidecar = require("./src/extension.js");
        if (sidecar && typeof sidecar.refreshRankerMode === "function") {
          void sidecar.refreshRankerMode(p);
        }
      } catch {
        /* fail off: the ranker stays as it was */
      }
    });
  }

  if (p && p.services && typeof p.services.register === "function") {
    await p.services.register(serviceRecord = {
      id: "skill-reviewer",
      start: () => {
        void pollQueue();
        pollTimer = setInterval(() => {
          void pollQueue();
        }, 3000);
      },
      stop: () => {
        clearInterval(pollTimer);
        pollTimer = undefined;
      },
    });
  }
}

async function onUnload() {
  clearInterval(pollTimer);
  pollTimer = undefined;
  // The real facade has no services.unregister, so the record itself survives an
  // unload and a host that re-starts services would resurrect the poller. Stopping
  // it here (and dropping our own handle) is what actually ends the work.
  if (serviceRecord && typeof serviceRecord.stop === "function") {
    try {
      serviceRecord.stop();
    } catch {}
  }
  serviceRecord = undefined;
  const p = getHostPi();
  if (p && p.services && typeof p.services.unregister === "function") {
    try {
      await p.services.unregister("skill-reviewer");
    } catch {}
  }
  if (p && p.commands && typeof p.commands.unregister === "function") {
    try {
      await p.commands.unregister("skill-hub.open");
      await p.commands.unregister("skill-hub.review-now");
      await p.commands.unregister("learn");
    } catch {}
  }
}

module.exports = {
  PLUGIN_VERSION,
  onLoad,
  onUnload,
  onPanelInvoke,
  activate: onLoad,
  deactivate: onUnload
};
