"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { THINKING, DEFAULT_EXCLUDE_THINKING, TASK_TYPES, AGENTS, writes, MARKER, MAX_FALLBACKS, matchesAny, normalizeRequirements, routeTask, routingContext, allowedThinking } = require("./model-routing");

function createPersonaManager({ getPi, sourceDir, accountOf }) {
  let personaStatus = "not installed yet";
  // ---------- personas (~/.agents/subagents, through node:fs) ----------
  const personaSource = () => sourceDir;
  const personaTarget = async () => getPi()?.app?.runtime === "workbench"
    ? path.join(await getPi().plugin.getDataPath(), "subagents")
    : path.join(os.homedir(), ".agents", "subagents");

  const THINKING_LINE = /^thinkingLevel:[ \t]*(\S+)[ \t]*$/m;

  /**
   * The persona text to install. The Task tool takes no thinking level, so the sub-agent runs at the
   * thinkingLevel of its definition: step it down past the levels in excludeThinking.
   */
  function personaBody(name, exclude = DEFAULT_EXCLUDE_THINKING, fallbacks = []) {
    const text = fs.readFileSync(path.join(personaSource(), name), "utf8");
    const body = text.replace(THINKING_LINE, (line, level) => (THINKING.includes(level) ? `thinkingLevel: ${allowedThinking(level, exclude)}` : line));
    // the host moves a sub-agent that hit a limit to these models, in the same session, without a new launch
    return fallbacks.length ? body.replace(/^(thinkingLevel:.*)$/m, `$1\nfallbackModels: [${fallbacks.join(", ")}]`) : body;
  }

  const FALLBACK_LINE = /^fallbackModels:.*\n?/m;
  /** A persona without the lines this plugin writes (thinking level, fallbacks), to tell an untouched installed copy from an edited one. */
  const withoutThinking = (text) => String(text).replace(FALLBACK_LINE, "").replace(THINKING_LINE, "");

  /**
   * The host's fallback models of each worker definition: one model per provider account, best first for the
   * worker's main task type, and never on the account of that type's first choice, which is the one that would
   * have hit the limit. Limits hold per account, so a second model on the same account would only wait again.
   */
  function personaFallbacks(entries, cfg) {
    const out = {};
    if (!entries.length) return out;
    for (const agent of AGENTS) {
      const type = Object.keys(TASK_TYPES).find((k) => TASK_TYPES[k].agent === agent && !TASK_TYPES[k].internal);
      if (!type) continue;
      let route;
      try {
        route = routeTask({ id: `persona-${agent}`, type, req: normalizeRequirements({}, type).req }, routingContext(entries, cfg));
      } catch {
        continue;
      }
      if (!route.model || route.model === "inherit") continue;
      const ranked = [route.model, ...route.fallbacks, ...route.candidates.map((c) => c.split(" ")[0])];
      const seen = new Set([accountOf(route.model)]);
      const picks = [];
      for (const id of ranked) {
        if (picks.length >= MAX_FALLBACKS || seen.has(accountOf(id)) || matchesAny(id, cfg.exclude)) continue;
        seen.add(accountOf(id));
        picks.push(id);
      }
      out[agent] = picks;
    }
    return out;
  }

  async function installPersonas(exclude = DEFAULT_EXCLUDE_THINKING, fallbacks = {}) {
    const dst = await personaTarget();
    const wanted = new Set(AGENTS.map((a) => `${a}.md`));
    fs.mkdirSync(dst, { recursive: true });
    const changed = [];
    // releases 0.15 to 0.19 installed the workers as worker-*.md; drop those copies once
    // (older superagent-worker-*.md and superagent-code|docs|… copies match the superagent-* sweep below)
    for (const role of ["code", "research", "analysis", "review", "docs"]) {
      const legacy = `worker-${role}.md`;
      const file = path.join(dst, legacy);
      try {
        if (fs.readFileSync(file, "utf8").includes(MARKER)) {
          fs.rmSync(file, { force: true });
          changed.push(`-${legacy}`);
        }
      } catch {
        // none
      }
    }
    for (const name of wanted) {
      const body = Buffer.from(personaBody(name, exclude, fallbacks[name.replace(/\.md$/, "")] || []), "utf8");
      const target = path.join(dst, name);
      let current = null;
      try {
        current = fs.readFileSync(target);
      } catch {
        // missing
      }
      if (!current || !current.equals(body)) {
        fs.writeFileSync(target, body);
        changed.push(name);
      }
    }
    for (const name of fs.readdirSync(dst)) {
      if (!/^superagent-.*\.md$/.test(name) || wanted.has(name)) continue;
      const file = path.join(dst, name);
      if (fs.readFileSync(file, "utf8").includes(MARKER)) {
        fs.rmSync(file, { force: true });
        changed.push(`-${name}`);
      }
    }
    return changed;
  }

  /** Install the personas with the thinking levels the settings allow, and record the outcome. */
  async function syncPersonas(exclude, fallbacks) {
    try {
      const changed = await installPersonas(exclude, fallbacks);
      if (changed.length) personaStatus = `installed or updated: ${changed.join(", ")}`;
      else if (!/^installed/.test(personaStatus)) personaStatus = "installed and up to date";
    } catch (e) {
      personaStatus = `could not install worker personas: ${e && e.message}`;
    }
  }

  /** Remove the personas this plugin installed, unless the user edited them (a thinking level we wrote does not count). */
  async function removePersonas() {
    const dst = await personaTarget();
    for (const a of AGENTS) {
      const name = `${a}.md`;
      try {
        const installed = fs.readFileSync(path.join(dst, name), "utf8");
        if (withoutThinking(installed) === withoutThinking(fs.readFileSync(path.join(personaSource(), name), "utf8"))) {
          fs.rmSync(path.join(dst, name), { force: true });
        }
      } catch {
        // already gone, or never installed
      }
    }
  }


  return { installPersonas, removePersonas, syncPersonas, personaFallbacks, getStatus: () => personaStatus };
}

module.exports = { createPersonaManager };
