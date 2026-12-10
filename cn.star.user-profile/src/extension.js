"use strict";

/**
 * Sidecar agent extension (spec 16). CJS so jiti does not need import.meta.
 * Tools: execute(toolCallId, params, signal, onUpdate)
 * before_agent_start may return { systemPrompt } (replaces the whole prompt).
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

delete require.cache[require.resolve("./memory-store.js")];
const store = require("./memory-store.js");
const PLUGIN_VERSION = "0.2.0";

function grokEnhanceOwnsPrompt() {
  try {
    return fs.existsSync(
      path.join(os.homedir(), ".pi-desktop", "plugins", "installed", "cn.star.grok-enhance", "manifest.json"),
    );
  } catch {
    return false;
  }
}

let Type;
try {
  ({ Type } = require("typebox"));
} catch {
  Type = null;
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
      action: stringParam("inspect | add | replace | remove"),
      target: stringParam("user (identity/preferences) or memory (environment/conventions)"),
      content: stringParam("Entry text for add/replace. Declarative fact, not an imperative.", true),
      old_text: stringParam("Unique substring of one existing entry (legacy replace/remove)", true),
      entry_id: stringParam("Exact ID returned by inspect (requires expected_revision)", true),
      expected_revision: stringParam("Revision returned by inspect; rejects stale writes", true),
    });
  }
  return {
    type: "object",
    properties: {
      action: { type: "string", description: "inspect | add | replace | remove" },
      target: {
        type: "string",
        description: "user (identity/preferences) or memory (environment/conventions)",
      },
      content: {
        type: "string",
        description: "Entry text for add/replace. Declarative fact, not an imperative.",
      },
      old_text: {
        type: "string",
        description: "Unique substring of one existing entry (legacy replace/remove)",
      },
      entry_id: { type: "string", description: "Exact ID returned by inspect (requires expected_revision)" },
      expected_revision: { type: "string", description: "Revision returned by inspect; rejects stale writes" },
    },
    required: ["action", "target"],
  };
}

function textResult(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify({ pluginVersion: PLUGIN_VERSION, ...payload }, null, 2) }],
    details: {},
  };
}

function currentRoot() {
  return store.defaultRoot();
}

function currentConfig(root) {
  store.ensureDir(root);
  return store.loadConfig(root);
}

/**
 * Tool events differ per host build, so treat anything that looks like a failure
 * as one: an explicit flag, a thrown error, or an `isError` result. These checks
 * stay conservative on purpose — a false negative only means no recall nudge,
 * while a false positive would nag after successful calls.
 */
function toolFailed(event) {
  if (!event || typeof event !== "object") return false;
  if (event.isError === true || event.error) return true;
  if (event.result && event.result.isError === true) return true;
  if (typeof event.status === "string" && /^(error|failed)$/i.test(event.status)) return true;
  return false;
}

function toolError(event) {
  if (!event || typeof event !== "object") return "";
  return event.error || (event.result && event.result.error) || "";
}

function userProfileExtension(pi) {
  const seenToolIds = new Set();

  try {
    const root = currentRoot();
    store.stampBoot(root, PLUGIN_VERSION);
  } catch {
    /* ignore */
  }

  // Tool registration lives on the agent facade (host: `agent.registerTool`,
  // gated by `agent.tool.register`). A build without it must not throw — the
  // prompt injection is still the main job.
  const registerTool = typeof pi.agent?.registerTool === "function" ? pi.agent.registerTool.bind(pi.agent) : null;
  if (registerTool) {
    Promise.resolve(
      registerTool({
        name: "memory",
        label: "Memory",
        description:
          "Save or update durable facts in the local user profile. action=inspect|add|replace|remove. target=user (name, communication style, stable habits) or memory (environment, project conventions, tool quirks). Inspect returns redacted facts, IDs, provenance and a revision. Prefer entry_id plus expected_revision for replace/remove; legacy old_text must uniquely identify one entry. Do not store secrets, one-off tasks, or procedures (those belong in skills). Do not use MCP memory/create_entities for those facts. Over-limit writes are rejected; consolidate with replace/remove, then retry add.",
        parameters: buildParameters(),
        async execute(_id, params) {
          try {
            const root = currentRoot();
            const cfg = currentConfig(root);
            const result = store.applyAction(root, cfg, params || {});
            return textResult(result);
          } catch (err) {
            return textResult({ success: false, error: String(err && err.message ? err.message : err) });
          }
        },
      }),
    ).catch(() => {
      /* the host refused the registration; nothing else depends on it */
    });
  }

  // One call reaches this extension twice: `tool_call` when it starts and
  // `tool_execution_end` when it finishes, and only some host builds carry a
  // `toolCallId` on both. Keying the second event on `name:Date.now()` counted
  // every call twice and nudged the model to write memory far too often, so a
  // call is counted at its start and the matching end event is recognised as
  // the same call: by id when the host has one, otherwise by the number of
  // calls of that tool that are still open. An end event with no matching start
  // is still counted, so a build that only emits tool_execution_end works.
  const openCalls = new Map();

  function countTool(name) {
    try {
      store.bumpToolCount(currentRoot(), currentConfig(currentRoot()), name);
    } catch {
      /* ignore */
    }
  }

  function toolIdentity(event) {
    return {
      id: String((event && (event.toolCallId || event.id)) || ""),
      name: String((event && (event.toolName || event.name)) || ""),
    };
  }

  function noteToolStart(event) {
    const { id, name } = toolIdentity(event);
    if (id) {
      if (seenToolIds.has(id)) return;
      seenToolIds.add(id);
    }
    openCalls.set(name, (openCalls.get(name) || 0) + 1);
    countTool(name);
  }

  function noteToolEnd(event) {
    const { id, name } = toolIdentity(event);
    const open = openCalls.get(name) || 0;
    if (open > 0) openCalls.set(name, open - 1);
    if (id && seenToolIds.has(id)) return;
    if (open > 0) return;
    if (id) seenToolIds.add(id);
    countTool(name);
  }

  pi.on("tool_call", (event) => {
    noteToolStart(event);
    return undefined;
  });

  pi.on("tool_execution_end", (event) => {
    noteToolEnd(event);
    try {
      const outcomeRoot = currentRoot();
      // Disabled means disabled: no recall state, no repair file, matching
      // applyAction, buildInjection and bumpToolCount.
      if (currentConfig(outcomeRoot).enabled) store.noteToolOutcome(outcomeRoot, {
        name: String((event && (event.toolName || event.name)) || ""),
        failed: toolFailed(event),
        error: toolError(event),
      });
    } catch {
      /* recall is advisory; never break a tool result */
    }
  });

  pi.on("before_agent_start", async (event) => {
    try {
      seenToolIds.clear();
      openCalls.clear();
      if (grokEnhanceOwnsPrompt()) return undefined;
      const root = currentRoot();
      const cfg = currentConfig(root);
      store.stampBoot(root, PLUGIN_VERSION);
      const base = typeof event.systemPrompt === "string" ? event.systemPrompt : "";
      if (store.alreadyInjected(base) && String(base).includes("## Skill learning")) {
        return { systemPrompt: base };
      }
      const block = store.buildFullInjection(root, cfg);
      if (!block) return undefined;
      return { systemPrompt: `${base.replace(/\s+$/, "")}\n\n${block}\n` };
    } catch {
      return undefined;
    }
  });
}

module.exports = userProfileExtension;
module.exports.default = userProfileExtension;
