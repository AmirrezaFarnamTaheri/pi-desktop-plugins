'use strict';

/**
 * `restoreSkill` trusts `usage[name].archive_path` from disk. `writeSupportFile`
 * already refuses a target outside the skills root (`assertInsideLearned`), but
 * the restore path renamed whatever the JSON pointed at into the skills dir — a
 * hand-edited or hostile usage.json could move an arbitrary directory in.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'skillhub-restore-'));
const learningStore = require('../src/learning-store.js');

/** A body that clears the create-time quality gate (>= 800 chars, all sections). */
const LONG_BODY = [
  '---',
  'name: deploy-check',
  'description: Verify production deployment checks cleanly.',
  '---',
  '',
  '# Deploy Check',
  'Runs repeatable verification steps before and after deploying services to production environments, including staging clusters, canary rollouts and blue/green cutovers.',
  '',
  '## When to Use',
  'Use when deploying a service, checking rollout status, or verifying health endpoints. Do not use for local unit tests or for a plain build that never leaves the machine.',
  '',
  '## Procedure',
  '1. Run `npm run build` and verify exit code 0.',
  '2. Inspect `/healthz` for HTTP 200 JSON `{ "ok": true }`.',
  '3. Run `npm test` and archive the test artifacts cleanly.',
  '4. Repeat smoke checks across all active endpoints with deterministic headers and payloads.',
  '5. Confirm database migrations applied and server logs report zero unhandled rejections during startup and warmup.',
  '6. Check the published revision on the CDN, not just the local build artefact, before announcing the rollout to anyone.',
  '',
  '## Pitfalls',
  '- HTTP 200 HTML error pages masquerading as JSON responses: always validate the Content-Type header.',
  '- A green build with a stale deployment artefact: check the published revision, not only the exit code.',
  '',
  '## Verification',
  'Confirm `npm test` exits 0, `/healthz` returns JSON, and the staging rollout reports the expected revision.',
  '',
  'Additional deterministic checklist notes for repeatable deployment verification across environments and continuous integration runners, including the rollback rehearsal that has to happen before the production cutover window opens.',
].join('\n');

test('restoreSkill refuses an archive_path outside the skills root', () => {
  const root = path.join(ROOT, 'skills');
  const outside = path.join(ROOT, 'outside', 'stolen');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'SKILL.md'), LONG_BODY, 'utf8');

  learningStore.atomicWrite(
    path.join(learningStore.metaDir(root), 'usage.json'),
    JSON.stringify(
      { stolen: { created_by: 'agent', archived_at: new Date().toISOString(), archive_path: outside } },
      null,
      2,
    ),
  );

  assert.throws(
    () => learningStore.restoreSkill(root, 'stolen'),
    /archive|outside|escape|skills directory/i,
    'an archive path outside the skills root was renamed in',
  );
  assert.equal(fs.existsSync(path.join(root, 'stolen')), false, 'the outside directory was moved into the skills root');
  assert.equal(fs.existsSync(path.join(outside, 'SKILL.md')), true, 'the outside directory was disturbed');
});

test('restoreSkill still restores a real archive in .skill-learning/archive', () => {
  const root = path.join(ROOT, 'skills-ok');
  fs.mkdirSync(root, { recursive: true });

  learningStore.createSkill(root, { name: 'deploy-check', content: LONG_BODY, createdBy: 'agent' });
  const archived = learningStore.archiveSkill(root, 'deploy-check');
  const restored = learningStore.restoreSkill(root, 'deploy-check');

  assert.equal(restored.ok, true);
  assert.equal(restored.path, path.join(root, 'deploy-check', 'SKILL.md'));
  assert.equal(fs.existsSync(archived.archived), false);
});

test.after(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});
