# Memcode Memory

Adds explicit Memcode long-term-memory tools to PI-Desktop agents. The plugin
uses Memcode's personal v2 API, so the API credential determines the user; no
user ID or integration attribution is accepted from agent arguments.

## Setup

Set the key in this plugin's settings: open the plugin's settings sheet in
PI-Desktop and fill in **Memcode API key** (`memcodeApiKey`).

PI-Desktop has no secret setting type, so the key is stored in clear text in the
plugin's settings file on disk, where anything that can read the PI-Desktop
profile can read it. Treat that file as sensitive.

For local development the plugin also accepts the key from the environment that
starts PI-Desktop. The variable is only read when the setting is empty:

```bash
export MEMCODE_API_KEY=your_memcode_api_key
```

That fallback exists for developer runs: the installed app starts plugin code in
a utility process whose environment is an allow-list that does not include
`MEMCODE_API_KEY`. The fallback applies only when the setting is empty *and* the
host exposes no settings API at all. If the host does expose one and reading it
fails, the tool reports that failure instead of using the environment variable,
so approved memory is never written under the wrong account. With neither
source configured, every tool fails before any network call and says which two
sources it looked at.

Start with `memcode_test_connection`, then explicitly approve memory writes when
PI asks.

## Tools

| Tool | Risk | Operation |
| --- | --- | --- |
| `memcode_test_connection` | Medium | `GET /v2/test`; validates the configured credential without reading memory |
| `memcode_save_memory` | High | `POST /v2/memory/ingest`; persists user-approved text and returns an asynchronous job receipt |
| `memcode_search_memories` | Medium | `POST /v2/memory/search`; searches the authenticated user's memory/chunk index |
| `memcode_retrieve_answer` | Medium | `POST /v2/memory/retrieve`; returns a grounded answer and source records |

PI-Desktop exposes these under its normal plugin-prefixed tool names.

## Capability and data-flow review

| Entry point | Data read | Destination | Permission | Confirmation/bounds | Cleanup |
| --- | --- | --- | --- | --- | --- |
| All tools | `memcodeApiKey` plugin setting (clear text) or `MEMCODE_API_KEY`, and tool arguments | `https://memory.memcode.in` only | `net.fetch` | PI install grant; 20s timeout; post-hoc 256 KiB response cap; no redirects outside allowlist | No background task and no in-memory token cache; the key persists only in the plugin settings file when configured there |
| Save tool | User-approved text and optional assistant response | `/v2/memory/ingest` | `agent.tool.register`, `net.fetch` | High-risk agent-tool approval; 20,000-character fields | Durable data follows the user's Memcode retention settings |
| Search/retrieve | Query and bounded numeric options | `/v2/memory/search`, `/v2/memory/retrieve` | `agent.tool.register`, `net.fetch` | Medium-risk tool policy; query and result bounds | No plugin-local cache |

The plugin has no third-party runtime dependencies, native code, dynamic code,
filesystem access, telemetry, retries, timers, or background services. It does
not send client-provided attribution headers or metadata; Memcode assigns any
integration attribution server-side.

## Failure behavior

- Missing or malformed credentials (from the plugin setting or `MEMCODE_API_KEY`)
  fail before the network call and never echo the value.
- HTTP errors expose only the status (and bounded `Retry-After` for 429), not
  response bodies that could contain sensitive details.
- Malformed or oversized JSON responses are rejected.
- The plugin never retries a write automatically.
- Unload unregisters every tool, including after a partially failed load.

Deleting memories is intentionally outside this first version because
PI-Desktop agent tools must not perform destructive remote actions without a
separate, explicit design and confirmation path.
