"use strict";

/**
 * Failure-triggered recall.
 *
 * Every memory store we ship accumulates successes and facts, which means an
 * agent repeats the same failing call indefinitely: nothing recorded that the
 * command did not work. This module watches the last few tool outcomes and, when
 * the same tool has failed repeatedly inside that window, produces one short
 * nudge telling the model to check the stored notes (and the error code it is
 * about to retry) before trying again.
 *
 * Design constraints, deliberately narrow:
 *   - State is a single small JSON file in the profile root, bounded in size.
 *   - No timer, no background worker: outcomes are recorded from the ordinary
 *     tool events the extension already receives.
 *   - Fail open everywhere. A broken or unreadable state file must degrade to
 *     "no nudge", never to a thrown error inside a tool event.
 *   - One nudge per trigger: the pending flag is cleared on consume, so the same
 *     failure loop cannot spam the prompt.
 */

const fs = require("node:fs");
const path = require("node:path");

/** How many recent outcomes the window holds. */
const WINDOW = 5;
/** Same-tool failures inside the window that count as a loop. */
const THRESHOLD = 3;
const MARKER = "recall-repair: v1";
const MAX_STATE_BYTES = 16 * 1024;

/** Error codes worth quoting back: ENOENT, EACCES, and ALL_CAPS constants. */
const ERROR_CODE = /\b(E[A-Z]{2,}|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/;

function statePath(root) {
  return path.join(root, "recall-state.json");
}

function repairPath(root) {
  return path.join(root, "repair.md");
}

function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    /* read-only profile dir: every write below degrades to a no-op */
  }
}

function atomicWrite(file, data) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, "utf8");
  try {
    fs.renameSync(tmp, file);
  } catch {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw new Error(`cannot write ${path.basename(file)}`);
  }
}

function readState(root) {
  const empty = { recent: [], pending: null };
  try {
    const file = statePath(root);
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_STATE_BYTES) return empty;
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const recent = Array.isArray(raw && raw.recent)
      ? raw.recent
          .filter((item) => item && typeof item.name === "string")
          .slice(-WINDOW)
          .map((item) => ({
            name: String(item.name).slice(0, 64),
            failed: item.failed === true,
          }))
      : [];
    const pending =
      raw && raw.pending && typeof raw.pending.name === "string"
        ? {
            name: String(raw.pending.name).slice(0, 64),
            code: raw.pending.code ? String(raw.pending.code).slice(0, 64) : "",
            count: Number.isFinite(Number(raw.pending.count)) ? Number(raw.pending.count) : THRESHOLD,
            delivered: raw.pending.delivered === true,
          }
        : null;
    return { recent, pending };
  } catch {
    return empty;
  }
}

function saveState(root, state) {
  try {
    atomicWrite(statePath(root), `${JSON.stringify(state, null, 2)}\n`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Pull the most useful code out of an error string or object.
 *
 * Only a real code is returned. The earlier fallback was the message itself,
 * which then got persisted to the profile and re-injected into the prompt — so a
 * failed request carrying a token wrote that token into MEMORY. No code, no text.
 */
function errorCodeOf(error) {
  if (!error) return "";
  const text = typeof error === "string"
    ? error
    : String((error && (error.code || error.message)) || "");
  if (!text) return "";
  // A credential can look exactly like an error code: `password=SUMMER_SECRET_2026`
  // matches the ALL_CAPS branch. Strip credential assignments before matching, so a
  // failing tool cannot write a secret into recall-state.json and then into a prompt.
  const scrubbed = text.replace(/\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret)\s*[:=]\s*("[^"]*"|'[^']*'|\S+)/gi, " ");
  const match = ERROR_CODE.exec(scrubbed);
  return match ? match[1] : "";
}

function failuresInWindow(state, name) {
  return state.recent.filter((item) => item.failed && item.name === name).length;
}

/**
 * Record one tool outcome.
 * Returns `{ triggered, code }` — `triggered` is true only on the call that
 * crosses the threshold, so the caller can log without re-notifying.
 */
function noteToolOutcome(root, outcome) {
  const event = outcome && typeof outcome === "object" ? outcome : {};
  const name = String(event.name || "").trim().slice(0, 64);
  if (!root || !name) return { triggered: false, code: "" };

  const state = readState(root);
  const failed = event.failed === true;
  state.recent.push({ name, failed });
  if (state.recent.length > WINDOW) state.recent = state.recent.slice(-WINDOW);

  // A pending repair dies with its evidence: once the window no longer holds the
  // threshold of failures for that tool, the nudge would be describing a loop
  // that is over.
  if (state.pending && failuresInWindow(state, state.pending.name) < THRESHOLD) {
    state.pending = null;
  }

  let triggered = false;
  let code = "";
  const failing = failuresInWindow(state, name);
  if (failed && failing >= THRESHOLD) {
    code = errorCodeOf(event.error);
    // Trigger on a *new* crossing, not on an empty slot: after delivery the
    // pending record survives with delivered=true, so a fourth failure must not
    // stage a second nudge for the same loop.
    if (!state.pending) {
      state.pending = { name, code, count: failing, delivered: false };
      triggered = true;
    } else if (state.pending.name === name) {
      state.pending = { ...state.pending, code: code || state.pending.code, count: failing };
    }
  }
  // The window keeps moving after a crossing: report the count the window holds now,
  // or the repair text claims four failures when two of them have aged out.
  if (state.pending) {
    const live = failuresInWindow(state, state.pending.name);
    if (live >= THRESHOLD) state.pending = { ...state.pending, count: live };
  }
  saveState(root, state);

  return { triggered, code };
}

function buildRepairText(pending) {
  const name = (pending && pending.name) || "a tool";
  const code = (pending && pending.code) || "";
  const count = (pending && pending.count) || THRESHOLD;
  return [
    MARKER,
    "## Recall before retrying",
    `\`${name}\` failed ${count} times in the last ${WINDOW} tool calls${code ? ` (last error: ${code})` : ""}.`,
    "Before calling it again: check the MEMORY snapshot above for an entry about this tool or error code, and state what you already tried.",
    "If MEMORY has nothing, change the approach instead of repeating the call unchanged.",
  ].join("\n");
}

/** Read the pending nudge once and clear it. Empty string when none. */
function consumeRepair(root) {
  if (!root) return "";
  const state = readState(root);
  if (!state.pending || state.pending.delivered === true) {
    try {
      fs.unlinkSync(repairPath(root));
    } catch {
      /* nothing staged */
    }
    return "";
  }
  const text = buildRepairText(state.pending);
  const cleared = { ...state, pending: { ...state.pending, delivered: true } };
  // Claim delivery only once the flag is durable. If the profile is read-only the
  // same nudge would otherwise repeat on every turn, forever.
  if (!saveState(root, cleared)) return "";
  try {
    fs.unlinkSync(repairPath(root));
  } catch {
    /* already gone */
  }
  return text;
}

/** Drop all recall state — used by the store's reset path and by tests. */
function resetRecall(root) {
  const empty = { recent: [], pending: null };
  if (!root) return empty;
  saveState(root, empty);
  try {
    fs.unlinkSync(repairPath(root));
  } catch {
    /* nothing staged */
  }
  return empty;
}

module.exports = {
  WINDOW,
  THRESHOLD,
  MARKER,
  MAX_STATE_BYTES,
  statePath,
  repairPath,
  errorCodeOf,
  readState,
  noteToolOutcome,
  buildRepairText,
  consumeRepair,
  resetRecall,
};
