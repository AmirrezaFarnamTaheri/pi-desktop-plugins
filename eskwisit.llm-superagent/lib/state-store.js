"use strict";

const { fail } = require("./model-routing");
const MAX_STATE_BYTES = 16 * 1024 * 1024;

/** Native hosts sometimes return message-only filesystem errors. Only
 * recognized missing-path forms initialize state; unrelated errors fail closed.
 */
function isMissingPath(error) {
  if (error?.code === "ENOENT" || error?.code === "NOT_FOUND") return true;
  if (error?.code) return false;
  return /^(?:NOT_FOUND(?:\s*:|$)|ENOENT(?:\s*:|$)|(?:file|path|directory) not found(?:\s*:|$)|no such file or directory(?:[,\s:]|$))/i.test(String(error?.message ?? error ?? "").trim());
}

function createStateStore({ getPi, stateFile: STATE_FILE }) {
  const PREVIOUS_FILE = STATE_FILE + ".previous";
  const loaded = new WeakMap();
  /** The serialized state as it was loaded: a read-only call on a fresh workspace writes nothing. */
  const baseline = new WeakMap();
  const serialize = (state) => JSON.stringify(state, null, 1);
  function emptyState() {
    return { schema: 1, seq: 0, triggers: {}, dispositions: {}, threads: {}, tickets: {}, decisions: [], outbox: [] };
  }

  async function read(p) {
    try {
      const api = getPi().fs;
      if (typeof api.stat === "function") {
        const info = await api.stat(p);
        if (info?.isFile === false || info?.size > MAX_STATE_BYTES) throw new Error("Invalid state file size or type");
      }
      const text = await api.readText(p);
      if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > MAX_STATE_BYTES) throw new Error("Invalid state file");
      return text;
    } catch (error) {
      if (isMissingPath(error)) return null;
      fail("Cannot read workflow state or recovery copy; repair access before resuming.");
    }
  }

  function parse(text) {
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.schema !== 1 ||
          !Number.isSafeInteger(parsed.seq) || parsed.seq < 0) throw new Error("Invalid schema");
      for (const key of ["triggers", "dispositions", "threads", "tickets"]) {
        if (parsed[key] !== undefined && (!parsed[key] || typeof parsed[key] !== "object" || Array.isArray(parsed[key]))) throw new Error("Invalid map");
      }
      for (const key of ["decisions", "outbox"]) {
        if (parsed[key] !== undefined && !Array.isArray(parsed[key])) throw new Error("Invalid list");
      }
      return { ...emptyState(), ...parsed };
    } catch {
      fail("Workflow state is not valid JSON or uses an unsupported schema; preserve the file and inspect the .previous recovery copy before resuming.");
    }
  }

  async function loadState() {
    const text = await read(STATE_FILE);
    if (text === null && await read(PREVIOUS_FILE) !== null) {
      fail("Workflow state is missing but a .previous recovery copy exists. Inspect and restore it explicitly; refusing to initialize a new workflow.");
    }
    const state = text === null ? emptyState() : parse(text);
    loaded.set(state, text);
    baseline.set(state, serialize(state));
    return state;
  }

  async function writeVerified(p, text) {
    const api = getPi().fs;
    // The workbench exposes this optional capability. Existing native hosts
    // can still use writeText; the recovery copy is verified before replacement.
    const write = typeof api.writeTextAtomic === "function" ? api.writeTextAtomic : api.writeText;
    await write.call(api, p, text);
    if (await read(p) !== text) fail("Workflow state write did not verify; preserve the .previous recovery copy.");
  }

  async function saveState(state) {
    if (!loaded.has(state)) fail("Workflow state must be loaded before saving.");
    const expected = loaded.get(state);
    const current = await read(STATE_FILE);
    if (current !== expected) fail("Workflow state changed since it was loaded; reload before saving.", "STATE_CONFLICT");
    if (current === null && await read(PREVIOUS_FILE) !== null) fail("Workflow recovery copy appeared; inspect it before saving.");
    const next = serialize(state);
    if (Buffer.byteLength(next, "utf8") > MAX_STATE_BYTES) fail("Workflow state exceeds the size limit; preserve the current revision.");
    parse(next);
    if (next === current) return;
    try {
      // The first commit preserves its intended content, subsequent commits
      // retain the last verified revision. Never automatically roll back work.
      await writeVerified(PREVIOUS_FILE, current ?? next);
      if (await read(STATE_FILE) !== expected) fail("Workflow state changed during commit; reload before saving.", "STATE_CONFLICT");
      await writeVerified(STATE_FILE, next);
    } catch (e) {
      if (e && e.code === "STATE_CONFLICT") throw e;
      fail("Workflow state commit failed; inspect the primary and .previous recovery copy before resuming.");
    }
    loaded.set(state, next);
  }

  /**
   * A fresh workspace nothing has happened in yet: loading created the empty state and the caller has not
   * touched it, so a read-only call has nothing to commit and must not create the state file or a recovery copy.
   */
  function isUncommitted(state) {
    return loaded.has(state) && loaded.get(state) === null && baseline.get(state) === serialize(state);
  }

  const nextId = (state, prefix) => `${prefix}${++state.seq}`;
  async function readOrNull(p) {
    try { return await getPi().fs.readText(p); }
    catch { return null; }
  }

  return { emptyState, loadState, saveState, isUncommitted, nextId, readOrNull };
}

module.exports = { createStateStore, isMissingPath };
