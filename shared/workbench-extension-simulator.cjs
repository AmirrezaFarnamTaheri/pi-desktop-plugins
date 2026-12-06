'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork } = require('node:child_process');
const { resolveInside } = require('./workbench-runtime.cjs');

const MAX_FIXTURE_BYTES = 1024 * 1024;
const MAX_CALLS = 100;
const HOOKS = new Set(['all', 'before_agent_start', 'tool_call', 'agent_end']);

function runExtensionSimulation(extension, input = {}, options = {}) {
  const hook = input.hook || 'all';
  if (!HOOKS.has(hook)) throw new Error('Unsupported simulation hook');
  const calls = input.calls ?? [{ toolName: input.toolName || 'bash', input: input.toolArgs || { command: 'echo hello' } }];
  if (!Array.isArray(calls) || calls.length > MAX_CALLS || calls.some((c) => !c || typeof c.toolName !== 'string')) {
    throw new Error('Invalid simulation calls (maximum 100)');
  }
  const fixtures = input.fixtures ?? {};
  if (!fixtures || typeof fixtures !== 'object' || Array.isArray(fixtures) || Object.keys(fixtures).length > 32) throw new Error('Invalid fixtures');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-workbench-sim-'));
  const workspace = path.join(root, 'workspace'), home = path.join(root, 'home'), data = path.join(root, 'data');
  try {
    for (const dir of [workspace, home, data]) fs.mkdirSync(dir);
    let bytes = 0;
    for (const [name, content] of Object.entries(fixtures)) {
      if (typeof content !== 'string' || path.isAbsolute(name)) throw new Error('Fixtures must be relative text files');
      bytes += Buffer.byteLength(content);
      if (bytes > MAX_FIXTURE_BYTES) throw new Error('Fixture size limit exceeded');
      const target = resolveInside(workspace, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, { encoding: 'utf8', mode: 0o600 });
    }
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
  const env = {};
  for (const key of ['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'COMSPEC', 'LANG', 'LC_ALL']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_CACHE_HOME: home, TMPDIR: root, TEMP: root, TMP: root,
    PI_SKILL_HUB_DATA_DIR: data });
  return new Promise((resolve, reject) => {
    let child, outcome, timer, settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { fs.rmSync(root, { recursive: true, force: true }); }
      catch (cleanupError) { if (!error) error = cleanupError; }
      if (error) reject(error); else resolve(result);
    };
    try {
      child = fork(path.join(__dirname, 'workbench-extension-worker.cjs'), [], {
        cwd: workspace, env, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
    } catch (error) { finish(error); return; }
    timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish(new Error('Extension simulation timed out'));
    }, options.timeoutMs ?? 15000);
    child.once('message', (message) => { if (!outcome) outcome = message; });
    child.once('error', (error) => {
      try { child.kill('SIGKILL'); } catch {}
      finish(error);
    });
    child.once('exit', (code) => {
      if (!outcome || outcome.error) finish(new Error(outcome?.error || 'Extension worker exited (' + code + ')'));
      else finish(null, outcome.result);
    });
    child.send({
      extension: path.resolve(extension), workspace, sessionId: input.sessionId || 'simulation',
      hook, calls, systemPrompt: input.systemPrompt || 'You are a helpful coding assistant.',
      messages: Array.isArray(input.messages) ? input.messages : [],
    }, (error) => { if (error) { try { child.kill('SIGKILL'); } catch {} finish(error); } });
  });
}
module.exports = { runExtensionSimulation };
