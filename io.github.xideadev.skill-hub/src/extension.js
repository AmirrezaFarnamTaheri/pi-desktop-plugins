"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const store = require("./skill-store.js");
const learningStore = require("./learning-store.js");
const prompts = require("./review-prompt.js");
const compose = require("./prompt-compose.js");
const rank = require("./skill-rank.js");
const trial = require("./skill-trial.js");
const gateEngine = require("./skill-gate.js");

/**
 * Process-local strike ledger for `skill_trial`. Deliberately not persisted:
 * it only annotates an answer ("this shape was already rejected N times"), and
 * a restart is allowed to forget. Nothing is blocked either way.
 */
const trialLedger = trial.createLedger();

const PLUGIN_ID = "io.github.xideadev.skill-hub";
const PLUGIN_VERSION = "0.3.0";
const CONFIG_PATH = path.join(__dirname, "..", "data", "config.json");

/* ------------------------------------------------------------ opt-in ranker */

/** "off" unless the host setting says "on". Resolved once per process. */
let rankerModeFromHost = "off";
const skillIndexCache = rank.createIndexCache({ maxEntries: 8 });

function normalizeRankerMode(value) {
  return String(value == null ? "" : value).trim().toLowerCase() === "on" ? "on" : "off";
}

/** Ask the host once for the setting; any failure leaves ranking off. */
function primeRankerMode(pi) {
  try {
    if (!pi || !pi.plugin || typeof pi.plugin.getSettings !== "function") return;
    Promise.resolve(pi.plugin.getSettings())
      .then((settings) => {
        rankerModeFromHost = normalizeRankerMode(settings && settings.skillRanker);
      })
      .catch(() => {
        /* stays off */
      });
  } catch {
    /* stays off */
  }
}

/**
 * Re-read `skillRanker` from the host: main.js calls it from the settingsChanged
 * listener and the turn handler calls it again, because the agent sidecar keeps
 * the mode it saw at load.
 *
 * Declared as a hoisted function rather than only as a `module.exports`
 * property. When it lived only on `module.exports`, the turn handler's bare call
 * threw `ReferenceError: refreshRankerMode is not defined` on every turn and the
 * skill index was never injected.
 */
async function refreshRankerMode(pi) {
  try {
    const settings = pi && pi.plugin && typeof pi.plugin.getSettings === "function"
      ? await pi.plugin.getSettings()
      : null;
    rankerModeFromHost = normalizeRankerMode(settings && settings.skillRanker);
  } catch {
    rankerModeFromHost = "off";
  }
  return rankerModeFromHost;
}

/* --------------------------------------------------------------- debug log */

/**
 * `prompt.d/_debug.log` is appended by every prompt-compose write and nothing
 * ever trimmed it, so it grew for the lifetime of the install. Cap it: past the
 * limit the live log becomes `_debug.log.1` (replacing the previous rotation) and
 * the next write opens a fresh file.
 */
const DEBUG_LOG_LIMIT_BYTES = 256 * 1024;

function rotateDebugLog() {
  try {
    const file = path.join(compose.promptDir(), "_debug.log");
    if (!fs.existsSync(file) || fs.statSync(file).size <= DEBUG_LOG_LIMIT_BYTES) return false;
    const rotated = `${file}.1`;
    try {
      fs.unlinkSync(rotated);
    } catch {
      /* nothing to replace */
    }
    fs.renameSync(file, rotated);
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ tools */

/**
 * Tools are registered on the agent facade (`pi.agent.registerTool`); older hosts
 * put `registerTool` on the extension context itself. Resolve whichever exists —
 * guarding only the old location registered nothing on this host, silently.
 */
function toolRegistrar(pi) {
  if (!pi) return null;
  if (pi.agent && typeof pi.agent.registerTool === "function") {
    return (tool) => pi.agent.registerTool(agentFirstTool(tool));
  }
  if (typeof pi.registerTool === "function") return (tool) => pi.registerTool(tool);
  return null;
}

/**
 * The agent facade calls `execute(args, context)`; the tool bodies below are
 * written against the legacy `execute(_id, params)` signature (the tool-call id
 * first, parameters second). Forward args-first so a handler never reads its
 * parameters off the context object — `skill_manage` with no `action` fails every
 * call. The legacy `pi.registerTool` path keeps the unwrapped tool.
 */
function agentFirstTool(tool) {
  if (!tool || typeof tool.execute !== "function") return tool;
  const execute = tool.execute;
  return {
    ...tool,
    execute(args, context) {
      return execute.call(tool, undefined, args, context);
    },
  };
}

/** A failed registration is logged, not thrown: the rest of the extension still matters. */
function registerToolSafely(register, tool) {
  const name = tool && tool.name;
  try {
    const pending = register(tool);
    if (pending && typeof pending.catch === "function") {
      pending.catch((err) => compose.log(`tool-register-fail ${name} ${err && err.message ? err.message : err}`));
    }
    return true;
  } catch (err) {
    compose.log(`tool-register-fail ${name} ${err && err.message ? err.message : err}`);
    return false;
  }
}

/** The user's turn text, wherever this host build puts it. */
function queryText(payload) {
  if (!payload || typeof payload !== "object") return "";
  if (typeof payload.prompt === "string") return payload.prompt;
  if (typeof payload.content === "string") return payload.content;
  if (Array.isArray(payload.content)) {
    return payload.content
      .map((part) => (typeof part === "string" ? part : part && typeof part.text === "string" ? part.text : ""))
      .join(" ");
  }
  return "";
}

/**
 * Rank and gate the enabled skills for this turn.
 *
 * Returns `Map(id → provenance note)`, an empty Map when nothing cleared the
 * gate, or null when ranking is unavailable — the caller then injects the full
 * index exactly as before. Never throws: a ranker bug must not cost a turn.
 */
function selectRankedSkills(skills, payload) {
  try {
    const query = queryText(payload).trim();
    if (!query) return null;

    const docs = skills.map((skill) => ({
      id: skill.id,
      path: skill.path || "",
      name: skill.name || "",
      description: skill.desc || "",
      body: skill.content || "",
    }));
    // Fingerprint every field the index and the ranker read: a body edit that
    // keeps the same length ("staging" -> "testing") must invalidate the cache.
    const key = crypto.createHash("sha256").update(JSON.stringify(docs)).digest("hex");
    const index = skillIndexCache.get(key, () => rank.buildIndex(docs));
    // The gate must judge the same text the ranker scored: pass name, description
    // and body through, not just the id (aliases like "resumable backfill" live in
    // the body, so id-only overlap rejected correct matches).
    const byId = new Map(docs.map((doc) => [doc.id, doc]));
    const candidates = rank.rankSkills(docs, query, { limit: 5, index }).map((entry) => {
      const doc = byId.get(entry.id) || { name: "", description: "", body: "" };
      return { ...entry, name: doc.name, description: doc.description, text: doc.body };
    });
    const kept = gateEngine.gate(candidates, query, { maxSelect: 2 });

    const picked = new Map();
    for (const entry of kept) {
      const skill = skills.find((candidate) => candidate.id === entry.id);
      picked.set(entry.id, `ranked locally; source: ${skill && skill.path ? skill.path : "skill-hub"}`);
    }
    return picked;
  } catch {
    return null;
  }
}

let Type;
try {
  ({ Type } = require("typebox"));
} catch {
  Type = null;
}

function readConfigSafe() {
  const candidates = [
    process.env.PI_SKILL_HUB_DATA_DIR ? path.join(process.env.PI_SKILL_HUB_DATA_DIR, "config.json") : null,
    CONFIG_PATH,
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        return JSON.parse(fs.readFileSync(p, "utf8"));
      }
    } catch {}
  }
  return { enabledSkills: {}, directInjections: {}, projectBindings: {}, sessionBindings: {} };
}

function stringParam(description, optional) {
  if (Type) {
    const t = Type.String({ description });
    return optional ? Type.Optional(t) : t;
  }
  return { type: "string", description };
}

function buildParameters() {
  if (Type) {
    return Type.Object({
      action: stringParam("create | patch | write_file | delete"),
      name: stringParam("lowercase-hyphenated skill name"),
      content: stringParam("Full SKILL.md for create, or support-file body", true),
      old_string: stringParam("Exact unique substring to replace (patch)", true),
      new_string: stringParam("Replacement (patch)", true),
      file_path: stringParam("references|templates|scripts/<file> for write_file", true),
    });
  }
  return {
    type: "object",
    properties: {
      action: { type: "string", description: "create | patch | write_file | delete" },
      name: { type: "string", description: "lowercase-hyphenated skill name" },
      content: { type: "string", description: "Full SKILL.md for create, or support-file body" },
      old_string: { type: "string", description: "Exact unique substring to replace (patch)" },
      new_string: { type: "string", description: "Replacement (patch)" },
      file_path: { type: "string", description: "references|templates|scripts/<file>" },
    },
    required: ["action", "name"],
  };
}
function numberParam(description) {
  if (Type) return Type.Optional(Type.Number({ description }));
  return { type: "number", description };
}

/** Parameters for `skill_trial`: labelled queries plus the candidate description. */
function buildTrialParameters() {
  const queriesDescription = "Labelled query set: { text, expect: \"trigger\" | \"no-trigger\" }";
  if (Type) {
    return Type.Object({
      queries: Type.Array(
        Type.Object({
          text: Type.String({ description: "Query text, as a user would type it" }),
          expect: Type.String({ description: "\"trigger\" or \"no-trigger\"" }),
        }),
        { description: queriesDescription },
      ),
      candidate: stringParam("Proposed description to test"),
      incumbent: stringParam("Current description to beat; defaults to the on-disk skill named by name", true),
      name: stringParam("Skill id whose on-disk description is the incumbent", true),
      margin: numberParam("Minimum mean delta worth claiming (default 0.01)"),
      z: numberParam("Confidence multiplier on the standard error (default 2)"),
      falseTriggerTolerance: numberParam("Allowed rise in false triggers (default 0)"),
      regressionTolerance: numberParam("Allowed drop in true triggers (default 0)"),
      maxQueries: numberParam("Cap on scored queries (default 400)"),
    });
  }
  return {
    type: "object",
    properties: {
      queries: {
        type: "array",
        description: queriesDescription,
        items: {
          type: "object",
          properties: {
            text: { type: "string", description: "Query text, as a user would type it" },
            expect: { type: "string", description: "\"trigger\" or \"no-trigger\"" },
          },
          required: ["text", "expect"],
        },
      },
      candidate: { type: "string", description: "Proposed description to test" },
      incumbent: { type: "string", description: "Current description to beat; defaults to the on-disk skill named by name" },
      name: { type: "string", description: "Skill id whose on-disk description is the incumbent" },
      margin: { type: "number", description: "Minimum mean delta worth claiming (default 0.01)" },
      z: { type: "number", description: "Confidence multiplier on the standard error (default 2)" },
      falseTriggerTolerance: { type: "number", description: "Allowed rise in false triggers (default 0)" },
      regressionTolerance: { type: "number", description: "Allowed drop in true triggers (default 0)" },
      maxQueries: { type: "number", description: "Cap on scored queries (default 400)" },
    },
    required: ["queries", "candidate"],
  };
}

/**
 * The incumbent description, read from disk when the caller did not pass one.
 * Read-only: a trial never writes a skill file.
 */
function lookupSkillDescription(name) {
  const clean = String(name || "").trim();
  if (!clean) return null;
  try {
    const all = [...store.scanAllGlobalSkills()];
    try {
      all.push(...store.scanSkillsInDir(store.getProjectSkillsDir(turn.cwd || process.cwd()), "project"));
    } catch {
      /* the project scan is best effort */
    }
    const found = all.find((skill) => skill.id === clean) || all.find((skill) => skill.name === clean);
    return found ? String(found.desc || "") : null;
  } catch {
    return null;
  }
}

const turn = {
  toolCalls: 0,
  usedSkillManage: false,
  readNames: new Set(),
  seenToolIds: new Set(),
  trace: [],
  cwd: undefined,
};

let lastReviewAt = 0;

function resetTurn(ctx) {
  turn.toolCalls = 0;
  turn.usedSkillManage = false;
  turn.readNames = new Set();
  turn.seenToolIds = new Set();
  turn.trace = [];
  if (ctx && ctx.cwd) turn.cwd = ctx.cwd;
}

function noteTool(event) {
  const id = String((event && (event.toolCallId || event.id)) || "");
  const name = String((event && (event.toolName || event.name)) || "");
  const key = id || `${name}:${turn.toolCalls}`;
  if (turn.seenToolIds.has(key)) return;
  turn.seenToolIds.add(key);
  turn.toolCalls += 1;
  if (name === "skill_manage") turn.usedSkillManage = true;
  const input = event && (event.input !== undefined ? event.input : event.args || event.arguments);
  const filePath = String((input && (input.path || input.file_path || input.filePath)) || "");
  if (String(name).toLowerCase() === "read" && /SKILL\.md$/i.test(filePath)) {
    const parts = filePath.split("\\").join("/").split("/");
    const idx = parts.lastIndexOf("skills");
    if (idx >= 0 && parts[idx + 1] && parts[idx + 2] === "SKILL.md" && !parts[idx + 1].startsWith(".")) {
      turn.readNames.add(parts[idx + 1]);
    }
  }
  turn.trace.push({
    role: "tool",
    toolName: name || undefined,
    content: `${name} ${JSON.stringify(input || {}).slice(0, 800)}`.slice(0, 1500),
  });
}

function logEnqueue(root, message) {
  try {
    learningStore.ensureDir(learningStore.metaDir(root));
    fs.appendFileSync(path.join(learningStore.metaDir(root), "enqueue.log"), `${new Date().toISOString()} ${message}\n`, "utf8");
  } catch {
    /* ignore */
  }
}

function currentLearningRoot(cwd) {
  const globalRoot = learningStore.learnedRoot({ scope: "global" });
  const cfg = learningStore.loadConfig(globalRoot);
  return learningStore.learnedRoot(cfg, cwd || turn.cwd);
}

function textResult(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify({ pluginVersion: PLUGIN_VERSION, ...payload }, null, 2) }],
    details: {},
  };
}

function errorResult(message) {
  return textResult({ ok: false, error: message });
}

function skillsPathIn(text) {
  return /(?:^|[\\/])\.agents[\\/]+skills(?:[\\/]|$)/i.test(String(text || ""));
}

function isBlockedSkillsWrite(toolName, input) {
  const n = String(toolName || "").toLowerCase();
  if (n === "skill_manage" || n === "read" || n === "grep" || n === "glob") return false;
  const blob = typeof input === "string" ? input : JSON.stringify(input || {});
  if (!skillsPathIn(blob)) return false;
  if (n === "bash" || n === "shell") {
    return /(>>?|out-file|set-content|add-content|new-item|mkdir|ni\s|echo\s)/i.test(blob);
  }
  if (n === "write" || n === "edit" || n === "strreplace") return true;
  return /SKILL\.md/i.test(blob);
}

/**
 * Unified Sidecar Agent Extension:
 * 1. Injects active Skill Hub index + mandatory skills on before_agent_start
 * 2. Registers `skill_manage` tool, `/learn` command, and `.agents/skills` write guard
 * 3. Queues non-trivial finished turns for background skill-learning review
 */
function skillHubExtension(pi) {
  // Keep the shared debug log bounded before this load appends to it again.
  rotateDebugLog();
  // The host setting decides whether ranking runs at all; off unless "on".
  primeRankerMode(pi);
  try {
    learningStore.migrateNestedLearned(learningStore.learnedRoot({ scope: "global" }));
  } catch {
    /* ignore */
  }
  try {
    const lcfg = learningStore.loadConfig(learningStore.learnedRoot({ scope: "global" }));
    compose.writeFragment(PLUGIN_ID, lcfg.enabled ? prompts.NUDGE : "");
  } catch (err) {
    compose.log(`init-fail ${err && err.message ? err.message : err}`);
  }

  const registerTool = toolRegistrar(pi);
  if (registerTool) {
    registerToolSafely(registerTool, {
      name: "skill_manage",
      label: "Skill manage",
      description:
        "Create or patch a SKILL.md under ~/.agents/skills/<name>/ (visible in Skill Hub). create MUST include When to Use, Procedure with verbatim commands, Pitfalls, and Verification — thin summaries are rejected. Prefer patch after reading the existing file.",
      parameters: buildParameters(),
      async execute(_id, params) {
        try {
          const root = currentLearningRoot();
          learningStore.ensureDir(root);
          const lcfg = learningStore.loadEffectiveConfig(root);
          if (!lcfg.enabled) return errorResult("learning loop is disabled in plugin settings");
          const action = String(params?.action || "");
          const name = String(params?.name || "");
          if (action === "patch" && !turn.readNames.has(name)) {
            return errorResult(
              `read-before-write: read the learned SKILL.md for "${name}" in this turn, then retry patch`,
            );
          }
          let result;
          if (action === "create") {
            result = learningStore.createSkill(root, {
              name,
              content: String(params.content || ""),
              createdBy: "agent",
              maxSkills: lcfg.maxSkills,
            });
          } else if (action === "patch") {
            result = learningStore.patchSkill(root, {
              name,
              oldString: String(params.old_string || ""),
              newString: String(params.new_string || ""),
            });
          } else if (action === "write_file") {
            result = learningStore.writeSupportFile(root, {
              name,
              filePath: String(params.file_path || ""),
              content: String(params.content || ""),
            });
          } else if (action === "delete") {
            result = learningStore.archiveSkill(root, name);
          } else {
            return errorResult(`unknown action "${action}"`);
          }
          turn.usedSkillManage = true;
          return textResult(result);
        } catch (err) {
          return errorResult(String(err && err.message ? err.message : err));
        }
      },
    });
  }

  if (registerTool) {
    registerToolSafely(registerTool, {
      name: "skill_trial",
      label: "Skill trial",
      description:
        "Measure a proposed skill description against the current one instead of guessing. Runs a paired comparison over a caller-supplied labelled query set using the local ranker only (no model call, nothing written): deterministic hash split into train and held-out, per-query deltas averaged within each expect group, false-trigger and regression gates before any statistics, then a three-way verdict. Accept requires the lower confidence bound to clear the margin on both splits; a candidate that fires more false triggers or loses true triggers is rejected with the gate named. A proposal whose shape was already rejected repeatedly within this process comes back with cooled: true and a reason — the trial still runs to completion and nothing is persisted.",
      parameters: buildTrialParameters(),
      async execute(_id, params) {
        try {
          const queries = Array.isArray(params && params.queries) ? params.queries : [];
          const candidate = typeof (params && params.candidate) === "string" ? params.candidate : "";
          let incumbent = typeof (params && params.incumbent) === "string" ? params.incumbent : "";
          let incumbentSource = incumbent ? "argument" : "empty";
          if (!incumbent && params && typeof params.name === "string") {
            const fromDisk = lookupSkillDescription(params.name);
            if (fromDisk !== null) {
              incumbent = fromDisk;
              incumbentSource = "on-disk";
            }
          }
          const result = trial.runTrial({
            queries,
            incumbent,
            candidate,
            options: {
              margin: params && params.margin,
              z: params && params.z,
              falseTriggerTolerance: params && params.falseTriggerTolerance,
              regressionTolerance: params && params.regressionTolerance,
              maxQueries: params && params.maxQueries,
              skillName: params && typeof params.name === "string" && params.name ? params.name : undefined,
              // Read-only annotation: the ledger never blocks or changes a
              // verdict, it only says whether this shape was already rejected
              // enough times to make resubmitting it pointless.
              ledger: trialLedger,
              now: Date.now(),
            },
          });
          return textResult({ tool: "skill_trial", incumbentSource, ...result });
        } catch (err) {
          return errorResult(String(err && err.message ? err.message : err));
        }
      },
    });
  }

  if (typeof pi.registerCommand === "function") {
    pi.registerCommand("learn", {
      description: "Distill a reusable learned skill from a path, URL, or this conversation",
      async handler(args, ctx) {
        const prompt = prompts.buildLearnPrompt(args);
        try {
          if (typeof pi.sendUserMessage === "function") {
            await pi.sendUserMessage(prompt);
          }
          if (ctx && ctx.ui && typeof ctx.ui.notify === "function") {
            ctx.ui.notify("Queued /learn — gather sources, then call skill_manage.");
          }
        } catch (err) {
          if (ctx && ctx.ui && typeof ctx.ui.notify === "function") {
            ctx.ui.notify(`/learn failed: ${String(err && err.message ? err.message : err)}`);
          }
        }
      },
    });
  }

  pi.on("before_agent_start", async (payload, ctx) => {
    resetTurn(ctx);
    // The agent sidecar holds its own copy of the mode, set once at load. Without
    // this the setting only takes effect after the extension reloads. Guarded on
    // its own: reading a setting must not cost the turn its skill index.
    try {
      await refreshRankerMode(pi);
    } catch (err) {
      compose.log(`ranker-mode-fail ${err && err.message ? err.message : err}`);
    }
    try {
      const cfg = readConfigSafe();
      const workspace = (ctx && ctx.cwd) || process.cwd();
      const sessionId = (ctx && ctx.sessionId) || "default";
      const globalSkills = store.scanAllGlobalSkills();
      const projectSkills = store.scanSkillsInDir(store.getProjectSkillsDir(workspace), "project");
      const mergedMap = new Map();
      for (const s of globalSkills) mergedMap.set(s.id, s);
      for (const s of projectSkills) mergedMap.set(s.id, s);
      const allSkills = [...mergedMap.values()];

      const activeSkills = allSkills.filter(s => {
        if (cfg.enabledSkills && cfg.enabledSkills[s.id] === false) return false;
        if (cfg.sessionBindings?.[sessionId] && cfg.sessionBindings[sessionId].includes(s.id)) return true;
        if (cfg.projectBindings?.[workspace] && cfg.projectBindings[workspace].includes(s.id)) return true;
        return true;
      });

      if (!activeSkills.length) return undefined;

      const directInjections = [];
      const indexList = [];

      // Opt-in local ranking (see README). A null result means ranking is off or
      // unavailable, and the plain full index is injected exactly as before.
      const ranked = normalizeRankerMode(rankerModeFromHost) === "on"
        ? selectRankedSkills(activeSkills, payload)
        : null;

      for (const skill of activeSkills) {
        if (cfg.directInjections && cfg.directInjections[skill.id]) {
          directInjections.push(`\n\n--- [Skill: ${skill.name}] ---\n${skill.content}\n`);
        }
      }
      if (ranked) {
        // The gate returned a short list (possibly empty): inject only that, with
        // provenance, so the model knows why each skill was offered.
        for (const skill of activeSkills) {
          const note = ranked.get(skill.id);
          if (note) indexList.push(`- \`${skill.name}\` — ${skill.desc} (${note})`);
        }
      } else {
        for (const skill of activeSkills) {
          if (cfg.directInjections && cfg.directInjections[skill.id]) continue;
          indexList.push(`- \`${skill.name}\` — ${skill.desc}`);
        }
      }

      let extraPrompt = "";
      if (indexList.length > 0) {
        extraPrompt += `\n\n# Available Skills (Skill Hub)\nCall \`Skill\` with exact id to load when matching the scenario:\n${indexList.join("\n")}\n`;
      }
      if (directInjections.length > 0) {
        extraPrompt += `\n\n# Active Mandatory Skills\n${directInjections.join("\n")}\n`;
      }

      if (!extraPrompt) return undefined;

      let currentPrompt = "";
      if (typeof payload?.systemPrompt === "string") {
        currentPrompt = payload.systemPrompt;
      } else if (payload?.systemPrompt?.content) {
        currentPrompt = typeof payload.systemPrompt.content === "string"
          ? payload.systemPrompt.content
          : JSON.stringify(payload.systemPrompt.content);
      }

      const hasIndex = currentPrompt.includes("# Available Skills (Skill Hub)");
      const hasDirect = currentPrompt.includes("# Active Mandatory Skills");
      if ((indexList.length === 0 || hasIndex) && (directInjections.length === 0 || hasDirect)) {
        return undefined;
      }

      return {
        systemPrompt: currentPrompt ? `${currentPrompt}\n${extraPrompt}` : extraPrompt
      };
    } catch (err) {
      // Never fail the turn — but never fail silently either: this handler is the
      // only path that injects the skill index, so an error swallowed here is the
      // plugin looking healthy while injecting nothing.
      compose.log(`inject-fail ${err && err.message ? err.message : err}`);
      return undefined;
    }
  });

  pi.on("agent_start", (_event, ctx) => {
    if (turn.toolCalls === 0) resetTurn(ctx);
    else if (ctx && ctx.cwd) turn.cwd = ctx.cwd;
  });

  pi.on("tool_call", (event) => {
    const input = event && (event.input !== undefined ? event.input : event.args);
    if (isBlockedSkillsWrite(event && event.toolName, input)) {
      return {
        block: true,
        reason:
          "Do not Write/Edit/Bash into ~/.agents/skills. Create or patch skills only with skill_manage. Thin drafts are rejected by that tool.",
      };
    }
    noteTool(event);
    return undefined;
  });

  pi.on("tool_execution_end", (event) => {
    noteTool(event);
  });

  pi.on("agent_end", (event, ctx) => {
    try {
      if (ctx && ctx.cwd) turn.cwd = ctx.cwd;
      const root = currentLearningRoot(turn.cwd);
      const lcfg = learningStore.loadEffectiveConfig(root);
      if (!lcfg.enabled || !lcfg.reviewEnabled) {
        logEnqueue(root, `skip disabled tools=${turn.toolCalls}`);
        return;
      }
      if (turn.usedSkillManage) {
        logEnqueue(root, `skip skill_manage-already tools=${turn.toolCalls}`);
        return;
      }
      const minCalls = Number(lcfg.reviewAfterToolCalls || 10);
      if (turn.toolCalls < minCalls) {
        logEnqueue(root, `skip too-few tools=${turn.toolCalls} min=${minCalls}`);
        return;
      }
      const now = Date.now();
      if (now - lastReviewAt < Number(lcfg.minReviewIntervalSec || 120) * 1000) {
        logEnqueue(root, `skip cooldown tools=${turn.toolCalls}`);
        return;
      }

      const qdir = learningStore.queueDir(root);
      learningStore.ensureDir(qdir);
      const existing = fs
        .readdirSync(qdir)
        .filter((f) => f.endsWith(".json") && !f.includes(".done") && !f.includes(".err") && !f.includes(".lock") && !f.includes(".skip"));
      const maxQueue = Number(lcfg.maxQueue || 2);
      if (existing.length >= maxQueue) {
        existing.sort();
        for (const extra of existing.slice(0, existing.length - maxQueue + 1)) {
          try {
            fs.unlinkSync(path.join(qdir, extra));
          } catch {
            /* ignore */
          }
        }
      }

      const sourceMessages =
        event && Array.isArray(event.messages) && event.messages.length ? event.messages : turn.trace;
      const packed = learningStore.packMessages(sourceMessages);
      if ((!packed.messages || packed.messages.length < 2) && turn.trace.length) {
        const traced = learningStore.packMessages(turn.trace);
        if (traced.messages.length > packed.messages.length) {
          packed.messages = traced.messages;
          packed.chars = traced.chars;
          packed.truncated = traced.truncated;
        }
      }
      const picked = learningStore.selectReviewBodies(root, JSON.stringify(packed.messages));
      const id = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      const job = {
        v: 1,
        id,
        pluginVersion: PLUGIN_VERSION,
        workspace: turn.cwd || null,
        toolCallCount: turn.toolCalls,
        createdAt: new Date().toISOString(),
        maxSkills: lcfg.maxSkills,
        learnedCatalog: picked.catalog.map((s) => ({ name: s.name, description: s.description })),
        skillBodies: picked.skillBodies,
        ...packed,
      };
      learningStore.atomicWrite(path.join(qdir, `${id}.json`), `${JSON.stringify(job)}\n`);
      learningStore.atomicWrite(
        path.join(learningStore.metaDir(root), "last-enqueue.json"),
        `${JSON.stringify({ id, pluginVersion: PLUGIN_VERSION, toolCallCount: turn.toolCalls, at: job.createdAt, bodies: picked.skillBodies.map((s) => s.name) }, null, 2)}\n`,
      );
      lastReviewAt = now;
      logEnqueue(root, `enqueued ${id} tools=${turn.toolCalls} msgs=${packed.messages.length} bodies=${picked.skillBodies.length}`);
    } catch (err) {
      try {
        const root = currentLearningRoot(turn.cwd);
        logEnqueue(root, `enqueue-fail ${err && err.message ? err.message : err}`);
      } catch {
        /* ignore */
      }
    }
  });
}

module.exports = skillHubExtension;
module.exports.default = skillHubExtension;
/** Also exposed for main.js's settingsChanged listener. */
module.exports.refreshRankerMode = refreshRankerMode;
