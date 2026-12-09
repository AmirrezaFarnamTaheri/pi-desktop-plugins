"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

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
 * `settings` becomes what pi.plugin.getSettings() resolves to; `surface: false`
 * removes pi.plugin entirely to model a host without a settings API.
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

  globalThis.pi = {
    ...(opts.surface === false
      ? {}
      : { plugin: { getSettings: async () => ({ ...settings }) } }),
    net: {
      fetch: async (request) => {
        calls.push(request);
        return respond(request);
      },
    },
    agent: {
      registerTool: async (tool) => {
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

describe("credential resolution", () => {
  it("uses the plugin setting when MEMCODE_API_KEY is absent", async () => {
    await withHost({ settings: { memcodeApiKey: "mc_from_settings" } }, async ({ calls }) => {
      const result = await TEST_CONNECTION.execute({});
      assert.equal(calls.length, 1);
      assert.equal(calls[0].headers.authorization, "Bearer mc_from_settings");
      assert.deepEqual(result, {});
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

  it("names both credential sources when neither is configured", async () => {
    await withHost({ settings: {}, apiKey: undefined }, async ({ calls }) => {
      const error = await SAVE.execute({ text: "hello" }).then(() => null, (cause) => cause);
      assert.ok(error instanceof Error);
      assert.match(error.message, /not configured/);
      assert.match(error.message, /memcodeApiKey/);
      assert.match(error.message, /MEMCODE_API_KEY/);
      assert.equal(calls.length, 0);
    });
  });

  it("rejects a malformed key before the network without echoing it", async () => {
    await withHost({ settings: { memcodeApiKey: "mc_bad\nkey" } }, async ({ calls }) => {
      const error = await TEST_CONNECTION.execute({}).then(() => null, (cause) => cause);
      assert.ok(error instanceof Error);
      assert.match(error.message, /Memcode API key is invalid/);
      assert.ok(!error.message.includes("mc_bad"));
      assert.equal(calls.length, 0);
    });
  });
});

describe("transport", () => {
  it("returns status only for 401 and 500 and never leaks the key", async () => {
    for (const status of [401, 500]) {
      await withHost(
        {
          settings: { memcodeApiKey: "mc_secret_123" },
          fetch: async () => ({ status, bodyText: JSON.stringify({ error: "bad key mc_secret_123" }) }),
        },
        async () => {
          const error = await TEST_CONNECTION.execute({}).then(() => null, (cause) => cause);
          assert.ok(error instanceof Error);
          assert.equal(error.message, `Memcode request failed with HTTP ${status}.`);
          assert.ok(!error.message.includes("mc_secret_123"));
        },
      );
    }
  });

  it("surfaces 429 with a bounded retry-after and no body", async () => {
    await withHost(
      {
        settings: { memcodeApiKey: "mc_secret_123" },
        fetch: async () => ({ status: 429, headers: { "retry-after": "15" }, bodyText: "rate limited" }),
      },
      async () => {
        const error = await TEST_CONNECTION.execute({}).then(() => null, (cause) => cause);
        assert.equal(error.message, "Memcode request failed with HTTP 429. Retry after 15.");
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

  it("unwraps an object payload.data", async () => {
    await withHost(
      {
        settings: { memcodeApiKey: "mc_secret_123" },
        fetch: async () => ({ status: 200, bodyText: JSON.stringify({ data: { saved: true, id: "m1" } }) }),
      },
      async () => {
        assert.deepEqual(await SAVE.execute({ text: "Remember I prefer dark themes" }), { saved: true, id: "m1" });
      },
    );
  });

  it("does not unwrap an array payload.data past the shape guard", async () => {
    await withHost(
      {
        settings: { memcodeApiKey: "mc_secret_123" },
        fetch: async () => ({ status: 200, bodyText: JSON.stringify({ data: [1, 2, 3] }) }),
      },
      async () => {
        assert.deepEqual(await TEST_CONNECTION.execute({}), { data: [1, 2, 3] });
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
