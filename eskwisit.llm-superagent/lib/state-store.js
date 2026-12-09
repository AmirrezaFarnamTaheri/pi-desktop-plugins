"use strict";

const { fail } = require("./model-routing");

function createStateStore({ getPi, stateFile: STATE_FILE }) {
  function emptyState() {
    return { schema: 1, seq: 0, triggers: {}, dispositions: {}, threads: {}, tickets: {}, decisions: [], outbox: [] };
  }
  async function loadState() {
    let text = null;
    try {
      text = await getPi().fs.readText(STATE_FILE);
    } catch (error) {
      // Only a positively identified absent file permits initialization.
      if (error?.code === "ENOENT" || error?.code === "NOT_FOUND") return emptyState();
      fail("Cannot read workflow state; repair access before resuming.");
    }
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
      fail("Workflow state is not valid JSON or uses an unsupported schema; preserve the file and repair it before resuming.");
    }
  }
  async function saveState(state) {
    await getPi().fs.writeText(STATE_FILE, JSON.stringify(state, null, 1));
  }
  const nextId = (state, prefix) => `${prefix}${++state.seq}`;

  async function readOrNull(p) {
    try {
      return await getPi().fs.readText(p);
    } catch {
      return null;
    }
  }


  return { emptyState, loadState, saveState, nextId, readOrNull };
}

module.exports = { createStateStore };
