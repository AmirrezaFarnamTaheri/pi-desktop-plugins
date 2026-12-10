"use strict";

/**
 * Advisory permission policy on top of the command classifier.
 *
 * `assess_command` is advisory: it is an agentTool the model has to volunteer to
 * call, so it can inform a decision but cannot stop one. The host must enforce
 * any actual authorization separately. This module returns the proposed policy.
 *
 * Three modes, mirroring the harness we took the idea from:
 *
 *   observe — never blocks. The default, because a guard that misfires is worse
 *             than no guard and this one runs in front of every tool call. It
 *             still refuses to call a credential read "allow": the decision is
 *             "ask", because nothing about `cat ~/.ssh/id_rsa` is allowed.
 *   deny    — block a denied leaf (interpreter, remote fetch, deletion, …) and
 *             block reads of a credential store.
 *   strict  — deny, plus block anything the classifier could only answer "ask".
 *
 * The credential tier exists because a deny list of verbs cannot see intent: `cat`
 * is read-only right up until the file is `~/.ssh/id_rsa`. Paths are the one thing
 * that tells you what a read is actually for. It runs before the mode branch, so
 * the mode can only change whether the read is blocked — never whether it is
 * reported as acceptable.
 */

const commandGuard = require("./command-guard.cjs");

const MODES = ["observe", "deny", "strict"];
const DEFAULT_MODE = "observe";

/** Stores whose contents are credentials, whatever the verb that reads them. */
const CREDENTIAL_PATHS = [
  /(?:^|[\\/\s'"])\.env(?:\.[\w.-]+)?(?=$|[\\/\s'"])/i,
  /(?:^|[\\/\s'"])(?:\.netrc|\.pypirc|\.aws|\.docker|\.gnupg|\.kube|(?:secrets?|credentials)(?:\.[\w.-]+)?)(?=$|[\\/\s'"])/i,
  /(?:^|[\\/\s'"])[\w.-]+\.(?:pem|p12|pfx|key|kdbx)(?=$|[\\/\s'"])/i,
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
  // The write side (guard.js credentialRoots) refuses ~/.config/gh and
  // ~/.config/gcloud as whole directories. These are the files in them that hold
  // tokens, so a read has to be refused too or the two halves disagree about
  // whether the store is ordinary.
  /(?:^|[\\/\s'"])(?:\.config|config)[\\/]gh[\\/]hosts\.ya?ml\b/i,
  /(?:^|[\\/\s'"])application_default_credentials\.json\b/i,
];

// No read-verb table lives here on purpose: the credential tier fires on the path
// mentioned in the line, not on the verb in front of it, because `cat` and `less`
// are not the risk — the file is. A read-verb allow list was exported but never
// called, which read as if the policy depended on one.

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

/**
 * Bounded, ordered record of the stages a decision passed through.
 *
 * A decision that only reports its own verdict cannot be audited: when a guard
 * allows something surprising, the useful question is which stage allowed it and
 * which stages never ran. The cap is deliberate — a trace that can grow without
 * bound is a log, and this rides along on every assessment — so truncation is
 * recorded rather than silently dropping stages.
 */
const MAX_TRACE_STAGES = 12;

function traceSink(limit) {
  const stages = [];
  let truncated = false;
  return {
    record(stage, outcome, detail) {
      if (stages.length >= limit) {
        truncated = true;
        return;
      }
      stages.push({ stage, outcome: String(outcome), detail: detail == null ? "" : String(detail) });
    },
    stages: () => stages,
    truncated: () => truncated,
  };
}

/**
 * The stricter of two verdicts. A staged decision can only ever escalate: finding
 * a credential store cannot turn a denied line into an allowed one, and the
 * observe mode cannot demote "ask" back to "allow".
 */
const DECISION_RANK = { allow: 0, ask: 1, deny: 2 };
function worstDecision(a, b) {
  const left = Object.hasOwn(DECISION_RANK, a) ? a : "ask";
  const right = Object.hasOwn(DECISION_RANK, b) ? b : "ask";
  return DECISION_RANK[right] > DECISION_RANK[left] ? right : left;
}

/**
 * The decision for one command line.
 * Returns `{ block, reason, mode, decision, credential, trace, traceTruncated }`;
 * `block` is what the tool_call hook should return, and `reason` is written for
 * the model, not for a log. The function is pure — no cache, no counters — so the
 * same input replays the same trace, which is what makes it safe to explain.
 */
function decide(command, options) {
  const opts = options && typeof options === "object" ? options : {};
  const mode = normalizeMode(opts.mode);
  const trace = traceSink(MAX_TRACE_STAGES);

  const assessment = commandGuard.assess(command);
  trace.record("classify", assessment.decision, assessment.reasons.join("; "));

  const store = credentialRead(command);
  // A classifier cannot prove that a command mentioning a protected path only
  // accesses harmless metadata. Treat explicit protected paths conservatively.
  const reads = store !== null && opts.allowCredentialRead !== true;
  trace.record("credential", store ? "found" : "none", store || "");

  const base = { mode, decision: assessment.decision, credential: store, leaves: assessment.leaves };
  const finish = (block, reason, decision = assessment.decision) => {
    // The trace names the verdict it actually reached: a credential read in
    // observe mode is not a block, but it is also not an "allow".
    trace.record("decision", block ? "block" : decision, reason);
    return { ...base, decision, block, reason, trace: trace.stages(), traceTruncated: trace.truncated() };
  };

  // The credential tier runs before the mode branch. Observe can only decide not
  // to *block* the read; it must not report the read as allowed, because nothing
  // about `cat ~/.ssh/id_rsa` is an allowed read.
  if (reads) {
    const named = `reads a credential store (${store})`;
    if (mode === "observe") {
      trace.record("mode", "observe", "never blocks; a credential read still asks");
      return finish(
        false,
        `${named}. Not blocked in observe mode, but this is ask, not allow: ask the user for the value, or rephrase so no credential file is touched.`,
        worstDecision(assessment.decision, "ask")
      );
    }
    trace.record("mode", mode, "credential read without allowCredentialRead");
    return finish(
      true,
      `${named}. Ask the user for the value you need instead of reading it, or rephrase so no credential file is touched.`,
      worstDecision(assessment.decision, "deny")
    );
  }

  if (mode === "observe") {
    trace.record("mode", "observe", "never blocks");
    return finish(false, assessment.reasons.join("; "));
  }

  if (assessment.decision === "deny") {
    trace.record("mode", mode, "denied leaf");
    return finish(true, `denied command: ${assessment.reasons.join("; ")}. Break the line into the specific read or edit you need, or ask the user to run it.`);
  }

  if (mode === "strict" && assessment.decision === "ask") {
    trace.record("mode", mode, "unclassified command");
    return finish(true, `unclassified command (${assessment.reasons.join("; ")}). State exactly what you need to run and why, or use a read-only form.`, "deny");
  }

  trace.record("mode", mode, "no blocking stage matched");
  return finish(false, assessment.reasons.join("; "));
}

module.exports = { MODES, DEFAULT_MODE, CREDENTIAL_PATHS, normalizeMode, credentialRead, worstDecision, decide };
