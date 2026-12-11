/**
 * Session JSONL reader for the Trajectory plugin.
 *
 * Why this exists: the host plugin session API (`pi.session.listMessages`)
 * projects only { id, role, content, createdAt, origin, tool }, so per-message
 * usage, per-message duration, per-tool duration, prompt anatomy and compaction
 * rows are not reachable through it. They *are* present in the JSONL pi writes
 * to <userData>/sessions/<id>.jsonl, which is what this module reads:
 *
 *   assistant message -> meta.usage { inputTokens, outputTokens, cacheReadTokens,
 *                        cacheWriteTokens, reasoningTokens, cost }, meta.responseDurationMs,
 *                        meta.modelId, meta.providerId
 *   tool block        -> blocks[].durationMs, args, result, callId
 *   compaction entry  -> type: "compaction", summary, ...
 *   prompt anatomy    -> meta.modelSystem (the system prompt actually sent)
 *
 * Read-only: the file is never written, and paths are restricted to the
 * sessions directory.
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

/**
 * The host's data directory, resolved once and cached.
 *
 * `pi.plugin.getDataPath()` is async and is the only correct source; the
 * hard-coded `~/.pi-desktop/sessions` missed every non-default profile, and the
 * old code only consulted the data path in a dead `workbench` branch. Callers
 * `await primeDataPath()` before touching a file; everything below then stays
 * synchronous, which keeps the reader usable from the projection.
 */
let dataPathBase = null;
let dataPathPromise = null;
let dataPathHost = null;
// The host whose synchronous `getDataPath()` answer was already attempted.
let syncHost = null;

/**
 * The host facade the cache belongs to.
 *
 * A different `pi` object is a different profile (the tests, and a re-mounted
 * plugin, both hand over a fresh facade), so a path resolved against the old
 * host must never answer for the new one.
 */
function currentHost() {
  return globalThis.pi !== null && typeof globalThis.pi === "object" ? globalThis.pi : null;
}

/**
 * The data path when the host answers synchronously.
 *
 * `sessionsDir()` is synchronous — `readStamp()` and the projection call it —
 * so it cannot await `getDataPath()`. A host that returns the string directly
 * is honoured on the spot; an async host is handled by `primeDataPath()`.
 */
function syncDataPath() {
  try {
    const value = globalThis.pi?.plugin?.getDataPath?.();
    if (typeof value === "string" && value !== "") return value;
  } catch {
    // Fall through to the resolved cache or the default location.
  }
  return null;
}

async function primeDataPath(force = false) {
  const host = currentHost();
  if (force || dataPathHost !== host) {
    dataPathBase = null;
    dataPathPromise = null;
    dataPathHost = host;
    syncHost = null;
  }
  if (dataPathPromise !== null) return dataPathPromise;
  dataPathPromise = (async () => {
    try {
      const base = await globalThis.pi?.plugin?.getDataPath?.();
      if (typeof base === "string" && base !== "") dataPathBase = base;
    } catch {
      // No data path: the default location below is the fallback.
    }
    return dataPathBase;
  })();
  return dataPathPromise;
}

/**
 * Sessions directory: `<data path>/sessions`, or the documented default when
 * the host has not answered.
 */
function sessionsDir() {
  if (!(typeof dataPathBase === "string" && dataPathBase !== "")) {
    // One synchronous attempt per host object: a host that answers with a
    // promise simply leaves the path unresolved here (primeDataPath covers it),
    // and a repeated call must not spawn another floating getDataPath().
    const host = currentHost();
    if (syncHost !== host) {
      syncHost = host;
      const sync = syncDataPath();
      if (sync !== null) dataPathBase = sync;
    }
  }
  const base =
    typeof dataPathBase === "string" && dataPathBase !== ""
      ? dataPathBase
      : path.join(os.homedir(), ".pi-desktop");
  return path.join(base, "sessions");
}

/**
 * Resolve a session id to a file inside the sessions directory.
 * Rejects anything that would escape it.
 */
function sessionFile(sessionId) {
  const id = String(sessionId ?? "").trim();
  if (id === "" || /[\\/]/.test(id) || id.includes("..")) return undefined;
  const dir = sessionsDir();
  const candidate = path.resolve(dir, `${id}.jsonl`);
  const rel = path.relative(dir, candidate);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
  return fs.existsSync(candidate) ? candidate : undefined;
}

/**
 * Per-file read state, so a snapshot only reads what was appended since the
 * previous one.
 *
 * pi appends one JSONL line per message and per tool call, never rewrites, so
 * parsed entries can be kept and extended. Without this, every snapshot re-read
 * and re-parsed the whole file (323 ms at 34 MB, 855 ms at 76 MB, measured on a
 * Windows host), blocking the plugin process on each `session:turnEnded` and on
 * each 800 ms stamp poll.
 *
 * `offset` stops just after the last newline consumed, so an unfinished trailing
 * line is simply re-read (and skipped) until its newline arrives. Insertion order
 * doubles as LRU: only the session in view (plus the previous one) is kept, so a
 * very long conversation cannot pin several copies of its parsed entries.
 */
const MAX_CACHED_FILES = 2;
const fileStates = new Map();

function freshState() {
  return { offset: 0, entries: [], size: 0, mtimeMs: 0, version: 0, details: undefined, detailsVersion: -1 };
}

/** Read state for one session file, extended in place with new bytes. */
function stateFor(file) {
  const stat = fs.statSync(file);
  const size = stat.size;
  const mtimeMs = Math.floor(stat.mtimeMs);
  let state = fileStates.get(file);
  if (state !== undefined && size === state.size && mtimeMs === state.mtimeMs) return state;
  if (
    state === undefined ||
    size < state.offset ||
    // Rewritten in place: same length, different content.
    (size === state.offset && mtimeMs !== state.mtimeMs)
  ) {
    state = freshState();
  }
  if (fileStates.has(file)) fileStates.delete(file);
  fileStates.set(file, state);
  while (fileStates.size > MAX_CACHED_FILES) {
    const oldest = fileStates.keys().next();
    if (oldest.done === true) break;
    fileStates.delete(oldest.value);
  }

  if (size > state.offset) {
    const length = size - state.offset;
    const buffer = Buffer.allocUnsafe(length);
    const fd = fs.openSync(file, "r");
    let read = 0;
    try {
      while (read < length) {
        const chunk = fs.readSync(fd, buffer, read, length - read, state.offset + read);
        if (chunk <= 0) break;
        read += chunk;
      }
    } finally {
      fs.closeSync(fd);
    }
    // Advance to the last newline in the *raw* bytes. Deriving the offset from
    // the decoded text (`read - Buffer.byteLength(pending)`) re-encodes a lossy
    // round-trip: a read that stops inside a multibyte character decodes one
    // U+FFFD (3 bytes) for the bytes it saw, so the recomputed offset is too
    // small — 2 bytes per split character — and once a file holds nothing but
    // such a partial line the offset goes negative and every later `readSync`
    // throws ERR_OUT_OF_RANGE, losing the details for good.
    //
    // The newline boundary is exact in bytes, so the completed region always
    // ends on a character boundary and the unfinished tail is simply re-read
    // (and skipped) until its newline arrives.
    const lastNewline = read > 0 ? buffer.lastIndexOf(0x0a, read - 1) : -1;
    const completeEnd = lastNewline < 0 ? 0 : lastNewline + 1;
    if (completeEnd > 0) {
      const text = buffer.toString("utf8", 0, completeEnd);
      for (const line of text.split("\n")) {
        const trimmed = line.trim();
        if (trimmed === "") continue;
        try {
          state.entries.push(JSON.parse(trimmed));
        } catch {
          // A torn last line while a turn is streaming: skip it rather than fail.
        }
      }
      state.offset += completeEnd;
      state.version += 1;
    }
  }
  state.size = size;
  state.mtimeMs = mtimeMs;
  return state;
}

/** Parse one JSONL file into raw pi session entries (incrementally). */
function readEntries(sessionId) {
  const file = sessionFile(sessionId);
  if (file === undefined) return { file: undefined, entries: [] };
  return { file, entries: stateFor(file).entries };
}

/** True when the JSONL is available for this session. */
function hasSource(sessionId) {
  return sessionFile(sessionId) !== undefined;
}

function numberOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * `createdAt` in milliseconds, or null when the entry has none.
 *
 * Null (not 0) on purpose: an unusable timestamp used to sort to epoch 0, which
 * pushed a dateless compaction row to the start of the ledger. The view filters
 * `> 0`, so null simply means "unknown" and the row sorts last.
 */
function dateOrNull(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  const parsed = Date.parse(typeof value === "string" ? value : "");
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/** Normalize a pi usage object into the ledger shape. */
function normalizeUsage(usage) {
  if (usage === null || typeof usage !== "object") return null;
  return {
    input: numberOrNull(usage.inputTokens) ?? 0,
    output: numberOrNull(usage.outputTokens) ?? 0,
    cacheRead: numberOrNull(usage.cacheReadTokens) ?? 0,
    cacheWrite: numberOrNull(usage.cacheWriteTokens) ?? 0,
    reasoning: numberOrNull(usage.reasoningTokens) ?? 0,
    total: numberOrNull(usage.totalTokens),
    cost:
      usage.cost === null || typeof usage.cost !== "object"
        ? null
        : {
            input: numberOrNull(usage.cost.input),
            output: numberOrNull(usage.cost.output),
            cacheRead: numberOrNull(usage.cost.cacheRead),
            cacheWrite: numberOrNull(usage.cost.cacheWrite),
            total: numberOrNull(usage.cost.total),
          },
  };
}
/**
 * A stable fingerprint of one prompt, used to collapse the repeats.
 *
 * The field used to be `${length}:${first 64 chars}` — cleartext in the
 * snapshot, and, as the dedupe key, a lie: two different prompts of equal
 * length whose first 64 characters matched became one snapshot. A digest is
 * both opaque and collision-safe enough for this.
 */
function promptHash(content) {
  return crypto.createHash("sha256").update(String(content), "utf8").digest("hex");
}

/**
 * Unpack `meta.modelSystem`, which is `{ beforeMessageId, messageJson, version }`
 * where `messageJson` is a JSON *string* holding the system message with named
 * `sections`. Returns null when the entry carries no prompt snapshot.
 */
function readPromptAnatomy(modelSystem, messageId, timestamp) {
  if (modelSystem === null || typeof modelSystem !== "object") return null;
  const raw = modelSystem.messageJson;
  if (typeof raw !== "string" || raw === "") return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { messageId, timestamp, beforeMessageId: modelSystem.beforeMessageId ?? null, hash: promptHash(raw), length: raw.length, sections: [], prompt: raw };
  }
  const sections = [];
  const source = parsed && typeof parsed === "object" ? parsed.sections : null;
  if (source !== null && typeof source === "object") {
    for (const [id, value] of Object.entries(source)) {
      if (typeof value !== "string" || value === "") continue;
      sections.push({ id, label: id, content: value, length: value.length });
    }
  }
  const content = typeof parsed?.content === "string" && parsed.content !== ""
    ? parsed.content
    : sections.map((section) => section.content).join("\n\n");
  return {
    messageId,
    timestamp,
    beforeMessageId: modelSystem.beforeMessageId ?? null,
    version: modelSystem.version ?? null,
    hash: promptHash(content),
    length: content.length,
    sections,
    prompt: content,
  };
}
function readBlocks(blocks) {
  const texts = [];
  const thinking = [];
  const tools = [];
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (block === null || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
    else if (block.type === "thinking" && typeof block.text === "string") thinking.push(block.text);
    else if (block.type === "tool_call") tools.push(block);
  }
  return { text: texts.join("\n"), thinking: thinking.join("\n"), tools };
}

/**
 * Project the JSONL into per-record enrichment keyed by message id, plus the
 * extra rows (compaction) and the prompt-anatomy snapshots.
 *
 * @returns {{
 *   available: boolean,
 *   file?: string,
 *   byId: Map<string, object>,
 *   extra: object[],
 *   prompts: object[],
 *   order: string[],
 * }}
 */
function readSessionDetails(sessionId) {
  const file = sessionFile(sessionId);
  if (file === undefined) return parseSessionDetails([], null);
  const state = stateFor(file);
  if (state.details !== undefined && state.detailsVersion === state.version) return state.details;
  state.details = parseSessionDetails(state.entries, file);
  state.detailsVersion = state.version;
  return state.details;
}

function parseSessionDetails(entries, file = 'host-log') {
  if (file == null || !Array.isArray(entries)) {
    return { available: false, byId: new Map(), extra: [], prompts: [], order: [] };
  }

  const byId = new Map();
  const extra = [];
  const prompts = [];
  const order = [];
  let lastPromptHash;

  for (const entry of entries) {
    if (entry === null || typeof entry !== "object") continue;

    if (entry.type === "compaction") {
      const id = `compaction:${extra.length}`;
      extra.push({
        recordId: id,
        kind: "compacted",
        timestamp: dateOrNull(entry.createdAt),
        summary: String(entry.summary ?? entry.text ?? "").slice(0, 400),
        content: String(entry.summary ?? entry.text ?? ""),
      });
      continue;
    }

    if (entry.type !== "message" || typeof entry.id !== "string") continue;

    const meta = entry.meta !== null && typeof entry.meta === "object" ? entry.meta : {};
    const blocks = readBlocks(entry.blocks);
    const usage = normalizeUsage(meta.usage);
    // Prompt anatomy: pi stores { beforeMessageId, messageJson, version } here,
    // where messageJson carries the system message and its named sections.
    const anatomy = readPromptAnatomy(
      meta.modelSystem,
      entry.id,
      Date.parse(entry.createdAt ?? "") || 0,
    );
    if (anatomy !== null && anatomy.hash !== lastPromptHash) {
      lastPromptHash = anatomy.hash;
      prompts.push(anatomy);
    }

    order.push(entry.id);
    byId.set(entry.id, {
      role: entry.role,
      text: blocks.text,
      thinking: blocks.thinking,
      // The host projection may omit createdAt; keep the JSONL one so a record
      // never silently loses its time.
      timestamp: dateOrNull(entry.createdAt),
      toolName: entry.toolName ?? null,
      durationMs: numberOrNull(meta.responseDurationMs),
      modelId: meta.modelId ?? null,
      providerId: meta.providerId ?? null,
      status: meta.status ?? null,
      error: meta.error ?? null,
      agentName: meta.agentName ?? null,
      usage,
      tools: blocks.tools.map((call) => ({
        callId: call.callId ?? null,
        name: call.name ?? null,
        args: call.args ?? null,
        durationMs: numberOrNull(call.durationMs),
        completedAt: call.completedAt ?? null,
        status: call.status ?? (call.isError === true ? "error" : "success"),
        result: call.result ?? null,
      })),
    });
  }

  return { available: true, file, byId, extra, prompts, order };
}

/**
 * Cheap change probe: the session file's size and modification time.
 *
 * pi appends one JSONL line per message and per tool call, so during a turn the
 * file grows continuously. A view can poll this (a `stat`, no parse) and re-project
 * only when the tuple actually changed, which is far cheaper than re-reading and
 * re-projecting on a fixed timer.
 *
 * @returns {{ size: number, mtimeMs: number } | null} null when there is no file
 */
function readStamp(sessionId) {
  const file = sessionFile(sessionId);
  if (file === undefined) return null;
  try {
    const stat = fs.statSync(file);
    return { size: stat.size, mtimeMs: Math.floor(stat.mtimeMs) };
  } catch {
    return null;
  }
}

module.exports = {
  primeDataPath,
  sessionsDir,
  sessionFile,
  hasSource,
  readEntries,
  readSessionDetails,
  parseSessionDetails,
  normalizeUsage,
  readStamp,
  promptHash,
};