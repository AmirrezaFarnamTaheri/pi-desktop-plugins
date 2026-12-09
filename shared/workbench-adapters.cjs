'use strict';

function createCompletionAdapter(env = process.env, fetchImpl = globalThis.fetch) {
  const endpoint = env.PI_WORKBENCH_LLM_URL;
  const model = env.PI_WORKBENCH_LLM_MODEL;
  const key = model ? 'workbench/' + model : null;
  let url, configError;
  if (endpoint && model) {
    try {
      url = new URL(endpoint);
      const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
      if (url.username || url.password || (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))) {
        throw new Error('Use HTTPS or a local HTTP endpoint without URL credentials');
      }
    } catch (error) { configError = error.message; }
  }
  const enabled = Boolean(endpoint && model && url && !configError);
  const apiKey = env.PI_WORKBENCH_LLM_API_KEY;
  const timeoutMs = Math.max(1000, Math.min(120000, Number(env.PI_WORKBENCH_LLM_TIMEOUT_MS) || 30000));
  return {
    enabled,
    models() { return enabled ? [{ key, id: model, provider: 'workbench', name: model, isDefault: true }] : []; },
    async complete(request = {}) {
      if (!enabled) throw new Error(configError || 'Configure PI_WORKBENCH_LLM_URL and PI_WORKBENCH_LLM_MODEL first');
      if (request.modelKey && request.modelKey !== key) throw new Error('Requested model is not configured in the workbench');
      if (!Array.isArray(request.messages) || request.messages.length === 0 || request.messages.length > 200) throw new Error('Invalid completion messages');
      const messages = request.messages.map((message) => {
        if (!message || !['user', 'assistant', 'system'].includes(message.role) || typeof message.content !== 'string') {
          throw new Error('Workbench completion supports text messages only');
        }
        return { role: message.role, content: message.content };
      });
      if (typeof request.system === 'string' && request.system) messages.unshift({ role: 'system', content: request.system });
      if (Buffer.byteLength(JSON.stringify(messages)) > 1024 * 1024) throw new Error('Completion context exceeds 1 MiB');
      const headers = { 'Content-Type': 'application/json' };
      if (apiKey) headers.Authorization = 'Bearer ' + apiKey;
      const response = await fetchImpl(url.href, { method: 'POST', headers, redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs), body: JSON.stringify({ model, messages, stream: false }) });
      if (!response.ok) throw new Error('Configured model returned HTTP ' + response.status);
      const output = await response.json();
      const text = output?.choices?.[0]?.message?.content;
      if (typeof text !== 'string' || !text.trim()) throw new Error('Configured model returned no text');
      const usage = output.usage || {};
      const number = (value) => Number.isFinite(value) && value >= 0 ? value : undefined;
      return { ok: true, text, modelKey: key, usage: {
        inputTokens: number(usage.prompt_tokens), outputTokens: number(usage.completion_tokens),
        totalTokens: number(usage.total_tokens), cacheReadTokens: number(usage.prompt_tokens_details?.cached_tokens),
        reasoningTokens: number(usage.completion_tokens_details?.reasoning_tokens),
      } };
    },
  };
}

const CDP_METHODS = new Set(['Runtime.evaluate', 'Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Input.insertText', 'DOM.getBoxModel', 'Target.getTargetInfo']);
function createBrowserAdapter({ enabled = false, loadPlaywright = () => require('playwright') } = {}) {
  let runtime;
  async function getRuntime() {
    if (!enabled) throw new Error('Browser adapter is disabled; set PI_WORKBENCH_BROWSER=1 and install Playwright Chromium');
    if (!runtime) {
      runtime = (async () => {
        let playwright;
        try { playwright = loadPlaywright(); }
        catch { throw new Error('Playwright is not installed; run npm install --no-save playwright and npx playwright install chromium'); }
        const browser = await playwright.chromium.launch({ headless: true });
        try {
          const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: 'block' });
          const page = await context.newPage();
          const cdp = await context.newCDPSession(page);
          return { browser, page, cdp };
        } catch (error) { await browser.close(); throw error; }
      })().catch((error) => { runtime = undefined; throw error; });
    }
    return runtime;
  }
  return {
    enabled,
    async navigate({ url } = {}) {
      const target = new URL(url);
      if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) throw new Error('Only HTTP(S) browser URLs without credentials are supported');
      const { page } = await getRuntime();
      await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: 30000 });
      return { ok: true, url: page.url() };
    },
    async cdp({ method, params = {} } = {}) {
      if (!CDP_METHODS.has(method)) throw new Error('Unsupported CDP method: ' + method);
      if (method === "Target.getTargetInfo" && Object.keys(params).length) throw new Error("Only the attached target can be inspected");
      const { cdp } = await getRuntime();
      return cdp.send(method, params);
    },
    async close() {
      if (!runtime) return;
      const current = runtime;
      runtime = undefined;
      try { await (await current).browser.close(); } catch {}
    },
  };
}

// A queue per session keeps concurrent prompts from using inconsistent history.
function createSessionPromptQueue({ store, completion, onTurn = async () => {}, onTurnError = (error) => console.warn('[workbench] Turn listener failed:', error.message) }) {
  const queues = new Map();
  return function prompt({ sessionId, content } = {}) {
    if (!completion.enabled) return Promise.reject(new Error('No workbench completion adapter configured'));
    if (!store.get(sessionId)) return Promise.reject(new Error('Unknown workbench session'));
    if (typeof content !== 'string' || !content.trim() || content.length > 100000) return Promise.reject(new Error('Invalid session prompt'));
    const previous = queues.get(sessionId) || Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      const history = store.listMessages({ sessionId, order: 'desc', limit: 50 }).items.reverse()
        .filter((message) => ['user', 'assistant'].includes(message.role))
        .map(({ role, content }) => ({ role, content: String(content) }));
      const startedAt = Date.now();
      const output = await completion.complete({ messages: [...history, { role: 'user', content }] });
      const endedAt = Date.now();
      const user = store.append(sessionId, { role: 'user', origin: 'user', content, createdAt: startedAt });
      const assistant = store.append(sessionId, { role: 'assistant', origin: 'assistant', content: output.text, createdAt: endedAt }, {
        usage: output.usage, responseDurationMs: endedAt - startedAt,
        modelId: completion.models()[0]?.id, providerId: 'workbench',
      });
      // A listener may enqueue and await another prompt for this same session.
      // Do not hold the serialization queue open while notifying subscribers.
      void Promise.resolve().then(() => onTurn({ sessionId, user, assistant, startedAt, endedAt, usage: output.usage, modelKey: output.modelKey })).catch(onTurnError);
      return { ok: true, accepted: true, sessionId, messageId: assistant.id };
    });
    queues.set(sessionId, next);
    const clear = () => { if (queues.get(sessionId) === next) queues.delete(sessionId); };
    next.then(clear, clear);
    return next;
  };
}

module.exports = { createCompletionAdapter, createBrowserAdapter, createSessionPromptQueue };
