"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const plugin = require("../main.js");

const tools = plugin.__test.tools;
const findTool = (name) => tools.find((t) => t.name === name);

const TEST_CONNECTION = findTool("memcode_test_connection");
const SAVE = findTool("memcode_save_memory");
const SEARCH = findTool("memcode_search_memories");
const RETRIEVE = findTool("memcode_retrieve_answer");

const TOOL_NAMES = [
  "memcode_retrieve_answer",
  "memcode_save_memory",
  "memcode_search_memories",
  "memcode_test_connection",
];

/**
 * Installs a fake host `pi` and a controlled environment for one test.
 * `settings` becomes what pi.plugin.getSettings() resolves to; `getSettings` replaces it with a
 * custom implementation (for a rejecting read); `settingsView` makes getSettings resolve to the
 * UI-shaped array the desktop renders; `surface: false` removes pi.plugin entirely and
 * `noGetSettings: true` keeps pi.plugin without a getSettings function, to model a host without
 * the API. `failRegisterAt` makes the Nth registerTool call (1-based) reject.
 * `fetch` replaces pi.net.fetch with something that rejects, to model a transport failure.
 */
function withHost(opts, fn) {
  const previousPi = globalThis.pi;
  const previousKey = process.env.MEMCODE_API_KEY;

  if (opts.apiKey === undefined) delete process.env.MEMCODE_API_KEY;
  else process.env.MEMCODE_API_KEY = opts.apiKey;

  const settings = { ...(opts.settings || {}) };
  const calls = [];
  const registered = new Map();
  const unregistered = [];
  const respond = opts.fetch || (async () => ({ status: 200, bodyText: "{}" }));
  let registerCalls = 0;

  const settingsApi = opts.surface === false
    ? {}
    : opts.noGetSettings === true
      ? { plugin: {} }
      : {
        plugin: {
          getSettings: opts.getSettings
            || (opts.settingsView === true
              ? async () => Object.entries(settings).map(([key, value]) => ({ key, type: "string", value }))
              : async () => ({ ...settings })),
        },
      };

  globalThis.pi = {
    ...settingsApi,
    net: {
      fetch: async (request) => {
        calls.push(request);
        return respond(request);
      },
    },
    agent: {
      registerTool: async (tool) => {
        registerCalls += 1;
        if (opts.failRegisterAt === registerCalls) {
          throw new Error(`registerTool failed for ${tool.name}`);
        }
        registered.set(tool.name, tool);
      },
      unregisterTool: async (name) => {
        unregistered.push(name);
        registered.delete(name);
      },
    },
  };

  return Promise.resolve()
    .then(() => fn({ calls, registered, unregistered }))
    .finally(() => {
      globalThis.pi = previousPi;
      if (previousKey === undefined) delete process.env.MEMCODE_API_KEY;
      else process.env.MEMCODE_API_KEY = previousKey;
    });
}

/** The rejection of one tool call, for assertions on the message. */
const failureOf = (promise) => promise.then(() => null, (cause) => cause);

describe("credential resolution", () => {
  it("uses the plugin setting when MEMCODE_API_KEY is absent", async () => {
    await withHost({ settings: { memcodeApiKey: "mc_from_settings" } }, async ({ calls }) => {
      const result = await TEST_CONNECTION.execute({});
      assert.equal(calls.length, 1);
      assert.equal(calls[0].headers.authorization, "Bearer mc_from_settings");
      assert.deepEqual(result, { ok: true, data: {} });
    });
  });

  it("uses MEMCODE_API_KEY when the plugin setting is empty", async () => {
    await withHost({ settings: { memcodeApiKey: "" }, apiKey: "mc_from_env" }, async ({ calls }) => {
      await TEST_CONNECTION.execute({});
      assert.equal(calls.length, 1);
      assert.equal(calls[0].headers.authorization, "Bearer mc_from_env");
    });
  });

  it("uses MEMCODE_API_KEY when the plugin setting was never written", async () => {
    await withHost({ settings: {}, apiKey: "mc_from_env" }, async ({ calls }) => {
      await TEST_CONNECTION.execute({});
      assert.equal(calls[0].headers.authorization, "Bearer mc_from_env");
    });
  });

  it("prefers the plugin setting over the environment", async () => {
    await withHost({ settings: { memcodeApiKey: "mc_from_settings" }, apiKey: "mc_from_env" }, async ({ calls }) => {
      await TEST_CONNECTION.execute({});
      assert.equal(calls[0].headers.authorization, "Bearer mc_from_settings");
    });
  });

  it("falls back to the environment when the host has no settings surface", async () => {
    await withHost({ surface: false, apiKey: "mc_env_only" }, async ({ calls }) => {
      await TEST_CONNECTION.execute({});
      assert.equal(calls[0].headers.authorization, "Bearer mc_env_only");
    });
  });

  it("falls back to the environment only when getSettings is not a function", async () => {
    await withHost({ noGetSettings: true, apiKey: "mc_env_only" }, async ({ calls }) => {
      await TEST_CONNECTION.execute({});
      assert.equal(calls[0].headers.authorization, "Bearer mc_env_only");
    });
  });

  it("rejects a settings view array instead of silently falling back to the environment", async () => {
    // The desktop's own settingsView() returns [{key,type,value}]; a plugin that trusts it would
    // read undefined for the key and then quietly use MEMCODE_API_KEY from another account.
    await withHost(
      { settingsView: true, settings: { memcodeApiKey: "mc_from_settings" }, apiKey: "mc_from_env" },
      async ({ calls }) => {
        const error = await failureOf(TEST_CONNECTION.execute({}));
        assert.ok(error instanceof Error);
        assert.match(error.message, /settings/i);
        assert.match(error.message, /array/i);
        assert.equal(calls.length, 0, "a settings-shape failure must not reach the network");
      },
    );
  });

  it("surfaces a failed settings read instead of using MEMCODE_API_KEY", async () => {
    // The settings API exists, so a rejection must not send approved memory
    // under the account the environment variable belongs to.
    const failure = new Error("settings store is unavailable");
    await withHost(
      { getSettings: async () => { throw failure; }, apiKey: "mc_other_account" },
      async ({ calls }) => {
        const error = await failureOf(TEST_CONNECTION.execute({}));
        assert.equal(error, failure);
        assert.equal(calls.length, 0);
      },
    );
  });

  it("reports a failed settings read even when no environment key is set", async () => {
    const failure = new Error("settings store is unavailable");
    await withHost({ getSettings: async () => { throw failure; } }, async ({ calls }) => {
      const error = await failureOf(SAVE.execute({ text: "approved memory" }));
      assert.equal(error, failure);
      assert.ok(!/not configured/.test(error.message));
      assert.equal(calls.length, 0);
    });
  });

  it("names both credential sources when neither is configured", async () => {
    await withHost({ settings: {}, apiKey: undefined }, async ({ calls }) => {
      const error = await failureOf(SAVE.execute({ text: "hello" }));
      assert.ok(error instanceof Error);
      assert.match(error.message, /not configured/);
      assert.match(error.message, /memcodeApiKey/);
      assert.match(error.message, /MEMCODE_API_KEY/);
      assert.equal(calls.length, 0);
    });
  });

  it("rejects a malformed key before the network without echoing it", async () => {
    await withHost({ settings: { memcodeApiKey: "mc_bad\nkey" } }, async ({ calls }) => {
      const error = await failureOf(TEST_CONNECTION.execute({}));
      assert.ok(error instanceof Error);
      assert.match(error.message, /Memcode API key is invalid/);
      assert.ok(!error.message.includes("mc_bad"));
      assert.equal(calls.length, 0);
    });
  });

  it("says the host API is missing instead of throwing a ReferenceError", async () => {
    const previousPi = globalThis.pi;
    globalThis.pi = undefined;
    try {
      const error = await failureOf(TEST_CONNECTION.execute({}));
      assert.ok(error instanceof Error);
      assert.ok(!(error instanceof ReferenceError));
      assert.match(error.message, /host API unavailable/);
    } finally {
      globalThis.pi = previousPi;
    }
  });
});

describe("transport", () => {
  it("says the credential was rejected on 401/403, and which source it came from", async () => {
    for (const status of [401, 403]) {
      for (const [opts, expectedSource] of [
        [{ settings: { memcodeApiKey: "mc_secret_123" } }, /memcodeApiKey/],
        [{ settings: {}, apiKey: "mc_secret_123" }, /MEMCODE_API_KEY/],
      ]) {
        await withHost(
          {
            ...opts,
            fetch: async () => ({ status, bodyText: JSON.stringify({ error: "invalid api key" }) }),
          },
          async () => {
            const error = await failureOf(TEST_CONNECTION.execute({}));
            assert.ok(error instanceof Error);
            assert.match(error.message, /rejected/i);
            assert.match(error.message, /key/i);
            assert.match(error.message, expectedSource);
            assert.match(error.message, new RegExp(`HTTP ${status}`));
            assert.ok(!error.message.includes("mc_secret_123"));
          },
        );
      }
    }
  });

  it("reports a server fault as status only and never leaks the key", async () => {
    await withHost(
      {
        settings: { memcodeApiKey: "mc_secret_123" },
        fetch: async () => ({ status: 500, bodyText: JSON.stringify({ error: "bad key mc_secret_123" }) }),
      },
      async () => {
        const error = await failureOf(TEST_CONNECTION.execute({}));
        assert.equal(error.message, "Memcode request failed with HTTP 500.");
        assert.ok(!error.message.includes("mc_secret_123"));
      },
    );
  });

  it("wraps a transport rejection with the endpoint and the error code", async () => {
    await withHost(
      {
        settings: { memcodeApiKey: "mc_secret_123" },
        fetch: async () => {
          throw Object.assign(new Error("fetch failed"), { code: "ECONNREFUSED" });
        },
      },
      async () => {
        const error = await failureOf(TEST_CONNECTION.execute({}));
        assert.ok(error instanceof Error);
        assert.match(error.message, /memory\.memcode\.in\/v2\/test/);
        assert.match(error.message, /ECONNREFUSED/);
        assert.match(error.message, /fetch failed/);
        assert.ok(!error.message.includes("mc_secret_123"));
      },
    );
  });

  it("surfaces 429 with a bounded retry-after", async () => {
    await withHost(
      {
        settings: { memcodeApiKey: "mc_secret_123" },
        fetch: async () => ({ status: 429, headers: { "retry-after": "15" }, bodyText: "rate limited" }),
      },
      async () => {
        const error = await failureOf(TEST_CONNECTION.execute({}));
        assert.match(error.message, /429/);
        assert.match(error.message, /Retry after 15/);
      },
    );
  });

  it("tells the model to wait when 429 carries no retry-after", async () => {
    await withHost(
      {
        settings: { memcodeApiKey: "mc_secret_123" },
        fetch: async () => ({ status: 429, headers: {}, bodyText: "rate limited" }),
      },
      async () => {
        const error = await failureOf(TEST_CONNECTION.execute({}));
        assert.match(error.message, /429/);
        assert.match(error.message, /wait|retry/i);
        assert.ok(!/undefined/.test(error.message));
      },
    );
  });

  it("never lets a caller header replace the bearer token", async () => {
    await withHost({ settings: { memcodeApiKey: "mc_secret_123" } }, async ({ calls }) => {
      await plugin.__test.memcodeRequest("/v2/test", {
        headers: { authorization: "Bearer injected-by-caller" },
      });
      assert.equal(calls[0].headers.authorization, "Bearer mc_secret_123");
    });
  });

  it("asks the host for a bounded base64 response so the cap is enforced while downloading", async () => {
    await withHost({ settings: { memcodeApiKey: "mc_secret_123" } }, async ({ calls }) => {
      await TEST_CONNECTION.execute({});
      assert.equal(calls[0].responseType, "base64");
      assert.equal(calls[0].maxResponseBytes, 256 * 1024);
    });
  });

  it("decodes a base64 response body", async () => {
    await withHost(
      {
        settings: { memcodeApiKey: "mc_secret_123" },
        fetch: async () => ({
          status: 200,
          headers: {},
          bodyText: "",
          bodyBase64: Buffer.from(JSON.stringify({ data: { saved: true } }), "utf8").toString("base64"),
        }),
      },
      async () => {
        assert.deepEqual(await SAVE.execute({ text: "hello" }), { ok: true, data: { saved: true } });
      },
    );
  });

  it("counts the response cap in UTF-8 bytes, not UTF-16 code units", async () => {
    // 200,000 CJK characters are 200,000 code units but 600,000 bytes: accepted by a
    // string-length check, rejected by a byte check.
    const wide = JSON.stringify({ data: { text: "記".repeat(200_000) } });
    await withHost(
      {
        settings: { memcodeApiKey: "mc_secret_123" },
        fetch: async () => ({ status: 200, headers: {}, bodyText: wide }),
      },
      async () => {
        const error = await failureOf(TEST_CONNECTION.execute({}));
        assert.match(error.message, /256 KiB/);
      },
    );
  });

  it("rejects an idempotency_key containing CRLF instead of forwarding it", async () => {
    await withHost({ settings: { memcodeApiKey: "mc_secret_123" } }, async ({ calls }) => {
      await assert.rejects(
        () => SAVE.execute({ text: "hello", idempotency_key: "abc\r\nx-injected: 1" }),
        /idempotency_key must not contain line breaks/,
      );
      assert.equal(calls.length, 0);
    });
  });

  it("passes a valid idempotency-key through as a header", async () => {
    await withHost({ settings: { memcodeApiKey: "mc_secret_123" } }, async ({ calls }) => {
      await SAVE.execute({ text: "hello", idempotency_key: "idem-1" });
      assert.equal(calls[0].headers["idempotency-key"], "idem-1");
      assert.equal(calls[0].headers.authorization, "Bearer mc_secret_123");
    });
  });
});

describe("lifecycle", () => {
  it("registers and unregisters all four tools", async () => {
    await withHost({}, async ({ registered }) => {
      await plugin.onLoad();
      assert.deepEqual([...registered.keys()].sort(), TOOL_NAMES);
      await plugin.onUnload();
      assert.equal(registered.size, 0);
    });
  });

  it("does not duplicate registrations or unregistrations on a second onLoad", async () => {
    await withHost({}, async ({ registered, unregistered }) => {
      await plugin.onLoad();
      await plugin.onLoad();
      assert.equal(registered.size, 4);
      await plugin.onUnload();
      assert.deepEqual(unregistered.slice().sort(), TOOL_NAMES);
      assert.equal(registered.size, 0);
    });
  });

  it("unregisters the tools it did register when the first load fails", async () => {
    await withHost({ failRegisterAt: 3 }, async ({ registered, unregistered }) => {
      await assert.rejects(() => plugin.onLoad(), /registerTool failed/);
      assert.equal(registered.size, 0);
      assert.deepEqual(unregistered.slice().sort(), ["memcode_save_memory", "memcode_test_connection"]);
    });
  });

  it("rolls back a failed second registration from the names kept across reloads", async () => {
    // The 7th registerTool call is the third tool of the second onLoad.
    await withHost({ failRegisterAt: 7 }, async ({ registered, unregistered }) => {
      await plugin.onLoad();
      await assert.rejects(() => plugin.onLoad(), /registerTool failed/);
      assert.equal(registered.size, 0);
      assert.deepEqual(unregistered.slice().sort(), TOOL_NAMES);

      // The rollback already cleared the names, so onUnload adds no repeats.
      await plugin.onUnload();
      assert.deepEqual(unregistered.slice().sort(), TOOL_NAMES);
    });
  });
});

describe("tool behavior", () => {
  it("validates tool input arguments before the network", async () => {
    await withHost({ settings: { memcodeApiKey: "mc_secret_123" } }, async ({ calls }) => {
      await assert.rejects(() => SAVE.execute({ text: "   " }), /text is required/);
      await assert.rejects(() => SAVE.execute({ text: 123 }), /text must be a string/);
      await assert.rejects(() => SAVE.execute({ text: "hello", effort_level: "ULTRA" }), /effort_level must be one of/);
      await assert.rejects(() => SEARCH.execute({ query: "theme", mode: "invalid" }), /mode must be one of/);
      await assert.rejects(() => SEARCH.execute({ query: "theme", top_k: 0 }), /top_k must be an integer/);
      await assert.rejects(() => SEARCH.execute({ query: { a: 1 } }), /query must be a string/);
      await assert.rejects(() => RETRIEVE.execute({ query: "" }), /query is required/);
      await assert.rejects(() => RETRIEVE.execute({}), /query must be a string/);
      assert.equal(calls.length, 0);
    });
  });

  it("sends forget only for a boolean true", async () => {
    await withHost({ settings: { memcodeApiKey: "mc_secret_123" } }, async ({ calls }) => {
      await SAVE.execute({ text: "a", forget: "false" });
      await SAVE.execute({ text: "a", forget: 0 });
      await SAVE.execute({ text: "a", forget: true });
      await SAVE.execute({ text: "a" });
      assert.deepEqual(calls.map((call) => JSON.parse(call.body).forget), [false, false, true, false]);
    });
  });

  it("does not request original chunks unless the model asks for them", async () => {
    await withHost({ settings: { memcodeApiKey: "mc_secret_123" } }, async ({ calls }) => {
      await SEARCH.execute({ query: "theme" });
      await SEARCH.execute({ query: "theme", include_original_chunks: true });

      const [byDefault, explicit] = calls.map((call) => JSON.parse(call.body));
      assert.equal(byDefault.include_original_chunks, false, "the largest payload must not be the default");
      assert.equal(explicit.include_original_chunks, true);
    });
  });

  it("returns one envelope shape whether data is an object or an array", async () => {
    await withHost(
      {
        settings: { memcodeApiKey: "mc_secret_123" },
        fetch: async () => ({ status: 200, bodyText: JSON.stringify({ data: { saved: true, id: "m1" } }) }),
      },
      async () => {
        assert.deepEqual(await SAVE.execute({ text: "Remember I prefer dark themes" }), {
          ok: true,
          data: { saved: true, id: "m1" },
        });
      },
    );

    await withHost(
      {
        settings: { memcodeApiKey: "mc_secret_123" },
        fetch: async () => ({ status: 200, bodyText: JSON.stringify({ data: [{ id: 2 }, { id: 1 }] }) }),
      },
      async () => {
        assert.deepEqual(await SEARCH.execute({ query: "theme" }), {
          ok: true,
          data: [{ id: 2 }, { id: 1 }],
        });
      },
    );
  });

  it("marks a 2xx POST with an empty body as unconfirmed so a retry cannot double-write", async () => {
    await withHost(
      {
        settings: { memcodeApiKey: "mc_secret_123" },
        fetch: async () => ({ status: 200, headers: {} }),
      },
      async () => {
        const result = await SAVE.execute({ text: "hello" });
        assert.equal(result.ok, true);
        assert.equal(result.unconfirmed, true);
        assert.match(result.note, /may or may not/);
        assert.match(result.note, /do not retry/i);
      },
    );
  });

  it("accepts an empty body from a GET as an empty result", async () => {
    await withHost(
      {
        settings: { memcodeApiKey: "mc_secret_123" },
        fetch: async () => ({ status: 200, headers: {} }),
      },
      async () => {
        const result = await TEST_CONNECTION.execute({});
        assert.deepEqual(result, { ok: true, data: {} });
        assert.equal(result.unconfirmed, undefined);
      },
    );
  });

  it("rejects a non-object JSON response", async () => {
    await withHost(
      {
        settings: { memcodeApiKey: "mc_secret_123" },
        fetch: async () => ({ status: 200, bodyText: "[1,2,3]" }),
      },
      async () => {
        await assert.rejects(() => TEST_CONNECTION.execute({}), /invalid response shape/);
      },
    );
  });
});

describe("manifest and code agree", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8"));
  const declared = new Map((manifest.contributes?.agentTools || []).map((tool) => [tool.name, tool]));

  it("declares every tool once, with the same risk and description as main.js", () => {
    assert.deepEqual([...declared.keys()].sort(), TOOL_NAMES);
    for (const tool of tools) {
      const entry = declared.get(tool.name);
      assert.ok(entry, `${tool.name} is missing from manifest.json`);
      assert.equal(entry.risk, tool.risk, `${tool.name} risk differs`);
      assert.equal(entry.description, tool.description, `${tool.name} description differs`);
      assert.deepEqual(entry.schema, tool.schema, `${tool.name} schema differs`);
    }
  });

  it("declares a piDesktop floor at the version that shipped contributes.settings", () => {
    const floor = manifest.engines?.piDesktop || "";
    const match = /^>=\s*(\d+)\.(\d+)\.(\d+)$/.exec(floor);
    assert.ok(match, `engines.piDesktop must be a ">=x.y.z" range, got ${JSON.stringify(floor)}`);
    const [major, minor] = [Number(match[1]), Number(match[2])];
    assert.ok(
      major > 0 || minor >= 15,
      `engines.piDesktop ${floor} is below the 0.15.0 floor used by the other plugins on the same settings API`,
    );
  });
});
