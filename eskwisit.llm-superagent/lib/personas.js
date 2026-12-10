"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { THINKING, DEFAULT_EXCLUDE_THINKING, AGENTS, MARKER, allowedThinking } = require("./model-routing");

function createPersonaManager({ sourceDir }) {
  let personaStatus = "not installed yet";
  const installedBodies = new Map();
  // ---------- personas (~/.agents/subagents, through node:fs) ----------
  const personaSource = () => sourceDir;
  // The host reads worker definitions from the shared sub-agent folder; its plugin app object has no
  // runtime mode to branch on (getVersion, getLocale, getCapabilities, getAppearance, setTheme).
  const personaTarget = () => path.join(os.homedir(), ".agents", "subagents");

  const THINKING_LINE = /^thinkingLevel:[ \t]*(\S+)[ \t]*$/m;

  /**
   * The persona text to install. The Task tool takes no thinking level, so the sub-agent runs at the
   * thinkingLevel of its definition: step it down past the levels in excludeThinking.
   */
  function personaBody(name, exclude = DEFAULT_EXCLUDE_THINKING) {
    const text = fs.readFileSync(path.join(personaSource(), name), "utf8");
    return text.replace(THINKING_LINE, (line, level) => (THINKING.includes(level) ? `thinkingLevel: ${allowedThinking(level, exclude)}` : line));
  }

  async function installPersonas(exclude = DEFAULT_EXCLUDE_THINKING) {
    const dst = personaTarget();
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
      const body = Buffer.from(personaBody(name, exclude), "utf8");
      const target = path.join(dst, name);
      let current = null;
      try {
        current = fs.readFileSync(target);
      } catch {
        // missing
      }
      const previous = installedBodies.get(target);
      if (previous && current && !current.equals(previous)) continue;
      if (!current || !current.equals(body)) {
        fs.writeFileSync(target, body);
        changed.push(name);
      }
      installedBodies.set(target, body);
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
  async function syncPersonas(exclude) {
    try {
      const changed = await installPersonas(exclude);
      if (changed.length) personaStatus = `installed or updated: ${changed.join(", ")}`;
      else if (!/^installed/.test(personaStatus)) personaStatus = "installed and up to date";
    } catch (e) {
      personaStatus = `could not install worker personas: ${e && e.message}`;
    }
  }

  /** Remove the personas this plugin installed, unless the user edited them (a thinking level we wrote does not count). */
  async function removePersonas() {
    const dst = personaTarget();
    for (const a of AGENTS) {
      const name = `${a}.md`;
      try {
        const target = path.join(dst, name);
        const installed = fs.readFileSync(target);
        const previous = installedBodies.get(target);
        if (previous && installed.equals(previous)) fs.rmSync(target, { force: true });
        installedBodies.delete(target);
      } catch {
        // already gone, or never installed
      }
    }
  }


  return { installPersonas, removePersonas, syncPersonas, getStatus: () => personaStatus };
}

module.exports = { createPersonaManager };
