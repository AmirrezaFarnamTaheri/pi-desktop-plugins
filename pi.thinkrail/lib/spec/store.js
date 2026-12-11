//
//
//

const { isAbsolute, normalize, sep, win32 } = require("node:path");
const { buildGraph } = require("./graph.js");
const { FIELDS, isSpec, parseFile, scalar } = require("./parse.js");

const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "build"]);

/**
 *
 *
 */
const WORKSPACE_CONTEXT_DIR = ".thinkrail/context";

function isDurable(rel) {
	return !rel.startsWith(`${WORKSPACE_CONTEXT_DIR}/`);
}

const SPEC_FILE_EXTENSION = ".md";

const GLOB_MATCH_CAP = 500;
const LIST_ENTRY_CAP = 1000;

const MAX_WALK_DEPTH = 24;
const MAX_WALK_DIRS = 40000;

const WALK_CONCURRENCY = 24;

function hasWindowsNamespaceSyntax(path) {
	return win32.parse(path).root !== "" || path.includes(":");
}

function fold(name) {
	return name.normalize("NFC").toLowerCase();
}

/**
 *
 */
function passesThroughIgnoredDir(rel) {
	const segments = rel.split("/");
	for (let i = 0; i < segments.length - 1; i += 1) {
		if (IGNORED_DIRS.has(segments[i])) return true;
	}
	return false;
}

function hostMessage(error) {
	const message = error instanceof Error ? error.message : String(error);
	return message.trim() === "" ? "the host gave no reason" : message;
}

/**
 * A junction or symlink inside the project can point anywhere on the host, so a
 * path that walks through one is not contained by its name.
 */
const LINK_ENTRY_FLAGS = ["isSymbolicLink", "isSymlink", "isLink", "isJunction"];

function isLinkEntry(entry) {
	if (!entry || typeof entry !== "object") return false;
	if (LINK_ENTRY_FLAGS.some((flag) => entry[flag] === true)) return true;
	return entry.type === "symlink" || entry.type === "junction";
}

/** Compare two host absolute paths the way this platform compares them. */
function isInsideRoot(root, target) {
	const fold = (path) => {
		const normalized = String(path).replace(/[\\/]+/g, sep);
		const trimmed = normalized.length > 1 ? normalized.replace(/[\\/]+$/, "") : normalized;
		return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
	};
	const base = fold(root);
	const next = fold(target);
	return next === base || next.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
}

/**
 * Ask the host to resolve both sides when it can. `realpath` is optional: a host
 * without it still gets the entry-flag check above.
 */
async function ensureInsideRoot(fio, rel) {
	if (typeof fio.realpath !== "function") return { ok: true };
	let rootAbs;
	try {
		rootAbs = await fio.realpath("");
	} catch {
		return { ok: true };
	}
	if (typeof rootAbs !== "string" || rootAbs === "") return { ok: true };
	const slash = rel.lastIndexOf("/");
	const candidates = slash === -1 ? [""] : [rel.slice(0, slash), rel];
	for (const candidate of candidates) {
		let target;
		try {
			target = await fio.realpath(candidate);
		} catch {
			continue; // not created yet: the parent check above is what matters
		}
		if (typeof target !== "string" || target === "") continue;
		if (!isInsideRoot(rootAbs, target)) {
			return { error: `Path resolves outside the project root through a link: ${rel}` };
		}
	}
	return { ok: true };
}

/**
 *
 */
function resolvePathSegment(entries, segment, exists) {
	let name = segment;
	if (exists && !entries.includes(segment)) {
		const folded = fold(segment);
		const [only, ...rest] = entries.filter((entry) => fold(entry) === folded);
		if (only === undefined) {
			return {
				error: `Path component "${segment}" resolves to no entry its parent directory lists`,
			};
		}
		if (rest.length > 0) {
			return {
				error: `Path component "${segment}" matches more than one entry on this filesystem ("${only}", "${rest.join('", "')}")`,
			};
		}
		name = only;
	}
	if (IGNORED_DIRS.has(name)) {
		return { error: `Path is inside an ignored directory ("${name}") and would not be indexed` };
	}
	return { name };
}

/**
 *
 *
 */
async function resolveSpecPath(fio, path) {
	if (path.trim() === "") return { error: "Path must not be empty." };
	if (isAbsolute(path)) return { error: `Path must be root-relative, not absolute: ${path}` };
	if (process.platform === "win32" && hasWindowsNamespaceSyntax(path)) {
		return { error: `Path must not use Windows drive or stream syntax: ${path}` };
	}
	if (!path.endsWith(SPEC_FILE_EXTENSION)) {
		return { error: `Spec files must end in ${SPEC_FILE_EXTENSION}: ${path}` };
	}

	const segments = normalize(path)
		.split(/[\\/]/)
		.filter((segment) => segment !== "" && segment !== ".");
	if (segments.length === 0) return { error: "Path must not be empty." };
	if (segments.includes("..")) {
		return { error: `Path must stay inside the project root: ${path}` };
	}

	const canonical = [];
	let walkedExists = true;
	for (const segment of segments) {
		let entries = [];
		if (walkedExists) {
			try {
				entries = await fio.list(canonical.join("/"));
			} catch (error) {
				if (canonical.length === 0) {
					return { error: `Project root is not readable: ${hostMessage(error)}` };
				}
				return { error: `Path passes through a directory the index cannot list: ${path}` };
			}
		}
		const match = entries.find((entry) => entry.name === segment) ??
			entries.find((entry) => fold(entry.name) === fold(segment));
		const exists = walkedExists && match !== undefined;
		if (exists && isLinkEntry(match)) {
			return { error: `Path component "${segment}" is a link and can point outside the project root: ${path}` };
		}
		const resolution = resolvePathSegment(
			entries.map((entry) => entry.name),
			segment,
			exists,
		);
		if ("error" in resolution) return { error: `${resolution.error}: ${path}` };
		canonical.push(resolution.name);
		walkedExists = exists;
	}

	const rel = canonical.join("/");
	if (!rel.endsWith(SPEC_FILE_EXTENSION)) {
		return { error: `Spec files must end in ${SPEC_FILE_EXTENSION}: ${path}` };
	}
	const containment = await ensureInsideRoot(fio, rel);
	if ("error" in containment) return { error: containment.error };
	return { rel };
}

/**
 *
 */
function compareRel(a, b) {
	const left = a.split("/");
	const right = b.split("/");
	for (let i = 0; i < left.length && i < right.length; i += 1) {
		const order = compareWalkSegment(left[i], right[i]);
		if (order !== 0) return order;
	}
	return left.length - right.length;
}

function compareWalkSegment(a, b) {
	const left = a.normalize("NFC");
	const right = b.normalize("NFC");
	if (left !== right) return left < right ? -1 : 1;
	if (a !== b) return a < b ? -1 : 1;
	return 0;
}

/**
 *
 */
class SpecIndex {
	constructor(root, fio) {
		this.root = root;
		this.fio = fio;
		this.cache = new Map();
		this.graphCache = null;
		this.truncated = false;
		// Spec-looking files whose frontmatter could not be read: they are named by
		// spec_validate rather than dropped, because "invisible" is the defect.
		this.unparseable = [];
		this.lastSpecs = [];
		this.lastScanAt = 0;
	}

	invalidate() {
		this.lastScanAt = 0;
	}

	hasSnapshot() {
		return this.graphCache !== null;
	}

	cachedGraph() {
		return this.graphCache;
	}

	isStale(maxAgeMs) {
		if (this.lastScanAt === 0) return true;
		return Date.now() - this.lastScanAt >= maxAgeMs;
	}

	/**
	 *
	 *
	 *
	 */
	async walk() {
		this.truncated = false;
		const matches = [];
		let globbed = 0;
		try {
			for (const rel of await this.fio.glob(`**/*${SPEC_FILE_EXTENSION}`)) {
				globbed += 1;
				if (!rel.endsWith(SPEC_FILE_EXTENSION)) continue;
				if (passesThroughIgnoredDir(rel)) continue;
				matches.push(rel);
			}
		} catch {
		}
		if (globbed > 0 && globbed < GLOB_MATCH_CAP) {
			return this.metadataFor(matches);
		}
		const walked = await this.walkWithList();
		if (walked.length > 0 || matches.length === 0) return walked;
		return this.metadataFor(matches);
	}

	async metadataFor(paths) {
		const byDir = new Map();
		for (const rel of [...paths].sort(compareRel)) {
			const slash = rel.lastIndexOf("/");
			const dir = slash === -1 ? "" : rel.slice(0, slash);
			const bucket = byDir.get(dir);
			if (bucket) bucket.push(rel);
			else byDir.set(dir, [rel]);
		}

		const found = [];
		for (const [dir, rels] of byDir) {
			let listed = null;
			try {
				listed = await this.fio.list(dir);
			} catch {
				listed = null;
			}
			const meta = new Map();
			for (const entry of listed ?? []) {
				if (entry.isDirectory || typeof entry.size !== "number") continue;
				meta.set(entry.path ?? (dir ? `${dir}/${entry.name}` : entry.name), entry);
			}
			for (const rel of rels) {
				const hit = meta.get(rel);
				if (hit) {
					found.push({ rel, size: hit.size, mtimeMs: hit.mtimeMs, ctimeMs: hit.ctimeMs });
					continue;
				}
				try {
					const stat = await this.fio.stat(rel);
					found.push({ rel, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs });
				} catch {
					this.truncated = true;
				}
			}
		}
		found.sort((a, b) => compareRel(a.rel, b.rel));
		return found;
	}

	/**
	 *
	 */
	async walkWithList() {
		const found = [];
		const queue = [{ rel: "", depth: 0 }];
		let visited = 0;
		let rootError = null;

		const worker = async () => {
			for (;;) {
				const next = queue.shift();
				if (next === undefined) return;
				if (visited >= MAX_WALK_DIRS) {
					this.truncated = true;
					continue;
				}
				visited += 1;
				let entries;
			try {
				entries = await this.fio.list(next.rel);
			} catch (error) {
				this.truncated = true;
				if (next.rel === "") rootError = error;
				continue;
			}
				if (entries.length >= LIST_ENTRY_CAP) this.truncated = true;
				for (const entry of entries) {
					const child = entry.path ?? (next.rel ? `${next.rel}/${entry.name}` : entry.name);
					if (entry.isDirectory) {
						if (!IGNORED_DIRS.has(entry.name)) {
							if (next.depth + 1 <= MAX_WALK_DEPTH) queue.push({ rel: child, depth: next.depth + 1 });
							else this.truncated = true;
						}
						continue;
					}
					if (!child.endsWith(SPEC_FILE_EXTENSION)) continue;
					if (typeof entry.size !== "number" || typeof entry.mtimeMs !== "number") { this.truncated = true; continue; }
					found.push({ rel: child, size: entry.size, mtimeMs: entry.mtimeMs, ctimeMs: entry.ctimeMs });
				}
			}
		};

		await Promise.all(Array.from({ length: WALK_CONCURRENCY }, worker));
		if (rootError) throw rootError;
		if (visited >= MAX_WALK_DIRS) this.truncated = true;
		found.sort((a, b) => compareRel(a.rel, b.rel));
		return found;
	}

	/**
	 *
	 */
	async scan(options = {}) {
		// `fresh` re-stats the tree; `reread` also re-reads every file, which only
		// spec_validate asks for, because "nothing is hidden" is its whole claim.
		const reread = options.reread === true;
		const maxAgeMs = options.fresh || reread ? 0 : Number(options.maxAgeMs) || 0;
		if (
			maxAgeMs > 0 &&
			this.graphCache !== null &&
			this.lastScanAt > 0 &&
			Date.now() - this.lastScanAt < maxAgeMs
		) {
			return this.lastSpecs;
		}

		const seen = new Set();
		const specs = [];
		const unparseable = [];
		let changed = false;

		for (const { rel, size, mtimeMs, ctimeMs } of await this.walk()) {
			seen.add(rel);
			let entry = this.cache.get(rel);
			// A cache hit is only trusted when the host proved the file unchanged: the walk entry
			// carries no ctime on the shape this host returns, and size+mtime alone cannot see a
			// same-size edit whose mtime was restored (git checkout, touch -r, backup restore).
			const unchanged =
				entry !== undefined &&
				entry.size === size &&
				entry.mtimeMs === mtimeMs &&
				typeof ctimeMs === "number" &&
				entry.ctimeMs === ctimeMs;
			if (reread || !unchanged) {
				let content;
				try {
					content = await this.fio.readText(rel);
				} catch {
					this.truncated = true;
					if (this.cache.delete(rel)) changed = true;
					continue;
				}
				const { frontmatter, reason } = parseFile(content);
				entry = {
					rel,
					mtimeMs,
					size,
					ctimeMs: ctimeMs ?? null,
					content: isSpec(frontmatter) ? content : "",
					frontmatter,
					// Why this spec-looking file cannot be read as a spec: null when it is a
					// spec, and also null when it is not spec-shaped at all (a plain note).
					reason: isSpec(frontmatter) ? null : reason ?? null,
				};
				this.cache.set(rel, entry);
				changed = true;
			}
			const fm = entry.frontmatter;
			if (isSpec(fm)) {
				specs.push({ rel: entry.rel, content: entry.content, frontmatter: fm });
			} else if (entry.reason) {
				unparseable.push({ rel: entry.rel, reason: entry.reason });
			}
		}

		for (const rel of [...this.cache.keys()]) {
			if (!seen.has(rel)) {
				this.cache.delete(rel);
				changed = true;
			}
		}

		this.lastSpecs = specs;
		this.unparseable = unparseable;
		this.lastScanAt = Date.now();
		if (changed || this.graphCache === null) {
			this.graphCache = buildGraph(
				specs.filter((r) => isDurable(r.rel)).map((r) => ({ path: r.rel, frontmatter: r.frontmatter })),
			);
		}
		return specs;
	}

	async graph(options) {
		await this.scan(options);
		return this.graphCache;
	}

	async contentEntries(options) {
		return (await this.scan(options))
			.filter((r) => isDurable(r.rel))
			.map((r) => ({
				path: r.rel,
				content: r.content,
				frontmatter: r.frontmatter,
			}));
	}

	async recordForId(id, options = {}) {
		const records = (await this.scan(options)).filter((r) => scalar(r.frontmatter, FIELDS.id) === id);
		if (this.truncated) throw new Error("Spec index is incomplete; cannot resolve a unique id safely.");
		if (records.length > 1) throw new Error(`Ambiguous spec id "${id}": ${records.map((r) => r.rel).join(", ")}. Resolve duplicates by file path.`);
		return records[0];
	}

	async pathForId(id) {
		return (await this.recordForId(id))?.rel;
	}
}

module.exports = {
	IGNORED_DIRS,
	SPEC_FILE_EXTENSION,
	SpecIndex,
	WORKSPACE_CONTEXT_DIR,
	compareRel,
	hasWindowsNamespaceSyntax,
	isDurable,
	resolvePathSegment,
	resolveSpecPath,
};
