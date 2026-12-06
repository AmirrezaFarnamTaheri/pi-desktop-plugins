'use strict';

const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { AsyncLocalStorage } = require('node:async_hooks');
const { auditEcosystem } = require('./scripts/audit-plugins.cjs');
const { resolveInside, rewriteBridgeCsp, emitScoped } = require('./shared/workbench-runtime.cjs');
const { createSessionStore } = require('./shared/workbench-sessions.cjs');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.PI_WORKBENCH_HOST || '127.0.0.1';
const WORKSPACE_ROOT = path.resolve(__dirname);
const TMP_DATA_ROOT = path.resolve(process.env.PI_WORKBENCH_DATA_DIR || path.join(os.tmpdir(), 'pi-desktop-workbench-data'));
fs.mkdirSync(TMP_DATA_ROOT, { recursive: true });

// Global workbench appearance & host state
const hostState = {
  theme: process.env.PI_THEME === 'dark' ? 'dark' : 'light',
  locale: process.env.PI_LOCALE || 'en',
  toasts: [],
};
const hostEvents = new EventEmitter();
hostEvents.setMaxListeners(50);

// Realistic sample sessions & usage turns so Usage Dashboard and Trajectory render rich visualizations
const SAMPLE_NOW = Date.now();
const DAY_MS = 86_400_000;
const SAMPLE_SESSIONS = [
  {
    sessionId: 'sess-workbench-001',
    title: 'Migrate pi-desktop-plugins to Web Workbench',
    projectId: 'pi-desktop-plugins',
    workspacePath: WORKSPACE_ROOT,
    createdAt: SAMPLE_NOW - 3 * 3600_000,
    updatedAt: SAMPLE_NOW - 300_000,
    providerId: 'google',
    modelId: 'gemini-2.5-pro',
  },
  {
    sessionId: 'sess-graph-002',
    title: 'Audit dependency graph & spec validation',
    projectId: 'pi-desktop-plugins',
    workspacePath: WORKSPACE_ROOT,
    createdAt: SAMPLE_NOW - 2 * DAY_MS,
    updatedAt: SAMPLE_NOW - 2 * DAY_MS + 1800_000,
    providerId: 'anthropic',
    modelId: 'claude-3-7-sonnet',
  },
  {
    sessionId: 'sess-canvas-003',
    title: 'Build interactive architecture TSX canvas',
    projectId: 'pi-desktop-plugins',
    workspacePath: WORKSPACE_ROOT,
    createdAt: SAMPLE_NOW - 5 * DAY_MS,
    updatedAt: SAMPLE_NOW - 5 * DAY_MS + 2400_000,
    providerId: 'openai',
    modelId: 'gpt-4.1',
  },
];

const SAMPLE_MESSAGES = {
  'sess-workbench-001': [
    {
      id: 'm1',
      role: 'user',
      content: 'Inspect all 19 plugins in this repository and build a host runtime shim so their UIs can run in the browser.',
      createdAt: SAMPLE_NOW - 3 * 3600_000,
      origin: 'user',
    },
    {
      id: 'm2',
      role: 'assistant',
      content: 'Scanning plugin manifests and `main.js` entrypoints across the workspace to map the `pi.*` host contract.',
      createdAt: SAMPLE_NOW - 3 * 3600_000 + 4000,
      origin: 'assistant',
    },
    {
      id: 'm3',
      role: 'tool',
      tool: { name: 'fs.glob', callId: 'call_1', status: 'ok', args: { pattern: '*/manifest.json' } },
      content: 'Found 19 plugin manifests (12 with UI panels/views, 7 agent-tool/skill extensions).',
      createdAt: SAMPLE_NOW - 3 * 3600_000 + 7000,
      origin: 'tool',
    },
    {
      id: 'm4',
      role: 'assistant',
      content: 'Implemented AsyncLocalStorage-isolated `globalThis.pi` context, static HTML bridge injection, and Express server on port 3000.',
      createdAt: SAMPLE_NOW - 3 * 3600_000 + 22000,
      origin: 'assistant',
    },
  ],
  'sess-graph-002': [
    {
      id: 'g1',
      role: 'user',
      content: 'Run spec validation and inspect workspace dependency edges.',
      createdAt: SAMPLE_NOW - 2 * DAY_MS,
      origin: 'user',
    },
    {
      id: 'g2',
      role: 'assistant',
      content: 'Running `spec_validate` and scanning JS/TS imports in the repository.',
      createdAt: SAMPLE_NOW - 2 * DAY_MS + 5000,
      origin: 'assistant',
    },
  ],
  'sess-canvas-003': [
    {
      id: 'c1',
      role: 'user',
      content: 'Create an interactive architecture diagram canvas.',
      createdAt: SAMPLE_NOW - 5 * DAY_MS,
      origin: 'user',
    },
    {
      id: 'c2',
      role: 'assistant',
      content: 'Compiled `architecture.tsx` via the sandboxed Canvas compiler.',
      createdAt: SAMPLE_NOW - 5 * DAY_MS + 9000,
      origin: 'assistant',
    },
  ],
};

function buildSampleTurns() {
  const models = [
    { providerId: 'google', modelId: 'gemini-2.5-pro' },
    { providerId: 'anthropic', modelId: 'claude-3-7-sonnet' },
    { providerId: 'openai', modelId: 'gpt-4.1' },
    { providerId: 'google', modelId: 'gemini-2.5-flash' },
  ];
  const turns = [];
  for (let day = 0; day < 21; day++) {
    const count = day === 0 ? 4 : ((day * 7) % 5);
    for (let j = 0; j < count; j++) {
      const m = models[(day + j) % models.length];
      const sess = SAMPLE_SESSIONS[(day + j) % SAMPLE_SESSIONS.length];
      const endedAt = SAMPLE_NOW - day * DAY_MS - j * 1800_000 - 120_000;
      const startedAt = endedAt - (6000 + ((day + j) % 4) * 3500);
      turns.push({
        turnId: `turn-sample-${day}-${j}`,
        sessionId: sess.sessionId,
        sessionTitle: sess.title,
        projectId: 'pi-desktop-plugins',
        providerId: m.providerId,
        modelId: m.modelId,
        startedAt,
        endedAt,
        inputTokens: 1800 + ((day * 431 + j * 917) % 6400),
        outputTokens: 650 + ((day * 211 + j * 509) % 2800),
        cacheReadTokens: 1200 + ((day * 173 + j * 313) % 4000),
        cacheWriteTokens: (day + j) % 3 === 0 ? 480 : 0,
        reasoningTokens: (day + j) % 2 === 0 ? 420 + (j * 110) : 0,
      });
    }
  }
  return turns.sort((a, b) => b.endedAt - a.endedAt);
}

const SAMPLE_TURNS = buildSampleTurns();
const sessionStore = createSessionStore(SAMPLE_SESSIONS, SAMPLE_MESSAGES);

// AsyncLocalStorage gives each plugin its own isolated `globalThis.pi` even across async calls
const piStorage = new AsyncLocalStorage();
let fallbackPi = null;
if (!Object.getOwnPropertyDescriptor(globalThis, 'pi')?.get) {
  Object.defineProperty(globalThis, 'pi', {
    configurable: true,
    enumerable: true,
    get() {
      return piStorage.getStore() || fallbackPi;
    },
    set(v) {
      fallbackPi = v;
    },
  });
}

function safeResolveInside(baseDir, relPath) {
  return resolveInside(baseDir, String(relPath || '').replace(/^\/+/, ''));
}

function globToRegex(pattern) {
  let pat = String(pattern || '').replace(/\\/g, '/').replace(/^\/+/, '');
  let re = '^';
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i];
    if (ch === '*') {
      if (pat[i + 1] === '*') {
        if (pat[i + 2] === '/') {
          re += '(?:.+/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else if ('^$.|+()[]{}'.includes(ch)) {
      re += '\\' + ch;
    } else {
      re += ch;
    }
  }
  re += '$';
  return new RegExp(re);
}

function walkRelFiles(baseDir, relDir, out, limit = 5000) {
  if (out.length >= limit) return;
  const full = safeResolveInside(baseDir, relDir);
  let entries;
  try {
    entries = fs.readdirSync(full, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (out.length >= limit) break;
    if (e.name === 'node_modules' || e.name === '.git' || e.name === 'dist') continue;
    const childRel = relDir ? `${relDir}/${e.name}` : e.name;
    if (e.isDirectory()) {
      walkRelFiles(baseDir, childRel, out, limit);
    } else if (e.isFile()) {
      out.push(childRel);
    }
  }
}

function resolveWorkspaceTarget(workspaceRoot, rel) {
  return resolveInside(workspaceRoot, rel);
}

function createHostFs(workspaceRoot) {
  return {
    async list(rel = '') {
      const target = resolveWorkspaceTarget(workspaceRoot, rel);
      const entries = await fs.promises.readdir(target, { withFileTypes: true });
      const results = [];
      for (const entry of entries) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        const full = path.join(target, entry.name);
        let st = null;
        try {
          st = await fs.promises.stat(resolveInside(workspaceRoot, full));
        } catch {
          continue;
        }
        const cleanRel = path.relative(workspaceRoot, target).split(path.sep).join('/');
        const relPath = cleanRel ? `${cleanRel}/${entry.name}` : entry.name;
        results.push({
          name: entry.name,
          path: relPath,
          isDirectory: entry.isDirectory(),
          size: st.size,
          mtimeMs: st.mtimeMs,
        });
      }
      return results;
    },
    async glob(pattern) {
      const all = [];
      walkRelFiles(workspaceRoot, '', all, 5000);
      const regex = globToRegex(pattern);
      return all.filter((p) => regex.test(p));
    },
    async stat(rel) {
      const target = resolveWorkspaceTarget(workspaceRoot, rel);
      const st = await fs.promises.stat(target);
      return {
        size: st.size,
        isDirectory: st.isDirectory(),
        isFile: st.isFile(),
        mtimeMs: st.mtimeMs,
      };
    },
    async readText(rel) {
      const target = resolveWorkspaceTarget(workspaceRoot, rel);
      return fs.promises.readFile(target, 'utf8');
    },
    async readRange(rel, start = 0, length = 65536) {
      const target = resolveWorkspaceTarget(workspaceRoot, rel);
      const fh = await fs.promises.open(target, 'r');
      try {
        const buf = Buffer.alloc(Math.max(0, Math.min(length, 10 * 1024 * 1024)));
        const { bytesRead } = await fh.read(buf, 0, buf.length, Math.max(0, start));
        return { bytes: buf.subarray(0, bytesRead) };
      } finally {
        await fh.close();
      }
    },
    async writeText(rel, content) {
      const target = resolveWorkspaceTarget(workspaceRoot, rel);
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      await fs.promises.writeFile(target, String(content), 'utf8');
    },
    async remove(rel) {
      const target = resolveWorkspaceTarget(workspaceRoot, rel);
      await fs.promises.unlink(target);
    },
    async reveal(targetPath) {
      return { ok: true, revealed: targetPath };
    },
  };
}

// Discover all plugins in the workspace
function discoverPlugins() {
  const plugins = new Map();
  const entries = fs.readdirSync(WORKSPACE_ROOT, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === 'node_modules' || entry.name === 'public' || entry.name.startsWith('.')) continue;
    const dir = path.join(WORKSPACE_ROOT, entry.name);
    const manifestPath = path.join(dir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) continue;
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      console.warn(`[workbench] Invalid manifest in ${entry.name}:`, err.message);
      continue;
    }

    const id = manifest.id || entry.name;
    const dataDir = path.join(TMP_DATA_ROOT, id);
    fs.mkdirSync(dataDir, { recursive: true });

    // Initialize settings from manifest defaults, then overlay persisted settings.json
    const settings = {};
    if (Array.isArray(manifest.contributes?.settings)) {
      for (const s of manifest.contributes.settings) {
        if (s && s.key && Object.prototype.hasOwnProperty.call(s, 'default')) {
          settings[s.key] = s.default;
        }
      }
    }
    const persistedSettingsPath = path.join(dataDir, 'settings.json');
    if (fs.existsSync(persistedSettingsPath)) {
      try {
        const saved = JSON.parse(fs.readFileSync(persistedSettingsPath, 'utf8'));
        if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
          Object.assign(settings, saved);
        }
      } catch {
        /* ignore corrupt settings cache */
      }
    }

    const record = {
      id,
      dirName: entry.name,
      dir,
      manifest,
      dataDir,
      settings,
      loaded: false,
      loadingPromise: null,
      loadError: null,
      mod: null,
      commands: new Map(),
      tools: new Map(),
      services: new Map(),
      serviceStates: new Map(),
      events: new EventEmitter(),
      bus: new EventEmitter(),
      lastActions: [],
    };

    record.pi = createPluginPi(record);
    plugins.set(id, record);
  }
  return plugins;
}

function dispatchPluginEvent(record, event, payload) {
  return emitScoped(record, piStorage, event, payload, (error) => console.warn('[workbench] Plugin event failed:', record.id, event, error));
}

function updatePluginSettings(record, next) {
  if (next && typeof next === 'object' && !Array.isArray(next)) {
    const updated = { ...record.settings, ...next };
    try {
      const settingsPath = path.join(record.dataDir, 'settings.json');
      const tmpPath = `${settingsPath}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(updated, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpPath, settingsPath);
    } catch (err) {
      console.warn(`[workbench] Failed persisting settings for ${record.id}:`, err.message);
      throw err;
    }
    record.settings = updated;
    void dispatchPluginEvent(record, 'plugin:settingsChanged', { ...record.settings });
  }
  return { ...record.settings };
}

function pushToast(record, message, level = 'info') {
  const entry = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    pluginId: record.id,
    message: String(message || ''),
    level,
    at: Date.now(),
  };
  hostState.toasts.unshift(entry);
  if (hostState.toasts.length > 20) hostState.toasts.length = 20;
  hostEvents.emit('toast', entry);
}

function createPluginPi(record) {
  const hostFs = createHostFs(WORKSPACE_ROOT);
  return {
    app: {
      runtime: 'workbench',
      async getAppearance() {
        return {
          theme: hostState.theme,
          base: hostState.theme,
          locale: hostState.locale,
        };
      },
      async getLocale() {
        return hostState.locale;
      },
    },
    workspace: {
      async get() {
        return {
          path: WORKSPACE_ROOT,
          name: 'pi-desktop-plugins',
        };
      },
    },
    plugin: {
      getDataPath() {
        return record.dataDir;
      },
      getManifest() {
        return record.manifest;
      },
      async getSettings() {
        return { ...record.settings };
      },
      async setSettings(next) {
        return updatePluginSettings(record, next);
      },
    },
    commands: {
      async register(cmd) {
        if (cmd && cmd.id) record.commands.set(cmd.id, cmd);
      },
      async unregister(id) {
        record.commands.delete(id);
      },
    },
    agent: {
      async registerTool(tool) {
        if (tool && tool.name) record.tools.set(tool.name, tool);
      },
      async unregisterTool(name) {
        record.tools.delete(name);
      },
      async complete() {
        return {
          text: '',
          ok: false,
          error: 'Agent completion is disabled in standalone workbench mode.',
        };
      },
    },
    ui: {
      async showToast(message, level = 'info') {
        pushToast(record, message, level);
      },
      async openPanel(opts = {}) {
        const payload = { type: 'openPanel', opts, at: Date.now() };
        record.lastActions.push(payload);
        if (record.loaded) hostEvents.emit('navigate', { pluginId: record.id, ...payload });
      },
      async revealView(opts = {}) {
        const payload = { type: 'revealView', opts, at: Date.now() };
        record.lastActions.push(payload);
        if (record.loaded) hostEvents.emit('navigate', { pluginId: record.id, ...payload });
      },
    },
    shell: {
      async openExternal(url) {
        record.lastActions.push({ type: 'openExternal', url, at: Date.now() });
        pushToast(record, `External URL requested: ${url}`, 'info');
      },
    },
    events: {
      on(event, fn) {
        record.events.on(event, fn);
      },
      off(event, fn) {
        record.events.off(event, fn);
      },
      emit(event, payload) {
        void dispatchPluginEvent(record, event, payload);
      },
    },
    services: {
      async register(svc) {
        if (svc && svc.id) {
          record.services.set(svc.id, svc);
          if (!record.serviceStates.has(svc.id)) {
            record.serviceStates.set(svc.id, { running: false, error: null });
          }
        }
      },
      async unregister(id) {
        record.services.delete(id);
        record.serviceStates.delete(id);
      },
    },
    fs: hostFs,
    net: {
      async fetch(input, init) {
        const isOptionsObj = input && typeof input === 'object' && !(input instanceof URL) && typeof input.url === 'string';
        const url = isOptionsObj ? input.url : input;
        const fetchInit = isOptionsObj
          ? {
              method: input.method || 'GET',
              headers: input.headers,
              body: input.body,
              signal: input.timeoutMs ? AbortSignal.timeout(input.timeoutMs) : undefined,
            }
          : init;
        const res = await globalThis.fetch(url, fetchInit);
        if (!isOptionsObj) return res;
        const bodyText = await res.text();
        const headerObj = {};
        res.headers.forEach((v, k) => {
          headerObj[k.toLowerCase()] = v;
        });
        return {
          ok: res.ok,
          status: res.status,
          statusText: res.statusText,
          headers: headerObj,
          bodyText,
          text: async () => bodyText,
          json: async () => JSON.parse(bodyText),
        };
      },
    },
    models: {
      async list() {
        return [
          { key: 'google/gemini-2.5-pro', id: 'gemini-2.5-pro', provider: 'google', name: 'Gemini 2.5 Pro' },
          { key: 'anthropic/claude-3-7-sonnet', id: 'claude-3-7-sonnet', provider: 'anthropic', name: 'Claude 3.7 Sonnet' },
          { key: 'openai/gpt-4.1', id: 'gpt-4.1', provider: 'openai', name: 'GPT-4.1' },
        ];
      },
    },
    session: {
      async list() { return sessionStore.list(); },
      async get({ sessionId } = {}) { return sessionStore.get(sessionId); },
      async getActive() { return sessionStore.getActive(); },
      async listMessages(args) { return sessionStore.listMessages(args); },
      async getLog({ sessionId } = {}) { return sessionStore.getLog(sessionId); },
      async getLogStamp({ sessionId } = {}) { return sessionStore.getLogStamp(sessionId); },
    },
    usage: {
      async listTurns({ sessionId, fromMs, toMs, cursor, limit = 250 } = {}) {
        let filtered = SAMPLE_TURNS;
        if (sessionId) filtered = filtered.filter((t) => t.sessionId === sessionId);
        if (typeof fromMs === 'number') filtered = filtered.filter((t) => t.endedAt >= fromMs);
        if (typeof toMs === 'number') filtered = filtered.filter((t) => t.endedAt <= toMs);
        const offset = cursor ? Number(cursor) || 0 : 0;
        const slice = filtered.slice(offset, offset + limit);
        const nextCursor = offset + limit < filtered.length ? String(offset + limit) : null;
        return { turns: slice, nextCursor };
      },
    },
    bus: {
      publish(topic, payload) {
        record.bus.emit(topic, payload);
      },
    },
    browser: {
      async navigate() {
        return { ok: false, error: 'Browser automation requires PI-Desktop host.' };
      },
      async cdp() {
        return { ok: false, error: 'CDP requires PI-Desktop host.' };
      },
    },
    desktop: {
      async listOperations() {
        return [
          { id: 'agent/prompt', description: 'Send prompt text to a bound host session' },
        ];
      },
      async invoke(req = {}) {
        const op = String(req?.operation || '');
        const args = Array.isArray(req?.args) ? req.args : [];
        if (op === 'agent/prompt') {
          const payload = args[0] || {};
          record.lastActions.push({ type: 'desktop.invoke', operation: op, payload, at: Date.now() });
          const snippet = String(payload.content || '').replace(/\s+/g, ' ').trim().slice(0, 80);
          pushToast(record, `Sent to session ${String(payload.sessionId || '').slice(-8)}: ${snippet}`, 'info');
          return { ok: true, accepted: true };
        }
        throw new Error(`Unsupported desktop operation: ${op}`);
      },
    },
  };
}

const plugins = discoverPlugins();

async function ensurePluginLoaded(record) {
  if (record.loaded) return record;
  if (record.loadingPromise) return record.loadingPromise;

  record.loadingPromise = (async () => {
    const mainRel = record.manifest.main || 'main.js';
    const mainPath = safeResolveInside(record.dir, mainRel);
    if (!fs.existsSync(mainPath)) {
      record.loaded = true;
      return record;
    }
    try {
      await piStorage.run(record.pi, async () => {
        const mod = require(mainPath);
        record.mod = mod;
        const loader = typeof mod.onLoad === 'function' ? mod.onLoad : typeof mod.activate === 'function' ? mod.activate : null;
        if (loader) {
          await loader(record.pi);
        }
      });
      record.loaded = true;
      record.loadError = null;
    } catch (err) {
      record.loadError = err instanceof Error ? err.message : String(err);
      console.error(`[workbench] Failed loading ${record.id}:`, err);
    } finally {
      record.loadingPromise = null;
    }
    return record;
  })();

  return record.loadingPromise;
}

function serializePlugin(record) {
  const m = record.manifest;
  const views = [];
  if (m.ui && m.ui.panel) {
    views.push({
      id: '__panel__',
      title: (typeof m.ui.title === 'object' ? m.ui.title[hostState.locale] || m.ui.title.en : m.ui.title) || m.name,
      path: m.ui.panel,
      kind: 'panel',
    });
  }
  if (Array.isArray(m.contributes?.views)) {
    for (const v of m.contributes.views) {
      const viewPath = v.html || v.entry || v.path;
      if (!viewPath) continue;
      if (views.some((existing) => existing.path === viewPath)) continue;
      views.push({
        id: v.id || viewPath,
        title: (typeof v.title === 'object' ? v.title[hostState.locale] || v.title.en : v.title) || v.name || m.name,
        path: viewPath,
        kind: 'view',
      });
    }
  }


  const skills = Array.isArray(m.contributes?.skills) ? m.contributes.skills : [];
  const manifestTools = Array.isArray(m.contributes?.agentTools) ? m.contributes.agentTools : [];
  const manifestCommands = Array.isArray(m.contributes?.commands) ? m.contributes.commands : [];

  return {
    id: record.id,
    dirName: record.dirName,
    name: m.i18n?.[hostState.locale]?.name || m.i18n?.en?.name || m.name || record.id,
    version: m.version || '0.0.0',
    description: m.i18n?.[hostState.locale]?.description || m.i18n?.en?.description || m.description || '',
    author: m.author || 'community',
    categories: m.categories || [],
    permissions: m.permissions || [],
    views,
    commands: manifestCommands.map((c) => ({
      id: c.id,
      title: c.title,
      registered: record.commands.has(c.id),
    })),
    tools: manifestTools.map((t) => ({
      name: t.name,
      description: t.description,
      risk: t.risk || 'low',
      schema: t.schema || {},
      registered: record.tools.has(t.name),
    })),
    skills,
    agentExtensions: Array.isArray(m.contributes?.agentExtensions) ? m.contributes.agentExtensions : [],
    services: (Array.isArray(m.contributes?.services) ? m.contributes.services : []).map((s) => ({
      id: s.id,
      label: s.label || s.id,
      registered: record.services.has(s.id),
      running: Boolean(record.serviceStates.get(s.id)?.running),
      error: record.serviceStates.get(s.id)?.error || null,
    })),
    settingsSchema: Array.isArray(m.contributes?.settings) ? m.contributes.settings : [],
    settings: record.settings,
    loaded: record.loaded,
    loadError: record.loadError,
  };
}

const app = express();
app.use(express.json({ limit: '4mb' }));

// Serve workbench client files
app.use(express.static(path.join(WORKSPACE_ROOT, 'public')));

// Server-Sent Events stream for real-time toasts & UI navigation
app.get('/api/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  });
  res.write('retry: 3000\n\n');

  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const onToast = (entry) => send('toast', entry);
  const onNavigate = (nav) => send('navigate', nav);
  const onSession = (event) => send('session', event);

  hostEvents.on('toast', onToast);
  hostEvents.on('navigate', onNavigate);
  hostEvents.on('session', onSession);
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 25_000);
  heartbeat.unref?.();

  req.on('close', () => {
    clearInterval(heartbeat);
    hostEvents.off('toast', onToast);
    hostEvents.off('navigate', onNavigate);
    hostEvents.off('session', onSession);
  });
});

// Host appearance & notifications API
app.get('/api/appearance', (_req, res) => {
  res.json({
    theme: hostState.theme,
    base: hostState.theme,
    locale: hostState.locale,
    toasts: hostState.toasts,
  });
});

app.post('/api/appearance', (req, res) => {
  const { theme, locale } = req.body || {};
  if (theme === 'light' || theme === 'dark') hostState.theme = theme;
  if (typeof locale === 'string' && locale.trim()) hostState.locale = locale.trim();
  const payload = {
    theme: hostState.theme,
    base: hostState.theme,
    locale: hostState.locale,
  };
  for (const rec of plugins.values()) {
    if (rec.loaded) void dispatchPluginEvent(rec, 'appearance:changed', payload);
  }
  res.json(payload);
});

async function publishSessionEvent(event, payload) {
  hostEvents.emit('session', { event, payload });
  await Promise.all([...plugins.values()].filter((record) => record.loaded)
    .map((record) => dispatchPluginEvent(record, event, payload)));
}

app.get('/api/sessions', (_req, res) => res.json({
  sessions: sessionStore.list(), active: sessionStore.getActive(), source: 'workbench-demo',
}));
app.post('/api/sessions/activate', async (req, res) => {
  try {
    const { changed, session } = sessionStore.activate(req.body?.sessionId);
    if (changed) await publishSessionEvent('session:activated', { ...session });
    res.json({ ok: true, session, changed });
  } catch (error) {
    res.status(404).json({ ok: false, error: error.message });
  }
});

// Ecosystem audit report
app.get('/api/audit', (_req, res) => {
  const report = auditEcosystem(WORKSPACE_ROOT);
  report.plugins = report.plugins.map((item) => {
    const rec = plugins.get(item.id);
    return {
      ...item,
      loaded: Boolean(rec?.loaded),
      loadError: rec?.loadError || null,
    };
  });
  res.json(report);
});

// List all discovered plugins
app.get('/api/plugins', (_req, res) => {
  const list = [...plugins.values()].map(serializePlugin);
  list.sort((a, b) => {
    const aUi = a.views.length > 0 ? 0 : 1;
    const bUi = b.views.length > 0 ? 0 : 1;
    return aUi - bUi || a.name.localeCompare(b.name);
  });
  res.json({
    workspace: WORKSPACE_ROOT,
    sessions: sessionStore.list(),
    activeSessionId: sessionStore.getActive()?.sessionId || null,
    appearance: { theme: hostState.theme, base: hostState.theme, locale: hostState.locale },
    plugins: list,
    toasts: hostState.toasts,
  });
});

// Explicitly load/activate a plugin
app.post('/api/plugins/:id/load', async (req, res) => {
  const record = plugins.get(req.params.id);
  if (!record) return res.status(404).json({ ok: false, error: 'Plugin not found' });
  await ensurePluginLoaded(record);
  res.json({ ok: !record.loadError, plugin: serializePlugin(record), toasts: hostState.toasts });
});

// Start or stop a plugin service
app.post('/api/plugins/:id/service', async (req, res) => {
  const record = plugins.get(req.params.id);
  if (!record) return res.status(404).json({ ok: false, error: 'Plugin not found' });
  await ensurePluginLoaded(record);
  const serviceId = req.body?.serviceId;
  const action = req.body?.action === 'stop' ? 'stop' : 'start';
  const svc = record.services.get(serviceId);
  if (!svc) return res.status(404).json({ ok: false, error: `Service ${serviceId} not registered` });
  try {
    if (action === 'start' && typeof svc.start === 'function') {
      await piStorage.run(record.pi, () => svc.start());
      record.serviceStates.set(serviceId, { running: true, error: null });
    } else if (action === 'stop' && typeof svc.stop === 'function') {
      await piStorage.run(record.pi, () => svc.stop());
      record.serviceStates.set(serviceId, { running: false, error: null });
    }
    res.json({ ok: true, plugin: serializePlugin(record), toasts: hostState.toasts });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    record.serviceStates.set(serviceId, { running: false, error: msg });
    res.status(500).json({ ok: false, error: msg, plugin: serializePlugin(record) });
  }
});

// Simulate before_agent_start, tool_call, and agent_end on a plugin's agentExtensions
app.post('/api/plugins/:id/extension-test', async (req, res) => {
  const record = plugins.get(req.params.id);
  if (!record) return res.status(404).json({ ok: false, error: 'Plugin not found' });
  const exts = Array.isArray(record.manifest.contributes?.agentExtensions) ? record.manifest.contributes.agentExtensions : [];
  if (!exts.length) return res.status(400).json({ ok: false, error: 'Plugin has no agentExtensions' });

  const requestedHook = typeof req.body?.hook === 'string' ? req.body.hook : 'all';
  const basePrompt = typeof req.body?.systemPrompt === 'string'
    ? req.body.systemPrompt
    : 'You are a helpful coding assistant.';
  const simToolName = typeof req.body?.toolName === 'string' ? req.body.toolName : 'bash';
  const simToolArgs = req.body?.toolArgs && typeof req.body.toolArgs === 'object'
    ? req.body.toolArgs
    : { command: 'echo hello' };
  const simMessages = Array.isArray(req.body?.messages)
    ? req.body.messages
    : [
        { role: 'user', content: 'Review repository architecture and update docs.' },
        { role: 'assistant', content: 'Inspected modules and updated documentation cleanly.' },
      ];
  const results = [];

  for (const rel of exts) {
    const full = safeResolveInside(record.dir, rel);
    if (!fs.existsSync(full)) {
      results.push({ file: rel, error: 'Extension file missing' });
      continue;
    }
    try {
      const hooks = new Map();
      const mockExtPi = {
        on(evt, fn) {
          if (!hooks.has(evt)) hooks.set(evt, []);
          hooks.get(evt).push(fn);
        },
        registerTool() {},
        registerCommand() {},
        sendMessage() {},
      };
      const prevSkillHubDir = process.env.PI_SKILL_HUB_DATA_DIR;
      if (record.id === 'io.github.xideadev.skill-hub') {
        process.env.PI_SKILL_HUB_DATA_DIR = record.dataDir;
      }
      try {
        let mod;
        if (full.endsWith('.mjs')) {
          const urlMod = require('node:url');
          const imported = await import(urlMod.pathToFileURL(full).href);
          mod = imported.default || imported;
        } else {
          mod = require(full);
          if (mod && typeof mod.default === 'function') mod = mod.default;
        }
        if (typeof mod === 'function') {
          await mod(mockExtPi);
        }

        const extCtx = { cwd: WORKSPACE_ROOT, sessionId: sessionStore.getActive()?.sessionId };
        const entry = {
          file: rel,
          eventsRegistered: [...hooks.keys()],
        };

        if (requestedHook === 'all' || requestedHook === 'before_agent_start') {
          const handlers = hooks.get('before_agent_start') || [];
          let output = null;
          const promptSections = {};
          for (const fn of handlers) {
            const r = await fn(
              { systemPrompt: basePrompt, promptSections, systemPromptOptions: { sections: promptSections } },
              extCtx,
            );
            if (r !== undefined) output = r;
          }
          entry.beforeAgentStartResult = output;
          entry.promptSections = promptSections;
        }

        if (requestedHook === 'all' || requestedHook === 'tool_call') {
          const handlers = hooks.get('tool_call') || [];
          const decisions = [];
          for (const fn of handlers) {
            const r = await fn(
              { toolName: simToolName, input: simToolArgs, toolCallId: `sim-${Date.now()}` },
              extCtx,
            );
            if (r !== undefined) decisions.push(r);
          }
          entry.toolCallResult = {
            toolName: simToolName,
            blocked: decisions.some((d) => Boolean(d && d.block)),
            decisions,
          };
        }

        if (requestedHook === 'all' || requestedHook === 'agent_end') {
          const handlers = hooks.get('agent_end') || [];
          const outputs = [];
          for (const fn of handlers) {
            const r = await fn({ messages: simMessages }, extCtx);
            if (r !== undefined) outputs.push(r);
          }
          entry.agentEndResult = { invoked: handlers.length, outputs };
        }

        results.push(entry);
      } finally {
        if (record.id === 'io.github.xideadev.skill-hub') {
          if (prevSkillHubDir === undefined) delete process.env.PI_SKILL_HUB_DATA_DIR;
          else process.env.PI_SKILL_HUB_DATA_DIR = prevSkillHubDir;
        }
      }
    } catch (err) {
      results.push({ file: rel, error: err instanceof Error ? err.message : String(err) });
    }
  }
  res.json({ ok: true, results });
});

// Update plugin settings
app.post('/api/plugins/:id/settings', async (req, res) => {
  const record = plugins.get(req.params.id);
  if (!record) return res.status(404).json({ ok: false, error: 'Plugin not found' });
  await ensurePluginLoaded(record);
  const next = req.body && typeof req.body === 'object' ? req.body : {};
  try {
    await record.pi.plugin.setSettings(next);
    res.json({ ok: true, settings: record.settings, plugin: serializePlugin(record) });
  } catch (error) {
    res.status(500).json({ ok: false, error: 'Could not persist plugin settings: ' + error.message });
  }
});

// Execute a registered command
app.post('/api/plugins/:id/command', async (req, res) => {
  const record = plugins.get(req.params.id);
  if (!record) return res.status(404).json({ ok: false, error: 'Plugin not found' });
  await ensurePluginLoaded(record);
  const cmdId = req.body?.commandId;
  const cmd = record.commands.get(cmdId);
  if (!cmd || typeof cmd.run !== 'function') {
    return res.status(404).json({ ok: false, error: `Command ${cmdId} is not registered or runnable` });
  }
  try {
    const result = await piStorage.run(record.pi, () => cmd.run());
    res.json({ ok: true, result, actions: record.lastActions.slice(-5), toasts: hostState.toasts });
  } catch (err) {
    res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

// Execute a registered agentTool
app.post('/api/plugins/:id/tool', async (req, res) => {
  const record = plugins.get(req.params.id);
  if (!record) return res.status(404).json({ ok: false, error: 'Plugin not found' });
  await ensurePluginLoaded(record);
  const toolName = req.body?.name;
  const args = req.body?.args || {};
  const tool = record.tools.get(toolName);
  if (!tool || typeof tool.execute !== 'function') {
    return res.status(404).json({ ok: false, error: `Tool ${toolName} is not registered` });
  }
  try {
    const result = await piStorage.run(record.pi, () => tool.execute(args, { workspacePath: WORKSPACE_ROOT, sessionId: sessionStore.getActive()?.sessionId }));
    res.json({ ok: true, result, toasts: hostState.toasts });
  } catch (err) {
    res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

// Read a plugin skill markdown file
app.get('/api/plugins/:id/skill', (req, res) => {
  const record = plugins.get(req.params.id);
  if (!record) return res.status(404).json({ ok: false, error: 'Plugin not found' });
  const rel = String(req.query.path || '');
  try {
    const target = safeResolveInside(record.dir, rel);
    if (!fs.existsSync(target)) return res.status(404).json({ ok: false, error: 'Skill file not found' });
    const content = fs.readFileSync(target, 'utf8');
    res.json({ ok: true, path: rel, content });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// Main RPC bridge endpoint invoked by window.pluginBridge.invoke() in plugin iframes
app.post('/api/plugins/:id/invoke', async (req, res) => {
  const record = plugins.get(req.params.id);
  if (!record) return res.status(404).json({ ok: false, error: 'Plugin not found' });

  const { channel, payload } = req.body || {};
  if (!channel || typeof channel !== 'string') {
    return res.status(400).json({ ok: false, error: 'Channel is required' });
  }

  await ensurePluginLoaded(record);

  // Built-in host bridge channels
  try {
    switch (channel) {
      case 'app.getAppearance':
        return res.json({
          theme: hostState.theme,
          base: hostState.theme,
          locale: hostState.locale,
        });
      case 'app.getLocale':
        return res.json(hostState.locale);
      case 'session.getActive':
        return res.json(sessionStore.getActive());
      case 'plugin.getSettings':
        return res.json({ ...record.settings });
      case 'plugin.setSettings':
        return res.json(updatePluginSettings(record, payload));
      case 'clipboard.writeText':
        return res.json({ ok: true });
      case 'shell.openExternal':
        pushToast(record, `Open URL: ${payload?.url || ''}`, 'info');
        return res.json({ ok: true });
      case 'ui.showToast':
        pushToast(record, payload?.message || '', payload?.level || 'info');
        return res.json({ ok: true });
      case 'ui.openPanel':
      case 'ui.revealView': {
        const action = { type: channel, payload, at: Date.now() };
        record.lastActions.push(action);
        hostEvents.emit('navigate', { pluginId: record.id, action: channel, opts: payload || {}, at: action.at });
        return res.json({ ok: true });
      }
      default:
        break;
    }

    // Plugin-owned RPC handler
    const handler = record.mod?.onPanelInvoke;
    if (typeof handler !== 'function') {
      return res.status(400).json({ ok: false, error: `Plugin ${record.id} does not implement onPanelInvoke for ${channel}` });
    }

    const result = await piStorage.run(record.pi, () => handler(channel, payload || {}));
    return res.json(result === undefined ? { ok: true } : result);
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

// Serve plugin static files and inject the bridge script into HTML views
app.use('/plugins/:id', async (req, res, next) => {
  const record = plugins.get(req.params.id);
  if (!record) return res.status(404).send('Plugin not found');

  let relPath = decodeURIComponent(req.path || '/').replace(/^\/+/, '');
  if (!relPath) {
    relPath = record.manifest.ui?.panel || record.manifest.contributes?.views?.[0]?.html || 'index.html';
  }

  let filePath;
  try {
    filePath = safeResolveInside(record.dir, relPath);
  } catch {
    return res.status(403).send('Forbidden');
  }

  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    return res.status(404).send('File not found');
  }

  // Ensure plugin backend is loaded when its view is opened
  if (filePath.endsWith('.html') || filePath.endsWith('.htm')) {
    await ensurePluginLoaded(record);
    let html = fs.readFileSync(filePath, 'utf8');
    html = rewriteBridgeCsp(html);
    const bridgeTag = `<script src="/__pi-bridge.js?pluginId=${encodeURIComponent(record.id)}"></script>`;
    if (/<head[^>]*>/i.test(html)) {
      html = html.replace(/<head[^>]*>/i, (m) => `${m}\n  ${bridgeTag}`);
    } else {
      html = `${bridgeTag}\n${html}`;
    }
    res.type('text/html; charset=utf-8').send(html);
    return;
  }

  res.sendFile(filePath);
});

app.listen(PORT, HOST, () => {
  console.log(`PI-Desktop Plugins Workbench listening on http://${HOST}:${PORT}`);
  console.log(`Discovered ${plugins.size} plugins in ${WORKSPACE_ROOT}`);
});
