"use strict";

/**
 * Permission policy on top of the command classifier.
 *
 * `assess_command` is advisory: it is an agentTool the model has to volunteer to
 * call, so it can inform a decision but cannot stop one. The host does expose a
 * decision channel — `pi.on("tool_call")` may return `{ block: true, reason }` —
 * and pi.thinkrail already uses it (for session state, not command content). This
 * module is the piece that turns the classifier into a decision.
 *
 * Three modes, mirroring the harness we took the idea from:
 *
 *   observe — never block. The default, because a guard that misfires is worse
 *             than no guard and this one runs in front of every tool call.
 *   deny    — block a denied leaf (interpreter, remote fetch, deletion, …) and
 *             block reads of a credential store.
 *   strict  — deny, plus block anything the classifier could only answer "ask".
 *
 * The credential tier exists because a deny list of verbs cannot see intent: `cat`
 * is read-only right up until the file is `~/.ssh/id_rsa`. Paths are the one thing
 * that tells you what a read is actually for.
 */

const commandGuard = require("./command-guard.cjs");

const MODES = ["observe", "deny", "strict"];
const DEFAULT_MODE = "observe";

/** Stores whose contents are credentials, whatever the verb that reads them. */
const CREDENTIAL_PATHS = [
  /(?:^|[\\/\s'"])(?:~|\$HOME|\$env:USERPROFILE)?[\\/]?\.ssh(?:[\\/]|\s|$)/i,
  /\.aws[\\/]credentials/i,
  /(?:^|[\\/\s'"])(?:~|\$HOME)?[\\/]?\.gnupg[\\/]/i,
  /\.kube[\\/]config/i,
  /\.docker[\\/]config\.json/i,
  /(?:^|[\\/\s'"])\.npmrc\b/i,
  /(?:^|[\\/\s'"])\.pgpass\b/i,
  /(?:^|[\\/\s'"])\.git-credentials\b/i,
  /state\.vscdb\b/i,
  /google_accounts\.json\b/i,
  /oauth_creds\.json\b/i,
];

/** Verbs that read a path, and therefore make the path argument meaningful. */
const READ_VERBS = /^(?:cat|type|gc|get-content|head|tail|less|more|strings|grep|rg|findstr|select-string|cp|copy|scp|rsync)$/i;

function normalizeMode(value) {
  const mode = String(value == null ? "" : value).trim().toLowerCase();
  return MODES.includes(mode) ? mode : DEFAULT_MODE;
}

/** The first credential store a command line appears to read, or null. */
function credentialRead(command) {
  const text = String(command || "");
  for (const pattern of CREDENTIAL_PATHS) {
    if (pattern.test(text)) return text.match(pattern)[0].trim();
  }
  return null;
}

/** Does any leaf of this line use a read verb? Broad on purpose: a false positive here only asks. */
function usesReadVerb(command) {
  for (const leaf of commandGuard.decompose(command)) {
    const name = commandGuard.commandName(leaf);
    if (!name) continue;
    if (READ_VERBS.test(name)) return true;
    if (leaf.includes("/") || leaf.includes("\\")) return true; // an explicit path argument
  }
  return false;
}

/**
 * The decision for one command line.
 * Returns `{ block, reason, mode, decision, credential }`; `block` is what the tool_call
 * hook should return, and `reason` is written for the model, not for a log.
 */
function decide(command, options) {
  const opts = options && typeof options === "object" ? options : {};
  const mode = normalizeMode(opts.mode);
  const assessment = commandGuard.assess(command);
  const store = credentialRead(command);
  const reads = store !== null && (usesReadVerb(command) || assessment.decision !== "allow");

  const base = { mode, decision: assessment.decision, credential: store, leaves: assessment.leaves };

  if (mode === "observe") {
    return { ...base, block: false, reason: assessment.reasons.join("; ") };
  }

  if (reads && opts.allowCredentialRead !== true) {
    return {
      ...base,
      block: true,
      reason: `reads a credential store (${store}). Ask the user for the value you need instead of reading it, or rephrase so no credential file is touched.`,
    };
  }

  if (assessment.decision === "deny") {
    return {
      ...base,
      block: true,
      reason: `denied command: ${assessment.reasons.join("; ")}. Break the line into the specific read or edit you need, or ask the user to run it.`,
    };
  }

  if (mode === "strict" && assessment.decision === "ask") {
    return {
      ...base,
      block: true,
      reason: `unclassified command (${assessment.reasons.join("; ")}). State exactly what you need to run and why, or use a read-only form.`,
    };
  }

  return { ...base, block: false, reason: assessment.reasons.join("; ") };
}

module.exports = { MODES, DEFAULT_MODE, CREDENTIAL_PATHS, normalizeMode, credentialRead, usesReadVerb, decide };
