'use strict';
const { randomUUID } = require('node:crypto');

function createSessionStore(sessions, messages) {
  const rows = new Map();
  for (const meta of sessions) {
    const sessionId = meta.sessionId;
    const items = (messages[sessionId] || []).map((message) => ({
      ...message, createdAt: new Date(message.createdAt).toISOString(),
    }));
    const log = items.map((message, index) => {
      const blocks = [{ type: 'text', text: String(message.content || '') }];
      const details = {};
      if (message.role === 'assistant') {
        // Explicit demo enrichment, not measured provider telemetry.
        details.responseDurationMs = 1200 + index * 250;
        details.modelId = meta.modelId;
        details.providerId = meta.providerId;
        details.modelSystem = { version: 1, messageJson: JSON.stringify({
          content: 'Illustrative workbench system prompt.',
          sections: { workbench: 'Illustrative workbench system prompt.' },
        }) };
      }
      if (message.tool) blocks.push({ type: 'tool_call', ...message.tool, durationMs: 350, result: message.content });
      return { type: 'message', id: message.id, role: message.role, createdAt: message.createdAt, blocks, meta: details, sample: true };
    });
    rows.set(sessionId, {
      meta: { ...meta, source: 'workbench-demo', sample: true, createdAt: new Date(meta.createdAt).toISOString(), updatedAt: new Date(meta.updatedAt).toISOString() },
      items, log, revision: Date.now(),
    });
  }
  let activeId = rows.keys().next().value || null;
  const requireRow = (id) => {
    const row = rows.get(id);
    if (!row) throw Object.assign(new Error('Unknown workbench session'), { code: 'NOT_FOUND' });
    return row;
  };
  return {
    list: () => [...rows.values()].map(({ meta }) => structuredClone(meta)),
    get: (id) => rows.has(id) ? structuredClone(rows.get(id).meta) : null,
    getActive: () => activeId ? structuredClone(rows.get(activeId).meta) : null,
    activate(id) {
      const row = requireRow(id);
      const changed = activeId !== id;
      activeId = id;
      return { changed, session: structuredClone(row.meta) };
    },
    listMessages({ sessionId, limit = 500, cursor, order = 'asc' } = {}) {
      const row = requireRow(sessionId);
      const items = order === 'desc' ? [...row.items].reverse() : row.items;
      const offset = cursor == null ? 0 : Number(cursor);
      const size = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 500)));
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid message cursor');
      return { items: structuredClone(items.slice(offset, offset + size)), nextCursor: offset + size < items.length ? String(offset + size) : null };
    },
    getLogStamp(sessionId) {
      const row = requireRow(sessionId);
      return { size: row.log.length, mtimeMs: row.revision };
    },
    getLog(sessionId) {
      const row = requireRow(sessionId);
      return { entries: structuredClone(row.log), stamp: this.getLogStamp(sessionId) };
    },
    append(sessionId, message, metadata = {}) {
      const row = requireRow(sessionId);
      const item = { id: randomUUID(), ...message, createdAt: new Date(message.createdAt || Date.now()).toISOString() };
      row.items.push(item);
      row.log.push({ type: 'message', id: item.id, role: item.role, createdAt: item.createdAt,
        blocks: [{ type: 'text', text: item.content }], meta: metadata, sample: false });
      row.meta.updatedAt = item.createdAt;
      row.revision = Math.max(Date.now(), row.revision + 1);
      return structuredClone(item);
    },
  };
}

module.exports = { createSessionStore };
