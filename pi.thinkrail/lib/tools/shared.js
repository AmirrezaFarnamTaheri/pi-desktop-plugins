//
//

const { SpecIndex } = require("../spec/index.js");
const { createFio, serializeMutation } = require("../fio.js");

const indexes = new Map();

function sessionOf(key) {
	if (key !== null && typeof key === "object") return String(key.sessionId ?? "");
	return key === undefined || key === null ? "" : String(key);
}

/** The host resolves every fs call against the workspace of the calling session. */
async function workspaceOf(pi) {
	try {
		const current = await pi?.workspace?.get?.();
		if (current && typeof current.path === "string") return current.path;
	} catch {
		// no project attached: the tools then fail with the host's own error
	}
	return "";
}

/**
 * One SpecIndex per (session, workspace) pair. A session that switches project
 * must not read the other project's files from a cache built for it.
 */
async function indexFor(key, pi) {
	const root = await workspaceOf(pi);
	const cacheKey = `${sessionOf(key)}\u0000${root}`;
	let index = indexes.get(cacheKey);
	if (!index) {
		index = new SpecIndex(root, createFio(pi));
		indexes.set(cacheKey, index);
	}
	return index;
}

function params(props, required = []) {
	return {
		type: "object",
		additionalProperties: false,
		properties: props,
		...(required.length > 0 ? { required } : {}),
	};
}

/**
 *
 */
function textTool({ name, description, risk = "low", parameters, run }) {
	return {
		name,
		description,
		risk,
		schema: parameters,
		async execute(args, ctx) {
			try {
				const invoke = () => run(args ?? {}, ctx ?? {});
				const result = await (risk === "low" ? invoke() : serializeMutation(invoke));
				if (result !== null && typeof result === "object" && typeof result.error === "string") {
					return { error: result.error };
				}
				const text = typeof result === "string" ? result : String(result?.text ?? "");
				return { content: text };
			} catch (error) {
				return { error: error?.message ?? String(error) };
			}
		},
	};
}

function resetIndexes() {
	indexes.clear();
}

module.exports = { indexFor, params, resetIndexes, textTool };
