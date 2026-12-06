'use strict';
const fs = require('node:fs');
const path = require('node:path');

function within(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}
function denied(target) {
  return Object.assign(new Error('Path escapes workspace: ' + target), { code: 'EACCES' });
}
function resolveInside(base, input = '') {
  if (typeof input !== 'string') throw new TypeError('Path must be a string');
  const root = path.resolve(base);
  const target = path.resolve(root, input);
  if (!within(root, target)) throw denied(input);
  const realRoot = fs.realpathSync(root);
  // Check every existing ancestor; do not follow a dangling or escaping link.
  let candidate = root;
  for (const part of path.relative(root, target).split(path.sep).filter(Boolean)) {
    candidate = path.join(candidate, part);
    try { fs.lstatSync(candidate); }
    catch (error) { if (error.code === 'ENOENT') break; throw error; }
    let real;
    try { real = fs.realpathSync(candidate); }
    catch (error) { if (error.code === 'ENOENT') throw denied(input); throw error; }
    if (!within(realRoot, real)) throw denied(input);
  }
  return target;
}

function rewriteBridgeCsp(html) {
  return html.replace(/<meta\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi, (tag) => {
    if (!/\bhttp-equiv\s*=\s*(?:"content-security-policy"|'content-security-policy'|content-security-policy)(?=\s|\/?>)/i.test(tag)) return tag;
    return tag.replace(/(\bcontent\s*=\s*)(["'])(.*?)\2/is, (all, prefix, quote, content) => {
      const directives = content.replace(/&#(?:39|x27);|&apos;/gi, "'").split(';').map((part) => part.trim()).filter(Boolean);
      const idx = directives.findIndex((part) => /^connect-src(?:\s|$)/i.test(part));
      const fallback = directives.find((part) => /^default-src(?:\s|$)/i.test(part));
      if (idx === -1 && !fallback) return all;
      const original = idx === -1 ? fallback : directives[idx];
      const sources = original.split(/\s+/).slice(1);
      if (sources.some((value) => value.toLowerCase() === "'self'")) return all;
      const next = ['connect-src', ...sources.filter((value) => value.toLowerCase() !== "'none'"), "'self'"].join(' ');
      if (idx === -1) directives.push(next); else directives[idx] = next;
      const updated = directives.join('; ');
      return prefix + quote + (quote === "'" ? updated.replace(/'/g, '&#39;') : updated) + quote;
    });
  });
}

async function emitScoped(record, storage, event, payload, onError = console.warn) {
  const pending = record.events.rawListeners(event).map(async (listener) => {
    try { await storage.run(record.pi, () => listener.call(record.events, payload)); }
    catch (error) { onError(error); }
  });
  await Promise.all(pending);
}

module.exports = { resolveInside, rewriteBridgeCsp, emitScoped };
