'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { auditEcosystem } = require('./audit-plugins.cjs');

const ROOT = path.resolve(__dirname, '..');
const SUITES = [
  'cn.star.user-profile',
  'eskwisit.llm-superagent',
  'in.memcode.memory',
  'io.github.czp0312.subscription-quota',
  'io.github.ldzhouquan.fast-browser',
  'io.github.muzimu217.usage-dashboard',
  'io.github.muzimu217.vision-kit',
  'io.github.xideadev.skill-hub',
  'local.pi-canvas',
  'local.pi-desktop-workbuddy',
  'local.pi-matt-workflow',
  'local.pi-trajectory',
  'local.pi.graph-dock',
  'local.pi.keypool',
  'pi.gitlens',
  'pi.thinkrail',
  'pi.workspace-file-guard',
];

let failed = 0;

console.log('\n=== Running workbench runtime tests ===');
const workbench = spawnSync(process.execPath, ['--test', path.join(ROOT, 'scripts', 'workbench.test.cjs'), path.join(ROOT, 'scripts', 'workbench-bridge.test.cjs'), path.join(ROOT, 'scripts', 'workbench-transport.test.cjs')], { cwd: ROOT, stdio: 'inherit' });
if (workbench.status !== 0) failed += 1;

for (const dir of SUITES) {
  const testDir = fs.existsSync(path.join(ROOT, dir, 'tests'))
    ? path.join(ROOT, dir, 'tests')
    : path.join(ROOT, dir, 'test');
  const testFiles = fs
    .readdirSync(testDir)
    .filter((f) => /\.test\.(js|cjs|mjs)$/.test(f))
    .map((f) => path.join(testDir, f));

  console.log(`\n=== Running ${dir} (${testFiles.length} test files) ===`);
  const res = spawnSync(process.execPath, ['--test', ...testFiles], {
    cwd: path.join(ROOT, dir),
    stdio: 'inherit',
  });
  if (res.status !== 0) {
    failed += 1;
  }
}

console.log('\n=== Running shared-module & ecosystem audit ===');
const audit = auditEcosystem(ROOT);
for (const mod of audit.sharedModules) {
  if (!mod.allInSync) {
    console.error(`FAIL: shared module ${mod.name} has out-of-sync copies`);
    failed += 1;
  } else {
    console.log(`PASS: ${mod.name} (${mod.targets.length} copies in sync)`);
  }
}

if (failed > 0) {
  console.error(`\n${failed} suite/audit check(s) failed.`);
  process.exit(1);
}
console.log('\nAll plugin test suites and shared-module checks passed!');
