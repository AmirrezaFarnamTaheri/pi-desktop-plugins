"use strict";

/**
 * Graph Dock — the project's import graph, coloured by what changed.
 *
 * Two facts are joined here:
 *
 *   1. **Structure.** Every source file's import/require specifiers are read and
 *      resolved to files inside the project, giving a directed graph of who
 *      depends on whom. Only relative and `@/`-style specifiers resolve;
 *      package imports are counted but not drawn, because a graph of
 *      node_modules is noise.
 *   2. **Change.** `git status --porcelain` gives the working-tree state per
 *      path. Read-only, no index writes, 5 s timeout, and it degrades to "no
 *      changes" when git is missing or the folder is not a repository.
 *
 * The view polls a single channel, `graph.data`, which is cheap because the scan
 * is cached and only re-walks when a file's mtime changes.
 */

const languages=require("./shared/languages.cjs");
const analysis = require("./shared/analysis.cjs");
const symbols = require("./shared/symbols.cjs");
const graphRecall = require("./shared/recall.cjs");
const chunker = require("./shared/chunk.cjs");
const pathcite = require("./shared/pathcite.cjs");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { foldText } = require("./shared/lexical.cjs");
const { sensitivePath: sensitiveContextPath, hasStrongSecret } = require("./shared/privacy.cjs");
const { changeState, runGit, parseStatusPorcelain, isSafeRelativePath } = require("./shared/git.cjs");

const CODE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".go", ".rs", ".java", ".kt", ".cs", ".rb", ".php",
  ".c", ".h", ".cc", ".cpp", ".hpp", ".vue", ".svelte",
]);
/**
 * Markdown is not code, but documentation that names code is evidence of a
 * dependency a reader will follow. Docs become nodes (`docs: true`) and their
 * resolved references become `citation` edges, so nothing that reasons about
 * imports has to guess what a documentation edge means.
 */
const DOC_EXTENSIONS = new Set([".md", ".markdown"]);
const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "out", "target", ".next", ".nuxt",
  "coverage", ".venv", "venv", "__pycache__", ".idea", ".vscode", ".cache",
  "vendor", "Pods", ".turbo", ".parcel-cache",
]);
const MAX_FILES = 1500;
const MAX_DEPTH = 8;
const MAX_READ_BYTES = 256 * 1024;
const MAX_SCAN_BYTES = 32 * 1024 * 1024;
const MAX_SCAN_ENTRIES = 40000;
const GIT_TIMEOUT_MS = 5_000;

/* ------------------------------------------------------------------ scanning */

/**
 * Directories and files this walk refuses to enter, named rather than vanishing.
 *
 * `SKIP_DIRS`, dot-directories and symlinks are outside the graph on purpose, but
 * "out of scope" and "not there" are different facts: a repository whose sources
 * live under `build/` used to produce a complete-looking graph of the ten files
 * that were left. Each class has its own counter and its own list of names, so a
 * caller can see what was excluded without treating it as evidence loss.
 */
function walk(root, limit, diagnostics, exclusions) {
  const files = [];
  const stack = [{ dir: root, depth: 0 }];
  const nameOf = (full) => path.relative(root, full).split(path.sep).join("/");
  let inspected = 0;
  while (stack.length > 0 && files.length < limit && inspected < MAX_SCAN_ENTRIES) {
    const { dir, depth } = stack.pop();
    const entries = [];
    let handle;
    try {
      if (fs.realpathSync(dir) !== dir && dir !== root) { diagnostics.pathSkipped++; continue; }
      handle = fs.opendirSync(dir);
      while (inspected < MAX_SCAN_ENTRIES) {
        const entry = handle.readSync();
        if (!entry) break;
        inspected++;
        entries.push(entry);
      }
    } catch { diagnostics.directoryErrors++; continue; }
    finally { if (handle) handle.closeSync(); }
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    const dirs = [];
    for (const entry of entries) {
      if (files.length >= limit) break;
      const full = path.join(dir, entry.name);
      // A symlink is never followed — it can point outside the workspace — but a
      // dropped file is a fact the graph has to admit to, not one it may hide.
      if (entry.isSymbolicLink()) { diagnostics.symlinkFiles += 1; exclusions.symlinks.push(nameOf(full)); continue; }
      // Known implementation directories are outside the ordinary graph scope.
      // Do not confuse their expected exclusion with missing in-scope evidence.
      if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) { diagnostics.excludedDirs += 1; exclusions.skipDirs.push(nameOf(full)); continue; }
      if (sensitiveContextPath(path.relative(root, full))) { diagnostics.pathSkipped++; continue; }
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".")) { diagnostics.dotDirs += 1; exclusions.dotDirs.push(nameOf(full)); continue; }
        if (depth >= MAX_DEPTH) { diagnostics.depthSkipped++; continue; }
        dirs.push({ dir: full, depth: depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (CODE_EXTENSIONS.has(ext) || DOC_EXTENSIONS.has(ext)) files.push(full);
    }
    stack.push(...dirs.reverse());
  }
  diagnostics.entryLimit = inspected >= MAX_SCAN_ENTRIES;
  diagnostics.fileLimit = files.length >= limit;
  for (const key of Object.keys(exclusions)) exclusions[key].sort();
  return files;
}

/** Bounded scan reader shared by source, docs and module configuration.
 * The file descriptor is checked after opening; no partial source is parsed.
 * This reduces races but cannot guarantee atomic containment against an
 * adversarial concurrent filesystem replacement on every platform.
 */
function scanReader(root, diagnostics, maxInputBytes) {
  return (file, maxBytes = MAX_READ_BYTES, optional = false) => {
    let fd;
    try {
      const absolute = path.resolve(file);
      if (!insideWorkspace(root, absolute) || sensitiveContextPath(path.relative(root, absolute))) {
        diagnostics.pathSkipped++; return null;
      }
      const real = fs.realpathSync(absolute);
      if (!insideWorkspace(root, real) || real !== absolute || sensitiveContextPath(path.relative(root, real))) {
        diagnostics.pathSkipped++; return null;
      }
      fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOFOLLOW || 0));
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) { diagnostics.pathSkipped++; return null; }
      if (stat.size > maxBytes) { diagnostics.fileSizeSkipped++; return null; }
      if (stat.size > maxInputBytes - diagnostics.inputBytes) { diagnostics.budgetSkipped++; return null; }
      const buffer = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < buffer.length) {
        const n = fs.readSync(fd, buffer, offset, buffer.length - offset, offset);
        if (!n) break;
        offset += n;
        diagnostics.inputBytes += n;
      }
      const after = fs.fstatSync(fd);
      if (offset !== buffer.length || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) {
        diagnostics.changedDuringRead++; return null;
      }
      let source;
      try {
        source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
        if (source.includes("\0")) throw new Error("Binary input");
      } catch { diagnostics.invalidText++; return null; }
      if (hasStrongSecret(source)) { diagnostics.credentialContent++; return null; }
      return source;
    } catch (error) {
      if (!(optional && error?.code === "ENOENT")) diagnostics.readErrors++;
      return null;
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  };
}

/** Extract import specifiers from one file's head. */
function specifiersOf(source, ext) {
  const out = [];
  const push = (value) => {
    if (typeof value === "string" && value && !value.startsWith("node:")) out.push(value);
  };

  if ([".py"].includes(ext)) {
    for (const line of source.split(/\r?\n/)) {
      const from = /^\s*from\s+(\.{1,3}[\w.]*)\s+import\b/.exec(line);
      if (from) push(from[1]);
    }
    return out;
  }

  const patterns = [
    /\bfrom\s+["']([^"']+)["']/g,
    /\bimport\s+["']([^"']+)["']/g,
    /\brequire\(\s*["']([^"']+)["']\s*\)/g,
    /\bimport\(\s*["']([^"']+)["']\s*\)/g,
    /\bexport\s+\*\s+from\s+["']([^"']+)["']/g,
  ];
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(source)) !== null) push(match[1]);
  }
  // A specifier can match more than one pattern (`export * from './e'` matches
  // both `from` and `export … from`); a module has one edge to a target.
  return [...new Set(out)];
}

function isLocalSpecifier(spec) {
  return spec.startsWith(".") || spec.startsWith("@/") || spec.startsWith("~/");
}

/**
 * Resolve one specifier, reporting how confident the match is.
 *
 * `extracted` — the path as written exists, or an extensionless specifier was
 * completed to a file with the same stem. `inferred` — it only matched through a
 * guessed `index.*` file or a `.js` → `.ts`/`.tsx` substitution, which is a
 * convention rather than a fact.
 */
function resolveSpecifier(fromFile, spec, index) {
  const aliased = spec.startsWith("@/") || spec.startsWith("~/");
  const base = aliased ? spec.slice(2) : spec;
  const target = aliased ? path.join(index.root, base) : path.resolve(path.dirname(fromFile), base);

  const candidates = [{ path: target, kind: "extracted" }];
  if (!path.extname(target)) {
    for (const ext of CODE_EXTENSIONS) candidates.push({ path: `${target}${ext}`, kind: "extracted" });
    for (const ext of CODE_EXTENSIONS) candidates.push({ path: path.join(target, `index${ext}`), kind: "inferred" });
  } else if ([".js", ".mjs", ".cjs"].includes(path.extname(target))) {
    // TypeScript sources are commonly imported with a .js specifier.
    const stem = target.slice(0, -path.extname(target).length);
    candidates.push({ path: `${stem}.ts`, kind: "inferred" });
    candidates.push({ path: `${stem}.tsx`, kind: "inferred" });
  }
  for (const candidate of candidates) {
    const node = index.byPath.get(candidate.path);
    if (node) return { target: node, kind: candidate.kind };
  }
  return null;
}

/*
 * The scan, as a resumable sequence of steps.
 *
 * This used to be one synchronous function: 2 720 ms at 372 files with zero
 * yields, so the panel's poll wedged the host event loop for the whole walk and
 * no timer, IPC reply or cancellation could run. The same body now lives in a
 * generator that pauses every `SCAN_CHUNK` files; `buildGraph` drains it in one
 * go for tests and tools that want the answer inline, and `buildGraphAsync` hands
 * the loop back between chunks so a long scan is interruptible instead of merely
 * slow.
 */
const SCAN_CHUNK = 8;

function* graphSteps(root, options) {
  // The first chunk runs before the first yield: a small tree is answered inside
  // the caller's own turn, exactly as the synchronous builder was.
  const bounded = (value, maximum) => Number.isSafeInteger(value) && value > 0 ? Math.min(value, maximum) : maximum;
  const limit = bounded(options?.maxFiles, MAX_FILES);
  root = fs.realpathSync(path.resolve(root));
  const scanDiagnostics = { inputBytes: 0, pathSkipped: 0, directoryErrors: 0, depthSkipped: 0, entryLimit: false, fileLimit: false, fileSizeSkipped: 0, budgetSkipped: 0, changedDuringRead: 0, invalidText: 0, credentialContent: 0, readErrors: 0, excludedDirs: 0, dotDirs: 0, symlinkFiles: 0 };
  const exclusions = { skipDirs: [], dotDirs: [], symlinks: [] };
  const readSource = scanReader(root, scanDiagnostics, bounded(options?.maxInputBytes, MAX_SCAN_BYTES));
  const absolute = walk(root, limit, scanDiagnostics, exclusions);
  const nodes = [];
  const byPath = new Map();
  const symbolSources = options?.captureSymbols ? [] : null;
  let symbolPartial = absolute.length >= limit;
  for (let position = 0; position < absolute.length; position += 1) {
    if (position > 0 && position % SCAN_CHUNK === 0) yield;
    const file = absolute[position];
    let stat;
    try {
      stat = fs.lstatSync(file);
      if (!stat.isFile()) { scanDiagnostics.pathSkipped++; continue; }
    } catch {
      scanDiagnostics.readErrors++;
      continue;
    }
    const id = path.relative(root, file).split(path.sep).join("/");
    const node = {
      id,
      name: path.basename(file),
      dir: id.includes("/") ? id.slice(0, id.lastIndexOf("/")) : ".",
      group: id.includes("/") ? id.split("/")[0] : ".",
      ext: path.extname(file).toLowerCase().slice(1),
      // `docs: true` is the node-level half of the shape change: markdown files
      // are in the graph so their citations have endpoints, and a caller can tell
      // them from source files without inspecting the extension.
      docs: DOC_EXTENSIONS.has(path.extname(file).toLowerCase()),
      mtime: Math.round(stat.mtimeMs),
      size: stat.size,
      loc: 0,
      imports: 0,
    };
    nodes.push(node);
    byPath.set(file, node);
  }

  const index = languages.context(root, byPath, (file) => readSource(file, 64 * 1024, true));
  const edges = [];
  let external = 0, unresolved = 0, unreadable = 0, truncatedFiles=0;
  const unsupportedLanguages=new Set();
  for (let position = 0; position < nodes.length; position += 1) {
    if (position > 0 && position % SCAN_CHUNK === 0) yield;
    const node = nodes[position];
    // Documentation carries citations, not imports; the loop below reads it.
    if (node.docs) continue;
    const file = path.join(root, node.id);
    if (!languages.supported.has(node.ext)) {unsupportedLanguages.add(node.ext);continue;}
    const source = readSource(file);
    if (source === null) {
      if (symbolSources && symbols.supported.has(node.ext)) symbolPartial = true;
      if (node.size > MAX_READ_BYTES) truncatedFiles++; else unreadable++;
      continue;
    }
    if (symbolSources && symbols.supported.has(node.ext)) {
      if (symbolSources.length >= MAX_SYMBOL_FILES || node.size > MAX_SYMBOL_BYTES ||
          Buffer.byteLength(source, "utf8") > MAX_SYMBOL_BYTES) symbolPartial = true;
      else symbolSources.push({ id: node.id, ext: node.ext, source });
    }
    if (node.size > 0) node.loc = source.split("\n").length;

    // One edge per pair. A self-import is kept: the file graph view does not draw
    // it, but cycle analysis needs it. A duplicate pair is upgraded to the
    // strongest evidence instead of being dropped, so an exact match is never
    // recorded as a guess just because a speculative import came first.
    const seen = new Map();
    const RANK = { extracted: 3, inferred: 2, ambiguous: 1 };
    const add = (target, kind) => {
      if (!target) return;
      const existing = seen.get(target.id);
      if (existing) {
        if ((RANK[kind] || 0) > (RANK[existing.kind] || 0)) {
          existing.kind = kind;
          existing.confidence = analysis.edgeConfidence(kind);
        }
        return;
      }
      const edge = { from: node.id, to: target.id, kind, confidence: analysis.edgeConfidence(kind) };
      seen.set(target.id, edge);
      edges.push(edge);
      node.imports++;
    };
    const extracted=languages.dependencies(source,file,index);
    if(extracted!==null){for(const dep of extracted){if(dep.kind==='external')external++;else if(dep.kind==='unresolved')unresolved++;else for(const target of dep.files)add(index.byPath.get(target),'extracted');}continue;}
    for (const spec of specifiersOf(source, `.${node.ext}`)) {
      if (!isLocalSpecifier(spec)) {external++;continue;}
      const resolved = resolveSpecifier(file, spec, index);
      if(!resolved){unresolved++;continue;}add(resolved.target, resolved.kind);
    }
  }

  /*
   * Documentation citations — the other half of the shape change.
   *
   * Each resolved reference becomes an edge with `kind: "citation"`, its own
   * `via` (backticked / link / bare), `strength` and `confidence`, plus the line
   * span it named. `kind` is what lets every import-shaped analysis leave these
   * out without guessing; see `shared/analysis.cjs`.
   *
   * Nothing is dropped in silence: references that name no file, or that match
   * more than one file, are counted on `citations`.
   */
  const citations = { docs: 0, docsScanned: 0, docsUnread: 0, edges: 0, references: 0, resolved: 0, unresolved: 0, ambiguous: 0, selfCitations: 0, fenced: 0, longLines: 0, backticked: 0, link: 0, bare: 0, angleBracketed: 0 };
  const docNodes = nodes.filter((node) => node.docs === true);
  if (docNodes.length > 0) {
    const docIndex = pathcite.indexOf(nodes.map((node) => node.id));
    for (let position = 0; position < docNodes.length; position += 1) {
      if (position > 0 && position % SCAN_CHUNK === 0) yield;
      const node = docNodes[position];
      // `docs` is the documents *attempted*; whether one could be read at all is a
      // separate fact. Counting the attempt as a scan is what let a budget-starved
      // walk report "129 docs, 0 references" as if it had looked at them.
      citations.docs += 1;
      const source = readSource(path.join(root, node.id));
      if (source === null) {
        citations.docsUnread += 1;
        if (node.size > MAX_READ_BYTES) truncatedFiles++; else unreadable++;
        continue;
      }
      citations.docsScanned += 1;
      if (node.size > 0) node.loc = source.split("\n").length;
      const found = pathcite.citations(source, { from: node.id, index: docIndex });
      for (const key of ["references", "resolved", "unresolved", "ambiguous", "selfCitations", "fenced", "longLines", "backticked", "link", "bare", "angleBracketed"]) {
        citations[key] += found.counters[key] || 0;
      }
      for (const edge of found.edges) {
        edges.push(edge);
        node.imports += 1;
      }
      citations.edges += found.edges.length;
    }
  }

  // `partial` used to be `truncated || analysisMode !== "exact"`, and the mode
  // string is hardcoded, so every scan of every tree claimed to be partial. It is
  // now graded: each real loss is named, and a complete scan reports nothing.
  // The expected exclusions below are named on `exclusions` instead — a `build/`
  // directory being out of scope is not evidence the graph is missing something.
  const NOT_A_LOSS = new Set(["inputBytes", "excludedDirs", "dotDirs", "symlinkFiles"]);
  const partialReasons = [];
  for (const [reason, value] of Object.entries(scanDiagnostics)) {
    if (NOT_A_LOSS.has(reason) || !value) continue;
    partialReasons.push({ reason, count: value });
  }
  if (unsupportedLanguages.size > 0) partialReasons.push({ reason: "unsupportedLanguages", count: unsupportedLanguages.size });
  const partial = partialReasons.length > 0;
  if (symbolSources) symbolSources.partial = symbolPartial || partial;
  return { root, nodes, edges, external, unresolved, unreadable, truncatedFiles, citations, unsupportedLanguages:[...unsupportedLanguages].sort(), analysisMode:"bounded-static-heuristic", truncated: scanDiagnostics.fileLimit || scanDiagnostics.entryLimit || scanDiagnostics.budgetSkipped > 0, partial, partialReasons, exclusions, scanDiagnostics,
    ...(symbolSources ? { symbolSources } : {}) };
}

/** The whole scan, drained without yielding. For tools and tests. */
function buildGraph(root, options) {
  const iterator = graphSteps(root, options);
  let step = iterator.next();
  while (!step.done) step = iterator.next();
  return step.value;
}

/** The same scan, one macrotask per chunk, so the host stays responsive. */
async function buildGraphAsync(root, options) {
  const iterator = graphSteps(root, options);
  let step = iterator.next();
  while (!step.done) {
    await new Promise((resolve) => setImmediate(resolve));
    step = iterator.next();
  }
  return step.value;
}

/* -------------------------------------------------------------------- changes */

/**
 * A cheap identity for the tree a scan just read: every file's id, size and
 * mtime. Two scans of an unchanged tree produce the same signature, which is what
 * the working-tree cache is keyed by.
 */
function treeSignatureOf(graph) {
  const digest = crypto.createHash("sha256");
  for (const node of graph.nodes) digest.update(`${node.id}\u0000${node.size}\u0000${node.mtime}\n`);
  return digest.digest("hex");
}

/** How many (root, tree) readings stay cached; a poll only ever needs the last few. */
const GIT_CACHE_LIMIT = 8;
let gitCache = new Map();

/**
 * Working-tree state, off the panel's blocking path and cached by the tree.
 *
 * `workspaceChanges` in `shared/git.cjs` is synchronous: it spawns git twice
 * (`rev-parse --show-prefix`, then `status --porcelain=v1 -z -uall`) with
 * `execFileSync`, so a cold `graph.data` used to spend the whole spawn waiting
 * on the main thread — 55 ms in a plain folder, 113 ms in a repository, measured
 * on the review box. The same two commands, the same parser and the same state
 * mapping run here through that module's own async transport.
 *
 * The answer is cached by `signature`, the tree the scan just hashed, not by a
 * clock: a 1 500 ms window was shorter than the read it cached, so nearly every
 * poll paid for a spawn, and a tree that changed inside the window served a stale
 * status. Here an unchanged tree reuses the reading however long it takes, and a
 * changed one asks git again immediately. Callers that pass no signature (the
 * older two-argument call sites) share one entry per root.
 *
 * The sync and async readings are pinned against each other in
 * `test/report-fixes.test.js`, so this pair cannot drift apart in silence.
 */
function readGitChanges(root, signature) {
  const key = `${root}\u0000${typeof signature === "string" ? signature : ""}`;
  const cached = gitCache.get(key);
  if (cached) return cached;
  const value = gitChangesOf(root).catch((error) => ({
    repo: false,
    changes: Object.create(null),
    errorCode: (error && error.code) || "GIT_FAILED",
  }));
  gitCache.set(key, value);
  // Bounded: a long session must not accumulate one promise per tree it saw.
  if (gitCache.size > GIT_CACHE_LIMIT) {
    const oldest = gitCache.keys().next().value;
    if (oldest !== key) gitCache.delete(oldest);
  }
  return value;
}

/** The async body of `workspaceChanges`, built from the same shared primitives. */
async function gitChangesOf(root) {
  const changes = Object.create(null);
  try {
    // Ask Git for the workspace prefix rather than comparing junction/symlink
    // spellings returned by two different filesystem implementations.
    const realWorkspace = fs.realpathSync.native(root);
    const prefix = (await runGit(realWorkspace, ["rev-parse", "--show-prefix"], { timeoutMs: GIT_TIMEOUT_MS })).replace(/\r?\n$/, "");
    const status = parseStatusPorcelain(await runGit(realWorkspace, ["status", "--porcelain=v1", "-z", "-uall"], { timeoutMs: GIT_TIMEOUT_MS }));
    for (const entry of status.entries) {
      const relative = entry.path.slice(prefix.length);
      if (!entry.path.startsWith(prefix) || !relative || !isSafeRelativePath(relative)) continue;
      const state = changeState(entry.x + entry.y);
      if (state) changes[relative] = state;
    }
    return { repo: true, changes };
  } catch (error) {
    return { repo: false, changes, errorCode: /not a git repository/i.test(error.message || "") ? null : error.code || "GIT_FAILED" };
  }
}

/* ------------------------------------------------------------------ the scan */

let cache = { root: null, at: 0, data: null };
const CACHE_MS = 4_000;

function hostPi() {
  if (typeof pi !== "undefined" && pi) return pi;
  if (typeof globalThis !== "undefined" && globalThis.pi) return globalThis.pi;
  return null;
}

async function resolveRoot(explicit) {
  if (typeof explicit === "string" && explicit.trim()) return explicit.trim();
  const api = hostPi();
  if (api && api.workspace && typeof api.workspace.get === "function") {
    try {
      const workspace = await api.workspace.get();
      if (workspace && typeof workspace.path === "string" && workspace.path) return path.resolve(workspace.path);
    } catch { /* No verified workspace. */ }
    return null;
  }
  return null;
}

/** One payload for the view: graph + change state + a few counters. */
async function graphData(payload) {
  const root = await resolveRoot(payload && payload.root);
  if(!root){cache={root:null,at:0,data:null};return {ok:false,error:"No verified workspace is open."};}
  const now = Date.now();
  if (cache.data && cache.root === root && now - cache.at < CACHE_MS) {
    return cache.data;
  }

  let stat;
  try {
    stat = fs.statSync(root);
  } catch {
    return { ok: false, error: `Project folder not found: ${root}` };
  }
  if (!stat.isDirectory()) return { ok: false, error: `Not a folder: ${root}` };

  // The scan yields between chunks, so the host stays responsive while it runs;
  // the working tree is then read once for the tree this scan actually saw.
  const graph = await buildGraphAsync(root);
  const git = await readGitChanges(root, treeSignatureOf(graph));

  const nodes = graph.nodes.map((node) => ({ ...node, change: git.changes[node.id] || null }));
  const changed = nodes.filter((node) => node.change);
  const deleted = Object.keys(git.changes)
    .filter((file) => git.changes[file] === "deleted" && !graph.nodes.some((node) => node.id === file))
    .map((file) => ({ id: file, change: "deleted" }));

  // The structure questions a reviewer asks before touching a file. Linear passes
  // over an edge list that is already in memory — no extra IO. `levels` is handed
  // the cycle pass computed here instead of running a second Tarjan sweep.
  const cyclesFound = analysis.cycles(graph.nodes, graph.edges, { limit: Math.max(1, graph.nodes.length) });
  const analysisLevels = analysis.levels(graph, { cycles: cyclesFound });
  const analysisData = {
    godNodes: analysis.godNodes(graph.nodes, graph.edges),
    communities: analysis.communities(graph.nodes, graph.edges),
    cycles: cyclesFound,
    // A Map does not survive the panel bridge, so the payload carries plain data:
    // the level per file id, the acyclic maximum, and the residual cycle members.
    levels: {
      byId: Object.fromEntries(analysisLevels.levels),
      maxLevel: analysisLevels.maxLevel,
      cycleMembers: analysisLevels.cycleMembers,
      blockedByCycles: analysisLevels.blockedByCycles,
    },
    edgeConfidence: analysis.confidenceSummary(graph.edges),
    // Documentation evidence, counted rather than folded into the import
    // numbers: `godNodes`, `communities`, `cycles`, `levels` and `edgeConfidence`
    // all leave citation edges out (see shared/analysis.cjs), so the payload
    // reports their totals here instead of losing them.
    documentation: {
      docs: graph.citations.docs,
      edges: graph.citations.edges,
      unresolved: graph.citations.unresolved,
      ambiguous: graph.citations.ambiguous,
    },
  };

  const data = {
    ok: true,
    root,
    isRepo: git.repo,
    gitStatusError: git.errorCode || null,
    nodes,
    edges: graph.edges,
    deleted,
    analysis: analysisData,
    externalImports: graph.external,
    unresolvedImports:graph.unresolved, unsupportedLanguages:graph.unsupportedLanguages, unreadableFiles:graph.unreadable, truncatedFiles:graph.truncatedFiles, analysisMode:graph.analysisMode,
    citations: graph.citations,
    truncated: graph.truncated,
    partial: graph.partial,
    partialReasons: graph.partialReasons,
    // What the walk refused to enter, by name: an expected exclusion is not
    // evidence loss, but it must not be invisible either.
    exclusions: graph.exclusions,
    scanDiagnostics: graph.scanDiagnostics,
    stats: {
      files: nodes.length,
      edges: graph.edges.length,
      changed: changed.length,
      groups: new Set(nodes.map((node) => node.group)).size,
      communities: analysisData.communities.count,
      cycles: analysisData.cycles.count,
      docs: graph.citations.docs,
    },
    scannedAt: now,
  };
  // Two overlapping scans can finish out of order: the graph is built before this
  // line but the git read is awaited after it, so an older, slower scan reaches
  // here last. Writing its entry would serve stale data for `CACHE_MS`, so the
  // newer entry — one whose scan started at or after this one, for this root —
  // stays.
  if (cache.root !== root || now >= cache.at) cache = { root, at: now, data };
  return data;
}

/* ---------------------------------------------------------------- symbols */

let symbolCache = { root: null, at: 0, data: null };
const MAX_SYMBOL_FILES = 400;
const MAX_SYMBOL_BYTES = 64 * 1024;

/**
 * `snapshotId` — a stable identity for the inputs the symbol graph was built from.
 *
 * Hashing the sources themselves meant up to 400 × 64 KiB per call, on the panel's
 * path, for a string nobody reads byte by byte. Per-file digests plus the edge
 * list answer the same question — same inputs, same id; any content or edge change,
 * a new id — at a fraction of the cost.
 */
function snapshotIdOf(entries, edges) {
  const digest = crypto.createHash("sha256");
  for (const entry of entries || []) {
    digest.update(`${entry.id}\u0000${entry.ext}\u0000`);
    digest.update(crypto.createHash("sha256").update(String(entry.source ?? ""), "utf8").digest("hex"));
    digest.update("\u0000");
  }
  digest.update("\u0001");
  for (const edge of edges || []) digest.update(`${edge.from}\u0000${edge.to}\u0000${edge.kind}\n`);
  return digest.digest("hex");
}

/**
 * The symbol graph, built on demand.
 *
 * Kept out of `graphData` deliberately: the panel polls the file graph every few
 * seconds, and re-parsing every file for symbols on that path would tax the UI
 * for an answer it only sometimes needs. Same 4 s window, separate cache entry.
 */
async function symbolData(payload) {
  const root = await resolveRoot(payload?.root);
  if (!root) return { ok: false, error: "No verified workspace is open." };
  const now = Date.now();
  if (payload?.force !== true && symbolCache.data && symbolCache.root === root && now - symbolCache.at < CACHE_MS) {
    return symbolCache.data;
  }
  try {
    if (!fs.statSync(root).isDirectory()) return { ok: false, error: "Not a folder." };
  } catch { return { ok: false, error: "Project folder not found." }; }
  // Both layers consume the exact same bounded source reads, not matching mtimes.
  const graph = await buildGraphAsync(root, { captureSymbols: true });
  const entries = graph.symbolSources;
  const snapshotId = snapshotIdOf(entries, graph.edges);
  const built = symbols.buildSymbolGraph(entries, graph.edges, {
    maxFiles: MAX_SYMBOL_FILES,
    maxSymbols: 4000,
  });
  const data = {
    ok: true,
    root,
    partial: symbols.isPartial(entries.partial, built),
    snapshotId,
    ...built,
    scannedAt: now,
  };
  symbolCache = { root, at: now, data };
  return data;
}

/* ------------------------------------------------------------- context pack */

const CONTEXT_DEFAULT_BUDGET = 12_000;
const CONTEXT_MAX_BUDGET = 40_000;
const CONTEXT_MAX_PATHS = 128;
const CONTEXT_MAX_INPUT_BYTES = 8 * 1024 * 1024;
const CONTEXT_MAX_CANDIDATES = 4000;
const CONTEXT_MAX_MS = 5000;
let activeContextPacks = 0;
async function readContextFile(file) {
  // `O_NOFOLLOW` is the same guard `scanReader` uses: after the caller's
  // `realpath` + containment check, a symlink swapped in at that canonical path
  // would otherwise be followed. Windows defines no `O_NOFOLLOW`, hence `|| 0`.
  const fd = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.size > MAX_READ_BYTES) throw new Error("Not a bounded regular file");
    const buffer = Buffer.alloc(MAX_READ_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await fd.read(buffer, size, buffer.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > MAX_READ_BYTES) throw new Error("File grew beyond limit");
    const bytes = buffer.subarray(0, size);
    const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (source.includes("\0")) throw new Error("Binary input");
    return { source, bytes: size, sourceHash: crypto.createHash("sha256").update(bytes).digest("hex") };
  } finally { await fd.close(); }
}

/**
 * `context_pack` — the consumer of `shared/chunk.cjs`.
 *
 * The scan already knows every file; until now an agent could only get whole
 * files back and truncate them itself, which loses provenance. This tool hands
 * back the *relevant* chunks of the files it is asked about, each with the byte
 * and line span it came from, assembled into one text the caller can cite.
 *
 * It reads, it never writes, and it only reads inside the open workspace: a
 * path that resolves outside the root is refused by name rather than quietly
 * dropped, because a caller that gets chunks back assumes it asked for those
 * files.
 */

/** A workspace-relative path resolved inside `root`, or null when it escapes. */
function insideWorkspace(root, requested) {
  const absolute = path.resolve(root, requested);
  const relative = path.relative(root, absolute);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  return absolute;
}

/** How many of the query's tokens this chunk mentions (heading included). */
function chunkScore(chunk, tokens) {
  if (tokens.length === 0) return 0;
  const haystack = foldText(`${chunk.heading || ""}\n${chunk.text}`);
  let score = 0;
  for (const token of tokens) if (haystack.includes(token)) score += 1;
  return score;
}

/** `--- <path> [bytes a-b] <heading>` — the line that makes a span citable. */
function chunkHeader(entry) {
  const span = `[bytes ${entry.chunk.startByte}-${entry.chunk.endByte}]`;
  return entry.chunk.heading ? `--- ${entry.path} ${span} ${entry.chunk.heading}` : `--- ${entry.path} ${span}`;
}

/** A body line that would read as a chunk header, i.e. `--- path [bytes a-b]`. */
const CHUNK_HEADER_LIKE = /^--- \S+ \[bytes \d+-\d+\]/;

/**
 * Escape body lines that look like a chunk header.
 *
 * Every included chunk is prefixed with `--- <path> [bytes a-b]`. A document that
 * happens to contain such a line made the pack ambiguous: a reader (or a regex)
 * could not tell the header the tool wrote from text the document contained. One
 * leading backslash removes the ambiguity, and the count reports it.
 */
function defuseBodyLines(text) {
  let escaped = 0;
  const lines = String(text).split("\n").map((line) => {
    if (!CHUNK_HEADER_LIKE.test(line)) return line;
    escaped += 1;
    return `\\${line}`;
  });
  return { text: lines.join("\n"), escaped };
}

async function contextPack(args, context = {}) {
  if (context?.signal?.aborted) return { ok: false, error: "Context pack cancelled." };
  if (activeContextPacks >= 2) return { ok: false, error: "Context pack concurrency limit reached; retry later." };
  activeContextPacks += 1;
  try { return await contextPackOnce(args, context); }
  finally { activeContextPacks -= 1; }
}

async function contextPackOnce(args, context) {
  const started = performance.now();
  const expired = () => performance.now() - started > CONTEXT_MAX_MS;
  const cancelled = () => context?.signal?.aborted === true;
  const payload = args && typeof args === "object" ? args : {};
  // Workspace-relative input resolved against the same root the panel uses.
  const root = await resolveRoot();
  if (!root) return { ok: false, error: "No verified workspace is open." };
  let realRoot;
  try {
    realRoot = await fs.promises.realpath(root);
  } catch {
    return { ok: false, error: "No verified workspace is open." };
  }

  if (Array.isArray(payload.paths) && payload.paths.length > CONTEXT_MAX_PATHS) {
    return { ok: false, error: "Context pack path limit exceeded (" + CONTEXT_MAX_PATHS + ")." };
  }
  const requested = (Array.isArray(payload.paths) ? payload.paths : [])
    .filter((entry) => typeof entry === "string" && entry.trim());
  if (requested.length === 0) {
    // Two different mistakes, two different answers: an array with no usable
    // strings was given (the entries were wrong), while an empty or absent one
    // was not given at all.
    const given = Array.isArray(payload.paths) && payload.paths.length > 0;
    return {
      ok: false,
      error: given
        ? "paths entries must be non-empty workspace-relative path strings."
        : "paths must be a non-empty array of workspace-relative file paths.",
    };
  }

  // A caller asking for a smaller pack than 1 character gets a refusal, not a
  // silent 12000-character default it did not ask for.
  const budgetValue = typeof payload.budgetChars === "string" ? payload.budgetChars.trim() : payload.budgetChars;
  const rawBudget = budgetValue === undefined || budgetValue === null || budgetValue === "" ? NaN : Number(budgetValue);
  if (Number.isFinite(rawBudget) && rawBudget < 1) {
    return { ok: false, error: "budgetChars must be at least 1." };
  }
  const budgetChars = Number.isFinite(rawBudget)
    ? Math.min(CONTEXT_MAX_BUDGET, Math.floor(rawBudget))
    : CONTEXT_DEFAULT_BUDGET;
  const query = typeof payload.query === "string" ? payload.query.trim().slice(0, 4096) : "";
  // Same tokeniser as graph recall: a second spelling of "token" is one too many.
  const tokens = graphRecall.tokensOf(query);

  const files = [];
  const entries = [];
  const seen = new Set();
  const skipped = [];
  let inputBytes = 0;
  let scanTruncated = false;
  const skip = (path, reason) => skipped.push({ path, reason, status: "skipped" });
  for (const requestedPath of requested) {
    if (cancelled()) return { ok: false, error: "Context pack cancelled." };
    if (expired()) { skip(requestedPath, "processing deadline"); continue; }
    if (requestedPath.length > 4096) return { ok: false, error: "Path must be at most 4096 characters." };
    const absolute = insideWorkspace(root, requestedPath);
    if (!absolute) {
      // A path that resolves to the root itself names a directory, not a file:
      // it is refused for that reason, not accused of escaping the workspace.
      return path.resolve(root, requestedPath) === root
        ? { ok: false, error: `Path must name a file inside the workspace root, not the root itself: ${requestedPath}` }
        : { ok: false, error: `Path is outside the workspace root: ${requestedPath}` };
    }
    if (path.isAbsolute(requestedPath)) return { ok: false, error: "Path must be workspace-relative." };
    if (sensitiveContextPath(path.relative(root, absolute))) {
      skip(requestedPath, "sensitive path");
      continue;
    }
    // The same path twice is the same file; the second copy must not spend budget.
    if (seen.has(absolute)) continue;
    seen.add(absolute);
    let realFile;
    let stat;
    try {
      realFile = await fs.promises.realpath(absolute);
      if (!insideWorkspace(realRoot, realFile)) {
        return { ok: false, error: `Path is outside the workspace root: ${requestedPath}` };
      }
      if (sensitiveContextPath(path.relative(realRoot, realFile))) {
        skip(requestedPath, "sensitive canonical path");
        continue;
      }
      stat = await fs.promises.stat(realFile);
    } catch {
      skip(requestedPath, "not found or unreadable");
      continue;
    }
    if (!stat.isFile()) {
      skip(requestedPath, "not a file");
      continue;
    }
    if (stat.size > MAX_READ_BYTES) {
      skip(requestedPath, "per-file read limit");
      continue;
    }
    let read;
    try {
      // Read the verified canonical target, not the original symlink or junction.
      if (inputBytes + stat.size > CONTEXT_MAX_INPUT_BYTES) {
        skip(requestedPath, "aggregate input byte limit");
        continue;
      }
      read = await readContextFile(realFile);
      if (inputBytes + read.bytes > CONTEXT_MAX_INPUT_BYTES) {
        skip(requestedPath, "aggregate input byte limit");
        continue;
      }
      inputBytes += read.bytes;
      if (hasStrongSecret(read.source)) { skip(requestedPath, "credential-shaped content"); continue; }
    } catch {
      skip(requestedPath, "unreadable or invalid UTF-8");
      continue;
    }
    const filePath = path.relative(root, absolute).split(path.sep).join("/");
    if (entries.length >= CONTEXT_MAX_CANDIDATES || expired()) { skip(filePath, "candidate or processing limit"); continue; }
    if (cancelled()) return { ok: false, error: "Context pack cancelled." };
    // The path rides in the chunk id: two byte-identical files must not return the
    // same provenance id for different spans of the project.
    const { chunks, stats } = chunker.chunkText(read.source, { path: filePath, maxChunks: Math.min(400, CONTEXT_MAX_CANDIDATES - entries.length) });
    if (stats.truncated) scanTruncated = true;
    if (!chunks.length) { skip(filePath, "no text chunks"); continue; }
    files.push({ path: filePath, sourceHash: read.sourceHash, bytes: read.bytes, candidates: chunks.length, chunkerTruncated: stats.truncated });
    for (const chunk of chunks) entries.push({ path: filePath, chunk, score: chunkScore(chunk, tokens) });
    await new Promise(resolve => setImmediate(resolve));
  }
  if (files.length === 0) {
    return { ok: false, skippedFiles: skipped, error: "No requested file could be read: " + skipped.map(entry => entry.path + " (" + entry.reason + ")").join("; ") + "." };
  }
  if (cancelled()) return { ok: false, error: "Context pack cancelled." };
  if (entries.length === 0) return { ok: false, error: "The requested files produced no chunks." };

  // Rank: query hits first. With no query every score is 0 and a stable sort
  // leaves document order exactly as the caller asked for the files.
  const ranked = tokens.length > 0 ? entries.slice().sort((a, b) => b.score - a.score) : entries;

  const blocks = [];
  const kept = [];
  let usedChars = 0;
  let omitted = 0;
  let smallest = Infinity;
  let escapedBodyLines = 0;
  for (const entry of ranked) {
    // A body line that reads like `--- path [bytes a-b]` would be indistinguishable
    // from a real chunk header, so it is escaped before it lands in the pack; the
    // count says how often the ambiguity had to be broken.
    const body = defuseBodyLines(entry.chunk.text);
    const block = `${chunkHeader(entry)}\n${body.text}`;
    const cost = usedChars > 0 ? block.length + 1 : block.length;
    if (cost < smallest) smallest = cost;
    if (usedChars + cost > budgetChars) {
      // Omitted, not silently shortened: a chunk with its tail cut off is a span
      // that lies about what it contains.
      omitted += 1;
      continue;
    }
    blocks.push(block);
    kept.push(entry);
    usedChars += cost;
    escapedBodyLines += body.escaped;
  }
  if (kept.length === 0) {
    return {
      ok: false,
      error: `Budget of ${budgetChars} characters cannot fit even the smallest chunk (${smallest} characters including its header). Raise budgetChars.`,
    };
  }

  const text = blocks.join("\n");
  if (!text) return { ok: false, error: "The budget produced an empty pack; raise budgetChars." };

  const byPath = new Map(files.map((file) => [file.path, []]));
  for (const entry of kept) {
    byPath.get(entry.path).push({
      id: entry.chunk.id,
      index: entry.chunk.index,
      startByte: entry.chunk.startByte,
      endByte: entry.chunk.endByte,
      startLine: entry.chunk.startLine,
      endLine: entry.chunk.endLine,
      heading: entry.chunk.heading,
      chars: entry.chunk.text.length,
    });
  }

  return {
    ok: true,
    root,
    query,
    budgetChars,
    usedChars,
    included: kept.length,
    omitted,
    escapedBodyLines,
    // Honest about both kinds of loss: chunks this budget dropped, and files the
    // chunker itself capped.
    truncated: omitted > 0 || scanTruncated || skipped.length > 0,
    partial: omitted > 0 || scanTruncated || skipped.length > 0,
    skippedFiles: skipped,
    inputBytes,
    fileResults: [...files.map(file => {
      const included = byPath.get(file.path).length;
      return { ...file, included, omitted: file.candidates - included, status: included === file.candidates && !file.chunkerTruncated ? "complete" : included ? "partial" : "omitted" };
    }), ...skipped],
    files: [...byPath.entries()]
      .filter(([, chunks]) => chunks.length > 0)
      .map(([filePath, chunks]) => ({ path: filePath, chunks })),
    text,
  };
}

const CONTEXT_TOOL = {
  name: "context_pack",
  description:
    "The relevant chunks of workspace files, with byte and line spans, packed into one text. Reads only files under the open workspace root and returns their text to the agent; never writes. Each chunk is prefixed with `--- <path> [bytes a-b] <heading>` so a claim can cite the span instead of paraphrasing a whole file. Paths must be workspace-relative; anything outside the root is refused by name. With a query, chunks that mention its words come first; without one, chunks arrive in document order. Chunks that do not fit `budgetChars` are omitted and counted, never truncated mid-chunk.",
  risk: "medium",
  schema: {
    type: "object",
    properties: {
      paths: {
        type: "array",
        maxItems: CONTEXT_MAX_PATHS,
        items: { type: "string" },
        description: "Workspace-relative file paths (for example `src/app.ts`). A path outside the open workspace is rejected by name.",
      },
      query: {
        type: "string",
        description: "Optional text to rank chunks by; lexical token hits only, no model call. Omit for document order.",
      },
      budgetChars: {
        type: "integer",
        description: "Characters of chunk text plus header lines to return. Default 12000, capped at 40000.",
      },
    },
    required: ["paths"],
  },
};

let contextToolRegistered = false;

/** Register the tool with whichever host is present; failure is not fatal. */
async function registerContextTool(host) {
  const api = host || hostPi();
  if (!api || !api.agent || typeof api.agent.registerTool !== "function") return false;
  try {
    await api.agent.registerTool({ ...CONTEXT_TOOL, execute: (args, context) => contextPack(args, context) });
    contextToolRegistered = true;
    return true;
  } catch {
    // The panel still works without the tool; say so through the return value.
    return false;
  }
}

/* ------------------------------------------------------------------ lifecycle */

async function onLoad(ctx) {
  const api = hostPi() || (ctx && ctx.commands ? ctx : null);
  if (api && api.commands && typeof api.commands.register === "function") {
    try {
      await api.commands.register({
        id: "graphdock.open",
        title: "Graph Dock: Show project graph",
        keywords: ["graph", "dependencies", "imports", "changes"],
        category: "Graph",
        run: async () => {
          if (api.ui && typeof api.ui.revealView === "function") {
            await api.ui.revealView({ viewId: "dock" });
          }
        },
      });
    } catch {
      /* the view is still reachable from the work panel */
    }
  }
  // The tool surface is registered from the same load path: without the tool the
  // panel still works, so a refusal here is not an activation failure.
  await registerContextTool(hostPi() || (ctx && ctx.agent ? ctx : null));
  return { ok: true };
}

async function onUnload() {
  cache = { root: null, at: 0, data: null };
  symbolCache = { root: null, at: 0, data: null };
  gitCache = new Map();
  const api = hostPi();
  if (api && api.commands && typeof api.commands.unregister === "function") {
    try {
      await api.commands.unregister("graphdock.open");
    } catch {
      /* unloading anyway */
    }
  }
  if (contextToolRegistered && api && api.agent && typeof api.agent.unregisterTool === "function") {
    try {
      await api.agent.unregisterTool(CONTEXT_TOOL.name);
    } catch {
      /* unloading anyway */
    }
    contextToolRegistered = false;
  }
}

async function onPanelInvoke(channel, payload = {}) {
  try {
    switch (channel) {
      case "graph.data": {
        const root = await resolveRoot();
        // One state, one message: no workspace at all is not the same thing as a
        // workspace that changed under a stale request, and `context_pack` already
        // words the first case. The panel gets the same words as the tool.
        if (!root) return { ok: false, error: "No verified workspace is open." };
        if (payload.root && path.resolve(payload.root) !== path.resolve(root)) {
          return { ok: false, error: "Workspace changed or closed; refresh the graph." };
        }
        const data = await graphData({ root });
        return data.ok ? { ok: true, data } : data;
      }
      case "graph.impact": {
        const graph=await graphData({});if(!graph.ok)return graph;
        if(payload.root&&graph.root!==payload.root)return {ok:false,error:"Workspace changed; refresh the graph."};
        // The caller's own caps, forwarded so a bounded walk is reachable from the
        // panel. A `filter` cannot cross the bridge, so only numbers are passed.
        const caps={maxDepth:payload.maxDepth,maxNodes:payload.maxNodes};
        return {ok:true,data:require("./shared/impact.cjs").impactOf(graph,payload.id,caps)};
      }
      case "graph.reveal": {
        const target = typeof payload.path === "string" ? payload.path : "";
        if (!target) return { ok: false, error: "A path is required." };
        const api = hostPi();
        if (!api || !api.fs || typeof api.fs.reveal !== "function") {
          return { ok: false, error: "This build cannot reveal files." };
        }
        const root=await resolveRoot();
        // Same two states, same two messages as `graph.data`: a closed workspace
        // and a stale request are not the same mistake.
        if(!root)return {ok:false,error:"No verified workspace is open."};
        if(payload.root&&payload.root!==root)return {ok:false,error:"Workspace changed or closed; refresh the graph."};
        const absolute=path.resolve(root,target),relative=path.relative(root,absolute);
        if(!relative||relative===".."||relative.startsWith(".."+path.sep)||path.isAbsolute(relative))return {ok:false,error:"File is outside the current workspace."};
        const realRoot = fs.realpathSync(root);
        const realFile = fs.realpathSync(absolute);
        if (!insideWorkspace(realRoot, realFile) || sensitiveContextPath(relative) || sensitiveContextPath(path.relative(realRoot, realFile))) return { ok: false, error: "File is outside the current workspace or protected." };
        await api.fs.reveal(realFile);
        return { ok: true };
      }
      case "graph.analysis": {
        const graph = await graphData({});
        if (!graph.ok) return graph;
        if (payload.root && graph.root !== payload.root) {
          return { ok: false, error: "Workspace changed; refresh the graph." };
        }
        return {
          ok: true,
          data: {
            analysisMode: graph.analysisMode,
            truncated: graph.truncated,
            partial: graph.partial,
            scanDiagnostics: graph.scanDiagnostics,
            godNodes: graph.analysis.godNodes,
            communities: graph.analysis.communities,
            cycles: graph.analysis.cycles,
            levels: graph.analysis.levels,
            edgeConfidence: graph.analysis.edgeConfidence,
          },
        };
      }
      case "graph.recall": {
        const graph = await graphData({});
        if (!graph.ok) return graph;
        if (payload.root && graph.root !== payload.root) {
          return { ok: false, error: "Workspace changed; refresh the graph." };
        }
        const query = typeof payload.query === "string" ? payload.query : "";
        if (!query.trim()) return { ok: false, error: "A query is required." };
        return { ok: true, data: graphRecall.recall(graph, query, { limit: 10 }) };
      }
      case "graph.symbols": {
        const built = await symbolData({});
        if (!built.ok) return built;
        if (payload.root && built.root !== payload.root) {
          return { ok: false, error: "Workspace changed; refresh the graph." };
        }
        return {
          ok: true,
          data: {
            root: built.root,
            stats: built.stats,
            partial: built.partial === true,
            symbols: built.symbols,
            calls: built.calls.length,
            note: "Symbols and call edges are heuristic (INFERRED/AMBIGUOUS), not parser-exact.",
          },
        };
      }
      case "graph.callers": {
        // Build from the active workspace, then reject a stale requested root: passing
        // payload through would silently scan the previous project.
        const built = await symbolData({});
        if (!built.ok) return built;
        if (payload.root && built.root !== payload.root) {
          return { ok: false, error: "Workspace changed; refresh the graph." };
        }
        const found = symbols.callersOf(built, payload.symbol);
        if (!found) return { ok: false, error: `unknown symbol: ${payload.symbol}` };
        return { ok: true, data: { root: built.root, ...found } };
      }
      default:
        return { ok: false, error: `unknown channel ${channel}` };
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

module.exports = {
  onLoad,
  onUnload,
  onPanelInvoke,
  activate: onLoad,
  deactivate: onUnload,
  __internals: {
    buildGraph,
    buildGraphAsync,
    snapshotIdOf,
    specifiersOf,
    changeState,
    readGitChanges,
    graphData,
    symbolData,
    analysis,
    symbols,
    chunker,
    pathcite,
    contextPack,
    readContextFile,
    registerContextTool,
    CONTEXT_TOOL,
  },
};
