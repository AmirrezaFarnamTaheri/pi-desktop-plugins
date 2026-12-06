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
    } catch {
      return emptyState();
    }
    try {
      return { ...emptyState(), ...JSON.parse(text) };
    } catch {
      fail(`${STATE_FILE} is not valid JSON; fix or remove it`);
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
