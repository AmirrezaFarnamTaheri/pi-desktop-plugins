"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { MAX_KEY_CHARS, canonicalKey, createGate } = require("../lib/confirm.cjs");

/** A gate on a hand-driven clock, so "inside the window" is a number, not a wait. */
function fakeClock(startMs = 0) {
  let at = startMs;
  return {
    now: () => at,
    advance(ms) {
      at += ms;
      return at;
    },
  };
}

describe("canonical key", () => {
  it("sorts keys at every depth, so build order does not matter", () => {
    const a = canonicalKey({ b: 2, a: { d: 4, c: { f: 6, e: 5 } } });
    const b = canonicalKey({ a: { c: { e: 5, f: 6 }, d: 4 }, b: 2 });
    assert.equal(a, b);
    assert.equal(typeof a, "string");
  });

  it("keeps different values distinct", () => {
    assert.notEqual(canonicalKey({ n: 1 }), canonicalKey({ n: "1" }));
    assert.notEqual(canonicalKey({ a: 1 }), canonicalKey({ a: 1, b: 2 }));
    assert.notEqual(canonicalKey({ a: undefined }), canonicalKey({ a: null }));
    assert.notEqual(canonicalKey([1, 2]), canonicalKey([2, 1]));
    assert.notEqual(canonicalKey("clear"), canonicalKey(["clear"]));
  });

  it("serializes a string action the same way every time", () => {
    assert.equal(canonicalKey("storage_import:clear"), canonicalKey("storage_import:clear"));
    assert.notEqual(canonicalKey("clear"), canonicalKey("clear "));
  });

  it("hashes a long key instead of truncating it, so long payloads stay distinct", () => {
    const key = canonicalKey({ state: "u".repeat(4000), tail: "a" });
    const other = canonicalKey({ state: "u".repeat(4000), tail: "b" });
    // The two differ only past the old cap, which is exactly the case truncation
    // got wrong: the second one would have confirmed an action never shown.
    assert.notEqual(key, other);
    assert.ok(key.startsWith("sha256:"));
    assert.ok(key.length < MAX_KEY_CHARS, "a digest is shorter than the text it replaces");
    assert.equal(canonicalKey({ state: "u".repeat(4000), tail: "a" }), key, "the same action still matches");
  });

  it("does not throw on hostile input", () => {
    const circular = { tag: "loop" };
    circular.self = circular;
    const hostile = [
      null,
      undefined,
      42,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      true,
      "",
      "x".repeat(100000),
      circular,
      [circular],
      { fn: () => {} },
      { sym: Symbol("s") },
      { big: 10n },
      JSON.stringify({ note: "looks circular but is text" }),
    ];
    for (const value of hostile) {
      const key = canonicalKey(value);
      assert.equal(typeof key, "string");
      assert.ok(key.length <= MAX_KEY_CHARS);
    }
    const throwing = {
      get boom() {
        throw new Error("getter threw");
      },
    };
    assert.equal(typeof canonicalKey(throwing), "string");
  });
});

describe("two-call confirmation", () => {
  it("holds the first call pending and confirms the identical resubmission", () => {
    const gate = createGate({ now: fakeClock().now });
    const action = { tool: "storage_import", clear: true, state: { origin: "https://example.com" } };
    const first = gate.request(action);
    assert.equal(first.state, "pending");
    const second = gate.request(action);
    assert.equal(second.state, "confirmed");
    assert.equal(second.key, first.key);
  });

  it("is not confirmed by a different action that happens to be pending nearby", () => {
    const gate = createGate({ now: fakeClock().now });
    assert.equal(gate.request({ tool: "a" }).state, "pending");
    assert.equal(gate.request({ tool: "b" }).state, "pending");
    // Confirming b did not stand in for a: a is still waiting for its own repeat.
    assert.equal(gate.request({ tool: "b" }).state, "confirmed");
    assert.equal(gate.request({ tool: "a" }).state, "confirmed");
  });

  it("ignores key order but not values", () => {
    const gate = createGate({ now: fakeClock().now });
    assert.equal(gate.request({ b: 2, a: 1 }).state, "pending");
    assert.equal(gate.request({ a: 1, b: 2 }).state, "confirmed");
    assert.equal(gate.request({ a: 1, b: 3 }).state, "pending");
    assert.equal(gate.request({ a: 1, b: 3 }).state, "confirmed");
  });

  it("treats an expired entry as unseen", () => {
    const clock = fakeClock(1000);
    const gate = createGate({ now: clock.now, ttlMs: 1000 });
    const first = gate.request({ clear: true });
    assert.equal(first.state, "pending");
    assert.equal(first.expiresAt, 2000);

    clock.advance(1000);
    const late = gate.request({ clear: true });
    assert.equal(late.state, "pending");
    assert.equal(late.expiresAt, 3000);

    clock.advance(10);
    assert.equal(gate.request({ clear: true }).state, "confirmed");
  });

  it("starts a new pending cycle on the third call after a confirmation", () => {
    const gate = createGate({ now: fakeClock().now });
    assert.equal(gate.request({ clear: true }).state, "pending");
    assert.equal(gate.request({ clear: true }).state, "confirmed");
    assert.equal(gate.request({ clear: true }).state, "pending");
    assert.equal(gate.request({ clear: true }).state, "confirmed");
  });

  it("uses the injected clock rather than the wall clock", () => {
    const clock = fakeClock(5000);
    const gate = createGate({ now: clock.now, ttlMs: 250 });
    assert.equal(gate.request({ clear: true }).expiresAt, 5250);

    const real = createGate({ ttlMs: 9000 });
    const expiresAt = real.request({ clear: true }).expiresAt;
    assert.ok(Math.abs(expiresAt - (Date.now() + 9000)) < 5000);
  });
});

describe("entry bounds and lifetime", () => {
  it("drops expired entries instead of only ignoring them", () => {
    const clock = fakeClock();
    const gate = createGate({ now: clock.now, ttlMs: 500 });
    for (let i = 0; i < 10; i += 1) gate.request({ i });
    assert.equal(gate.size(), 10);
    clock.advance(500);
    assert.equal(gate.size(), 0);
  });

  it("stays bounded under many distinct keys, evicting the oldest insertion", () => {
    const gate = createGate({ now: fakeClock().now, maxEntries: 4 });
    for (let i = 0; i < 200; i += 1) gate.request({ i });
    assert.equal(gate.size(), 4);
    // FIFO: the newest key is still confirmable, the first one was evicted.
    assert.equal(gate.request({ i: 199 }).state, "confirmed");
    assert.equal(gate.request({ i: 0 }).state, "pending");
    assert.ok(gate.size() <= 4);
  });

  it("clears everything on reset", () => {
    const gate = createGate({ now: fakeClock().now });
    gate.request({ clear: true });
    assert.equal(gate.size(), 1);
    gate.reset();
    assert.equal(gate.size(), 0);
    assert.equal(gate.request({ clear: true }).state, "pending");
  });

  it("no-ops on hostile actions and hostile options instead of throwing", () => {
    const circular = { tag: "loop" };
    circular.self = circular;
    const gates = [
      createGate(),
      createGate(null),
      createGate({ maxEntries: 0, ttlMs: -5, now: "not a function" }),
      createGate({
        now: () => {
          throw new Error("clock threw");
        },
      }),
      createGate({ now: () => Number.NaN }),
    ];
    for (const gate of gates) {
      for (const action of [null, 42, circular, "x".repeat(5000)]) {
        const first = gate.request(action);
        assert.equal(first.state, "pending");
        // Whatever the input, the same input again is the confirmation.
        assert.equal(gate.request(action).state, "confirmed");
        gate.reset();
      }
      // A payload the gate cannot read is never confirmable: it must not confirm
      // another unreadable action, or itself.
      const unreadable = {
        get boom() {
          throw new Error("getter");
        },
      };
      assert.equal(gate.request(unreadable).state, "pending");
      assert.equal(gate.request(unreadable).state, "pending");
      gate.reset();
      assert.ok(gate.size() >= 0);
    }
  });
});

  it("keeps payloads that differ only below the depth limit distinct", () => {
    const nest = (depth, leaf) => {
      let node = { leaf };
      for (let i = 0; i < depth; i += 1) node = { child: node };
      return node;
    };
    const first = { state: nest(14, "a") };
    const second = { state: nest(14, "b") };
    // Both used to canonicalise to "<deep>" at depth 12, so the gate treated the
    // second request as a repeat of the first and let it through.
    assert.notEqual(canonicalKey(first), canonicalKey(second));
    const gate = createGate({ now: () => 1000 });
    assert.equal(gate.request(first).state, "pending");
    assert.equal(gate.request(second).state, "pending", "a different deep payload is not a repeat");
    assert.equal(gate.request(first).state, "confirmed", "the first payload still confirms");
  });

it("never lets one unreadable payload confirm a different one", () => {
  // Both used to canonicalise to "<unreadable>", so a second, different action
  // the user never saw could confirm the first.
  const first = {
    get boom() {
      throw new Error("a");
    },
  };
  const second = {
    tag: "b",
    get bang() {
      throw new Error("b");
    },
  };
  const keyFirst = canonicalKey(first);
  const keySecond = canonicalKey(second);
  assert.equal(typeof keyFirst, "string");
  assert.notEqual(keyFirst, keySecond);
  assert.ok(keyFirst.length <= MAX_KEY_CHARS);

  const gate = createGate({ now: fakeClock().now });
  assert.equal(gate.request(first).state, "pending");
  assert.equal(gate.request(second).state, "pending", "a different unreadable action is not a repeat");
  assert.equal(gate.request(first).state, "pending", "an unreadable action cannot confirm itself");
  assert.equal(gate.request(second).state, "pending");
});
