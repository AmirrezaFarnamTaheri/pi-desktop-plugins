const API_ORIGIN = "https://memory.memcode.in";
const RESPONSE_LIMIT = 256 * 1024;
const SETTINGS_KEY = "memcodeApiKey";
const ENV_KEY = "MEMCODE_API_KEY";
const CREDENTIAL_SOURCES = `the ${SETTINGS_KEY} plugin setting or the ${ENV_KEY} environment variable`;
const CREDENTIAL_NOTE = `Uses the Memcode API key from this plugin's settings, where it is stored in clear text, or from ${ENV_KEY}.`;
const UNCONFIRMED_WRITE =
  "Memcode accepted the write (HTTP 2xx) but returned no body, so it may or may not have been " +
  "applied — do not retry it blindly; search for the memory first to check for a duplicate.";
const registeredTools = new Set();

/**
 * The one place the host API is read. Everything else used a bare `pi`, so a host that does not
 * expose the global produced `ReferenceError: pi is not defined` instead of an actionable message.
 */
function hostApi() {
  const api = globalThis.pi;
  if (!api) {
    throw new Error(
      "Memcode host API unavailable: globalThis.pi is not defined in this context, so the plugin " +
        "cannot reach the host. This is a host/runtime problem, not a credential problem.",
    );
  }
  return api;
}

/**
 * PI-Desktop runs plugin code in a utility process whose environment is an
 * allow-list that does not include MEMCODE_API_KEY, so the plugin setting is
 * the source that works in the installed app. The environment variable is kept
 * as a fallback for local development and for in-process hosts.
 *
 * The fallback applies only when the settings API is genuinely absent, that is
 * when the host exposes no `getSettings` function. When a host exposes one and
 * its read rejects, the rejection is surfaced instead: silently falling back to
 * MEMCODE_API_KEY could send approved memory under a different account.
 */
function hasSettingsApi(api) {
  return Boolean(api && api.plugin) && typeof api.plugin.getSettings === "function";
}

/** Resolves the key and remembers which of the two sources produced it, for error messages. */
async function resolveApiKey() {
  const api = hostApi();
  let configured;
  let source = `the ${ENV_KEY} environment variable`;
  if (hasSettingsApi(api)) {
    const settings = await api.plugin.getSettings();
    // The desktop renders settings as a [{key,type,value}] view. Reading a key off that array
    // yields undefined, which used to fall through to the environment variable and report "not
    // configured" while the setting was in fact filled in.
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
      throw new Error(
        "Memcode could not read its settings: the host returned " +
          `${Array.isArray(settings) ? "an array (the settings view)" : typeof settings} ` +
          "instead of a {key: value} object of configured values. Refusing to fall back to " +
          `${ENV_KEY}, because that could write memory under a different account.`,
      );
    }
    configured = settings[SETTINGS_KEY];
    source = `the ${SETTINGS_KEY} plugin setting`;
  }
  const fromSettings = typeof configured === "string" ? configured.trim() : "";
  const fromEnv = String(process.env[ENV_KEY] || "").trim();
  const value = fromSettings || fromEnv;
  if (!value) {
    throw new Error(`Memcode API key is not configured. Set ${CREDENTIAL_SOURCES}.`);
  }
  if (value.length > 16384 || /[\r\n]/.test(value)) {
    throw new Error("Memcode API key is invalid: at most 16384 characters, no line breaks.");
  }
  if (!fromSettings) source = `the ${ENV_KEY} environment variable`;
  return { apiKey: value, source };
}

function requiredString(value, name, maxLength) {
  if (typeof value !== "string") throw new Error(`${name} must be a string.`);
  const normalized = value.trim();
  if (!normalized) throw new Error(`${name} is required.`);
  if (normalized.length > maxLength) throw new Error(`${name} exceeds ${maxLength} characters.`);
  return normalized;
}

function optionalString(value, name, maxLength) {
  if (value === undefined || value === null || value === "") return undefined;
  return requiredString(value, name, maxLength);
}

function optionalInteger(value, name, minimum, maximum) {
  if (value === undefined || value === null) return undefined;
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}.`);
  }
  return value;
}

function optionalNumber(value, name, minimum, maximum) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be between ${minimum} and ${maximum}.`);
  }
  return value;
}

function optionalEnum(value, name, values) {
  if (value === undefined || value === null) return undefined;
  if (!values.includes(value)) throw new Error(`${name} must be one of: ${values.join(", ")}.`);
  return value;
}

function compact(object) {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
}

/** The response body as bytes: the host returns `bodyBase64` for a bounded response. */
function responseBytes(response) {
  if (typeof response.bodyBase64 === "string") return Buffer.from(response.bodyBase64, "base64");
  return Buffer.from(String(response.bodyText ?? ""), "utf8");
}

function statusError(status, headers, source) {
  const retryAfter = headers?.["retry-after"] ?? headers?.["Retry-After"];
  if (status === 401 || status === 403) {
    return new Error(
      `Memcode rejected the credential: HTTP ${status} from ${API_ORIGIN} means the API key from ` +
        `${source} was refused. Re-copy the key from your Memcode account, paste it into this ` +
        "plugin's setting, and run this tool again. A 401/403 is not a server fault — the key " +
        "itself did not authenticate.",
    );
  }
  if (status === 429) {
    const wait = retryAfter
      ? ` Retry after ${String(retryAfter).slice(0, 32)}.`
      : " Wait a little and retry; the plugin never retries automatically.";
    return new Error(`Memcode is rate limiting this account (HTTP 429).${wait}`);
  }
  return new Error(`Memcode request failed with HTTP ${status}.`);
}

/**
 * One request path for every tool: credential, bounded response, byte-accurate size check,
 * status-specific diagnostics, and one response envelope.
 */
async function memcodeRequest(path, { method = "GET", body, headers = {} } = {}) {
  const api = hostApi();
  const { apiKey, source } = await resolveApiKey();
  let response;
  try {
    response = await api.net.fetch({
      url: `${API_ORIGIN}${path}`,
      method,
      headers: {
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
        // Last on purpose: no caller header may replace the bearer token.
        authorization: `Bearer ${apiKey}`,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      // maxResponseBytes is only accepted (and can only protect anything) for a base64 response:
      // the host refuses the option for text bodies and downloads those in full. Asking for bytes
      // is what makes the cap a download limit instead of a post-hoc check.
      responseType: "base64",
      maxResponseBytes: RESPONSE_LIMIT,
      timeoutMs: 20000,
    });
  } catch (error) {
    const code = error && error.code ? ` (${error.code})` : "";
    const detail = (error && error.message) || String(error);
    throw new Error(
      `Memcode request to ${API_ORIGIN}${path} failed${code}: ${detail}. ` +
        "Check the network connection and that memory.memcode.in is reachable.",
    );
  }

  if (response.status < 200 || response.status >= 300) {
    throw statusError(response.status, response.headers, source);
  }

  const bytes = responseBytes(response);
  if (bytes.length > RESPONSE_LIMIT) {
    throw new Error(
      `Memcode response exceeded the ${RESPONSE_LIMIT / 1024} KiB limit ` +
        `(${bytes.length} bytes). Narrow the query (fewer top_k results, or mode "memories") ` +
        "instead of retrying it unchanged.",
    );
  }
  const bodyText = bytes.toString("utf8");
  if (!bodyText.trim()) {
    // A 2xx with no body on a write gives no receipt: the model must not treat it as proof and
    // must not retry it blindly, or the same memory is written twice.
    if (method !== "GET") {
      return { ok: true, unconfirmed: true, data: {}, note: UNCONFIRMED_WRITE };
    }
    return { ok: true, data: {} };
  }

  let payload;
  try {
    payload = JSON.parse(bodyText);
  } catch {
    throw new Error("Memcode returned an invalid JSON response.");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Memcode returned an invalid response shape.");
  }
  // One envelope for every endpoint: `data` is whatever the API put there (object or array), so
  // the model never sees an unwrapped body from one path and a wrapped one from another.
  return { ok: true, data: payload.data === undefined ? payload : payload.data };
}

const tools = [
  {
    name: "memcode_test_connection",
    description: `Verify that the configured Memcode credential is valid without reading or writing memories. ${CREDENTIAL_NOTE}`,
    risk: "medium",
    schema: { type: "object", properties: {}, additionalProperties: false },
    execute: async () => memcodeRequest("/v2/test"),
  },
  {
    name: "memcode_save_memory",
    description: `Persist user-approved text to the authenticated user's Memcode long-term memory. A 2xx with an empty response body is reported as unconfirmed rather than as a saved memory. ${CREDENTIAL_NOTE}`,
    risk: "high",
    schema: {
      type: "object",
      properties: {
        text: { type: "string", minLength: 1, maxLength: 20000 },
        agent_response: { type: "string", maxLength: 20000 },
        effort_level: { type: "string", enum: ["low", "high"] },
        forget: { type: "boolean" },
        idempotency_key: { type: "string", minLength: 1, maxLength: 256 },
      },
      required: ["text"],
      additionalProperties: false,
    },
    execute: async (args = {}) => {
      const idempotencyKey = optionalString(args.idempotency_key, "idempotency_key", 256);
      if (idempotencyKey !== undefined && /[\r\n]/.test(idempotencyKey)) {
        throw new Error("idempotency_key must not contain line breaks.");
      }
      return memcodeRequest("/v2/memory/ingest", {
        method: "POST",
        headers: idempotencyKey ? { "idempotency-key": idempotencyKey } : {},
        body: compact({
          user_query: requiredString(args.text, "text", 20000),
          agent_response: optionalString(args.agent_response, "agent_response", 20000),
          effort_level: optionalEnum(args.effort_level, "effort_level", ["low", "high"]) || "low",
          forget: args.forget === true,
        }),
      });
    },
  },
  {
    name: "memcode_search_memories",
    description: `Search the authenticated user's Memcode memories. Original stored chunks are only requested when include_original_chunks is true, because they are the largest part of the response. ${CREDENTIAL_NOTE}`,
    risk: "medium",
    schema: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1, maxLength: 4000 },
        mode: { type: "string", enum: ["default", "chunks", "memories"] },
        top_k: { type: "integer", minimum: 1, maximum: 100 },
        original_top_k: { type: "integer", minimum: 1, maximum: 100 },
        include_original_chunks: { type: "boolean" },
        search_mode: { type: "string", enum: ["default", "global"] },
        minimum_score: { type: "number", minimum: 0, maximum: 1 },
      },
      required: ["query"],
      additionalProperties: false,
    },
    execute: async (args = {}) => memcodeRequest("/v2/memory/search", {
      method: "POST",
      body: compact({
        query: requiredString(args.query, "query", 4000),
        mode: optionalEnum(args.mode, "mode", ["default", "chunks", "memories"]) || "default",
        top_k: optionalInteger(args.top_k, "top_k", 1, 100) || 10,
        original_top_k: optionalInteger(args.original_top_k, "original_top_k", 1, 100) || 10,
        // Opt-in: the v2 search has no paging, so the smallest payload must be the default and
        // the 256 KiB limit has to stay reachable without having to know this option exists.
        include_original_chunks: args.include_original_chunks === true,
        search_mode: optionalEnum(args.search_mode, "search_mode", ["default", "global"]) || "default",
        minimum_score: optionalNumber(args.minimum_score, "minimum_score", 0, 1) ?? 0,
      }),
    }),
  },
  {
    name: "memcode_retrieve_answer",
    description: `Answer a question from the authenticated user's Memcode memories with source records. ${CREDENTIAL_NOTE}`,
    risk: "medium",
    schema: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1, maxLength: 4000 },
        top_k: { type: "integer", minimum: 1, maximum: 50 },
      },
      required: ["query"],
      additionalProperties: false,
    },
    execute: async (args = {}) => memcodeRequest("/v2/memory/retrieve", {
      method: "POST",
      body: {
        query: requiredString(args.query, "query", 4000),
        top_k: optionalInteger(args.top_k, "top_k", 1, 50) || 5,
      },
    }),
  },
];

/**
 * Clears and unregisters every name recorded so far. The Set spans reloads on
 * purpose: if a second onLoad fails part-way, the names registered by the
 * first load are still known and can be rolled back. Clearing before the
 * awaits also keeps a second call from unregistering the same name twice.
 */
async function unregisterRegistered() {
  const names = [...registeredTools];
  registeredTools.clear();
  const api = globalThis.pi;
  if (!api || !api.agent) return;
  await Promise.allSettled(names.map((name) => api.agent.unregisterTool(name)));
}

async function onLoad() {
  const api = hostApi();
  try {
    for (const tool of tools) {
      await api.agent.registerTool(tool);
      registeredTools.add(tool.name);
    }
  } catch (error) {
    await unregisterRegistered();
    throw error;
  }
}

async function onUnload() {
  await unregisterRegistered();
}

module.exports = { onLoad, onUnload, __test: { memcodeRequest, resolveApiKey, tools } };
