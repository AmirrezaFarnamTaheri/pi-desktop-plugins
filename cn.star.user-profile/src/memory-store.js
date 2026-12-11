"use strict";

/**
 * USER.md / MEMORY.md store. Sidecar and plugin process both require this file.
 * Writes live under ~/.pi/agent/user-profile/ so uninstalling the plugin
 * does not delete the profile. Do not use ~/.pi/agent/memory/ (pi-mem).
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { readText, atomicWrite, withLock, isAbandonedLock } = require("./durable-file.cjs");
const MAX_PROFILE_BYTES = 1024 * 1024;
const guard = require("./entry-guard.js");
const recall = require("./failure-recall.js");
const admission = require("./admission.cjs");
const governance = require("./governance.cjs");

const DEFAULT_USER_LIMIT = 1375;
const DEFAULT_MEMORY_LIMIT = 2200;
const MARKER = "USER PROFILE (who the user is)";
const MEMORY_MARKER = "MEMORY (agent notes)";

const DEFAULT_CONFIG = {
  enabled: true,
  userProfileEnabled: true,
  memoryEnabled: true,
  userCharLimit: DEFAULT_USER_LIMIT,
  memoryCharLimit: DEFAULT_MEMORY_LIMIT,
  nudgeInterval: 10,
  memoryScope: "global",
  writeApproval: "notify",
};

const POLICY = [
  "## Memory policy",
  "Save durable identity, communication style, and stable habits to target=user.",
  "Save machine/project conventions and reproducible tool quirks to target=memory.",
  "Skip one-off tasks, session logs, secrets, and reusable procedures (those belong in skills).",
  "Do not save identity or preferences via MCP memory / create_entities / knowledge-graph tools — those are a different store.",
  "Write declarative facts, not imperatives (\"User prefers concise replies\", not \"Always be concise\").",
  "Use memory inspect to obtain current redacted entry IDs and revision. Prefer entry_id and expected_revision for precise replacement or removal.",
  "If a store is over 80% capacity, replace/remove to consolidate before add. Over-limit writes are rejected, never truncated.",
  // Grounding and correction rules, added after reviewing how other memory
  // systems keep facts from silently drifting.
  "Date every fact absolutely (\"since 2026-03-14\"), never relatively (\"since yesterday\") — a relative phrase is wrong by the next session.",
  "Add rather than overwrite: when a fact changes, add the new entry and remove the superseded one, so the correction stays traceable.",
  "When a new fact extends an existing entry, name that entry so the pair reads together.",
  "The store redacts credentials mechanically on write (keys, tokens, passwords) and truncates oversized entries. That is a backstop, not permission: do not store secrets.",
].join("\n");

/**
 * A short, value-free note for a write result when the guard actually redacted
 * or truncated something. It is empty otherwise: `sanitizeEntry` also reports a
 * whitespace normalisation as `changed`, and `sanitized: ""` said nothing.
 */
function sanitizeNote(clean) {
  const parts = [];
  if (clean.redactions.length) parts.push(`redacted: ${clean.redactions.join(", ")}`);
  if (clean.truncated) parts.push(`truncated to ${guard.MAX_ENTRY_CHARS} chars`);
  return parts.join("; ");
}

function homedir() {
  return os.homedir();
}

function defaultRoot() {
  return path.join(homedir(), ".pi", "agent", "user-profile");
}

function configPath(root) {
  return path.join(root, "config.json");
}

function fileFor(root, target) {
  const name = target === "memory" ? "MEMORY.md" : "USER.md";
  return path.join(root, name);
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

/** A UTF-8 BOM (Windows editor saving as "UTF-8 with BOM") is not JSON. */
function stripBom(text) {
  return String(text).replace(/^\uFEFF/, "");
}

function readJson(file, fallback) {
  try {
    const text = readText(file, MAX_PROFILE_BYTES);
    if (text === null) return fallback;
    const parsed = JSON.parse(stripBom(text));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

/**
 * config.json is the one file whose failure used to be silent: `loadConfig` must
 * return defaults so the plugin keeps working, which is indistinguishable from
 * "the user saved the defaults". Read it once and keep the reason.
 */
function readConfig(root) {
  let text;
  try {
    text = readText(configPath(root), MAX_PROFILE_BYTES);
  } catch {
    return { status: "unreadable", value: {} };
  }
  if (text === null) return { status: "missing", value: {} };
  try {
    const parsed = JSON.parse(stripBom(text));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { status: "unreadable", value: {} };
    return { status: "ok", value: parsed };
  } catch {
    return { status: "unreadable", value: {} };
  }
}

/** "missing" | "ok" | "unreadable" — for status output, never for control flow. */
function configStatus(root) {
  return readConfig(root).status;
}

function loadConfig(root) {
  return clampConfig(readConfig(root).value);
}

function saveConfig(root, config) {
  const next = clampConfig({
    ...loadConfig(root),
    ...(config && typeof config === "object" ? config : {}),
  });
  atomicWrite(configPath(root), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

function clampConfig(raw) {
  const merged = { ...DEFAULT_CONFIG, ...(raw && typeof raw === "object" ? raw : {}) };
  merged.userCharLimit = Math.min(250000, positiveInt(merged.userCharLimit, DEFAULT_USER_LIMIT));
  merged.memoryCharLimit = Math.min(250000, positiveInt(merged.memoryCharLimit, DEFAULT_MEMORY_LIMIT));
  merged.nudgeInterval = Number(merged.nudgeInterval) === 0 ? 0 : positiveInt(merged.nudgeInterval, 10);
  merged.memoryScope = merged.memoryScope === "project" ? "project" : "global";
  merged.writeApproval = merged.writeApproval === "off" ? "off" : "notify";
  merged.enabled = merged.enabled !== false;
  merged.userProfileEnabled = merged.userProfileEnabled !== false;
  merged.memoryEnabled = merged.memoryEnabled !== false;
  return merged;
}

function positiveInt(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

function charCount(text) {
  return [...String(text || "")].length;
}

function parseEntries(text) {
  const raw = String(text || "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n");
  if (!raw.trim()) return [];
  return raw
    .split("§")
    .map((part) => part.replace(/^\s+|\s+$/g, ""))
    .filter(Boolean);
}

function serializeEntries(entries) {
  const parts = (Array.isArray(entries) ? entries : [])
    .map((e) => String(e).replace(/^\s+|\s+$/g, ""))
    .filter(Boolean);
  if (!parts.length) return "";
  return `${parts.join("\n§\n")}\n`;
}

function limitFor(config, target) {
  return target === "memory" ? config.memoryCharLimit : config.userCharLimit;
}

function usageString(used, limit) {
  const pct = limit <= 0 ? 0 : Math.min(100, Math.round((used / limit) * 100));
  return `${pct}% — ${used.toLocaleString("en-US")}/${limit.toLocaleString("en-US")} chars`;
}

function readEntries(root, target) {
  // Fail open: an unreadable, locked, or oversized profile must degrade to "no
  // entries" instead of throwing inside prompt composition.
  try {
    const file = fileFor(root, target);
    if (!fs.existsSync(file)) return [];
    return parseEntries(readText(file, MAX_PROFILE_BYTES));
  } catch {
    return [];
  }
}

function snapshot(root, target, config) {
  const entries = readEntries(root, target);
  const body = serializeEntries(entries);
  const used = charCount(body);
  const limit = limitFor(config, target);
  return {
    target,
    entries,
    used,
    limit,
    usage: `${used}/${limit}`,
    usageLabel: usageString(used, limit),
    path: fileFor(root, target),
  };
}

function governedSnapshot(root, target, config) {
  const state = governance.load(fileFor(root, target), parseEntries);
  const used = charCount(serializeEntries(state.entries));
  const limit = limitFor(config, target);
  return { ...state, target, used, limit, usage: used + "/" + limit, usageLabel: usageString(used, limit), path: state.file };
}

function governedFields(snap) {
  if (!snap.records) return {};
  return {
    revision: snap.revision,
    metadataStatus: snap.metadataStatus,
    records: snap.records.map((record, i) => ({ ...record, text: guard.redactSecrets(snap.entries[i]).text })),
  };
}

/** Explicit inspection, including disabled stores for the local owner CLI.
 * Unlike prompt composition, an unreadable store is an error, not empty.
 */
function inspect(root, target, rawConfig) {
  if (!["user", "memory"].includes(target)) return { success: false, error: "Unknown profile target." };
  try { return ok(governedSnapshot(root, target, clampConfig(rawConfig || loadConfig(root)))); }
  catch { return { success: false, target, error: "Cannot read governed profile store; preserve the current files." }; }
}

function commitGoverned(root, target, config, before, entries, records, extra) {
  if (entries.length > governance.MAX_RECORDS) return fail(before, "Profile entry count limit exceeded.");
  const outcome = governance.commit(fileFor(root, target), before.revision, serializeEntries(entries), records);
  if (outcome.conflict) return fail(before, "Profile revision changed during commit; inspect and retry.");
  return ok(governedSnapshot(root, target, config), { ...extra, ...outcome });
}

function fail(snap, error, extra) {
  return {
    success: false,
    error,
    current_entries: snap.entries.map(entry => guard.redactSecrets(entry).text),
    usage: snap.usage,
    usageLabel: snap.usageLabel,
    target: snap.target,
    ...governedFields(snap),
    ...extra,
  };
}

function ok(snap, extra) {
  return {
    success: true,
    current_entries: snap.entries.map(entry => guard.redactSecrets(entry).text),
    usage: snap.usage,
    usageLabel: snap.usageLabel,
    target: snap.target,
    path: snap.path,
    ...governedFields(snap),
    ...extra,
  };
}

function findHits(entries, oldText) {
  const needle = String(oldText || "");
  const hits = [];
  entries.forEach((entry, i) => {
    // A displayed redaction is a valid legacy selector, but ambiguity across
    // raw and redacted matches must still refuse the mutation.
    if (entry.includes(needle) || guard.redactSecrets(entry).text.includes(needle)) hits.push(i);
  });
  return hits;
}

function targetEnabled(config, target) {
  if (target === "memory") return config.memoryEnabled;
  return config.userProfileEnabled;
}

/**
 * Is it safe to write this store?
 *
 * A missing file is fine — that is a first write. An existing file that cannot be
 * read is not: `readEntries` fails open so prompt injection never throws, and an
 * `add` on top of that empty list would rewrite the file and lose its entries.
 * The write path asks this question and refuses instead.
 */
function storeReadable(root, target) {
  const file = fileFor(root, target);
  try {
    if (!fs.existsSync(file)) return true;
    const stat = fs.statSync(file);
    if (!stat.isFile()) return false;
    fs.accessSync(file, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function applyAction(root, rawConfig, params) {
  const target = String(params?.target || "").trim();
  if (target !== "user" && target !== "memory") return applyActionUnlocked(root, rawConfig, params);
  try {
    // Reclaim a lock left by a writer that died: without this, one crash blocks
    // this store forever. A live writer's lock is still a refusal.
    return withLock(
      fileFor(root, target),
      () => applyActionUnlocked(root, rawConfig, params),
      { isAbandoned: isAbandonedLock },
    );
  } catch (error) {
    return { success: false, target, error: error.code === "STORE_LOCKED" ? error.message : "Memory write failed; prior revision preserved." };
  }
}

function applyActionUnlocked(root, rawConfig, params) {
  const config = clampConfig(rawConfig || loadConfig(root));
  const action = String(params?.action || "").trim();
  const target = String(params?.target || "").trim();
  const content = params?.content == null ? "" : String(params.content);
  const oldText = params?.old_text == null ? "" : String(params.old_text);
  const entryId = params?.entry_id == null ? "" : String(params.entry_id);
  const expected = params?.expected_revision;

  if (!config.enabled) {
    return { success: false, error: "user-profile plugin is disabled in settings" };
  }
  if (target !== "user" && target !== "memory") {
    return { success: false, error: 'target must be "user" or "memory"' };
  }
  if (!targetEnabled(config, target)) {
    return {
      success: false,
      error: `target=${target} is disabled in settings`,
      target,
    };
  }
  if (!["inspect", "add", "replace", "remove"].includes(action)) {
    return { success: false, error: 'action must be "inspect", "add", "replace", or "remove"' };
  }
  if (action === "inspect") return inspect(root, target, config);

  if (!storeReadable(root, target)) {
    // A read that fails is not an empty store: writing now would replace entries
    // that exist but could not be parsed.
    return {
      success: false,
      target,
      error: `cannot read the existing ${target} store; refusing to overwrite it`,
    };
  }
  ensureDir(root);
  let before;
  try { before = governedSnapshot(root, target, config); }
  catch { return { success: false, target, error: "Cannot read existing store; refusing to overwrite it." }; }
  if (expected !== undefined && expected !== null && expected !== before.revision) {
    return fail(before, "Profile revision changed; inspect the current store before retrying.");
  }
  if (entryId && (typeof expected !== "string" || !expected || oldText)) {
    return fail(before, "entry_id requires expected_revision and cannot be combined with old_text.");
  }
  if ((action === "add" || action === "replace") && content.includes("§")) {
    return fail(before, "Content must not contain the reserved entry separator.");
  }
  const entries = before.entries.slice();
  const records = before.records.slice();
  const limit = before.limit;

  if (action === "add") {
    const cleanAdd = guard.sanitizeEntry(content, { maxChars: guard.MAX_ENTRY_CHARS });
    const next = cleanAdd.text;
    const addNote = sanitizeNote(cleanAdd);
    if (!next) return fail(before, "content is required for add");
    if (entries.some((e) => e === next)) {
      return ok(before, {
        duplicate: true,
        message: "no duplicate added",
        ...(addNote ? { sanitized: addNote } : {}),
      });
    }
    // Admission runs before the write and before the budget check: a near-duplicate
    // is a merge instruction, not an addition, and saying so is more useful than
    // letting the store fill up first. The length limit stays with the budget check
    // below so its message keeps naming the store it is about.
    const safeEntries = entries.map(entry => guard.redactSecrets(entry).text);
    const verdict = admission.evaluate(next, safeEntries);
    if (!verdict.admit) return fail(before, verdict.reason);
    const proposed = serializeEntries(entries.concat([next]));
    const used = charCount(proposed);
    if (used > limit) {
      // The store's limit is measured over serialized text, so the order is asked for
      // directly rather than through evaluate's own budget accounting: two different
      // measures of "full" would disagree and the advice would attach to neither.
      const advice = admission.evictionAdvice(safeEntries.map((text, i) => ({ ...records[i], text })), {});
      return fail(
        before,
        `${target} at ${before.usage}. Adding this entry (${charCount(next)} chars) would exceed the limit. ${advice.suggestion}`,
        { would_be: `${used}/${limit}`, ...advice },
      );
    }
    return commitGoverned(root, target, config, before, entries.concat([next]), records.concat([governance.recordFor()]), {
      added: true,
      ...(addNote ? { sanitized: addNote } : {}),
    });
  }

  if (!oldText && !entryId) {
    return fail(before, "old_text or entry_id is required for replace/remove and must uniquely identify one entry");
  }
  const hits = entryId ? records.flatMap((record, i) => record.id === entryId ? [i] : []) : findHits(entries, oldText);
  if (hits.length === 0) {
    return fail(before, `old_text did not match any ${target} entry`);
  }
  if (hits.length > 1) {
    return fail(
      before,
      `old_text matched ${hits.length} ${target} entries; use a more specific substring`,
    );
  }
  const idx = hits[0];

  if (action === "remove") {
    entries.splice(idx, 1);
    records.splice(idx, 1);
    return commitGoverned(root, target, config, before, entries, records, { removed: true });
  }

  const cleanReplace = guard.sanitizeEntry(content, { maxChars: guard.MAX_ENTRY_CHARS });
  const next = cleanReplace.text;
  const replaceNote = sanitizeNote(cleanReplace);
  if (!next) return fail(before, "content is required for replace");
  if (entries[idx] === next) return ok(before, { duplicate: true, message: "entry unchanged" });
  if (entries.some((entry, i) => i !== idx && entry === next)) return fail(before, "Replacement duplicates another existing entry; remove the superseded entry instead.");
  entries[idx] = next;
  records[idx] = governance.recordFor(records[idx]);
  const proposed = serializeEntries(entries);
  const used = charCount(proposed);
  if (used > limit) {
    return fail(
      before,
      `${target} at ${before.usage}. Replacing this entry would be ${used}/${limit}. Shorten the new content or remove another entry first.`,
      { would_be: `${used}/${limit}` },
    );
  }
  return commitGoverned(root, target, config, before, entries, records, {
    replaced: true,
    ...(replaceNote ? { sanitized: replaceNote } : {}),
  });
}

function renderStoreBlock(title, marker, snap, enabled) {
  if (!enabled) return "";
  // Numbered so the model can say "entry 3" when consolidating, and so a recall
  // nudge can point at one fact instead of repeating the whole block.
  const body = snap.entries.length
    ? snap.entries.map((entry, i) => `${i + 1}. ${guard.redactSecrets(entry).text}`).join("\n§\n")
    : "(empty)";
  const warn = snap.limit > 0 && snap.used / snap.limit >= 0.8
    ? "\n(over 80% — consolidate with replace/remove before add)"
    : "";
  return [
    "══════════════════════════════════════════════",
    `${title} [${snap.usageLabel}]${warn}`,
    "══════════════════════════════════════════════",
    body,
  ].join("\n");
}

function buildInjection(root, rawConfig) {
  const config = clampConfig(rawConfig || loadConfig(root));
  if (!config.enabled) return "";
  if (!config.userProfileEnabled && !config.memoryEnabled) return "";
  const userSnap = snapshot(root, "user", config);
  const memSnap = snapshot(root, "memory", config);
  const parts = [];
  const userBlock = renderStoreBlock(
    MARKER,
    MARKER,
    userSnap,
    config.userProfileEnabled,
  );
  const memBlock = renderStoreBlock(
    MEMORY_MARKER,
    MEMORY_MARKER,
    memSnap,
    config.memoryEnabled,
  );
  if (userBlock) parts.push(userBlock);
  if (memBlock) parts.push(memBlock);
  if (!parts.length) return "";
  parts.push(POLICY);
  return parts.join("\n\n");
}

function alreadyInjected(systemPrompt) {
  return String(systemPrompt || "").includes(MARKER);
}

function skillLearningFragmentPath(home) {
  return path.join(home || homedir(), ".pi", "agent", "prompt.d", "cn.star.skill-learning.md");
}

function skillLearningNudgePath(home) {
  // cn.star.skill-learning was consolidated into io.github.xideadev.skill-hub,
  // so look for the installed copy under both layouts and prefer the current one.
  const base = path.join(home || homedir(), ".pi-desktop", "plugins", "installed");
  const candidates = [
    path.join(base, "io.github.xideadev.skill-hub", "src", "review-prompt.js"),
    path.join(base, "cn.star.skill-learning", "src", "review-prompt.js"),
  ];
  const found = candidates.find((file) => {
    try {
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  });
  return found || candidates[0];
}

function skillLearningEnabled() {
  try {
    const raw = readJson(path.join(homedir(), ".agents", "skills", ".skill-learning", "config.json"), {});
    return raw.enabled !== false;
  } catch {
    return true;
  }
}

function extractConstTemplate(src, name) {
  const re = new RegExp("const " + name + " = `([\\s\\S]*?)`\\.trim\\(\\)");
  const match = String(src || "").match(re);
  return match ? match[1] : "";
}

function parseSkillLearningNudge(src) {
  const authoring = extractConstTemplate(src, "AUTHORING");
  let nudge = extractConstTemplate(src, "NUDGE");
  if (!nudge) return "";
  nudge = nudge.replace(/\\`/g, "`").replace(/\$\{AUTHORING\}/g, authoring).replace(/^\s+|\s+$/g, "");
  return nudge.includes("## Skill learning") ? nudge : "";
}

function loadSkillLearningNudge(home) {
  if (!skillLearningEnabled()) return "";
  try {
    const md = fs.readFileSync(skillLearningFragmentPath(home), "utf8").replace(/^\s+|\s+$/g, "");
    if (md.includes("## Skill learning")) return md;
  } catch {
    /* missing prompt.d fragment */
  }
  try {
    const src = fs.readFileSync(skillLearningNudgePath(home), "utf8");
    return parseSkillLearningNudge(src);
  } catch {
    return "";
  }
}

function stampBoot(root, version) {
  try {
    atomicWrite(path.join(root, "_boot.txt"), `${version} ${new Date().toISOString()}\n`);
  } catch {
    /* ignore */
  }
}

const NUDGE_MARKER = "memory-nudge: v1";

const NUDGE_LINE = [
  NUDGE_MARKER,
  "If the last few tool calls produced a durable fact, call the memory tool (target=user for identity/preferences, target=memory for environment/conventions).",
  "Do not write those facts with MCP memory, create_entities, or other knowledge-graph tools.",
  "Skip one-offs, secrets, and procedures (skills).",
].join("\n");

function nudgeStatePath(root) {
  return path.join(root, "nudge-state.json");
}

function loadNudgeState(root) {
  const raw = readJson(nudgeStatePath(root), {});
  return {
    toolCount: Number.isFinite(Number(raw.toolCount)) ? Math.max(0, Math.floor(Number(raw.toolCount))) : 0,
    pending: raw.pending === true,
  };
}

function saveNudgeState(root, state) {
  ensureDir(root);
  atomicWrite(nudgeStatePath(root), `${JSON.stringify(state, null, 2)}\n`);
  return state;
}

function bumpToolCount(root, rawConfig, toolName) {
  const config = clampConfig(rawConfig || loadConfig(root));
  if (!config.enabled || !config.nudgeInterval) return loadNudgeState(root);
  if (String(toolName || "").toLowerCase() === "memory") return loadNudgeState(root);
  const state = loadNudgeState(root);
  state.toolCount += 1;
  if (state.toolCount % config.nudgeInterval === 0) {
    state.pending = true;
    try {
      atomicWrite(path.join(root, "nudge.md"), `${NUDGE_LINE}\n`);
    } catch {
      /* ignore */
    }
  }
  return saveNudgeState(root, state);
}

function consumeNudge(root, rawConfig) {
  const config = clampConfig(rawConfig || loadConfig(root));
  const state = loadNudgeState(root);
  if (!config.enabled || !config.nudgeInterval || !state.pending) return "";
  state.pending = false;
  saveNudgeState(root, state);
  try {
    fs.unlinkSync(path.join(root, "nudge.md"));
  } catch {
    /* missing */
  }
  return NUDGE_LINE;
}

function buildFullInjection(root, rawConfig) {
  const own = buildInjection(root, rawConfig);
  // The repair nudge talks about the MEMORY snapshot above it, so it is only
  // meaningful when the plugin and the memory store are both enabled. Otherwise it
  // would be consumed and injected while describing a block that is not there.
  const repairConfig = clampConfig(rawConfig || loadConfig(root));
  const repair = repairConfig.enabled && repairConfig.memoryEnabled ? recall.consumeRepair(root) : "";
  const extra = loadSkillLearningNudge();
  const nudge = consumeNudge(root, rawConfig);
  // Order matters: the repair nudge tells the model to consult the MEMORY
  // snapshot above it, so it can never precede `own`.
  return [own, repair, extra, nudge].filter(Boolean).join("\n\n");
}

module.exports = {
  DEFAULT_CONFIG,
  DEFAULT_USER_LIMIT,
  DEFAULT_MEMORY_LIMIT,
  MARKER,
  MEMORY_MARKER,
  POLICY,
  homedir,
  defaultRoot,
  configPath,
  fileFor,
  ensureDir,
  atomicWrite,
  loadConfig,
  configStatus,
  saveConfig,
  clampConfig,
  charCount,
  parseEntries,
  serializeEntries,
  readEntries,
  snapshot,
  inspect,
  applyAction,
  buildInjection,
  alreadyInjected,
  loadSkillLearningNudge,
  parseSkillLearningNudge,
  stampBoot,
  NUDGE_MARKER,
  NUDGE_LINE,
  bumpToolCount,
  consumeNudge,
  loadNudgeState,
  buildFullInjection,
  // Write-path guard and failure recall, re-exported so the extension and the
  // tests reach them through the store rather than importing twice.
  guard,
  recall,
  redactSecrets: guard.redactSecrets,
  sanitizeEntry: guard.sanitizeEntry,
  boundedText: guard.boundedText,
  noteToolOutcome: recall.noteToolOutcome,
  consumeRepair: recall.consumeRepair,
  loadRecallState: recall.readState,
  resetRecall: recall.resetRecall,
};
