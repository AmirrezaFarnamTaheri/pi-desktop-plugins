'use strict';

/**
 * What the extension puts into a turn, and what it refuses to let a tool do.
 *
 * - The write guard matched only `.agents/skills`, while the store scans five
 *   global roots, so Write/Edit/Bash could bypass the skill_manage quality gate
 *   on every other root.
 * - Direct-injected skills were pasted verbatim: no size cap (up to 128 KiB per
 *   skill) and no statement of where the text came from.
 * - The injected index told the model to "Call `Skill`", a tool name this host
 *   does not necessarily expose.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'skillhub-inject-'));
const HOME = path.join(ROOT, 'home');
const DATA = path.join(ROOT, 'data');
const WS = path.join(ROOT, 'workspace');
for (const dir of [HOME, DATA, WS]) fs.mkdirSync(dir, { recursive: true });
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.PI_SKILL_HUB_DATA_DIR = DATA;

const extension = require('../src/extension.js');

const BIG_MARKER = 'TAIL-MARKER-YOU-SHOULD-NOT-SEE';
const BIG_BODY = `${'Filler body text for a very long mandatory skill. '.repeat(1200)}${BIG_MARKER}\n`;
const SKILL_DIR = path.join(WS, '.agents', 'skills', 'big');
const SKILL_FILE = path.join(SKILL_DIR, 'SKILL.md');
fs.mkdirSync(SKILL_DIR, { recursive: true });
fs.writeFileSync(
  SKILL_FILE,
  ['---', 'name: big', 'description: use when the mandatory skill loads.', '---', '', '# Big', '', BIG_BODY].join('\n'),
  'utf8',
);
assert.ok(fs.statSync(SKILL_FILE).size > 55 * 1024, 'the fixture skill is not large enough to test a cap');

function facade() {
  const hooks = new Map();
  const pi = {
    on(event, handler) {
      if (!hooks.has(event)) hooks.set(event, []);
      hooks.get(event).push(handler);
    },
    agent: { async registerTool() {} },
    plugin: {
      async getDataPath() {
        return DATA;
      },
      async getSettings() {
        return {};
      },
    },
  };
  return { pi, hooks };
}

extension(facade().pi);

/** Every root the store itself scans must be write-protected. */
const GUARDED = [
  path.join('~', '.agents', 'skills', 'demo', 'SKILL.md'),
  path.join('~', '.agent', 'skills', 'demo', 'SKILL.md'),
  path.join('~', 'agent', 'skills', 'demo', 'SKILL.md'),
  path.join('~', 'agent', 'skill', 'demo', 'SKILL.md'),
  path.join('~', '.pi', 'agent', 'skills', 'demo', 'SKILL.md'),
  path.join(WS, '.agents', 'skills', 'demo', 'SKILL.md'),
  path.join(WS, '.agent', 'skills', 'demo', 'SKILL.md'),
];

test('the write guard covers every skill root the store scans', () => {
  const { pi, hooks } = facade();
  extension(pi);
  const guard = hooks.get('tool_call')[0];

  for (const target of GUARDED) {
    for (const toolName of ['write', 'edit', 'strreplace']) {
      const result = guard({ toolName, input: { path: target, content: 'x' } });
      assert.equal(result && result.block, true, `${toolName} was allowed to write ${target}`);
    }
    const bash = guard({ toolName: 'bash', input: { command: `echo hacked >> "${target}"` } });
    assert.equal(bash && bash.block, true, `bash was allowed to append to ${target}`);
  }

  const outside = guard({ toolName: 'write', input: { path: path.join(WS, 'src', 'app.js'), content: 'x' } });
  assert.equal(outside, undefined, 'a write outside the skill roots was blocked');
});

test('a mandatory skill is capped and marked with its provenance', async () => {
  fs.writeFileSync(
    path.join(DATA, 'config.json'),
    JSON.stringify(
      { schemaVersion: 1, enabledSkills: {}, directInjections: { big: true }, projectBindings: {}, sessionBindings: {} },
      null,
      2,
    ),
    'utf8',
  );
  const { pi, hooks } = facade();
  extension(pi);
  const prompt = (await hooks.get('before_agent_start')[0](
    { systemPrompt: 'BASE PROMPT', prompt: 'anything' },
    { cwd: WS, sessionId: 'session-1' },
  )).systemPrompt;

  assert.match(prompt, /# Active Mandatory Skills/);
  assert.match(prompt, /verbatim/i, 'the injected block does not say where the text comes from');
  assert.match(prompt, /truncated/i, 'an oversized skill was injected whole');
  assert.doesNotMatch(prompt, new RegExp(BIG_MARKER), 'the tail of an oversized skill was injected anyway');
  assert.ok(prompt.length < 48 * 1024, `the injected prompt is ${prompt.length} bytes`);

  fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({ schemaVersion: 1 }, null, 2), 'utf8');
});

test('the injected index does not name a tool the host may not expose', async () => {
  const { pi, hooks } = facade();
  extension(pi);
  fs.mkdirSync(path.join(WS, '.agents', 'skills', 'small'), { recursive: true });
  fs.writeFileSync(
    path.join(WS, '.agents', 'skills', 'small', 'SKILL.md'),
    ['---', 'name: small', 'description: use when the small skill loads.', '---', '', '# Small', ''].join('\n'),
    'utf8',
  );

  const prompt = (await hooks.get('before_agent_start')[0](
    { systemPrompt: 'BASE PROMPT', prompt: 'anything' },
    { cwd: WS, sessionId: 'session-2' },
  )).systemPrompt;

  assert.match(prompt, /# Available Skills \(Skill Hub\)/);
  assert.match(prompt, /`small`/);
  assert.doesNotMatch(prompt, /Call `Skill`/, 'the prompt names a host-dependent tool');
});
