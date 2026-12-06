"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const plugin = require("../main.js");

function withMockEnv(opts, fn) {
  const prevPi = globalThis.pi;
  const prevKey = process.env.MEMCODE_API_KEY;
  if (opts.apiKey === undefined) delete process.env.MEMCODE_API_KEY;
  else process.env.MEMCODE_API_KEY = opts.apiKey;
  globalThis.pi = opts.pi;

  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.pi = prevPi;
      if (prevKey === undefined) delete process.env.MEMCODE_API_KEY;
      else process.env.MEMCODE_API_KEY = prevKey;
    });
}

describe("in.memcode.memory", () => {
  it("registers and unregisters all four Memcode tools", async () => {
    const registered = new Map();
    await withMockEnv(
      {
        pi: {
          agent: {
            registerTool: async (tool) => registered.set(tool.name, tool),
            unregisterTool: async (name) => registered.delete(name),
          },
          net: { fetch: async () => ({ status: 200, bodyText: "{}" }) },
        },
      },
      async () => {
        await plugin.onLoad();
        assert.deepEqual([...registered.keys()].sort(), [
          "memcode_retrieve_answer",
          "memcode_save_memory",
          "memcode_search_memories",
          "memcode_test_connection",
        ]);
        await plugin.onUnload();
        assert.equal(registered.size, 0);
      },
    );
  });

  it("validates API key and tool input arguments", async () => {
    const saveTool = plugin.__test.tools.find((t) => t.name === "memcode_save_memory");
    const searchTool = plugin.__test.tools.find((t) => t.name === "memcode_search_memories");
    const retrieveTool = plugin.__test.tools.find((t) => t.name === "memcode_retrieve_answer");

    await withMockEnv(
      {
        apiKey: undefined,
        pi: { net: { fetch: async () => ({ status: 200, bodyText: "{}" }) } },
      },
      async () => {
        await assert.rejects(() => saveTool.execute({ text: "hello" }), /MEMCODE_API_KEY is not configured/);
      },
    );

    await withMockEnv(
      {
        apiKey: "test-key",
        pi: { net: { fetch: async () => ({ status: 200, bodyText: "{}" }) } },
      },
      async () => {
        await assert.rejects(() => saveTool.execute({ text: "   " }), /text is required/);
        await assert.rejects(
          () => searchTool.execute({ query: "theme", mode: "invalid" }),
          /mode must be one of/,
        );
        await assert.rejects(
          () => searchTool.execute({ query: "theme", top_k: 0 }),
          /top_k must be an integer/,
        );
        await assert.rejects(() => retrieveTool.execute({ query: "" }), /query is required/);
      },
    );
  });

  it("unwraps payload.data, passes idempotency-key, and surfaces 429 retry-after", async () => {
    const calls = [];
    await withMockEnv(
      {
        apiKey: "mc_secret_123",
        pi: {
          net: {
            fetch: async (req) => {
              calls.push(req);
              if (req.url.endsWith("/v2/memory/ingest")) {
                return { status: 200, bodyText: JSON.stringify({ data: { saved: true, id: "m1" } }) };
              }
              return { status: 429, headers: { "retry-after": "15" }, bodyText: "" };
            },
          },
        },
      },
      async () => {
        const saveTool = plugin.__test.tools.find((t) => t.name === "memcode_save_memory");
        const saved = await saveTool.execute({
          text: "Remember I prefer dark themes",
          idempotency_key: "idem-1",
        });
        assert.deepEqual(saved, { saved: true, id: "m1" });
        assert.equal(calls[0].headers["idempotency-key"], "idem-1");
        assert.equal(calls[0].headers.authorization, "Bearer mc_secret_123");

        const testTool = plugin.__test.tools.find((t) => t.name === "memcode_test_connection");
        await assert.rejects(() => testTool.execute({}), /HTTP 429\. Retry after 15\./);
      },
    );
  });
});
