//
//

const { Document, isMap, isScalar, isSeq, parse: parseYaml, parseDocument } = require("../vendor/yaml/dist/index.js");

const FIELDS = {
	id: "id",
	type: "type",
	status: "status",
	title: "title",
	parent: "parent",
	dependsOn: "depends-on",
	references: "references",
	implements: "implements",
	covers: "covers",
	tags: "tags",
};

const REQUIRED_FIELDS = [FIELDS.id, FIELDS.type, FIELDS.title];

const IDENTITY_FIELDS = [FIELDS.id, FIELDS.type];

const SPEC_TYPES = [
	"goal-and-requirements",
	"architecture-design",
	"module-design",
	"submodule-design",
	"task-spec",
];

const SPEC_STATUSES = ["draft", "active", "stale", "done", "deprecated"];

const SINGLE_LINK_FIELDS = [FIELDS.parent];

const LIST_LINK_FIELDS = [FIELDS.dependsOn, FIELDS.references, FIELDS.implements, FIELDS.covers];

const LIST_FIELDS = [...LIST_LINK_FIELDS, FIELDS.tags];

const FIELD_ORDER = [
	FIELDS.id,
	FIELDS.type,
	FIELDS.status,
	FIELDS.title,
	...SINGLE_LINK_FIELDS,
	...LIST_FIELDS,
];

const FENCE = "---";
const BOM = "\ufeff";
const CRLF = "\r\n";
const TO_STRING = { lineWidth: 0, flowCollectionPadding: false };

function lineEnding(text) {
	const first = text.indexOf("\n");
	return first > 0 && text[first - 1] === "\r" ? CRLF : "\n";
}

function toFrontmatter(loaded) {
	if (loaded === null || loaded === undefined) return {};
	if (typeof loaded !== "object" || Array.isArray(loaded)) return null;
	const fm = {};
	for (const [key, value] of Object.entries(loaded)) {
		if (value === null || value === undefined) continue;
		if (Array.isArray(value)) {
			fm[key] = value.filter((v) => v !== null && v !== undefined && typeof v !== "object").map((v) => String(v));
		} else if (typeof value !== "object") {
			fm[key] = String(value);
		}
	}
	return fm;
}

function splitFrontmatter(content) {
	const normalized = content.startsWith(BOM) ? content.slice(1) : content;
	const lines = normalized.split("\n");
	if ((lines[0] ?? "").trim() !== FENCE) return { fmText: null, body: content };
	let end = -1;
	for (let i = 1; i < lines.length; i++) {
		if ((lines[i] ?? "").trim() === FENCE) {
			end = i;
			break;
		}
	}
	if (end === -1) return { fmText: null, body: content };
	const body = lines.slice(end + 1).join("\n");
	const fmText = lines
		.slice(1, end)
		.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line))
		.join("\n");
	return { fmText, body };
}

/** Ids must stay usable in flow lists and links: no whitespace, no newlines. */
const SPEC_ID_PATTERN = /^[A-Za-z0-9._:-]+$/;

/**
 * Why a file that *looks* like a spec could not be read as one.
 *
 * `parseFile` returns `frontmatter: null` for both kinds of failure, so without
 * this the file simply leaves the graph and nothing names it. `null` here means
 * "this is not a spec-looking file at all", which is not a defect.
 */
function frontmatterReason(content) {
	const normalized = content.startsWith(BOM) ? content.slice(1) : content;
	const lines = normalized.split("\n");
	let fence = -1;
	for (let i = 0; i < lines.length && i < 8; i += 1) {
		const line = (lines[i] ?? "").trim();
		if (line === "") continue; // a leading blank line before the fence
		if (line === FENCE) fence = i;
		break;
	}
	if (fence === -1) {
		return looksLikeSpecHeader(lines)
			? "the file declares `id` and `type` but has no `---` frontmatter fence"
			: null;
	}
	const closed = lines.slice(fence + 1).some((line) => (line ?? "").trim() === FENCE);
	if (!closed) return "the `---` frontmatter fence is never closed";
	if (fence > 0) {
		return `a blank line before the \`---\` fence puts the frontmatter on line ${fence + 1} instead of line 1`;
	}
	return null;
}

/** A hand-written spec often starts with the fields and no fence at all. */
function looksLikeSpecHeader(lines) {
	let id = false;
	let type = false;
	for (const line of lines.slice(0, 40)) {
		const trimmed = (line ?? "").trim();
		if (/^id\s*:/.test(trimmed)) id = true;
		if (/^type\s*:/.test(trimmed)) type = true;
	}
	return id && type;
}

function parseFile(content) {
	const { fmText, body } = splitFrontmatter(content);
	if (fmText === null) return { frontmatter: null, body, reason: frontmatterReason(content) };
	let loaded;
	try {
		loaded = parseYaml(fmText);
	} catch (error) {
		const message = String(error?.message ?? error).split("\n")[0].trim();
		return { frontmatter: null, body: content, reason: `frontmatter is not valid YAML${message ? ` (${message})` : ""}` };
	}
	const frontmatter = toFrontmatter(loaded);
	if (frontmatter === null) return { frontmatter: null, body: content, reason: "frontmatter is not a YAML map" };
	return { frontmatter, body };
}

function scalar(fm, key) {
	const value = fm[key];
	if (typeof value === "string" && value !== "") return value;
	return undefined;
}

function list(fm, key) {
	const value = fm[key];
	if (Array.isArray(value)) return value;
	if (typeof value === "string" && value !== "") return [value];
	return [];
}

function isSpec(fm) {
	return fm !== null && IDENTITY_FIELDS.every((field) => scalar(fm, field) !== undefined);
}

function inlineLists(doc) {
	if (isMap(doc.contents)) {
		for (const pair of doc.contents.items) if (isSeq(pair.value)) pair.value.flow = true;
	}
}

function serializeFrontmatter(fm) {
	const clean = {};
	for (const [key, value] of Object.entries(fm)) {
		if (Array.isArray(value)) {
			if (value.length > 0) clean[key] = value;
		} else if (value !== "") {
			clean[key] = value;
		}
	}
	if (Object.keys(clean).length === 0) return `${FENCE}\n${FENCE}\n`;
	const doc = new Document(clean);
	inlineLists(doc);
	return `${FENCE}\n${doc.toString(TO_STRING)}${FENCE}\n`;
}

function docValue(doc, key) {
	return doc.toJS({ maxAliasCount: 100 })?.[key];
}

function docScalar(doc, key) {
	const value = docValue(doc, key);
	return value !== null && value !== undefined && typeof value !== "object" && String(value) !== ""
		? String(value) : undefined;
}

function docList(doc, key) {
	const value = docValue(doc, key);
	const values = Array.isArray(value) ? value : value === undefined || value === null || value === "" ? [] : [value];
	if (values.some((v) => v !== null && typeof v === "object")) {
		throw new Error(`List field "${key}" contains non-scalar values; refusing a lossy edit.`);
	}
	return values.filter((v) => v !== null && v !== undefined).map(String);
}

function describeValue(value) {
	if (value === null) return "null";
	if (Array.isArray(value)) return "an array";
	if (typeof value === "object") return "an object";
	if (typeof value === "string") return "a string";
	return `a ${typeof value}`;
}

/** set only writes scalars: a map/list would be dropped by toFrontmatter after the write. */
function scalarSetError(key, value) {
	return {
		error: `set.${key} must be a scalar value (string, number or boolean); got ${describeValue(value)}. A map would be dropped when the file is read back, so the edit is refused. Use remove to drop a field.`,
	};
}

/** addList/removeList need real arrays; a string would otherwise be spread per character. */
function listEditEntries(value, key, kind) {
	if (!Array.isArray(value)) {
		return {
			error: `${kind}["${key}"] must be an array of ids; got ${describeValue(value)}. Pass [\"root-goal\"] instead of \"root-goal\".`,
		};
	}
	const entries = [];
	for (const entry of value) {
		if (entry === null || typeof entry === "object") {
			return { error: `${kind}["${key}"] must contain only scalar ids; got ${describeValue(entry)}.` };
		}
		const text = String(entry);
		if (text !== "") entries.push(text);
	}
	return { entries };
}

/**
 *
 *
 */
function updateFrontmatterText(fileText, edit) {
	const { fmText, body } = splitFrontmatter(fileText);
	if (fmText === null) return { error: "File has no frontmatter to update." };
	let doc;
	try {
		doc = parseDocument(fmText);
	} catch {
		return { error: "File frontmatter is not valid YAML." };
	}
	if (doc.errors.length > 0 || !isMap(doc.contents)) {
		return { error: "File frontmatter is not valid YAML." };
	}

	for (const [name, value] of [["addList", edit.addList], ["removeList", edit.removeList]]) {
		if (value === undefined) continue;
		if (value === null || typeof value !== "object" || Array.isArray(value)) {
			return { error: `${name} must be an object keyed by list field name; got ${describeValue(value)}.` };
		}
	}

	for (const [key, value] of Object.entries(edit.set ?? {})) {
		if (key === FIELDS.id) {
			return {
				error:
					"Cannot rename a spec's id via set: `id` is the file's identity and there is no spec_rename tool. Fix a duplicate or malformed id by editing that one file's frontmatter with the edit tools, then re-run spec_validate.",
			};
		}
		if (LIST_FIELDS.includes(key)) {
			return { error: `Use addList/removeList to edit the list field "${key}".` };
		}
		if (value === undefined) continue;
		if (value === null || typeof value === "object") return scalarSetError(key, value);
		doc.set(key, value);
	}
	for (const key of edit.remove ?? []) {
		if (IDENTITY_FIELDS.includes(key)) {
			return { error: `Cannot remove protected field "${key}".` };
		}
		doc.delete(key);
	}
	for (const field of LIST_FIELDS) {
		const add = edit.addList?.[field];
		if (add !== undefined) {
			const parsed = listEditEntries(add, field, "addList");
			if ("error" in parsed) return { error: parsed.error };
			if (parsed.entries.length > 0) {
				doc.set(field, doc.createNode([...new Set([...docList(doc, field), ...parsed.entries])]));
			}
		}
		const remove = edit.removeList?.[field];
		if (remove !== undefined) {
			const parsed = listEditEntries(remove, field, "removeList");
			if ("error" in parsed) return { error: parsed.error };
			if (parsed.entries.length > 0) {
				const next = docList(doc, field).filter((v) => !parsed.entries.includes(v));
				if (next.length) doc.set(field, doc.createNode(next));
				else doc.delete(field);
			}
		}
	}

	if (IDENTITY_FIELDS.some((field) => docScalar(doc, field) === undefined)) {
		return { error: "Update would leave the file without a valid id and type." };
	}

	inlineLists(doc);
	const block = `${FENCE}\n${doc.toString(TO_STRING)}${FENCE}\n`;
	const rewritten = lineEnding(fileText) === CRLF ? block.replace(/\n/g, CRLF) : block;
	return { content: `${fileText.startsWith(BOM) ? BOM : ""}${rewritten}${body}` };
}

module.exports = {
	FIELDS,
	REQUIRED_FIELDS,
	IDENTITY_FIELDS,
	SPEC_TYPES,
	SPEC_STATUSES,
	SINGLE_LINK_FIELDS,
	LIST_LINK_FIELDS,
	LIST_FIELDS,
	FIELD_ORDER,
	SPEC_ID_PATTERN,
	frontmatterReason,
	parseFile,
	scalar,
	list,
	isSpec,
	serializeFrontmatter,
	updateFrontmatterText,
};
