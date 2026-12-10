//
//

const { SpecIndex } = require("../spec/index.js");
const { createFio, serializeMutation } = require("../fio.js");

const indexes = new Map();

function indexFor(key, pi) {
	let index = indexes.get(key);
	if (!index) {
		index = new SpecIndex(key, createFio(pi));
		indexes.set(key, index);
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

module.exports = { indexFor, params, textTool };
