
const { LINK_KINDS, linkTargets } = require("./graph.js");
const {
	FIELDS,
	SINGLE_LINK_FIELDS,
	SPEC_ID_PATTERN,
	SPEC_STATUSES,
	SPEC_TYPES,
	scalar,
} = require("./parse.js");

function findParentCycles(graph) {
	const cycles = [];
	const seen = new Set();

	for (const startId of graph.nodes.keys()) {
		if (seen.has(startId)) continue;
		const path = [];
		const onPath = new Map();
		let current = startId;

		while (current !== undefined && graph.nodes.has(current)) {
			if (onPath.has(current)) {
				const ring = path.slice(onPath.get(current));
				const key = [...ring].sort().join("\u0000");
				if (!cycles.some((c) => [...c.ids].sort().join("\u0000") === key)) {
					cycles.push({ ids: ring });
				}
				break;
			}
			if (seen.has(current)) break;
			onPath.set(current, path.length);
			path.push(current);
			const node = graph.nodes.get(current);
			current = node ? scalar(node.frontmatter, FIELDS.parent) : undefined;
		}
		for (const id of path) seen.add(id);
	}
	return cycles;
}

/** How a field's value reads back, for a message a human can act on. */
function shapeOf(value) {
	if (Array.isArray(value)) return "a list";
	if (value !== null && typeof value === "object") return "a map";
	return `a ${typeof value}`;
}

/**
 * Frontmatter that parses but cannot mean what it says. Every class here was
 * checked on create only, so a hand-edited file stayed silently wrong: `parent`
 * as a list dropped the tree edge, an unknown `type` was invisible, and an id
 * with a space broke every link that named it.
 */
function invalidFieldIssues(graph) {
	const issues = [];
	for (const node of graph.nodes.values()) {
		const fm = node.frontmatter ?? {};
		const push = (field, detail) => issues.push({ id: node.id, path: node.path, field, detail });
		const shown = (key) => (fm[key] === undefined ? "missing" : JSON.stringify(String(fm[key])));
		const id = scalar(fm, FIELDS.id);
		if (id === undefined || !SPEC_ID_PATTERN.test(id)) {
			push(
				FIELDS.id,
				`\`id\` ${shown(FIELDS.id)} is not usable as an id (letters, digits, dot, underscore, colon and dash only; no spaces or newlines)`,
			);
		}
		const type = scalar(fm, FIELDS.type);
		if (!SPEC_TYPES.includes(type)) {
			push(FIELDS.type, `\`type\` ${shown(FIELDS.type)} is not a spec type (${SPEC_TYPES.join(", ")})`);
		}
		if (fm[FIELDS.status] !== undefined) {
			const status = scalar(fm, FIELDS.status);
			if (!SPEC_STATUSES.includes(status)) {
				push(
					FIELDS.status,
					`\`status\` ${shown(FIELDS.status)} is not a lifecycle status (${SPEC_STATUSES.join(", ")})`,
				);
			}
		}
		for (const field of SINGLE_LINK_FIELDS) {
			const value = fm[field];
			if (value !== undefined && typeof value !== "string") {
				push(field, `\`${field}\` must be a single id, not ${shapeOf(value)}; this does not create the edge`);
			}
		}
	}
	return issues;
}

function validateGraph(graph) {
	const danglingLinks = [];
	for (const node of graph.nodes.values()) {
		for (const kind of LINK_KINDS) {
			for (const target of linkTargets(node.frontmatter, kind)) {
				if (!graph.nodes.has(target)) {
					danglingLinks.push({ from: node.id, fromPath: node.path, kind, target });
				}
			}
		}
	}

	const duplicateIds = [...graph.duplicateIds].map(([id, paths]) => ({ id, paths }));

	const invalidFields = invalidFieldIssues(graph);
	return { danglingLinks, duplicateIds, parentCycles: findParentCycles(graph), invalidFields };
}

function isValid(report) {
	return (
		report.danglingLinks.length === 0 &&
		report.duplicateIds.length === 0 &&
		report.parentCycles.length === 0 &&
		report.invalidFields.length === 0
	);
}

module.exports = { validateGraph, isValid };
