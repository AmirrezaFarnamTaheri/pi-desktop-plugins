//
//

const {
	DEFAULT_GREP_LIMIT,
	FIELDS,
	LINK_KINDS,
	MAX_GREP_LIMIT,
	SLICE_DIRECTIONS,
	SPEC_STATUSES,
	SPEC_TYPES,
	availableEdgeKinds,
	graphSlice,
	grepSpecs,
	isSpec,
	linkTargets,
	parseFile,
	resolveSpecPath,
	serializeFrontmatter,
	updateFrontmatterText,
	validateGraph,
} = require("../spec/index.js");
const { createFio, isMissing } = require("../fio.js");
const { host } = require("../host.js");
const { messages } = require("../messages.js");
const { indexFor, params, textTool } = require("./shared.js");
const WORKSPACE_INTERNAL_DIR = ".thinkrail";
const WORKSPACE_CONTEXT_DIR = `${WORKSPACE_INTERNAL_DIR}/context`;

/** The heading stubs a new spec starts with, in the app language (lib/messages.js). */
function scaffoldBody(type) {
	const headings = messages().scaffold?.[type] ?? [];
	if (headings.length === 0) return "";
	return headings.map((heading) => "## " + heading + "\n").join("\n");
}

/** Ids must stay usable in flow lists and links: no whitespace, no newlines. */
const SPEC_ID_PATTERN = /^[A-Za-z0-9._:-]+$/;

const stringList = (description) => ({
	type: "array",
	items: { type: "string" },
	description,
});


const specGrep = textTool({
	name: "spec_grep",
	description:
		"search the project's spec-graph by content (narrowable by metadata); reach for it before grep/read when exploring or planning. " +
		"Matches within spec files only (files whose frontmatter carries `id` + `type`), optionally narrowed by type / tag / parent / depends-on. " +
		"Returns path:line matches with a snippet; read a matched file's body with the normal read tool.",
	parameters: params(
		{
			pattern: { type: "string", description: "Regex or substring to search for within spec files." },
			regex: { type: "boolean", description: "Treat pattern as a regular expression (default: substring)." },
			ignoreCase: { type: "boolean", description: "Case-insensitive match (default: true)." },
			type: { type: "string", description: "Only search specs with this frontmatter type." },
			tag: { type: "string", description: "Only search specs carrying this tag." },
			parent: { type: "string", description: "Only search specs whose parent is this id." },
			dependsOn: { type: "string", description: "Only search specs that depend-on this id." },
			limit: { type: "integer", description: `Max matches to return (default: ${DEFAULT_GREP_LIMIT}, hard cap ${MAX_GREP_LIMIT}).` },
		},
		["pattern"],
	),
	async run(args, exec) {
		if (!args || typeof args.pattern !== "string" || args.pattern.trim() === "") {
			return { error: "spec_grep requires a non-empty `pattern` string." };
		}
		const pi = host();
		const index = await indexFor(exec.sessionId, pi);
		const entries = await index.contentEntries();
		if (index.truncated) return { error: "Spec index is incomplete; search cannot report complete results." };
		let result;
		try {
			result = grepSpecs(entries, {
				pattern: args.pattern,
				...(args.regex !== undefined ? { regex: args.regex } : {}),
				...(args.ignoreCase !== undefined ? { ignoreCase: args.ignoreCase } : {}),
				...(args.type !== undefined ? { type: args.type } : {}),
				...(args.tag !== undefined ? { tag: args.tag } : {}),
				...(args.parent !== undefined ? { parent: args.parent } : {}),
				...(args.dependsOn !== undefined ? { dependsOn: args.dependsOn } : {}),
				...(args.limit !== undefined ? { limit: args.limit } : {}),
			});
		} catch (error) {
			return { error: `Invalid search pattern: ${error.message}` };
		}
		const { matches, truncated } = result;
		const header =
			matches.length === 0
				? "No matches."
				: `${matches.length} match(es)${truncated ? " (truncated)" : ""}:`;
		const body = matches.map((m) => `${m.path}:${m.line}: ${m.snippet}`).join("\n");
		return `${header}\n${body}`.trimEnd();
	},
});

const specGet = textTool({
	name: "spec_get",
	description:
		"look up one spec by id: its frontmatter, resolved links, and path (read the body with `read`). " +
		"Resolves forward and reverse edges across parent / depends-on / references / implements. Returns no prose body.",
	parameters: params({ id: { type: "string", description: "The spec id to look up." } }, ["id"]),
	async run(args, exec) {
		if (!args || typeof args.id !== "string" || args.id.trim() === "") {
			return { error: "spec_get requires a non-empty `id` string." };
		}
		const pi = host();
		const index = await indexFor(exec.sessionId, pi);
		const record = await index.recordForId(args.id, { fresh: true });
		if (!record) return { error: `No spec with id "${args.id}".` };
		const graph = index.cachedGraph();
		const node = { id: args.id, type: record.frontmatter.type, title: record.frontmatter.title, path: record.rel, frontmatter: record.frontmatter };

		const links = [];
		for (const kind of LINK_KINDS) {
			for (const target of linkTargets(node.frontmatter, kind)) {
				links.push({ kind, target, path: graph.nodes.get(target)?.path ?? null });
			}
		}
		const reverseLinks = [];
		for (const kind of LINK_KINDS) {
			for (const source of graph.reverse[kind].get(args.id) ?? []) {
				reverseLinks.push({ kind, target: source, path: graph.nodes.get(source)?.path ?? null });
			}
		}

		const fmt = (l) => `  ${l.kind} -> ${l.target}${l.path ? ` (${l.path})` : " (missing)"}`;
		return [
			`${node.id} [${node.type}]${node.title ? ` — ${node.title}` : ""}`,
			`path: ${node.path}`,
			links.length ? `links:\n${links.map(fmt).join("\n")}` : "links: (none)",
			reverseLinks.length
				? `referenced by:\n${reverseLinks.map(fmt).join("\n")}`
				: "referenced by: (none)",
		].join("\n");
	},
});

const specGraph = textTool({
	name: "spec_graph",
	description:
		"walk a bounded slice of the spec-graph (subtree / ancestors / neighbors) from a node. " +
		"`subtree` goes down the parent tree, `ancestors` up to the tree root, `neighbors` across a chosen edge and its reverse. Bounded by `depth` (default 1).",
	parameters: params(
		{
			root: { type: "string", description: "Id of the node to start from." },
			direction: {
				type: "string",
				enum: [...SLICE_DIRECTIONS],
				description:
					"subtree = down the parent tree; ancestors = up the parent chain; neighbors = across an edge and its reverse.",
			},
			depth: { type: "integer", description: "How many hops to expand (default: 1)." },
			edge: {
				type: "string",
				enum: [...LINK_KINDS],
				description: "For direction=neighbors: which edge kind to traverse (default: depends-on).",
			},
		},
		["root", "direction"],
	),
	async run(args, exec) {
		if (!args || typeof args.root !== "string" || args.root.trim() === "") {
			return { error: "spec_graph requires a non-empty `root` string." };
		}
		if (!SLICE_DIRECTIONS.includes(args.direction)) {
			return { error: `spec_graph requires \`direction\` to be one of: ${SLICE_DIRECTIONS.join(", ")}.` };
		}
		if (args.edge !== undefined && !LINK_KINDS.includes(args.edge)) {
			return { error: `spec_graph requires \`edge\` to be one of: ${LINK_KINDS.join(", ")}.` };
		}
		const pi = host();
		const index = await indexFor(exec.sessionId, pi);
		const graph = await index.graph();
		if (index.truncated) return { error: "Spec index is incomplete; cannot report a complete graph." };
		if (!graph.nodes.has(args.root)) return { error: `No spec with id "${args.root}".` };
		if (args.direction === "neighbors" && args.edge !== undefined) {
			const available = availableEdgeKinds(graph);
			if (!available.includes(args.edge)) {
				return {
					error: `spec_graph requires \`edge\` to be one of: ${available.join(", ")} — no spec in this graph declares a \`${args.edge}\` edge.`,
				};
			}
		}
		const slice = graphSlice(graph, {
			root: args.root,
			direction: args.direction,
			...(args.depth !== undefined ? { depth: args.depth } : {}),
			...(args.edge !== undefined ? { edge: args.edge } : {}),
		});
		const nodeLines = slice.nodes.map(
			(n) => `  ${n.id} [${n.type}]${n.title ? ` — ${n.title}` : ""} (${n.path})`,
		);
		const edgeLines = slice.edges.map((e) => `  ${e.from} --${e.kind}--> ${e.to}`);
		return [
			`Slice of "${args.root}" (${args.direction}, depth ${args.depth ?? 1}):`,
			`nodes (${slice.nodes.length}):`,
			...nodeLines,
			`edges (${slice.edges.length}):`,
			...edgeLines,
			slice.missing.length ? `missing targets: ${slice.missing.join(", ")}` : "",
		]
			.filter(Boolean)
			.join("\n");
	},
});


const specCreate = textTool({
	name: "spec_create",
	description:
		"create a new spec file with scaffolded frontmatter (id/type/title/links) and heading stubs. " +
		"Fails if the file already exists, the id is already in use, or the path is not an indexable root-relative .md path. Edit prose afterward with the write/edit tools.",
	risk: "medium",
	parameters: params(
		{
			path: {
				type: "string",
				description:
					"Root-relative path for the new spec file, ending in .md (e.g. src/foo/SPEC.md). Must stay inside the project root.",
			},
			id: { type: "string", description: "Unique spec id." },
			type: {
				type: "string",
				enum: [...SPEC_TYPES],
				description:
					"Spec type: goal-and-requirements | architecture-design | module-design | submodule-design | task-spec.",
			},
			title: { type: "string", description: "Human-readable title." },
			status: {
				type: "string",
				enum: [...SPEC_STATUSES],
				description: "Lifecycle status: draft | active | stale | done | deprecated.",
			},
			parent: { type: "string", description: "Parent id (the tree edge)." },
			dependsOn: stringList("depends-on link ids."),
			references: stringList("references link ids."),
			implements: stringList("implements link ids."),
			covers: stringList("covers ids."),
			tags: stringList("tags."),
		},
		["path", "id", "type", "title"],
	),
	async run(args, exec) {
		if (!args || typeof args.path !== "string" || args.path.trim() === "") {
			return { error: "spec_create requires a non-empty `path` string." };
		}
		if (typeof args.id !== "string" || args.id.trim() === "") {
			return { error: "spec_create requires a non-empty `id` string." };
		}
		if (!SPEC_ID_PATTERN.test(args.id)) {
			return {
				error: `spec_create requires \`id\` to match ${SPEC_ID_PATTERN} (letters, digits, dot, underscore, colon and dash; no spaces or newlines).`,
			};
		}
		if (typeof args.type !== "string" || !SPEC_TYPES.includes(args.type)) {
			return { error: `spec_create requires \`type\` to be one of: ${SPEC_TYPES.join(", ")}.` };
		}
		if (typeof args.title !== "string" || args.title.trim() === "") {
			return { error: "spec_create requires a non-empty `title` string." };
		}
		const pi = host();
		const key = exec.sessionId;
		const fio = createFio(pi);
		const resolved = await resolveSpecPath(fio, args.path);
		if ("error" in resolved) return { error: resolved.error };
		const rel = resolved.rel;

		const index = await indexFor(key, pi);
		if (await exists(fio, rel)) return { error: `File already exists: ${rel}` };
		if (await index.recordForId(args.id, { fresh: true })) {
			return { error: `Spec id "${args.id}" is already in use.` };
		}

		const fm = { [FIELDS.id]: args.id, [FIELDS.type]: args.type };
		if (args.status !== undefined) fm[FIELDS.status] = args.status;
		fm[FIELDS.title] = args.title;
		if (args.parent !== undefined) fm[FIELDS.parent] = args.parent;
		if (args.dependsOn?.length) fm[FIELDS.dependsOn] = args.dependsOn;
		if (args.references?.length) fm[FIELDS.references] = args.references;
		if (args.implements?.length) fm[FIELDS.implements] = args.implements;
		if (args.covers?.length) fm[FIELDS.covers] = args.covers;
		if (args.tags?.length) fm[FIELDS.tags] = args.tags;

		const content = `${serializeFrontmatter(fm)}\n${scaffoldBody(args.type)}`;
		if (!isSpec(parseFile(content).frontmatter)) {
			return {
				error: `Refusing to write ${rel}: the frontmatter would not be a spec (id and type must be non-empty).`,
			};
		}
		if (rel === WORKSPACE_INTERNAL_DIR || rel.startsWith(`${WORKSPACE_INTERNAL_DIR}/`)) {
			try {
				await fio.writeIfAbsent(`${WORKSPACE_CONTEXT_DIR}/.gitignore`, "*\n");
			} catch (error) {
				return { error: `Failed to seed ${WORKSPACE_INTERNAL_DIR}/: ${error.message}` };
			}
		}
		// A missing parent directory is the commonest first-write failure, so create it
		// when the host offers mkdir; otherwise the error says which directory is missing
		// instead of echoing a host-absolute path back to the model.
		const slash = rel.lastIndexOf("/");
		const parent = slash === -1 ? "" : rel.slice(0, slash);
		if (parent !== "" && typeof fio.mkdir === "function") {
			try {
				if (!(await exists(fio, parent))) await fio.mkdir(parent);
			} catch (error) {
				// "already exists" is the outcome we wanted; anything else is the host's error.
				if (!/exist/i.test(String(error?.code ?? "")) && !/exist/i.test(String(error?.message ?? ""))) {
					return { error: `Failed to create the parent directory ${parent} for ${rel}: ${error?.message ?? error}` };
				}
			}
		}
		try {
			if (!(await fio.writeIfAbsent(rel, content))) return { error: `File already exists: ${rel}` };
			index.invalidate();
		} catch (error) {
			if (isMissing(error)) {
				return {
					error: `Cannot create ${rel}: its parent directory ${parent || "the project root"} does not exist on this host and no mkdir was offered. Create that directory, then retry.`,
				};
			}
			return { error: `Failed to write ${rel}: ${error?.message ?? error}` };
		}
		return `Created ${rel} (id: ${args.id}).`;
	},
});

const specUpdate = textTool({
	name: "spec_update",
	description:
		"edit a spec's frontmatter only (scalar fields + list entries); never its prose. " +
		"Preserves the file's field order, comments, and non-dialect fields. Prose is edited with the write/edit tools.",
	risk: "medium",
	parameters: params(
		{
			id: { type: "string", description: "Id of the spec to update." },
			set: {
				type: "object",
				additionalProperties: true,
				description:
					"Scalar frontmatter fields to set/overwrite (e.g. title, status, parent). For list fields (depends-on/references/implements/covers/tags) use addList/removeList.",
				properties: {
					title: { type: "string" },
					status: { type: "string", enum: [...SPEC_STATUSES] },
					parent: { type: "string" },
				},
			},
			remove: {
				type: "array",
				items: { type: "string" },
				description: "Frontmatter field names to remove entirely.",
			},
			addList: {
				type: "object",
				additionalProperties: false,
				description:
					"List fields whose entries to add. Use the frontmatter key names with dashes.",
				properties: {
					[FIELDS.dependsOn]: stringList("depends-on ids to add."),
					[FIELDS.references]: stringList("references ids to add."),
					[FIELDS.implements]: stringList("implements ids to add."),
					[FIELDS.covers]: stringList("covers ids to add."),
					[FIELDS.tags]: stringList("tags to add."),
				},
			},
			removeList: {
				type: "object",
				additionalProperties: false,
				description: "List fields whose listed entries to remove.",
				properties: {
					[FIELDS.dependsOn]: stringList("depends-on ids to remove."),
					[FIELDS.references]: stringList("references ids to remove."),
					[FIELDS.implements]: stringList("implements ids to remove."),
					[FIELDS.covers]: stringList("covers ids to remove."),
					[FIELDS.tags]: stringList("tags to remove."),
				},
			},
		},
		["id"],
	),
	async run(args, exec) {
		if (!args || typeof args.id !== "string" || args.id.trim() === "") {
			return { error: "spec_update requires a non-empty `id` string." };
		}
		const pi = host();
		const index = await indexFor(exec.sessionId, pi);
		const record = await index.recordForId(args.id, { fresh: true });
		if (!record) return { error: `No spec with id "${args.id}".` };

		const edit = {
			set: args.set,
			remove: args.remove,
			addList: args.addList,
			removeList: args.removeList,
		};
		const result = updateFrontmatterText(record.content, edit);
		if ("error" in result) return { error: result.error };
		try {
			const fio = createFio(pi);
			if (await fio.readText(record.rel) !== record.content) return { error: `File changed during update: ${record.rel}. Retry with the latest content.` };
			await fio.writeText(record.rel, result.content);
			index.invalidate();
		} catch (error) {
			return { error: `Failed to write ${record.rel}: ${error.message}` };
		}
		return `Updated frontmatter of ${record.rel} (id: ${args.id}).`;
	},
});

const specDelete = textTool({
	name: "spec_delete",
	description:
		"delete a spec file by id, to the system trash. Other specs may still reference it afterward — run spec_validate to find dangling links.",
	risk: "high",
	parameters: params({ id: { type: "string", description: "Id of the spec to delete." } }, ["id"]),
	async run(args, exec) {
		if (!args || typeof args.id !== "string" || args.id.trim() === "") {
			return { error: "spec_delete requires a non-empty `id` string." };
		}
		const pi = host();
		const index = await indexFor(exec.sessionId, pi);
		const record = await index.recordForId(args.id, { fresh: true });
		if (!record) return { error: `No spec with id "${args.id}".` };
		const rel = record.rel;
		try {
			const fio = createFio(pi);
			if (await fio.readText(rel) !== record.content) return { error: `File changed during delete: ${rel}. Retry with the latest content.` };
			await fio.remove(rel);
			index.invalidate();
		} catch (error) {
			return { error: `Failed to delete ${rel}: ${error.message}` };
		}
		return `Deleted ${rel} (id: ${args.id}).`;
	},
});

const specValidate = textTool({
	name: "spec_validate",
	description:
		"report the project's durable spec count and check the spec-graph for dangling links, duplicate ids, parent cycles, and unreadable or invalid specs. Needs an open workspace. The first line is `[thinkrail-state] specs=N` and the plugin's standing-rule extension reads it to decide whether first-time onboarding must run before the project is changed. A result with no state line (no workspace open, rejected arguments, an error) proves nothing about the graph: continue without onboarding and say the spec graph was not verified.",
	parameters: params({}),
	async run(_args, exec) {
		const pi = host();
		const index = await indexFor(exec.sessionId, pi);
		// spec_validate is the tool that claims nothing is hidden, so it re-reads every
		// spec: a cached parse cannot see a file that has become unreadable.
		const graph = await index.graph({ fresh: true, reread: true });
		if (index.truncated) return { error: "Spec index is incomplete; validation cannot establish graph integrity." };
		const count = graph.nodes.size;
		const header = `[thinkrail-state] specs=${count}`;
		const report = validateGraph(graph);

		const sections = [];
		const unparseable = index.unparseable ?? [];
		if (unparseable.length) {
			sections.push(
				`Unparseable spec-like files (${unparseable.length}):\n${unparseable
					.map((u) => `  ${u.rel}: ${u.reason}`)
					.join("\n")}`,
			);
		}
		const onboarding = [
			"No durable spec graph: no file outside `.thinkrail/context/` carries both `id` and `type` frontmatter.",
			"First-time onboarding takes priority before this project is changed — read and follow the `setting-up-a-project` skill. A draft under `.thinkrail/context/` is working state, not project state.",
		];
		if (count === 0) return [header, ...sections, ...onboarding].join("\n\n");

		if (report.duplicateIds.length) {
			sections.push(
				`Duplicate ids (${report.duplicateIds.length}):\n${report.duplicateIds
					.map((d) => `  ${d.id}: ${d.paths.join(", ")}`)
					.join("\n")}`,
			);
		}
		if (report.danglingLinks.length) {
			sections.push(
				`Dangling links (${report.danglingLinks.length}):\n${report.danglingLinks
					.map((d) => `  ${d.from} (${d.fromPath}) --${d.kind}--> ${d.target} [missing]`)
					.join("\n")}`,
			);
		}
		if (report.invalidFields.length) {
			sections.push(
				`Invalid frontmatter fields (${report.invalidFields.length}):\n${report.invalidFields
					.map((issue) => `  ${issue.id} (${issue.path}): ${issue.detail}`)
					.join("\n")}`,
			);
		}
		if (report.parentCycles.length) {
			sections.push(
				`Parent cycles (${report.parentCycles.length}):\n${report.parentCycles
					.map((c) => `  ${c.ids.join(" -> ")} -> ${c.ids[0]}`)
					.join("\n")}`,
			);
		}
		if (sections.length === 0) return `${header}\nSpec-graph is valid: no issues found.`;
		return [header, ...sections].join("\n\n");
	},
});

/** Only a recognized not-found error establishes absence. */
async function exists(fio, rel) {
	try {
		await fio.stat(rel);
		return true;
	} catch (error) {
		if (!isMissing(error)) throw error;
		return false;
	}
}

const SPEC_TOOLS = [
	specGrep,
	specGet,
	specGraph,
	specCreate,
	specUpdate,
	specDelete,
	specValidate,
];

module.exports = { SPEC_TOOLS, scaffoldBody };
