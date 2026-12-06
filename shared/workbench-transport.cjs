'use strict';

const fail = (code, message) => Object.assign(new Error(message), { code });
const permission = (record, name) => {
  if (!record.manifest.permissions?.includes(name)) throw fail('PERMISSION_DENIED', 'Plugin lacks ' + name + ' permission');
};
const segment = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
function validTopic(value, pattern = false) {
  if (typeof value !== 'string' || !value || value.length > 128) return false;
  const parts = value.split('.');
  return parts.length <= 8 && parts.every((part, i) => segment.test(part) ||
    (pattern && (part === '*' || (part === '**' && i === parts.length - 1))));
}
function matchesTopic(pattern, topic) {
  if (!validTopic(pattern, true) || !validTopic(topic)) return false;
  const p = pattern.split('.'), t = topic.split('.');
  for (let i = 0; i < p.length; i++) {
    if (p[i] === '**') return t.length > i;
    if (t[i] === undefined || (p[i] !== '*' && p[i] !== t[i])) return false;
  }
  return p.length === t.length;
}
const allowedTopic = (patterns, topic) => Array.isArray(patterns) && patterns.some(p => matchesTopic(p, topic));

function createPluginBus({ run = (_record, callback) => callback(), onError = console.warn, now = Date.now } = {}) {
  const subscriptions = new Set(), rates = new Map();
  return {
    async subscribe(record, pattern, handler) {
      permission(record, 'bus.subscribe');
      if (!validTopic(pattern, true) || typeof handler !== 'function') throw fail('INVALID_ARGUMENT', 'Invalid bus subscription');
      const declared = record.manifest.contributes?.bus?.subscribe || [];
      if (!declared.includes(pattern) && !allowedTopic(declared, pattern)) throw fail('PERMISSION_DENIED', 'Bus subscription not declared: ' + pattern);
      if ([...subscriptions].filter(sub => sub.record.id === record.id).length >= 16) throw fail('LIMIT_EXCEEDED', 'Too many bus subscriptions');
      const subscription = { record, pattern, handler };
      subscriptions.add(subscription);
      return async () => { subscriptions.delete(subscription); };
    },
    async publish(record, topic, payload) {
      permission(record, 'bus.publish');
      if (!validTopic(topic)) throw fail('INVALID_ARGUMENT', 'Invalid bus topic');
      if (!allowedTopic(record.manifest.contributes?.bus?.publish, topic)) throw fail('PERMISSION_DENIED', 'Bus topic not declared: ' + topic);
      let encoded;
      try { encoded = JSON.stringify(payload ?? null); }
      catch { throw fail('INVALID_ARGUMENT', 'Bus payload is not serializable'); }
      if (typeof encoded !== 'string' || Buffer.byteLength(encoded) > 65536) throw fail('INVALID_ARGUMENT', 'Bus payload too large or invalid');
      const time = now();
      const last = rates.get(record.id);
      const rate = last && time - last.start < 10000 ? last : { start: time, count: 0 };
      if (++rate.count > 100) throw fail('RATE_LIMITED', 'Bus publish rate exceeded');
      rates.set(record.id, rate);
      const at = new Date(time).toISOString();
      let delivered = 0;
      for (const subscription of subscriptions) {
        if (subscription.record.id === record.id || !matchesTopic(subscription.pattern, topic)) continue;
        delivered++;
        const message = { topic, from: record.id, payload: payload == null ? undefined : JSON.parse(encoded), at };
        // Subscriber failures must not block or reject publication.
        void Promise.resolve().then(() => {
          if (subscriptions.has(subscription)) return run(subscription.record, () => subscription.handler(message));
        }).catch(error => onError(error));
      }
      return { ok: true, delivered };
    },
    remove(record) {
      for (const subscription of subscriptions) if (subscription.record.id === record.id) subscriptions.delete(subscription);
      rates.delete(record.id);
    },
  };
}

function allowedUrl(record, value) {
  let url;
  try { url = new URL(value); } catch { throw fail('INVALID_ARGUMENT', 'Invalid network URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw fail('INVALID_ARGUMENT', 'Only HTTP(S) URLs without credentials are supported');
  if (record.manifest.permissions?.includes('net.anyHost') && record.manifest.net?.anyHost === true) return url;
  const hostname = url.hostname.toLowerCase();
  const domains = record.manifest.net?.domains;
  const allowed = Array.isArray(domains) && domains.some(domain => {
    if (typeof domain !== 'string') return false;
    const d = domain.toLowerCase();
    if (d.startsWith('*.')) {
      const suffix = d.slice(2);
      return Boolean(suffix) && hostname.endsWith('.' + suffix);
    }
    return hostname === d;
  });
  if (!allowed) throw fail('PERMISSION_DENIED', 'Network host not declared: ' + hostname);
  return url;
}

async function boundedBody(response, limit) {
  const declared = response.headers.get('content-length');
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > limit) {
    await response.body?.cancel();
    throw fail('RESPONSE_TOO_LARGE', 'Network response exceeds size limit');
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader(), chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw fail('RESPONSE_TOO_LARGE', 'Network response exceeds size limit');
      }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks, size);
}

async function fetchForPlugin(record, input, init, transport = globalThis.fetch) {
  permission(record, 'net.fetch');
  const optionsForm = Boolean(input && typeof input === 'object' && typeof input.url === 'string');
  const options = optionsForm ? input : (init || {});
  let url = allowedUrl(record, optionsForm ? input.url : input);
  const redirect = options.redirect ?? 'follow';
  if (!['follow', 'manual', 'error'].includes(redirect)) throw fail('INVALID_ARGUMENT', 'Invalid redirect policy');
  let method = String(options.method || 'GET').toUpperCase(), body = options.body;
  const headers = new Headers(options.headers);
  const timeoutMs = Math.max(100, Math.min(120000, Number(options.timeoutMs) || 15000));
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const responseType = options.responseType ?? 'text';
  if (!['text', 'base64'].includes(responseType)) throw fail('INVALID_ARGUMENT', 'Invalid response type');
  const maxBytes = options.maxResponseBytes ?? 16 * 1024 * 1024;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 16 * 1024 * 1024) throw fail('INVALID_ARGUMENT', 'Invalid response limit');
  try {
    for (let hop = 0; ; hop++) {
      const response = await transport(url.href, { method, headers: new Headers(headers), body, signal, redirect: 'manual' });
      const isRedirect = [301, 302, 303, 307, 308].includes(response.status);
      const location = response.headers.get('location');
      if (isRedirect && redirect === 'error') {
        await response.body?.cancel();
        throw fail('REDIRECT_DISALLOWED', 'Network redirect refused');
      }
      if (isRedirect && redirect === 'follow' && location) {
        await response.body?.cancel();
        if (hop >= 5) throw fail('UNAVAILABLE', 'Too many network redirects');
        const next = allowedUrl(record, new URL(location, url).href);
        if (next.origin !== url.origin) {
          // Do not forward request credentials across origins even when both
          // hosts are allowlisted. Refuse non-idempotent cross-origin redirects.
          if (!['GET', 'HEAD'].includes(method) && [307, 308].includes(response.status)) throw fail('REDIRECT_DISALLOWED', 'Cross-origin redirect would forward a request body');
          for (const key of ['authorization', 'proxy-authorization', 'cookie', 'x-api-key', 'api-key']) headers.delete(key);
        }
        if ((response.status === 303 && method !== 'HEAD') || ([301, 302].includes(response.status) && method === 'POST')) {
          method = 'GET'; body = undefined;
          for (const key of ['content-length', 'content-type', 'content-encoding']) headers.delete(key);
        }
        if (body != null && next.origin !== url.origin) throw fail('REDIRECT_DISALLOWED', 'Cross-origin redirect would forward a request body');
        url = next;
        continue;
      }
      const bytes = await boundedBody(response, maxBytes);
      if (!optionsForm) {
        // Preserve the familiar Response API without returning an unbounded stream.
        const body = method === 'HEAD' || [204, 205, 304].includes(response.status) ? null : bytes;
        return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
      }
      const bodyText = responseType === 'base64' ? '' : bytes.toString('utf8');
      const result = {
        status: response.status, statusText: response.statusText, ok: response.ok,
        headers: Object.fromEntries(response.headers.entries()), bodyText,
        text: async () => bodyText, json: async () => JSON.parse(bodyText),
      };
      if (responseType === 'base64') Object.assign(result, {
        bodyBase64: bytes.toString('base64'), contentType: response.headers.get('content-type') || 'application/octet-stream',
        byteLength: bytes.length,
      });
      return result;
    }
  } catch (error) {
    if (timeout.aborted) throw fail('TIMEOUT', 'Network request timed out');
    throw error;
  }
}

module.exports = { createPluginBus, matchesTopic, fetchForPlugin };
