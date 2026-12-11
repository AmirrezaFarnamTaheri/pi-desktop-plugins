
const { availableEdgeKinds } = require("./graph.js");
const { FIELDS, list, scalar } = require("./parse.js");

const DEFAULT_GREP_LIMIT = 200;

/** The hard ceiling for one search: an unbounded limit turns a typo into a hung host. */
const MAX_GREP_LIMIT = 500;

/** Wall-clock budget for one search when the caller does not name one. */
const DEFAULT_GREP_BUDGET_MS = 5000;

/**
 * A monotonic millisecond clock for the budget. `Date.now()` has a coarse tick on
 * Windows, so a 1 ms budget could pass without ever being observed.
 */
const clock =
	typeof performance !== "undefined" && typeof performance.now === "function"
		? () => performance.now()
		: () => Date.now();

/**
 * Shapes whose regex source makes the engine backtrack exponentially. They are
 * refused from the pattern text, before `new RegExp` ever runs them: a quantified
 * group repeated by another quantifier (`(a+)+`, `(.*)*`, `(\w+\s?)+`) hangs the
 * host on one line of input, and nothing can interrupt it once it starts.
 */
const CATASTROPHIC_PATTERNS = [
	{
		re: /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)\s*[+*{]/,
		why: "a quantified group repeated by another quantifier",
	},
];

function matchesFilters(fm, filters) {
	if (filters.type !== undefined && scalar(fm, FIELDS.type) !== filters.type) return false;
	if (filters.parent !== undefined && scalar(fm, FIELDS.parent) !== filters.parent) return false;
	if (filters.tag !== undefined && !list(fm, FIELDS.tags).includes(filters.tag)) return false;
	if (filters.dependsOn !== undefined && !list(fm, FIELDS.dependsOn).includes(filters.dependsOn)) {
		return false;
	}
	return true;
}

function buildMatcher(opts) {
	const ignoreCase = opts.ignoreCase ?? true;
	if (!opts.regex) {
		if (ignoreCase) {
			const needle = opts.pattern.toLowerCase();
			return (line) => line.toLowerCase().includes(needle);
		}
		return (line) => line.includes(opts.pattern);
	}
	for (const { re, why } of CATASTROPHIC_PATTERNS) {
		if (re.test(opts.pattern)) {
			throw new Error(
				`refusing \`${opts.pattern}\`: ${why} backtracks catastrophically on a single line; rewrite it without nested quantifiers`,
			);
		}
	}
	let compiled;
	try {
		compiled = new RegExp(opts.pattern, ignoreCase ? "i" : "");
	} catch (error) {
		throw new Error(`the pattern is not a valid regular expression: ${error?.message ?? error}`);
	}
	return (line) => compiled.test(line);
}

/**
 * One bounded search: at most MAX_GREP_LIMIT matches, and a wall-clock budget so a
 * slow pattern cannot hold the host.
 */
function grepSpecs(entries, opts) {
	const requested = Math.trunc(opts.limit ?? DEFAULT_GREP_LIMIT);
	const limit = Math.min(requested > 0 ? requested : DEFAULT_GREP_LIMIT, MAX_GREP_LIMIT);
	const budgetMs = Number(opts.budgetMs ?? DEFAULT_GREP_BUDGET_MS);
	const deadline = Number.isFinite(budgetMs) && budgetMs > 0 ? clock() + budgetMs : Infinity;
	const matcher = buildMatcher(opts);
	const matches = [];
	const stop = (reason) => ({ matches, truncated: true, reason, limit });
	for (const entry of entries) {
		if (!matchesFilters(entry.frontmatter, opts)) continue;
		const lines = entry.content.split("\n");
		for (let i = 0; i < lines.length; i++) {
			if (clock() >= deadline) return stop("budget");
			const raw = i === 0 ? (lines[0] ?? "").replace(/^\ufeff/, "") : (lines[i] ?? "");
			const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
			if (matcher(line)) {
				if (matches.length >= limit) return stop("limit");
				matches.push({ path: entry.path, line: i + 1, snippet: line.trim() });
			}
		}
	}
	return { matches, truncated: false, reason: null, limit };
}

const SLICE_DIRECTIONS = ["subtree", "ancestors", "neighbors"];

/**
 *
 */
function graphSlice(graph, opts) {
	const depth = opts.depth ?? 1;
	const included = new Set([opts.root]);
	const edges = [];
	const seenEdges = new Set();
	const missing = new Set();

	const walk = (next) => {
		let frontier = [opts.root];
		for (let d = 0; d < depth; d++) {
			const nextFrontier = [];
			for (const id of frontier) {
				for (const { to, edge } of next(id)) {
					const key = `${edge.from}\u0000${edge.kind}\u0000${edge.to}`;
					if (!seenEdges.has(key)) {
						seenEdges.add(key);
						edges.push(edge);
					}
					if (!graph.nodes.has(to)) missing.add(to);
					if (!included.has(to)) {
						included.add(to);
						nextFrontier.push(to);
					}
				}
			}
			if (nextFrontier.length === 0) break;
			frontier = nextFrontier;
		}
	};

	if (opts.direction === "subtree") {
		walk((id) =>
			(graph.reverse.parent.get(id) ?? []).map((child) => ({
				to: child,
				edge: { from: child, to: id, kind: FIELDS.parent },
			})),
		);
	} else if (opts.direction === "ancestors") {
		walk((id) =>
			(graph.forward.parent.get(id) ?? []).map((parent) => ({
				to: parent,
				edge: { from: id, to: parent, kind: FIELDS.parent },
			})),
		);
	} else {
		const edge = opts.edge ?? FIELDS.dependsOn;
		const available = availableEdgeKinds(graph);
		if (!available.includes(edge)) {
			throw new Error(`Unknown edge kind "${edge}"; expected one of: ${available.join(", ")}.`);
		}
		walk((id) => {
			const out = (graph.forward[edge].get(id) ?? []).map((to) => ({
				to,
				edge: { from: id, to, kind: edge },
			}));
			const inc = (graph.reverse[edge].get(id) ?? []).map((from) => ({
				to: from,
				edge: { from, to: id, kind: edge },
			}));
			return [...out, ...inc];
		});
	}

	const nodes = [];
	for (const id of included) {
		const node = graph.nodes.get(id);
		if (node) nodes.push(node);
	}
	return { root: opts.root, direction: opts.direction, nodes, edges, missing: [...missing] };
}

module.exports = { DEFAULT_GREP_LIMIT, MAX_GREP_LIMIT, grepSpecs, SLICE_DIRECTIONS, graphSlice };
