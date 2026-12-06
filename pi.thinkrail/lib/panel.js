//
//
//
//

const { host } = require("./host.js");
const { createFio } = require("./fio.js");
const { lastPanel, panelProject } = require("./project.js");
const {
	FIELDS,
	LINK_KINDS,
	SpecIndex,
	grepSpecs,
	resolveSpecPath,
	isValid,
	linkTargets,
	parseFile,
	scalar,
	validateGraph,
} = require("./spec/index.js");

const MAX_NODES = 2000;

/**
 *
 */
const PANEL_CACHE_MS = 3000;

// A SpecIndex root is only a cache identity: pi.fs resolves the window root per call.
const indexes = new Map();
let activeRoot = null;
let workspaceEpoch = 0;

function entryFor(root) {
  let entry = indexes.get(root);
  if (!entry) {
    entry = { root, index: null, snapshot: null, version: 0, indexedAt: 0,
      attemptedAt: null, completedAt: null, error: null, inFlight: null };
    indexes.set(root, entry);
  }
  return entry;
}

function statusOf(entry) {
  return { projectId: entry?.root ?? null, version: entry?.version ?? 0,
    indexedAt: entry?.indexedAt ?? 0, indexing: Boolean(entry?.inFlight),
    specError: entry?.error ?? null, stale: Boolean(entry?.snapshot &&
      (entry.error || entry.inFlight || Date.now() - entry.indexedAt >= PANEL_CACHE_MS)) };
}

/** One cheap workspace lookup; a due tree scan starts without blocking this reply.
 * The command layer must await this function when answering hint. */
async function indexStatus(pi = host()) {
  try {
    const current = await project(pi);
    if (!current) return { project: null, ...statusOf(null), specError: noProjectText() };
    const entry = entryFor(current.path);
    refreshInBackground(entry, pi);
    return { project: current, ...statusOf(entry) };
  } catch (error) {
    return { ok: false, error: errorOf(error) };
  }
}

function guardedFio(pi, root, guard) {
  const fio = createFio(pi);
  const check = async () => {
    let current;
    try { current = await project(pi); }
    catch (error) { guard.invalid = true; throw error; }
    if (guard.invalid || current?.path !== root || guard.epoch !== workspaceEpoch) {
      guard.invalid = true;
      const entry = indexes.get(root);
      if (entry) entry.index = null;
      throw new Error(`Workspace changed while reading ${root}; retry in the active project.`);
    }
    if (guard.failure) throw guard.failure;
  };
  const wrapped = {};
  for (const name of Object.keys(fio)) {
    wrapped[name] = async (...args) => {
      await check();
      try { return await fio[name](...args); }
      catch (error) {
        // glob has an explicit list fallback; other failures must not look like an empty tree.
        if (name !== "glob") guard.failure = error;
        throw error;
      } finally { await check(); }
    };
  }
  return { fio: wrapped, check };
}

/** All readers for one project share one scan, including explicit refreshes.
 * Failures use the same cache window as successes to avoid a retry storm. */
function refreshInBackground(entry, pi, fresh = false) {
  if (entry.inFlight) return entry.inFlight;
  if (!fresh && entry.completedAt !== null && Date.now() - entry.completedAt < PANEL_CACHE_MS) return null;
  entry.attemptedAt = Date.now();
  const guard = { epoch: workspaceEpoch, invalid: false };
  const io = guardedFio(pi, entry.root, guard);
  if (!entry.index) entry.index = new SpecIndex(entry.root, io.fio);
  // Rebind the guard on each scan; never reuse a poisoned index.
  const index = entry.index;
  index.fio = io.fio;
  const run = Promise.resolve().then(async () => {
    try {
      await io.check();
      const graph = await index.graph({ fresh: true });
      await io.check(); // SpecIndex may catch individual I/O errors internally.
      entry.snapshot = summarizeGraph(graph, index);
      entry.indexedAt = Date.now();
      entry.error = null;
    } catch (error) {
      entry.error = errorOf(error);
      // A failed scan can already have mutated the parse cache. Discard it whole.
      entry.index = null;
    } finally {
      entry.version += 1;
      entry.completedAt = Date.now();
      entry.inFlight = null;
    }
  });
  entry.inFlight = run;
  return run;
}

function errorOf(error) {
	return error?.message ?? String(error);
}

/**
 *
 */
async function project(pi) {
	const current = await panelProject(pi);
	const nextRoot = current && !current.stale ? current.path : null;
	if (nextRoot !== activeRoot) {
		activeRoot = nextRoot;
		workspaceEpoch += 1;
	}
	if (nextRoot === null) return null;
	return { path: current.path, name: current.name };
}

function noProjectText() {
	const last = lastPanel();
	return last
		? `No project is open in PI-Desktop. ThinkRail last showed "${last.name}" (${last.path}); activate it (sidebar or Mod+K) and retry.`
		: "No project is open in PI-Desktop. Activate a project (sidebar or Mod+K) and retry.";
}

/**
 *
 */
function summarizeGraph(graph, index) {
	const report = validateGraph(graph);
	const nodes = [...graph.nodes.values()].map((node) => ({
		id: node.id,
		type: node.type,
		title: node.title ?? null,
		path: node.path,
		status: scalar(node.frontmatter, FIELDS.status) ?? null,
		parent: scalar(node.frontmatter, FIELDS.parent) ?? null,
		links: LINK_KINDS.flatMap((kind) =>
			linkTargets(node.frontmatter, kind).map((target) => ({ kind, target })),
		),
	}));
	nodes.sort((a, b) => (a.id === b.id ? 0 : a.id < b.id ? -1 : 1));
	return {
		count: nodes.length,
		truncated: nodes.length > MAX_NODES || index?.truncated === true,
		edges: graph.edges.length,
		nodes: nodes.slice(0, MAX_NODES),
		issues: {
			dangling: report.danglingLinks.length,
			duplicates: report.duplicateIds.length,
			cycles: report.parentCycles.length,
			valid: index?.truncated !== true && isValid(report),
		},
	};
}

/**
 *
 *
 */
async function specDetail(pi, root, file) {
	if (typeof file !== "string" || file.trim() === "") {
		return { ok: false, error: "`file` is required." };
	}
	const guard = { epoch: workspaceEpoch, invalid: false };
	const io = guardedFio(pi, root, guard);
	const fio = io.fio;
	const resolved = await resolveSpecPath(fio, file);
	if ("error" in resolved) return { ok: false, error: resolved.error };

	let content;
	try {
		content = await fio.readText(resolved.rel);
	} catch (error) {
		return { ok: false, error: `Failed to read ${resolved.rel}: ${errorOf(error)}` };
	}
	await io.check();
	const { frontmatter, body } = parseFile(content);
	return { ok: true, projectId: root, file: resolved.rel, body, frontmatter };
}

async function loadState(pi, payload) {
	const current = await project(pi);
	if (!current) return { ok: true, project: null, specRoot: null, specs: null,
		...statusOf(null), specError: noProjectText() };
	const entry = entryFor(current.path);
	const pending = refreshInBackground(entry, pi, payload?.fresh === true);
	if (payload?.fresh === true && pending) await pending;
	const latest = await project(pi);
	if (latest?.path !== current.path) throw new Error("Workspace changed; retry in the active project.");
	return { ok: true, project: current, specRoot: current.path,
		specs: entry.snapshot, ...statusOf(entry) };
}

async function search(pi, payload) {
	const current = await project(pi);
	if (!current) return { ok: false, error: noProjectText() };
	const args = payload ?? {};
	let result;
	try {
		const entry = entryFor(current.path);
		const pending = refreshInBackground(entry, pi, payload?.fresh === true);
		if (pending) await pending;
		if (entry.error) throw new Error(entry.error);
		const latest = await project(pi);
		if (latest?.path !== current.path || !entry.index) throw new Error("Workspace changed; retry the search.");
		const cacheOptions = { maxAgeMs: Infinity };
		result = grepSpecs(await entry.index.contentEntries(cacheOptions), {
			pattern: String(args.pattern ?? ""),
			...(args.regex !== undefined ? { regex: Boolean(args.regex) } : {}),
			...(args.ignoreCase !== undefined ? { ignoreCase: Boolean(args.ignoreCase) } : {}),
			...(args.type !== undefined ? { type: String(args.type) } : {}),
			...(args.tag !== undefined ? { tag: String(args.tag) } : {}),
			...(args.parent !== undefined ? { parent: String(args.parent) } : {}),
			...(args.dependsOn !== undefined ? { dependsOn: String(args.dependsOn) } : {}),
			...(args.limit !== undefined ? { limit: Number(args.limit) } : {}),
		});
	} catch (error) {
		return { ok: false, projectId: current.path, error: errorOf(error) };
	}
	return { ok: true, projectId: current.path, ...result };
}

async function onPanelInvoke(channel, payload) {
	const pi = host();
	try {
		switch (channel) {
			case "state":
				return await loadState(pi, payload);
			case "grep":
				return await search(pi, payload);
			case "spec": {
				const current = await project(pi);
				if (!current) return { ok: false, error: noProjectText() };
				return await specDetail(pi, current.path, payload?.file);
			}
			default:
				return { ok: false, error: `Unsupported panel channel: ${channel}` };
		}
	} catch (error) {
		return { ok: false, error: errorOf(error) };
	}
}

module.exports = {
	MAX_NODES,
	indexStatus,
	loadState,
	onPanelInvoke,
	search,
	specDetail,
	summarizeGraph,
};
