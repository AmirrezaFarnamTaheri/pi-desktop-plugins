const API_ORIGIN = "https://memory.memcode.in";
const RESPONSE_LIMIT = 256 * 1024;
const SETTINGS_KEY = "memcodeApiKey";
const ENV_KEY = "MEMCODE_API_KEY";
const CREDENTIAL_SOURCES = `the ${SETTINGS_KEY} plugin setting or the ${ENV_KEY} environment variable`;
const CREDENTIAL_NOTE = `Uses the Memcode API key from this plugin's settings, where it is stored in clear text, or from ${ENV_KEY}.`;
const registeredTools = new Set();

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
function hasSettingsApi() {
  const plugin = globalThis.pi && globalThis.pi.plugin;
  return Boolean(plugin) && typeof plugin.getSettings === "function";
}

async function resolveApiKey() {
  let configured;
  if (hasSettingsApi()) {
    const settings = await pi.plugin.getSettings();
    configured = settings ? settings[SETTINGS_KEY] : undefined;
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
  return value;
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

async function memcodeRequest(path, { method = "GET", body, headers = {} } = {}) {
  const apiKey = await resolveApiKey();
  const response = await pi.net.fetch({
    url: `${API_ORIGIN}${path}`,
    method,
    headers: {
      accept: "application/json",
      authorization: `Bearer ${apiKey}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    timeoutMs: 20000,
  });

  if (response.status < 200 || response.status >= 300) {
    const retryAfter = response.headers?.["retry-after"] || response.headers?.["Retry-After"];
    const suffix = response.status === 429 && retryAfter ? ` Retry after ${String(retryAfter).slice(0, 32)}.` : "";
    throw new Error(`Memcode request failed with HTTP ${response.status}.${suffix}`);
  }
  const bodyText = String(response.bodyText || "");
  if (bodyText.length > RESPONSE_LIMIT) throw new Error("Memcode response exceeded the 256 KiB limit.");
  let payload;
  try {
    payload = bodyText ? JSON.parse(bodyText) : {};
  } catch {
    throw new Error("Memcode returned an invalid JSON response.");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Memcode returned an invalid response shape.");
  }
  const data = payload.data;
  return data && typeof data === "object" && !Array.isArray(data) ? data : payload;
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
    description: `Persist user-approved text to the authenticated user's Memcode long-term memory. ${CREDENTIAL_NOTE}`,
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
    description: `Search the authenticated user's Memcode memories and original stored chunks. ${CREDENTIAL_NOTE}`,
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
        include_original_chunks: args.include_original_chunks === undefined ? true : Boolean(args.include_original_chunks),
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
  await Promise.allSettled(names.map((name) => pi.agent.unregisterTool(name)));
}

async function onLoad() {
  try {
    for (const tool of tools) {
      await pi.agent.registerTool(tool);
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
