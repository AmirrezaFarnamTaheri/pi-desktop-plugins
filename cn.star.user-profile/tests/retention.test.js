"use strict";

/**
 * Retention and eviction-policy checks.
 *
 * The claims under test are the ones the plugin makes about itself: a score that
 * prefers fresh things, defaults that never read missing metadata as zero, an
 * order that is coldest-first, and a budget rejection that names an entry while
 * every pre-existing verdict stays byte-identical.
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const retention = require("../src/retention.cjs");
const admission = require("../src/admission.cjs");

const DAY = 86400000;
const NOW = Date.UTC(2026, 4, 1);
const iso = (ms) => new Date(ms).toISOString();
const daysAgo = (days) => iso(NOW - days * DAY);

describe("retentionScore", () => {
  it("scores a fresh entry higher than a cold one", () => {
    const fresh = retention.retentionScore({}, NOW);
    const cold = retention.retentionScore({ createdAt: daysAgo(120) }, NOW);
    assert.equal(fresh, 1, "no metadata means the neutral salience and no decay");
    assert.ok(cold < 0.2, `a 120-day-old entry should be cold, got ${cold}`);
    assert.ok(fresh > cold);
  });

  it("halves the decay term across each half-life", () => {
    assert.ok(Math.abs(retention.retentionScore({ createdAt: daysAgo(35) }, NOW) - 0.5) < 1e-9);
    assert.ok(Math.abs(retention.retentionScore({ createdAt: daysAgo(70) }, NOW) - 0.25) < 1e-9);
    // The half-life is an option, not a constant: 10 days at a 10-day half-life.
    const custom = retention.retentionScore(
      { createdAt: daysAgo(10) },
      NOW,
      { halfLifeDays: 10 },
    );
    assert.ok(Math.abs(custom - 0.5) < 1e-9);
  });

  it("lets access history help, but only while it is recent", () => {
    const unused = retention.retentionScore({ accessCount: 0 }, NOW);
    const used = retention.retentionScore({ accessCount: 10, lastAccessAt: iso(NOW) }, NOW);
    assert.ok(used > unused, "a used entry outranks an unused one");

    // A 100x access count is a logarithmic bonus, not a 100x score.
    const heavy = retention.retentionScore({ accessCount: 1000, lastAccessAt: iso(NOW) }, NOW);
    assert.ok(heavy < used * 4, `log growth expected, got ${heavy} from ${used}`);

    // Re-use that stopped long ago stops paying.
    const stale = retention.retentionScore(
      { accessCount: 10, createdAt: daysAgo(200), lastAccessAt: daysAgo(150) },
      NOW,
    );
    assert.ok(stale < 0.05, `stale access should not keep an entry warm, got ${stale}`);
  });

  it("cannot let a decayed access history outrank fresh salience", () => {
    const freshAndSalient = retention.retentionScore({ salience: 2 }, NOW);
    const oldAndBusy = retention.retentionScore(
      { salience: 0.25, createdAt: daysAgo(200), accessCount: 500, lastAccessAt: daysAgo(120) },
      NOW,
    );
    assert.equal(freshAndSalient, 2);
    assert.ok(oldAndBusy < freshAndSalient, `expected ${oldAndBusy} < ${freshAndSalient}`);
  });

  it("uses the documented defaults instead of reading missing metadata as zero", () => {
    // salience defaults to 1, not 0.
    assert.equal(retention.retentionScore({}, NOW), 1);
    assert.equal(retention.retentionScore({ salience: null }, NOW), 1);
    assert.equal(retention.retentionScore({ salience: "not a number" }, NOW), 1);
    // accessCount defaults to 0 but is still accepted as a numeric string.
    assert.equal(retention.retentionScore({ accessCount: null }, NOW), 1);
    assert.ok(retention.retentionScore({ accessCount: "3" }, NOW) > 1);
    // No timestamps at all: the entry scores as fresh, never as 1970.
    assert.equal(retention.retentionScore({ accessCount: 0, lastAccessAt: null }, NOW), 1);
    // lastAccessAt falls back to updatedAt, then createdAt.
    assert.ok(
      Math.abs(retention.retentionScore({ updatedAt: daysAgo(70) }, NOW) - 0.25) < 1e-9,
      "updatedAt stands in for lastAccessAt",
    );
    assert.ok(
      Math.abs(retention.retentionScore({ createdAt: daysAgo(70) }, NOW) - 0.25) < 1e-9,
      "createdAt stands in for lastAccessAt",
    );
    // An entry with no `now` supplied is scored against its own newest stamp.
    assert.equal(retention.retentionScore({ createdAt: daysAgo(30) }), 1);
  });

  it("clamps future timestamps at zero age", () => {
    assert.equal(retention.retentionScore({ createdAt: iso(NOW + 30 * DAY) }, NOW), 1);
    const futureAccess = retention.retentionScore(
      { accessCount: 5, lastAccessAt: iso(NOW + 10 * DAY) },
      NOW,
    );
    const nowAccess = retention.retentionScore({ accessCount: 5, lastAccessAt: iso(NOW) }, NOW);
    assert.equal(futureAccess, nowAccess, "a future timestamp is skew, not extra credit");
  });

  it("never throws on hostile input", () => {
    const hostile = [
      null,
      undefined,
      "a string entry",
      42,
      [],
      [1, 2, 3],
      {},
      { salience: NaN, accessCount: NaN },
      { salience: -5, accessCount: -3 },
      { accessCount: Infinity },
      { createdAt: "not a date", updatedAt: {}, lastAccessAt: [] },
      { actors: "nonsense", distinctActors: -2 },
    ];
    for (const entry of hostile) {
      assert.doesNotThrow(() => retention.retentionScore(entry, NOW));
      const score = retention.retentionScore(entry, NOW);
      assert.equal(typeof score, "number");
      assert.ok(Number.isFinite(score), `score must be finite for ${JSON.stringify(entry)}`);
      assert.ok(score >= 0);
    }
    assert.doesNotThrow(() => retention.retentionScore({}, "not a date", "not options"));
  });
});

describe("salienceAfterFeedback", () => {
  it("moves salience by 0.25 and floors what the user called wrong", () => {
    assert.equal(retention.salienceAfterFeedback(1, "keep"), 1.25);
    assert.equal(retention.salienceAfterFeedback(1, "used"), 1.25);
    assert.equal(retention.salienceAfterFeedback(1, "stale"), 0.75);
    assert.equal(retention.salienceAfterFeedback(1.5, "wrong"), 0.25);
    assert.equal(retention.salienceAfterFeedback(0.25, "stale"), 0.25, "floored at 0.25");
    assert.equal(retention.salienceAfterFeedback(1.9, "keep"), 2, "capped at 2");
    assert.equal(retention.salienceAfterFeedback(1, "unrelated"), 1);
    assert.equal(retention.salienceAfterFeedback(null, "keep"), 1.25, "missing salience uses 1");
    assert.equal(retention.salienceAfterFeedback("1", "keep"), 1.25);
  });
});

describe("evictionOrder and retireable", () => {
  const entries = [
    { id: "fresh", text: "Deep work block starts at 09:00", createdAt: daysAgo(2) },
    { id: "cold", text: "User prefers terse release notes", createdAt: daysAgo(100) },
    {
      id: "horizon",
      text: "Legacy CI uses a self-hosted runner",
      createdAt: daysAgo(200),
      accessCount: 100,
      lastAccessAt: iso(NOW),
    },
  ];

  it("orders coldest first and carries the score", () => {
    const order = retention.evictionOrder(entries, NOW);
    assert.deepEqual(order.map((entry) => entry.id), ["cold", "fresh", "horizon"]);
    for (let i = 1; i < order.length; i += 1) {
      assert.ok(order[i - 1].score <= order[i].score, "scores ascend");
    }
    assert.ok(Math.abs(order[1].score - 0.5 ** (2 / 35)) < 1e-9, "two days old, barely decayed");
    assert.equal(order[1].index, 0, "the original index is kept for reference");
    assert.ok(order[2].score > 1, "constant re-use does raise the score");
  });

  it("respects both thresholds, not just one", () => {
    const retireable = retention.retireable(entries, NOW);
    assert.deepEqual(retireable.map((entry) => entry.id), ["cold", "horizon"]);

    const cold = retireable.find((entry) => entry.id === "cold");
    assert.equal(cold.cold, true);
    assert.equal(cold.pastHorizon, false, "cold but young");

    const horizon = retireable.find((entry) => entry.id === "horizon");
    assert.equal(horizon.cold, false, "well-used, so not below the cold threshold");
    assert.equal(horizon.pastHorizon, true);
    assert.ok(horizon.score > retention.DEFAULTS.coldThreshold);

    // Each threshold is independently sufficient: zero out the cold threshold and
    // only the horizon case survives; stretch the horizon and only cold survives.
    assert.deepEqual(
      retention.retireable(entries, NOW, { coldThreshold: 0 }).map((entry) => entry.id),
      ["horizon"],
    );
    assert.deepEqual(
      retention.retireable(entries, NOW, { hardDeleteAfterDays: 1000 }).map((entry) => entry.id),
      ["cold"],
    );
  });

  it("accepts plain strings and never invents metadata for them", () => {
    const order = retention.evictionOrder(["first fact", "second fact"], NOW);
    assert.deepEqual(order.map((entry) => entry.id), [1, 2]);
    assert.deepEqual(retention.retireable(["first fact", "second fact"], NOW), []);
    assert.deepEqual(retention.evictionOrder(null, NOW), []);
    assert.deepEqual(retention.retireable("not an array", NOW), []);
  });
});

describe("keepTokens", () => {
  it("keeps the residue a fact needs and drops the prose", () => {
    const tokens = retention.keepTokens(
      "Build failed with ENOENT while reading /Users/dev/app/src/index.cjs from " +
        "loadConfigForUser after HTTP 503 — see https://ci.example.com/build/42",
    );
    assert.ok(tokens.includes("ENOENT"), "error code");
    assert.ok(tokens.includes("/Users/dev/app/src/index.cjs"), "slash path");
    assert.ok(tokens.includes("loadConfigForUser"), "camelCase identifier");
    assert.ok(tokens.includes("HTTP 503"));
    assert.ok(tokens.includes("https://ci.example.com/build/42"));
    assert.equal(tokens.some((token) => token === "from"), false, "prose is dropped");
    assert.equal(tokens.some((token) => token === "failed"), false, "prose is dropped");

    const codes = retention.keepTokens("saw E42 and TOOL_TIMEOUT at ./src/main.py");
    assert.ok(codes.includes("E42"));
    assert.ok(codes.includes("TOOL_TIMEOUT"));
    assert.ok(codes.includes("./src/main.py"));

    const spans = retention.keepTokens("run `npm run build` first");
    assert.deepEqual(spans, ["npm run build"], "an inline code span is kept whole");
  });

  it("dedupes while keeping first-occurrence order", () => {
    assert.deepEqual(retention.keepTokens("foo_bar then baz_qux then foo_bar"), [
      "foo_bar",
      "baz_qux",
    ]);
  });

  it("caps the list and drops tokens outside the length window", () => {
    const many = Array.from({ length: 70 }, (_, i) => `/p/${i}`).join(" ");
    assert.equal(retention.keepTokens(many).length, retention.KEEP_TOKEN_LIMIT);
    assert.equal(retention.KEEP_TOKEN_LIMIT, 48);
    assert.deepEqual(retention.keepTokens("x"), [], "one character is too short");
    assert.deepEqual(retention.keepTokens(`/${"a".repeat(200)}`), [], "over 128 chars is dropped");
  });

  it("survives non-string input", () => {
    assert.deepEqual(retention.keepTokens(null), []);
    assert.deepEqual(retention.keepTokens(undefined), []);
    assert.deepEqual(retention.keepTokens(42), []);
  });
});

describe("admission: the budget branch names a candidate", () => {
  const store = [
    { id: "u1", text: "User prefers terse release notes", createdAt: daysAgo(210) },
    { id: "u2", text: "Deep work block starts at 09:00", createdAt: daysAgo(3) },
  ];
  const used = store.reduce((total, entry) => total + entry.text.length + 3, 0);

  it("keeps the over-budget reason and adds an order", () => {
    const verdict = admission.evaluate("Writes changelog entries before tagging", store, {
      limit: 30,
      now: NOW,
    });

    assert.equal(verdict.admit, false);
    assert.equal(
      verdict.reason,
      `over budget (${used}/30); consolidate with replace or remove before adding`,
    );

    assert.equal(verdict.candidates.length, 1);
    assert.equal(verdict.candidates[0].id, "u1");
    assert.equal(typeof verdict.candidates[0].score, "number");
    assert.equal(verdict.candidates[0].reason, "past the 180-day horizon");
    assert.match(verdict.suggestion, /^Replace "User prefers terse release notes"/);
    assert.match(verdict.suggestion, /past the 180-day horizon/);
    // Cold as well as ancient, so the sentence reports the score, not the age.
    assert.match(verdict.suggestion, /it scores 0\.02 against a threshold of 0\.2/);
  });

  it("explains a horizon-only candidate by its age, not its score", () => {
    const oldButUsed = [
      {
        id: "h1",
        text: "Legacy CI uses a self-hosted runner",
        createdAt: daysAgo(200),
        accessCount: 100,
        lastAccessAt: iso(NOW),
      },
    ];
    const verdict = admission.evaluate("Something entirely new and durable", oldButUsed, {
      limit: 10,
      now: NOW,
    });
    assert.deepEqual(verdict.candidates.map((c) => c.id), ["h1"]);
    assert.equal(verdict.candidates[0].reason, "past the 180-day horizon");
    assert.match(verdict.suggestion, /cannot be kept indefinitely/);
    assert.match(verdict.suggestion, /it is 200 days old/);
  });
  it("names a cold entry with its age and score", () => {
    const coldStore = [
      { id: "c1", text: "Ships on Fridays", createdAt: daysAgo(100) },
      { id: "c2", text: "Reviews pull requests twice a day", createdAt: daysAgo(1) },
    ];
    const verdict = admission.evaluate("Some other durable fact", coldStore, {
      limit: 20,
      now: NOW,
    });
    assert.deepEqual(verdict.candidates.map((c) => c.id), ["c1"]);
    assert.equal(verdict.candidates[0].reason, "never re-accessed");
    assert.match(verdict.suggestion, /it scores 0\.14 against a threshold of 0\.2/);
  });

  it("caps the candidate list at five", () => {
    const many = Array.from({ length: 8 }, (_, i) => ({
      id: `old${i}`,
      text: `Legacy note number ${i}`,
      createdAt: daysAgo(100 + i),
    }));
    const verdict = admission.evaluate("A brand new durable fact", many, { limit: 10, now: NOW });
    assert.equal(verdict.candidates.length, admission.CANDIDATE_LIMIT);
    assert.equal(admission.CANDIDATE_LIMIT, 5);
  });

  it("says so honestly when nothing is retireable", () => {
    const freshStore = [{ id: "f1", text: "Uses pnpm workspaces", createdAt: daysAgo(1) }];
    const verdict = admission.evaluate("A durable new fact to keep", freshStore, {
      limit: 10,
      now: NOW,
    });
    assert.equal(verdict.admit, false);
    assert.deepEqual(verdict.candidates, []);
    assert.match(verdict.suggestion, /Nothing in this store is retireable yet/);

    // Plain strings carry no metadata, so nothing can honestly be called cold.
    const strings = admission.evaluate("A durable new fact to keep", ["Uses pnpm workspaces"], {
      limit: 10,
      now: NOW,
    });
    assert.deepEqual(strings.candidates, []);
  });

  it("leaves every pre-existing verdict unchanged", () => {
    const plain = ["User prefers TypeScript over JavaScript", "User files tickets in Linear"];

    const admitted = admission.evaluate("User reviews PRs on Fridays", plain);
    assert.deepEqual(admitted, { admit: true, reason: "admitted" });

    const duplicate = admission.evaluate("User files tickets in Linear", plain);
    assert.deepEqual(duplicate, { admit: false, reason: "duplicate of entry 2" });

    const near = admission.evaluate("The user prefers TypeScript over JavaScript", plain);
    assert.equal(near.admit, false);
    assert.match(near.reason, /near-duplicate of entry 1/);
    assert.equal("candidates" in near, false, "only the budget branch carries candidates");

    const short = admission.evaluate("short", plain);
    assert.match(short.reason, /too short/);
    assert.equal("candidates" in short, false);

    const sentinel = admission.evaluate("NO_INGEST", plain);
    assert.match(sentinel.reason, /control token/);

    // A budget that is not exceeded is still admitted, with no candidates tacked on.
    const roomy = admission.evaluate("User reviews PRs on Fridays", plain, { limit: 5000, now: NOW });
    assert.deepEqual(roomy, { admit: true, reason: "admitted" });
  });
});
