'use strict';

const fs = require('node:fs');
const path = require('node:path');

const SHARED_TARGETS = [
  {
    name: 'lexical.cjs',
    canonical: 'shared/lexical.cjs',
    copies: ['io.github.xideadev.skill-hub/src/lexical.cjs', 'local.pi.graph-dock/shared/lexical.cjs'],
  },
  {
    name: 'durable-file.cjs',
    canonical: 'shared/durable-file.cjs',
    copies: ['cn.star.user-profile/src/durable-file.cjs', 'local.pi.keypool/lib/durable-file.cjs', 'io.github.czp0312.subscription-quota/lib/durable-file.cjs'],
  },
  {
    name: 'privacy.cjs',
    canonical: 'shared/privacy.cjs',
    copies: ['cn.star.user-profile/src/privacy.cjs', 'local.pi.graph-dock/shared/privacy.cjs'],
  },
  {
    name: 'git-runner.js',
    canonical: 'shared/git-runner.js',
    copies: ['pi.gitlens/git-runner.cjs', 'local.pi.graph-dock/shared/git.cjs'],
  },
  {
    name: 'appearance.js',
    canonical: 'shared/appearance.js',
    copies: [
      'io.github.xideadev.skill-hub/renderer/appearance.js',
      'pi.gitlens/renderer/appearance.js',
      'pi.thinkrail/renderer/appearance.js',
      'io.github.muzimu217.usage-dashboard/renderer/appearance.js',
      'io.github.czp0312.subscription-quota/views/appearance.js',
      'local.pi.graph-dock/views/appearance.js',
    ],
  },
  {
    name: 'appearance-boot.js',
    canonical: 'shared/appearance-boot.js',
    copies: [
      'io.github.xideadev.skill-hub/renderer/appearance-boot.js',
      'pi.gitlens/renderer/appearance-boot.js',
      'pi.thinkrail/renderer/appearance-boot.js',
      'io.github.muzimu217.usage-dashboard/renderer/appearance-boot.js',
      'io.github.czp0312.subscription-quota/views/appearance-boot.js',
      'local.pi.graph-dock/views/appearance-boot.js',
    ],
  },
  {
    name: 'prompt-compose.js',
    canonical: 'shared/prompt-compose.js',
    copies: [
      'io.github.xideadev.skill-hub/src/prompt-compose.js',
      'cn.star.user-profile/src/prompt-compose.js',
    ],
  },
  {
    // Not under shared/: the reference implementation belongs to the plugin that
    // documents it, and fast-browser needs the same file because plugins install
    // independently and cannot require across plugin directories.
    name: 'confirm.cjs',
    canonical: 'pi.workspace-file-guard/lib/confirm.cjs',
    copies: ['io.github.ldzhouquan.fast-browser/lib/confirm.cjs'],
  },
];

const OVERLAP_GROUPS = [
  {
    id: 'provider-key-quota',
    title: 'Provider Keys, OAuth & Quota Monitoring',
    plugins: ['local.pi.keypool', 'io.github.czp0312.subscription-quota', 'local.pi-desktop-workbuddy'],
    summary:
      'keypool rotates multi-key API pools with rate-limit probing; subscription-quota tracks OAuth subscription usage (Codex/Claude/Copilot); pi-desktop-workbuddy pools WorkBuddy desktop sign-ins across CN and Global gateways.',
    recommendation:
      'Distinct credential types (API keys vs OAuth subscriptions vs WorkBuddy desktop tokens), managed side-by-side in the workbench.',
  },
  {
    id: 'workflow-orchestration',
    title: 'Workflow Gates, Specs & Multi-Agent Orchestration',
    plugins: ['pi.thinkrail', 'local.pi-matt-workflow', 'eskwisit.llm-superagent'],
    summary:
      'thinkrail enforces spec-graph gates (workflow-rule.mjs) with 11 workflow skills; pi-matt-workflow ships 25+ engineering/productivity skills; llm-superagent orchestrates multi-worker sub-agents (superagent-guard.js).',
    recommendation:
      'Be mindful when enabling both thinkrail and llm-superagent tool_call guards simultaneously on the same workspace.',
  },
  {
    id: 'git-codebase-analysis',
    title: 'Git Status & Codebase Inspection',
    plugins: ['pi.gitlens', 'local.pi.graph-dock'],
    summary:
      'Both use the synchronized canonical Git runner and NUL-delimited status parser. gitlens focuses on history/diff/branches/blame; graph-dock renders dependency graphs and change impact.',
    recommendation:
      'Both are safe to run side-by-side; safety invariants align with shared/git-runner.js.',
  },
  {
    id: 'memory-vs-profile',
    title: 'Persistent Memory & User Profile',
    plugins: ['in.memcode.memory', 'cn.star.user-profile'],
    summary:
      'memcode.memory stores external cloud semantic memories via MEMCODE_API_KEY; cn.star.user-profile maintains local workspace markdown profile facts via before_agent_start prompt composition.',
    recommendation:
      'Complementary local vs cloud stores; keep modular.',
  },
  {
    id: 'usage-vs-trajectory',
    title: 'Usage Metrics & Session Trajectory',
    plugins: ['io.github.muzimu217.usage-dashboard', 'local.pi-trajectory'],
    summary:
      'usage-dashboard aggregates multi-month token/cost heatmaps via pi.usage.listTurns; pi-trajectory projects a single session timeline with tool concurrency and JSONL replay.',
    recommendation:
      'Complementary macro analytics vs per-session debugging views.',
  },
];

function stripBlockComments(text) {
  return String(text || '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

function auditEcosystem(workspaceRoot = path.resolve(__dirname, '..')) {
  const dirs = fs
    .readdirSync(workspaceRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(workspaceRoot, d.name, 'manifest.json')))
    .map((d) => d.name)
    .sort();

  const plugins = [];
  for (const dir of dirs) {
    const pluginDir = path.join(workspaceRoot, dir);
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'manifest.json'), 'utf8'));
    const hasLicense = Boolean(manifest.license) || fs.existsSync(path.join(pluginDir, 'LICENSE'));
    const hasI18nEn = Boolean(manifest.i18n?.en);
    const hasI18nZh = Boolean(manifest.i18n?.['zh-CN']);
    const hasTests = fs.existsSync(path.join(pluginDir, 'tests')) || fs.existsSync(path.join(pluginDir, 'test'));

    const warnings = [];
    if (!hasLicense) warnings.push('Missing license field or LICENSE file');
    if (!hasI18nEn) warnings.push('Missing i18n.en metadata');

    // Scan source files for shell execSync / unsafe patterns
    (function walk(current) {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === 'vendor' || entry.name.startsWith('.')) continue;
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (/\.(js|cjs|mjs)$/.test(entry.name) && !full.includes('/test')) {
          const src = fs.readFileSync(full, 'utf8');
          if (/\bexecSync\s*\(/.test(src)) {
            warnings.push(`Uses execSync in ${path.relative(pluginDir, full)}`);
          }
        }
      }
    })(pluginDir);

    plugins.push({
      id: manifest.id || dir,
      dir,
      name: manifest.name || dir,
      version: manifest.version || '0.0.0',
      hasUi: Boolean(manifest.ui?.panel || (manifest.contributes?.views && manifest.contributes.views.length)),
      hasLicense,
      hasI18nEn,
      hasI18nZh,
      hasTests,
      warnings,
    });
  }

  const sharedChecks = SHARED_TARGETS.map((item) => {
    const canonicalPath = path.join(workspaceRoot, item.canonical);
    const canonicalNorm = fs.existsSync(canonicalPath)
      ? stripBlockComments(fs.readFileSync(canonicalPath, 'utf8'))
      : '';
    const targets = item.copies.map((rel) => {
      const full = path.join(workspaceRoot, rel);
      const exists = fs.existsSync(full);
      const inSync = exists && stripBlockComments(fs.readFileSync(full, 'utf8')) === canonicalNorm;
      return { path: rel, exists, inSync };
    });
    return {
      name: item.name,
      canonical: item.canonical,
      allInSync: targets.every((t) => t.inSync),
      targets,
    };
  });

  return {
    generatedAt: new Date().toISOString(),
    pluginCount: plugins.length,
    uiPluginCount: plugins.filter((p) => p.hasUi).length,
    overlaps: OVERLAP_GROUPS,
    sharedModules: sharedChecks,
    plugins,
  };
}

function syncSharedModules(workspaceRoot = path.resolve(__dirname, '..')) {
  const updated = [];
  for (const item of SHARED_TARGETS) {
    const canonicalPath = path.join(workspaceRoot, item.canonical);
    if (!fs.existsSync(canonicalPath)) continue;
    const content = fs.readFileSync(canonicalPath, 'utf8');
    for (const rel of item.copies) {
      const full = path.join(workspaceRoot, rel);
      const current = fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : null;
      if (current !== content) {
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
        updated.push(rel);
      }
    }
  }
  return updated;
}

if (require.main === module) {
  if (process.argv.includes('--sync')) {
    const changed = syncSharedModules();
    console.log(changed.length ? `Synced ${changed.length} file(s): ${changed.join(', ')}` : 'All shared modules already byte-identical.');
  }
  const report = auditEcosystem();
  console.log(`PI-Desktop Ecosystem Audit: ${report.pluginCount} plugins (${report.uiPluginCount} with UI)`);
  console.log('\nShared module sync:');
  for (const s of report.sharedModules) {
    console.log(`- ${s.name}: ${s.allInSync ? 'IN SYNC' : 'DRIFT DETECTED'}`);
    for (const t of s.targets) {
      if (!t.inSync) console.log(`  ! mismatch: ${t.path}`);
    }
  }
  console.log('\nFunctional overlap groups:', report.overlaps.length);
  for (const o of report.overlaps) {
    console.log(`- ${o.title}: ${o.plugins.join(', ')}`);
  }
  const withWarnings = report.plugins.filter((p) => p.warnings.length > 0);
  console.log(`\nPlugins with advisories (${withWarnings.length}/${report.plugins.length}):`);
  for (const p of withWarnings) {
    console.log(`- ${p.id}: ${p.warnings.join('; ')}`);
  }
}

module.exports = { auditEcosystem, syncSharedModules, SHARED_TARGETS, OVERLAP_GROUPS };
