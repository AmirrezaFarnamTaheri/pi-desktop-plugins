'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DEFAULTS,
  nextDelayMs,
  backoffDelayMs,
  isFresh,
  remainingPercent,
} = require('../lib/refresh-policy.cjs');

const NOW = 1_700_000_000_000; // 2023-11-14T22:13:20Z, well above the 1e12 s/ms boundary
const MINUTE = 60_000;
const HOUR = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();

// A random() of 0.5 is the neutral midpoint, so the injected clock and RNG make
// every assertion below exact rather than approximate.
const NEUTRAL = { baseIntervalMs: 900_000, shortIntervalMs: 300_000, random: () => 0.5 };
const account = (windows, extra) => ({ windows, ...(extra ?? {}) });

test('rule 1: an exhausted window sleeps until its reset plus the 60 s grace', () => {
  const plan = nextDelayMs(
    account([{ usedPercent: 99.9, resetsAt: iso(NOW + 40 * MINUTE) }]),
    NOW,
    NEUTRAL,
  );
  assert.equal(plan.reason, 'exhausted-until-reset');
  assert.equal(plan.delayMs, 40 * MINUTE + 60_000);
});

test('rule 1: exhausted with a missing or unparseable resetsAt falls back to the base interval', () => {
  const missing = nextDelayMs(account([{ usedPercent: 100 }]), NOW, NEUTRAL);
  assert.equal(missing.reason, 'exhausted-no-reset');
  assert.equal(missing.delayMs, NEUTRAL.baseIntervalMs);

  const junk = nextDelayMs(account([{ usedPercent: 100, resetsAt: 'not-a-date' }]), NOW, NEUTRAL);
  assert.equal(junk.reason, 'exhausted-no-reset');
  assert.equal(junk.delayMs, NEUTRAL.baseIntervalMs);
});

test('rule 1: exhausted with a resetsAt already in the past uses the base interval', () => {
  const plan = nextDelayMs(
    account([{ usedPercent: 100, resetsAt: iso(NOW - 5 * MINUTE) }]),
    NOW,
    NEUTRAL,
  );
  assert.equal(plan.reason, 'exhausted-no-reset');
  assert.equal(plan.delayMs, NEUTRAL.baseIntervalMs);
});

test('rule 1: the earliest future reset among exhausted windows wins', () => {
  const plan = nextDelayMs(
    account([
      { usedPercent: 100, resetsAt: iso(NOW + 3 * HOUR) },
      { usedPercent: 99.6, resetsAt: iso(NOW + 20 * MINUTE) },
    ]),
    NOW,
    NEUTRAL,
  );
  assert.equal(plan.reason, 'exhausted-until-reset');
  assert.equal(plan.delayMs, 20 * MINUTE + 60_000);
});

test('rule 2: a low-remaining window uses the short interval', () => {
  const plan = nextDelayMs(
    account([{ usedPercent: 90, resetsAt: iso(NOW + 4 * HOUR) }]),
    NOW,
    NEUTRAL,
  );
  assert.equal(plan.reason, 'low-remaining');
  assert.equal(plan.delayMs, NEUTRAL.shortIntervalMs);
});

test('rule 2: a reset within 30 minutes uses the short interval even at low usage', () => {
  const plan = nextDelayMs(
    account([{ usedPercent: 10, resetsAt: iso(NOW + 10 * MINUTE) }]),
    NOW,
    NEUTRAL,
  );
  assert.equal(plan.reason, 'reset-soon');
  assert.equal(plan.delayMs, NEUTRAL.shortIntervalMs);
});

test('rule 3: a quiet account uses the base interval', () => {
  const plan = nextDelayMs(
    account([{ usedPercent: 10, resetsAt: iso(NOW + 4 * HOUR) }]),
    NOW,
    NEUTRAL,
  );
  assert.equal(plan.reason, 'base');
  assert.equal(plan.delayMs, NEUTRAL.baseIntervalMs);
});

test('precedence: exhausted beats low-remaining and reset-soon', () => {
  const both = nextDelayMs(
    account([
      { usedPercent: 99.5, resetsAt: iso(NOW + 10 * MINUTE) },
      { usedPercent: 90, resetsAt: iso(NOW + 2 * HOUR) },
    ]),
    NOW,
    NEUTRAL,
  );
  assert.equal(both.reason, 'exhausted-until-reset');
  assert.equal(both.delayMs, 10 * MINUTE + 60_000);
});

test('precedence: low-remaining beats reset-soon so the reason names the tighter rule', () => {
  const plan = nextDelayMs(
    account([{ usedPercent: 86, resetsAt: iso(NOW + 5 * MINUTE) }]),
    NOW,
    NEUTRAL,
  );
  assert.equal(plan.reason, 'low-remaining');
  assert.equal(plan.delayMs, NEUTRAL.shortIntervalMs);
});

test('thresholds are inclusive and overridable through options', () => {
  const atThreshold = nextDelayMs(account([{ usedPercent: 85 }]), NOW, NEUTRAL);
  assert.equal(atThreshold.reason, 'low-remaining');

  const justBelow = nextDelayMs(account([{ usedPercent: 84.9 }]), NOW, NEUTRAL);
  assert.equal(justBelow.reason, 'base');

  const custom = nextDelayMs(account([{ usedPercent: 60 }]), NOW, {
    ...NEUTRAL,
    lowRemainingThreshold: 50,
  });
  assert.equal(custom.reason, 'low-remaining');
  assert.equal(custom.delayMs, NEUTRAL.shortIntervalMs);
});

test('rule 4: an inactive account is multiplied by 4 with a 60 min floor', () => {
  const atFloor = nextDelayMs(
    account([{ usedPercent: 10, resetsAt: iso(NOW + 4 * HOUR) }], { active: false }),
    NOW,
    NEUTRAL,
  );
  assert.equal(atFloor.reason, 'base+idle');
  assert.equal(atFloor.delayMs, 4 * NEUTRAL.baseIntervalMs); // 3 600 000, exactly the floor

  const floorWins = nextDelayMs(account([], { active: false }), NOW, {
    ...NEUTRAL,
    baseIntervalMs: 600_000,
  });
  assert.equal(floorWins.reason, 'base+idle');
  assert.equal(floorWins.delayMs, 3_600_000);

  const multiplierWins = nextDelayMs(account([], { active: false }), NOW, {
    ...NEUTRAL,
    baseIntervalMs: 1_500_000,
  });
  assert.equal(multiplierWins.delayMs, 6_000_000);

  const idleShort = nextDelayMs(
    account([{ usedPercent: 95 }], { active: false }),
    NOW,
    NEUTRAL,
  );
  assert.equal(idleShort.reason, 'low-remaining+idle');
  assert.equal(idleShort.delayMs, 3_600_000); // 5 min × 4 is below the floor
});

test('jitter stays inside ±10 % and never drops under the 30 s floor', () => {
  const low = nextDelayMs(account([]), NOW, { ...NEUTRAL, random: () => 0 });
  assert.equal(low.delayMs, 810_000);

  const high = nextDelayMs(account([]), NOW, { ...NEUTRAL, random: () => 0.999999 });
  assert.ok(high.delayMs <= 990_000, `expected ≤ 990 000, got ${high.delayMs}`);
  assert.ok(high.delayMs > 989_000, `expected > 989 000, got ${high.delayMs}`);

  for (let index = 0; index < 20; index += 1) {
    const sample = index / 20 + 0.0001;
    const plan = nextDelayMs(account([]), NOW, { ...NEUTRAL, random: () => sample });
    assert.ok(plan.delayMs >= 810_000 && plan.delayMs <= 990_000, `out of bounds: ${plan.delayMs}`);
  }

  const floored = nextDelayMs(account([]), NOW, {
    ...NEUTRAL,
    baseIntervalMs: 20_000,
    shortIntervalMs: 20_000,
    random: () => 0,
  });
  assert.equal(floored.delayMs, 30_000);
});

test('the jitter window is expressible through options', () => {
  const plan = nextDelayMs(account([]), NOW, {
    ...NEUTRAL,
    jitterRatio: 0,
    random: () => 0.999999,
  });
  assert.equal(plan.delayMs, NEUTRAL.baseIntervalMs);
});

test('backoff: Retry-After outranks the exponential and has a 5 s minimum', () => {
  // Exponential would be 60 s · 2^4 = 960 s here; the server hint wins.
  assert.equal(backoffDelayMs(4, 60_000, 90_000), 90_000);
  assert.equal(backoffDelayMs(0, 60_000, 1_000), 5_000);
  assert.equal(backoffDelayMs(0, 60_000, 0), 5_000);
});

test('backoff: exponential growth, exponent cap and the 6 h ceiling', () => {
  assert.equal(backoffDelayMs(0, 60_000), 60_000);
  assert.equal(backoffDelayMs(3, 60_000), 480_000);
  assert.equal(backoffDelayMs(6, 60_000), 3_840_000);
  // min(failures, 6): a 10th failure costs the same as the 6th.
  assert.equal(backoffDelayMs(10, 60_000), 3_840_000);
  // 3 600 000 · 2^6 would be 230 400 000; the ceiling wins.
  assert.equal(backoffDelayMs(6, HOUR), DEFAULTS.maxBackoffMs);
  assert.equal(backoffDelayMs(6, HOUR), 21_600_000);
  // An explicit server delay is a minimum, even beyond the exponential ceiling.
  assert.equal(backoffDelayMs(0, 60_000, 10 * HOUR), 10 * HOUR);
  // Junk arguments degrade to the documented fallbacks.
  assert.equal(backoffDelayMs('abc', null, 'null'), 60_000);
});

test('isFresh accepts fresh quota and rejects stale, future and reset-passed quota', () => {
  const fresh = {
    fetchedAt: iso(NOW - 5 * MINUTE),
    windows: [{ usedPercent: 20, resetsAt: iso(NOW + 2 * HOUR) }],
  };
  assert.equal(isFresh(fresh, NOW), true);

  const stale = { fetchedAt: iso(NOW - 2 * HOUR), windows: fresh.windows };
  assert.equal(isFresh(stale, NOW), false);

  const future = { fetchedAt: iso(NOW + 2 * MINUTE), windows: fresh.windows };
  assert.equal(isFresh(future, NOW), false);

  // The window reset after collection, so its percentages no longer apply.
  const resetPassed = {
    fetchedAt: iso(NOW - 10 * MINUTE),
    windows: [{ usedPercent: 20, resetsAt: iso(NOW - MINUTE) }],
  };
  assert.equal(isFresh(resetPassed, NOW), false);

  // A snapshot's own generatedAt is honoured as the fetch time.
  assert.equal(isFresh({ generatedAt: iso(NOW - MINUTE), windows: [] }, NOW), true);
  // Without a usable timestamp freshness cannot be proven.
  assert.equal(isFresh({ windows: [] }, NOW), false);
  assert.equal(isFresh('fresh', NOW), false);
});

test('remainingPercent returns the minimum across windows, not the first', () => {
  assert.equal(
    remainingPercent([{ usedPercent: 20 }, { usedPercent: 80 }, { usedPercent: 50 }]),
    20,
  );
  assert.equal(
    remainingPercent([{ remainingPercent: 45 }, { usedPercent: 30 }]),
    45,
  );
  assert.equal(remainingPercent([{ usedPercent: 120 }]), 0);
  assert.equal(remainingPercent([{ usedPercent: -10 }]), 100);
  assert.equal(remainingPercent([{ usedPercent: '90' }]), 10);
});

test('hostile input yields documented fallbacks instead of NaN', () => {
  const inputs = [
    ['a string instead of an account', 'not-an-account'],
    ['null', null],
    ['a number', 42],
    ['windows that are not an array', { windows: 'nope' }],
    ['windows with non-numeric usedPercent', { windows: [{ usedPercent: 'abc' }, null, 7] }],
    ['no arguments', undefined],
  ];
  for (const [label, input] of inputs) {
    const plan = nextDelayMs(input, NOW, NEUTRAL);
    assert.equal(typeof plan.reason, 'string', label);
    assert.equal(Number.isFinite(plan.delayMs), true, `${label}: delayMs ${plan.delayMs}`);
    assert.equal(plan.delayMs >= 30_000, true, `${label}: delayMs ${plan.delayMs}`);
    assert.equal(plan.reason, 'base', label);
  }

  // Unreadable reset times count as "no reset time", so an exhausted window
  // falls back to the base interval instead of producing NaN.
  for (const resetsAt of [NaN, {}, new Date(NaN), Number.POSITIVE_INFINITY]) {
    const plan = nextDelayMs(account([{ usedPercent: 100, resetsAt }]), NOW, NEUTRAL);
    assert.equal(plan.reason, 'exhausted-no-reset');
    assert.equal(plan.delayMs, NEUTRAL.baseIntervalMs);
  }

  const badOptions = nextDelayMs(account([]), NOW, {
    baseIntervalMs: 'abc',
    exhaustedThreshold: NaN,
    jitterRatio: {},
    random: 'not-a-function',
  });
  assert.equal(badOptions.delayMs >= 30_000, true);
  assert.equal(Number.isFinite(badOptions.delayMs), true);

  const throwingRandom = nextDelayMs(account([]), NOW, {
    ...NEUTRAL,
    random: () => {
      throw new Error('nope');
    },
  });
  assert.equal(throwingRandom.delayMs, NEUTRAL.baseIntervalMs);

  const badClock = nextDelayMs(account([{ usedPercent: 10 }]), 'not-a-clock', NEUTRAL);
  assert.equal(Number.isFinite(badClock.delayMs), true);
  assert.equal(remainingPercent(['nope', null]), null);
  assert.equal(remainingPercent(), null);
});

test('adaptiveRefresh: false leaves the fixed cadence untouched, and true only adds a plan', async () => {
  const quota = require('../main.js');
  const prevPi = globalThis.pi;
  const settings = {
    autoDetect: false,
    demoMode: true,
    refreshSeconds: 300,
    adaptiveRefresh: false,
  };
  globalThis.pi = {
    plugin: {
      getDataPath: () => process.cwd(),
      getSettings: async () => ({ ...settings }),
      setSettings: async (next) => {
        Object.assign(settings, next);
        return { ...settings };
      },
    },
    commands: { register: async () => {}, unregister: async () => {} },
    ui: { openPanel: async () => {} },
    shell: { openExternal: async () => {} },
    net: { fetch: async () => ({ status: 500, headers: {}, bodyText: '{}' }) },
  };

  try {
    await quota.onLoad();
    const fixed = await quota.onPanelInvoke('quota.refresh', {});
    assert.equal(fixed.refreshSeconds, 300);
    assert.equal(fixed.refreshPlan, null);
    const fixedCached = await quota.onPanelInvoke('quota.snapshot', { force: false });
    assert.equal(fixedCached.refreshPlan, null);

    settings.adaptiveRefresh = true;
    const adaptive = await quota.onPanelInvoke('quota.refresh', {});
    // The user's setting is reported unchanged; the plan rides alongside it.
    assert.equal(adaptive.refreshSeconds, 300);
    assert.equal(typeof adaptive.refreshPlan, 'object');
    assert.equal(Number.isFinite(adaptive.refreshPlan.delayMs), true);
    assert.equal(adaptive.refreshPlan.delayMs >= 30_000, true);
    assert.equal(typeof adaptive.refreshPlan.reason, 'string');
    assert.equal(adaptive.refreshPlan.reason.length > 0, true);
    assert.equal(adaptive.accounts.length, fixed.accounts.length);
  } finally {
    await quota.onUnload();
    globalThis.pi = prevPi;
  }
});

test("known reset deadlines are not multiplied by idle cadence or moved by jitter", () => {
  const options = { ...NEUTRAL, random: () => 1 };
  const result = nextDelayMs(account([{ usedPercent: 100, resetsAt: iso(NOW + HOUR) }], { active: false }), NOW, options);
  assert.equal(result.delayMs, HOUR + DEFAULTS.resetGraceMs);
});

test("explicit retry hints are bounded independently of exponential backoff", () => {
  assert.equal(backoffDelayMs(0, undefined, 10 * HOUR), 10 * HOUR);
  assert.equal(backoffDelayMs(0, undefined, 365 * 24 * HOUR), 7 * 24 * HOUR);
  assert.equal(backoffDelayMs(0, undefined, 1), 5000);
});

test("a cooling account does not delay an unrelated transient-error account", () => {
  const { refreshPlanFor } = require("../main.js");
  const accounts = [{ status: "error", windows: [], retryAt: NOW + 10 * HOUR }, { status: "error", windows: [] }];
  assert.deepEqual(refreshPlanFor(accounts, NOW, 300), { delayMs: 300000, reason: "base" });
  assert.deepEqual(refreshPlanFor(accounts.slice(0,1), NOW, 300), { delayMs: 10 * HOUR, reason: "server-cooldown" });
});

test("long panel delays retain the absolute deadline across timer caps", () => {
  const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
  const html = fs.readFileSync(path.join(__dirname, "../views/quota.html"), "utf8");
  const script = html.slice(html.indexOf("        function schedulePoll()"), html.indexOf("        async function load(options)"));
  const CAP = 2147483647;
  const deadline = 30 * 24 * HOUR;
  let now = NOW, loaded = 0;
  let callback, delay;
  const ctx = vm.createContext({ snapshot: { refreshPlan: { delayMs: deadline } }, pollTimer: null,
    Date: { now: () => now }, setTimeout(fn, ms) { callback = fn; delay = ms; return 1; },
    clearTimeout() {}, load() { loaded++; } });
  vm.runInContext(script + "\nschedulePoll();", ctx);
  assert.equal(delay, CAP);
  now += delay; callback();
  assert.equal(loaded, 0);
  assert.equal(delay, deadline - CAP);
  now += delay; callback();
  assert.equal(loaded, 1);
});
