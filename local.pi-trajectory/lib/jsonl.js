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
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

/** Sessions directory, resolved once. */
function sessionsDir() {
  if (globalThis.pi?.app?.runtime === "workbench") {
    return path.join(globalThis.pi.plugin.getDataPath(), "sessions");
  }
  return path.join(os.homedir(), ".pi-desktop", "sessions");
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

/** Parse one JSONL file into raw pi session entries. */
function readEntries(sessionId) {
  const file = sessionFile(sessionId);
  if (file === undefined) return { file: undefined, entries: [] };
  const text = fs.readFileSync(file, "utf8");
  const entries = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {
      // A torn last line while a turn is streaming: skip it rather than fail.
    }
  }
  return { file, entries };
}

/** True when the JSONL is available for this session. */
function hasSource(sessionId) {
  return sessionFile(sessionId) !== undefined;
}

function numberOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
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
    return { messageId, timestamp, beforeMessageId: modelSystem.beforeMessageId ?? null, hash: String(raw.length), length: raw.length, sections: [], prompt: raw };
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
    hash: `${content.length}:${content.slice(0, 64)}`,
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
  const { file, entries } = readEntries(sessionId);
  return parseSessionDetails(entries, file ?? null);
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
        timestamp: Date.parse(entry.createdAt ?? "") || 0,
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

module.exports = { sessionsDir, sessionFile, hasSource, readEntries, readSessionDetails, parseSessionDetails, normalizeUsage, readStamp };