"use strict";

/**
 * Workspace File Guard — PI-Desktop plugin entry.
 *
 * Skills in this pack are injected into the agent prompt while the plugin
 * is enabled. Tools let the agent resolve the project root and reject writes
 * that would leak test/temp/junk files onto the system volume, Desktop, Downloads, or temp dirs.
 */

const {
  classify,
  defaultShell,
  envAssignments,
  formatEnv,
  resolveToolRoot,
  scratchRoot,
  tmpLayout,
} = require("./guard");

const TOOLS = ["project_root", "check_path", "temp_env", "tmp_layout", "assess_command",
];
const SHELLS = ["powershell", "cmd", "bash", "json"];

async function workspacePath() {
  try {
    const workspace = await pi.workspace.get();
    if (workspace && workspace.path) return workspace.path;
  } catch {
    // caller must fail closed; do not guess process.cwd()
  }
  return null;
}

async function resolveRoot(explicit) {
  if (explicit) return resolveToolRoot({ explicit });
  const workspace = await workspacePath();
  return resolveToolRoot({ workspace });
}

function toolOk(payload) {
  return { ok: true, ...payload };
}

async function toolProjectRoot(args) {
  const resolved = await resolveRoot(args?.root);
  if (!resolved.ok) return resolved;
  const projectRoot = resolved.projectRoot;
  const scratch = scratchRoot();
  return toolOk({
    projectRoot,
    scratch,
    tmp: tmpLayout(projectRoot),
  });
}

async function toolCheckPath(args) {
  // A number or an object would be coerced into a plausible-looking filename and
  // classified as if the caller had meant it. Reject the shape instead.
  if (typeof args?.path !== "string") return { ok: false, error: "path must be a string" };
  const target = args.path.trim();
  if (!target) return { ok: false, error: "path is required" };
  const resolved = await resolveRoot(args?.root);
  if (!resolved.ok) return resolved;
  const projectRoot = resolved.projectRoot;
  const result = classify(target, projectRoot, {
    explicit: args?.explicit === true,
    scratch: scratchRoot(),
  });
  return {
    ok: true,
    allowed: result.allowed,
    path: result.path,
    projectRoot: result.projectRoot,
    scratch: result.scratch,
    reasons: result.reasons,
  };
}

async function toolTempEnv(args) {
  const resolved = await resolveRoot(args?.root);
  if (!resolved.ok) return resolved;
  const projectRoot = resolved.projectRoot;
  const scratch = scratchRoot();
  const mapping = envAssignments({ projectRoot, scratch });
  // An unknown dialect used to fall back to the platform default, which hides a
  // caller bug behind output that looks plausible. Say so instead.
  if (args?.shell != null && !SHELLS.includes(args.shell)) {
    return { ok: false, error: `shell must be one of ${SHELLS.join(", ")}` };
  }
  const shell = SHELLS.includes(args?.shell) ? args.shell : defaultShell();
  return toolOk({
    projectRoot,
    scratch,
    shell,
    env: mapping,
    script: formatEnv(mapping, shell),
  });
}

async function toolTmpLayout(args) {
  const resolved = await resolveRoot(args?.root);
  if (!resolved.ok) return resolved;
  const projectRoot = resolved.projectRoot;
  const scratch = scratchRoot();
  return toolOk({
    projectRoot,
    scratch,
    layout: tmpLayout(projectRoot),
    hint:
      "Create these folders only when needed. Put throwaway files in Temp or scratch; keep durable source in the project tree.",
  });
}

const commandGuard = require("./lib/command-guard.cjs");
const permissionPolicy = require("./lib/permission-policy.cjs");

/**
 * Advisory answer to "what would this command line do?".
 * The plugin cannot intercept tool calls, so this is pre-flight advice, not
 * enforcement: it decomposes the line and labels the decision with reasons.
 *
 * The trace is the part the classifier alone cannot give — which stage produced
 * the verdict, in order, and which stages were never reached — and it is bounded,
 * so a long line cannot make the answer grow without limit.
 */
async function toolAssessCommand(args) {
  // A number or an array would be coerced into "" or "rm,-rf,/", classified as if
  // the caller had meant it, and answered "empty command line" — so a destructive
  // command submitted as an array was never denied. Reject the shape instead.
  if (typeof args?.command !== "string") return { ok: false, error: "command must be a string" };
  const command = args.command;
  const result = commandGuard.assess(command);
  let settings = null;
  try {
    settings = await pi.plugin.getSettings();
  } catch {
    // No settings surface: still explain the decision, in the default mode.
    settings = null;
  }
  let policy;
  try {
    policy = permissionPolicy.decide(command, { mode: settings && settings.commandPolicy });
  } catch (error) {
    // An unknown commandPolicy is an explicit error, not a silent fall-through to
    // observe: a typo in the settings must not disable the only blocking tier.
    return { ok: false, error: `unknown commandPolicy: ${error.message}` };
  }
  // The classifier alone would label `cat C:/Users/x/.ssh/id_rsa` "allow", because
  // `cat` is a supported read-only form. The policy knows the path argument is a
  // credential store, so the reported decision is the stricter of the two and the
  // credential reason is surfaced with it — whichever stage produced the stricter
  // verdict, the store is named in the reasons.
  const decision = permissionPolicy.worstDecision(result.decision, policy.decision);
  const reasons = [...result.reasons];
  if (policy.credential && /credential store/.test(policy.reason) && !reasons.includes(policy.reason)) {
    reasons.push(policy.reason);
  }
  return {
    ok: true,
    decision,
    reasons,
    leaves: result.leaves,
    policy: { mode: policy.mode, block: policy.block, reason: policy.reason },
    trace: policy.trace,
    traceTruncated: policy.traceTruncated,
    note: "Advisory only: this plugin cannot intercept tool calls, so policy.block reflects the configured commandPolicy mode and is advice too. deny means do not run it without asking the user.",
  };
}

async function onLoad() {
  const registered = [];
  try {
    await pi.agent.registerTool({
      name: "project_root",
      description:
        "Resolve the active PI-Desktop workspace, PI scratch directory, and recommended Temp layout. Fails if no workspace is open and root is omitted. Use before creating test/temp/scratch files.",
      risk: "low",
      schema: {
        type: "object",
        properties: {
          root: {
            type: "string",
            description:
              "Optional absolute project root override; use only for a root explicitly selected by the user. The tool cannot verify that selection.",
          },
        },
      },
      execute: (args) => toolProjectRoot(args),
    });
    registered.push("project_root");

    await pi.agent.registerTool({
      name: "check_path",
      description:
        "Classify whether a write path is allowed. Read allowed, not ok: ok=true only means classification succeeded. Relative paths are resolved against the workspace, not the plugin process cwd. allowed=false must be redirected into the workspace or PI scratch.",
      risk: "low",
      schema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path that would be written" },
          root: {
            type: "string",
            description:
              "Optional absolute project root override; use only for a root explicitly selected by the user. The tool cannot verify that selection.",
          },
          explicit: {
            type: "boolean",
            description:
              "Set true only when this turn's user message named this absolute destination. The tool cannot verify that; Desktop/Downloads/temp stay forbidden anyway, and a credential store (.ssh, .aws, .gnupg, secrets, …) can never be lifted by it.",
          },
        },
        required: ["path"],
      },
      execute: (args) => toolCheckPath(args),
    });
    registered.push("check_path");

    await pi.agent.registerTool({
      name: "temp_env",
      description:
        "Return TMP/TEMP/cache environment assignments that keep tool junk inside the project Temp and PI scratch. Fails if no workspace is open and root is omitted.",
      risk: "low",
      schema: {
        type: "object",
        properties: {
          root: {
            type: "string",
            description:
              "Optional absolute project root override; use only for a root explicitly selected by the user. The tool cannot verify that selection.",
          },
          shell: {
            type: "string",
            enum: ["powershell", "cmd", "bash", "json"],
            description: "Script dialect for the env assignments",
          },
        },
      },
      execute: (args) => toolTempEnv(args),
    });
    registered.push("temp_env");

    await pi.agent.registerTool({
      name: "tmp_layout",
      description:
        "Return the recommended $project/Temp/{tests,scripts,cache,out} layout without creating files. Fails if no workspace is open and root is omitted.",
      risk: "low",
      schema: {
        type: "object",
        properties: {
          root: {
            type: "string",
            description:
              "Optional absolute project root override; use only for a root explicitly selected by the user. The tool cannot verify that selection.",
          },
        },
      },
      execute: (args) => toolTmpLayout(args),
    });
    registered.push("tmp_layout");

    await pi.agent.registerTool({
      name: "assess_command",
      description:
        "Advisory: classify a shell command line before running it. Splits unquoted &&, ||, ; and | into leaves and returns allow/ask/deny with a reason per leaf. deny means an interpreter, a remote fetch, a deletion or a destructive option was found. Output redirection asks (unless a denied leaf already makes the line deny). Subshell syntax $( ) is not decomposed and asks. A read of a credential store (~/.ssh, ~/.aws, secrets, .env, *.pem) is never allow: it is at least ask, with the store named in the reason, in every mode. This plugin cannot intercept tool calls, so the answer is advice, not enforcement.",
      risk: "low",
      schema: {
        type: "object",
        properties: {
          command: {
            type: "string",
            description: "The exact command line you are about to run",
          },
        },
        required: ["command"],
      },
      execute: (args) => toolAssessCommand(args),
    });
    registered.push("assess_command");
  } catch (error) {
    for (const name of registered.reverse()) {
      try {
        await pi.agent.unregisterTool(name);
      } catch {
        // best-effort rollback
      }
    }
    throw error;
  }
}

async function onUnload() {
  for (const name of TOOLS) {
    try {
      await pi.agent.unregisterTool(name);
    } catch {
      // already gone
    }
  }
}

module.exports = { onLoad, onUnload, toolCheckPath, toolProjectRoot, toolTempEnv, toolTmpLayout, toolAssessCommand };
