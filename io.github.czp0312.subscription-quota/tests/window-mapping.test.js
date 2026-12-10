'use strict';

// "Unknown" must stay unknown. Every case here is a value the collector could
// not read: `Number(null)` and `Number("")` are 0, so the mapping layer used to
// publish a missing reset as "resets now", a window with no usage as 0 % used /
// 100 % remaining, and an unknown duration as 0 minutes.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { recommendAccounts } = require('../lib/recommendations.js');
const quota = require('../main.js');

test('num() keeps absent values absent instead of turning them into 0', () => {
  assert.equal(quota.num(null), null);
  assert.equal(quota.num(undefined), null);
  assert.equal(quota.num(''), null);
  assert.equal(quota.num('   '), null);
  assert.equal(quota.num(NaN), null);
  assert.equal(quota.num(Number.POSITIVE_INFINITY), null);
  assert.equal(quota.num('abc'), null);
  // A reported zero is real data and must survive.
  assert.equal(quota.num(0), 0);
  assert.equal(quota.num('0'), 0);
  assert.equal(quota.num('12.5'), 12.5);
  assert.equal(quota.num(-3), -3);
});

test('a missing reset stays unknown instead of "resets now", so the account stays recommendable', () => {
  const now = Date.now();
  assert.equal(quota.resetRelativeToNow(undefined), null);
  assert.equal(quota.resetRelativeToNow(null), null);
  const relative = quota.resetRelativeToNow(600);
  assert.ok(relative >= now + 600_000 && relative <= now + 601_000);

  const mapped = quota.mappedWindows(
    { limits: [{ used_percent: 40 }, { used_percent: 40, reset_in_seconds: 600 }] },
    [{ path: 'limits', usedField: 'used_percent', resetField: 'reset_in_seconds' }],
  );
  assert.equal(mapped.length, 2);
  assert.equal(mapped[0].resetsAt, null, 'a missing reset_in_seconds must not become an epoch-0 deadline');
  const at = Date.parse(mapped[1].resetsAt);
  assert.ok(at >= now + 599_000 && at <= now + 601_000, `expected ~10 minutes out, got ${mapped[1].resetsAt}`);

  // The OpenAI adapter has the same hazard: no reset field at all.
  const [openAi] = quota.openAiWindows({ rate_limit: { primary_window: { used_percent: 10 } } });
  assert.equal(openAi.resetsAt, null);

  // A past reset made `availability` "unknown" for good, which also stopped the
  // account from ever being recommended.
  const account = {
    id: 'plugin:1', provider: 'custom', source: 'plugin', priority: 1, status: 'ok', windows: [mapped[0]],
  };
  const [annotated] = recommendAccounts([account], now);
  assert.equal(annotated.availability, 'available');
  assert.equal(annotated.recommended, true);
});

test('a window with no usage value is unknown, not 0 % used / 100 % remaining', () => {
  const mapped = quota.mappedWindows(
    { limits: [{ used_percent: null }, { used_percent: 30 }] },
    [{ path: 'limits', usedField: 'used_percent' }],
  );
  assert.equal(mapped.length, 1, 'the window without a usage value must not be published');
  assert.equal(mapped[0].usedPercent, 30);
  assert.equal(mapped[0].remainingPercent, 70);

  // `used` without a `limit` cannot yield a percentage either.
  assert.deepEqual(quota.mappedWindows({ limits: [{ used: 5 }] }, [{ path: 'limits' }]), []);
  assert.equal(quota.windowFrom({ period: 'session', usedPercent: null }), null);
  assert.equal(quota.windowFrom({ period: 'session' }), null);

  const [unknown] = quota.manualAccounts([
    { id: 'manual-unknown', windows: [{ period: 'session', label: 'Unknown usage' }] },
  ]);
  assert.equal(unknown.status, 'empty');
  assert.deepEqual(unknown.windows, []);

  // A window that does carry a value is still mapped as before.
  const [known] = quota.manualAccounts([
    { id: 'manual-known', windows: [{ period: 'session', usedPercent: 25 }] },
  ]);
  assert.equal(known.status, 'ok');
  assert.equal(known.windows[0].usedPercent, 25);
  assert.equal(known.windows[0].remainingPercent, 75);
});

test('an unknown window duration is null, not 0 minutes', () => {
  const [withoutDuration] = quota.mappedWindows(
    { limits: [{ used_percent: 10 }] },
    [{ path: 'limits', usedField: 'used_percent' }],
  );
  assert.equal(withoutDuration.windowMinutes, null);

  const [withDuration] = quota.mappedWindows(
    { limits: [{ used_percent: 10, windowMinutes: 300 }] },
    [{ path: 'limits', usedField: 'used_percent' }],
  );
  assert.equal(withDuration.windowMinutes, 300);
  assert.equal(withDuration.period, 'session');
});

test('usedField / minutesField / resetField resolve dotted paths like remainingField', () => {
  const now = Date.now();
  const mapped = quota.mappedWindows(
    { limits: [{ quota: { used_percent: 12, windowMinutes: 300, reset_in_seconds: 600 } }] },
    [{
      path: 'limits',
      usedField: 'quota.used_percent',
      minutesField: 'quota.windowMinutes',
      resetField: 'quota.reset_in_seconds',
    }],
  );
  assert.equal(mapped.length, 1, 'a dotted usedField must not silently drop the window');
  assert.equal(mapped[0].usedPercent, 12);
  assert.equal(mapped[0].remainingPercent, 88);
  assert.equal(mapped[0].windowMinutes, 300);
  assert.equal(mapped[0].period, 'session');
  const at = Date.parse(mapped[0].resetsAt);
  assert.ok(at >= now + 599_000 && at <= now + 601_000);

  // Dotted nested values also work for the optional used/limit counts.
  const [counted] = quota.mappedWindows(
    { limits: [{ quota: { used: 3, limit: 10 } }] },
    [{ path: 'limits', usedCountField: 'quota.used', limitField: 'quota.limit' }],
  );
  assert.equal(counted, undefined, 'a missing usedField is still unknown, not 0 %');

  const [withPercent] = quota.mappedWindows(
    { limits: [{ quota: { used_percent: 30, used: 3, limit: 10, unit: 'USD' } }] },
    [{ path: 'limits', usedField: 'quota.used_percent', usedCountField: 'quota.used', limitField: 'quota.limit' }],
  );
  assert.equal(withPercent.used, 3);
  assert.equal(withPercent.limit, 10);
});

test('mapped window keys are semantic, so an earlier spec cannot rename a later one', () => {
  const specs = [
    { path: 'primary', usedField: 'used_percent' },
    { path: 'secondary', usedField: 'used_percent' },
  ];
  const before = quota.mappedWindows(
    { primary: [{ used_percent: 10 }, { used_percent: 20 }], secondary: [{ used_percent: 30 }] },
    specs,
  );
  const after = quota.mappedWindows(
    { primary: [{ used_percent: 10 }], secondary: [{ used_percent: 30 }] },
    specs,
  );
  const keyOf = (windows, name) => windows.find((w) => w.key.startsWith(`${name}#`))?.key;
  // Only the behaviour matters: a window keeps its key when a sibling window in
  // an earlier spec appears or disappears. Asserting the literal key format
  // would freeze an internal representation, not a promise to the panel.
  const primary = keyOf(before, 'primary');
  assert.ok(primary, 'a mapped window must carry a key');
  assert.equal(keyOf(before, 'primary'), keyOf(after, 'primary'));
  assert.equal(keyOf(before, 'secondary'), keyOf(after, 'secondary'));
  assert.notEqual(primary, keyOf(before, 'secondary'), 'two paths never share a key');

  // Two identical specs are still deduped, as before.
  assert.equal(quota.mappedWindows({ primary: [{ used_percent: 10 }] }, [specs[0], { ...specs[0] }]).length, 1);
});

test('two selector roles on the same field stay two windows', () => {
  // Both specs read `pct` at the same path and position. Keying a window on the
  // field names alone gave both `limits#0|pct`, so dedupe kept whichever came
  // first and the panel reported the other mapping's percentage as the truth.
  const windows = quota.mappedWindows({ limits: [{ pct: 20 }] }, [
    { path: 'limits', usedField: 'pct' },
    { path: 'limits', remainingField: 'pct', remainingScale: 100 },
  ]);
  assert.equal(windows.length, 2, 'a used and a remaining mapping must not share one window key');
  assert.notEqual(windows[0].key, windows[1].key);
  assert.equal(windows[0].usedPercent, 20);
  assert.equal(windows[0].remainingPercent, 80);
  assert.equal(windows[1].usedPercent, 80, '20 % remaining is 80 % used');
  assert.equal(windows[1].remainingPercent, 20);

  // The scale and the period are part of the identity too: the same field read
  // at two scales, or placed in two periods, is two different windows.
  const scaled = quota.mappedWindows({ limits: [{ fraction: 0.25 }] }, [
    { path: 'limits', remainingField: 'fraction', remainingScale: 1 },
    { path: 'limits', remainingField: 'fraction', remainingScale: 100 },
  ]);
  assert.equal(scaled.length, 2, 'the same field at two scales is two windows');
  assert.equal(scaled[0].usedPercent, 75);
  assert.ok(scaled[1].usedPercent > 99, `scale 100 should be ~99.8 % used, got ${scaled[1].usedPercent}`);

  const periods = quota.mappedWindows({ limits: [{ used_percent: 10 }] }, [
    { path: 'limits', usedField: 'used_percent', period: 'session' },
    { path: 'limits', usedField: 'used_percent', period: 'week' },
  ]);
  assert.equal(periods.length, 2, 'the period is part of the identity');
  assert.deepEqual(
    periods.map((window) => window.period),
    ['session', 'week'],
  );
});

test('reset units are classified from the last path segment only', () => {
  const now = Date.now();
  // 2030-01-01T00:00:00Z, an absolute reset. A parent named `quota_seconds`
  // used to make the classifier read `reset_at` as a relative duration and
  // publish the deadline decades into the future.
  const [absolute] = quota.mappedWindows(
    { limits: [{ used_percent: 10, quota_seconds: { reset_at: 1_893_456_000 } }] },
    [{ path: 'limits', usedField: 'used_percent', resetField: 'quota_seconds.reset_at' }],
  );
  assert.equal(absolute.resetsAt, '2030-01-01T00:00:00.000Z');

  // The relative field keeps its relative meaning through the same dotted path.
  const [relative] = quota.mappedWindows(
    { limits: [{ used_percent: 10, quota: { reset_in_seconds: 600 } }] },
    [{ path: 'limits', usedField: 'used_percent', resetField: 'quota.reset_in_seconds' }],
  );
  const at = Date.parse(relative.resetsAt);
  assert.ok(at >= now + 599_000 && at <= now + 601_000, `expected ~10 minutes out, got ${relative.resetsAt}`);

  // The reverse trap: a parent that looks absolute must not turn a relative
  // leaf absolute.
  const [afterSeconds] = quota.mappedWindows(
    { limits: [{ used_percent: 10, reset_at: { resets_in_seconds: 600 } }] },
    [{ path: 'limits', usedField: 'used_percent', resetField: 'reset_at.resets_in_seconds' }],
  );
  const afterAt = Date.parse(afterSeconds.resetsAt);
  assert.ok(afterAt >= now + 599_000 && afterAt <= now + 601_000, `expected ~10 minutes out, got ${afterSeconds.resetsAt}`);
});

test('documented period values land on the label they promise', () => {
  assert.equal(quota.normalizePeriod('weekly'), 'week');
  assert.equal(quota.normalizePeriod(' Monthly '), 'month');
  assert.equal(quota.normalizePeriod('7d'), 'week');
  assert.equal(quota.normalizePeriod('session'), 'session');
  assert.equal(quota.normalizePeriod('nonsense'), null);
  assert.equal(quota.normalizePeriod(42), null);

  const [weekly] = quota.manualAccounts([{ id: 'w', windows: [{ period: 'weekly', usedPercent: 10 }] }]);
  assert.equal(weekly.windows[0].period, 'week');
  assert.equal(weekly.windows[0].labelKey, 'window.week');

  const [monthly] = quota.manualAccounts([{ id: 'm', windows: [{ period: 'monthly', usedPercent: 10 }] }]);
  assert.equal(monthly.windows[0].period, 'month');
  assert.equal(monthly.windows[0].labelKey, 'window.month');

  const [mapped] = quota.mappedWindows(
    { limits: [{ used_percent: 10 }] },
    [{ path: 'limits', usedField: 'used_percent', period: 'weekly' }],
  );
  assert.equal(mapped.period, 'week');
  assert.equal(mapped.labelKey, 'window.week');

  // An unknown name still degrades to "other" instead of throwing.
  const [other] = quota.mappedWindows(
    { limits: [{ used_percent: 10 }] },
    [{ path: 'limits', usedField: 'used_percent', period: 'fortnight' }],
  );
  assert.equal(other.period, 'other');
  assert.equal(other.labelKey, 'window.other');
});

test('a host allowlist rejection is reported as an allowlist problem, not a network outage', async () => {
  const prevPi = globalThis.pi;
  globalThis.pi = {
    net: {
      fetch: async () => {
        throw Object.assign(new Error('Domain example.test is not allowed by manifest.net.domains'), {
          code: 'DOMAIN_NOT_ALLOWED',
        });
      },
    },
  };
  try {
    const settings = { sources: [{ vendor: 'custom', label: 'Custom', url: 'https://example.test/quota' }] };
    await assert.rejects(
      () => quota.collectGeneric(settings, { id: 'custom', name: 'Custom' }),
      (error) => {
        assert.equal(error.code, 'DOMAIN_NOT_ALLOWED');
        assert.match(error.message, /白名单/);
        assert.match(error.message, /example\.test/);
        return true;
      },
    );
  } finally {
    globalThis.pi = prevPi;
  }
});

test('a genuine transport failure keeps the network wording', async () => {
  const prevPi = globalThis.pi;
  globalThis.pi = {
    net: {
      fetch: async () => {
        throw new TypeError('fetch failed: ENOTFOUND quota.test');
      },
    },
  };
  try {
    const settings = { sources: [{ vendor: 'custom', url: 'https://quota.test/usage' }] };
    await assert.rejects(
      () => quota.collectGeneric(settings, { id: 'custom', name: 'Custom' }),
      (error) => {
        assert.equal(error.code, 'NETWORK');
        assert.match(error.message, /网络请求失败/);
        assert.doesNotMatch(error.message, /白名单/);
        return true;
      },
    );
  } finally {
    globalThis.pi = prevPi;
  }
});

test('the remaining-field inversion, clamping and rounding stay consistent', () => {
  // 0.25 remaining is 75 % used; reading the fraction as "used" would give 25.
  const [inverted] = quota.mappedWindows(
    { user: { quota: { remainingFraction: 0.25, windowMinutes: 10080 } } },
    [{
      path: 'user.quota',
      remainingField: 'remainingFraction',
      remainingScale: 1,
      minutesField: 'windowMinutes',
      label: 'Weekly',
    }],
  );
  assert.equal(inverted.usedPercent, 75);
  assert.equal(inverted.remainingPercent, 25);
  assert.equal(inverted.windowMinutes, 10080);
  assert.equal(inverted.period, 'week');
  assert.equal(inverted.customLabel, 'Weekly');

  // Out-of-range input is still clamped to 0..100.
  const low = quota.windowFrom({ period: 'session', usedPercent: -20 });
  assert.equal(low.usedPercent, 0);
  assert.equal(low.remainingPercent, 100);
  const high = quota.windowFrom({ period: 'session', usedPercent: 150 });
  assert.equal(high.usedPercent, 100);
  assert.equal(high.remainingPercent, 0);

  for (const used of [0, 0.05, 0.04, 12.34, 33.35, 50, 66.65, 99.99, 100]) {
    const window = quota.windowFrom({ period: 'session', usedPercent: used });
    assert.ok(
      window.usedPercent + window.remainingPercent <= 100,
      `${used} % used produced ${window.usedPercent} + ${window.remainingPercent}`,
    );
  }
  const tiny = quota.windowFrom({ period: 'session', usedPercent: 0.05 });
  assert.equal(tiny.usedPercent, 0.1);
  assert.equal(tiny.remainingPercent, 99.9);
});

test('the panel snapshot never turns an unknown window into a full bar or "resets now"', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-unknown-'));
  const prevPi = globalThis.pi;
  const settings = {
    autoDetect: false,
    demoMode: false,
    refreshSeconds: 300,
    credentials: {},
    sources: [{
      vendor: 'xai',
      label: 'xAI',
      url: 'https://api.x.ai/v1/quota',
      windows: [{ path: 'limits', usedField: 'used_percent', resetField: 'reset_in_seconds' }],
    }],
    // No usage value at all: the account reported a window but nothing in it.
    accounts: [{ id: 'manual-unknown', label: 'Manual', windows: [{ period: 'session', usedPercent: null }] }],
  };
  globalThis.pi = {
    plugin: { getDataPath: () => dataDir, getSettings: async () => ({ ...settings }) },
    commands: { register: async () => {}, unregister: async () => {} },
    ui: { openPanel: async () => {} },
    shell: { openExternal: async () => {} },
    net: {
      fetch: async () => ({
        status: 200,
        headers: {},
        // One window with nothing in it, one with real data and no reset time.
        bodyText: JSON.stringify({ limits: [{ used_percent: null }, { used_percent: 40 }] }),
      }),
    },
  };

  try {
    const snapshot = await quota.onPanelInvoke('quota.snapshot', { force: true });
    const xai = snapshot.accounts.find((account) => account.provider === 'xai');
    assert.ok(xai, 'the configured source should still be listed');
    assert.equal(xai.windows.length, 1, 'the window with no usage value must not reach the panel');
    assert.equal(xai.windows[0].usedPercent, 40);
    assert.equal(xai.windows[0].remainingPercent, 60);
    assert.equal(xai.windows[0].resetsAt, null, 'a missing reset must not become the generation time');

    const manual = snapshot.accounts.find((account) => account.id === 'manual-unknown');
    assert.ok(manual, 'the manual account should still be listed');
    assert.deepEqual(manual.windows, []);
    assert.equal(manual.status, 'empty');
  } finally {
    await quota.onUnload();
    globalThis.pi = prevPi;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a remainingField-only spec is not overridden by an incidental used_percent', () => {
  // The documented Antigravity case: the language server reports both, and the
  // explicit remaining mapping used to lose to whatever `used_percent` said.
  const [mapped] = quota.mappedWindows(
    { limits: [{ used_percent: 20, remainingFraction: 0.1 }] },
    [{ path: 'limits', remainingField: 'remainingFraction', remainingScale: 1 }],
  );
  assert.equal(mapped.usedPercent, 90, '10 % remaining is 90 % used');
  assert.equal(mapped.remainingPercent, 10);

  // An explicit usedField still wins over the remaining field.
  const [explicit] = quota.mappedWindows(
    { limits: [{ used_percent: 20, remainingFraction: 0.1 }] },
    [{ path: 'limits', usedField: 'used_percent', remainingField: 'remainingFraction', remainingScale: 1 }],
  );
  assert.equal(explicit.usedPercent, 20);

  // With neither field named, the old default still applies.
  const [byDefault] = quota.mappedWindows({ limits: [{ used_percent: 20 }] }, [{ path: 'limits' }]);
  assert.equal(byDefault.usedPercent, 20);
});

test('a numeric reset string is an epoch and an implausible deadline is dropped', () => {
  // 2030-01-01T00:00:00Z, serialised both as epoch seconds and as epoch ms.
  for (const raw of ['1893456000', '1893456000000', 1893456000, 1893456000000]) {
    const [mapped] = quota.mappedWindows(
      { limits: [{ used_percent: 10, reset_at: raw }] },
      [{ path: 'limits', usedField: 'used_percent', resetField: 'reset_at' }],
    );
    assert.equal(mapped.resetsAt, '2030-01-01T00:00:00.000Z', `epoch ${raw} was dropped`);
  }

  // A small number under the default absolute field name used to become 1970.
  const [trap] = quota.mappedWindows(
    { limits: [{ used_percent: 10, reset_at: 600 }] },
    [{ path: 'limits', usedField: 'used_percent' }],
  );
  assert.equal(trap.resetsAt, null, 'a deadline in the past must not be published');

  // The same value on a field that is relative by name still means "10 minutes".
  const [relative] = quota.mappedWindows(
    { limits: [{ used_percent: 10, reset_in_seconds: '600' }] },
    [{ path: 'limits', usedField: 'used_percent', resetField: 'reset_in_seconds' }],
  );
  const at = Date.parse(relative.resetsAt);
  assert.ok(at > Date.now() + 500_000, `expected ~10 minutes out, got ${relative.resetsAt}`);

  // A real ISO deadline is unaffected.
  const [iso] = quota.mappedWindows(
    { limits: [{ used_percent: 10, reset_at: '2031-01-01T00:00:00Z' }] },
    [{ path: 'limits', usedField: 'used_percent', resetField: 'reset_at' }],
  );
  assert.equal(iso.resetsAt, '2031-01-01T00:00:00.000Z');
});

test('num() only accepts numbers and numeric strings', () => {
  for (const junk of [[], [5], [0], true, false, {}, { valueOf: () => 3 }, () => 1]) {
    assert.equal(quota.num(junk), null, `${JSON.stringify(junk)} must stay unknown`);
  }
  assert.equal(quota.num(0), 0);
  assert.equal(quota.num(' 0 '), 0);
  assert.equal(quota.num(false), null, 'a boolean is not a percentage');
  assert.equal(quota.windowFrom({ period: 'session', usedPercent: [] }), null);
  assert.equal(quota.windowFrom({ period: 'session', usedPercent: true }), null);
  assert.equal(quota.windowFrom({ period: 'session', usedPercent: 0 }).usedPercent, 0);
});
