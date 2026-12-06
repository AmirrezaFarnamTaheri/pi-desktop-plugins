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
const fs = require("node:fs");
const path = require("node:path");
const { workspaceChanges, changeState } = require("./shared/git.cjs");

const CODE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".go", ".rs", ".java", ".kt", ".cs", ".rb", ".php",
  ".c", ".h", ".cc", ".cpp", ".hpp", ".vue", ".svelte",
]);
const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "out", "target", ".next", ".nuxt",
  "coverage", ".venv", "venv", "__pycache__", ".idea", ".vscode", ".cache",
  "vendor", "Pods", ".turbo", ".parcel-cache",
]);
const MAX_FILES = 1500;
const MAX_DEPTH = 8;
const MAX_READ_BYTES = 256 * 1024;
const GIT_TIMEOUT_MS = 5_000;

/* ------------------------------------------------------------------ scanning */

function walk(root, limit) {
  const files = [];
  const stack = [{ dir: root, depth: 0 }];
  while (stack.length > 0 && files.length < limit) {
    const { dir, depth } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (files.length >= limit) break;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
        if (depth >= MAX_DEPTH) continue;
        stack.push({ dir: full, depth: depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;
      if (!CODE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
      files.push(full);
    }
  }
  return files;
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

function resolveSpecifier(fromFile, spec, index) {
  const base = spec.startsWith("@/") || spec.startsWith("~/") ? spec.slice(2) : spec;
  const target = spec.startsWith("@/") || spec.startsWith("~/")
    ? path.join(index.root, base)
    : path.resolve(path.dirname(fromFile), base);

  const candidates = [target];
  if (!path.extname(target)) {
    for (const ext of CODE_EXTENSIONS) candidates.push(`${target}${ext}`);
    for (const ext of CODE_EXTENSIONS) candidates.push(path.join(target, `index${ext}`));
  } else if ([".js", ".mjs", ".cjs"].includes(path.extname(target))) {
    // TypeScript sources are commonly imported with a .js specifier.
    const stem = target.slice(0, -path.extname(target).length);
    candidates.push(`${stem}.ts`, `${stem}.tsx`);
  }
  for (const candidate of candidates) {
    if (index.byPath.has(candidate)) return index.byPath.get(candidate);
  }
  return null;
}

/**
 * Build the graph for a project root.
 * Returns `{ nodes, edges, external, truncated }` where `nodes` carry the
 * project-relative id so the view never sees an absolute path.
 */
function buildGraph(root, options) {
  const limit = (options && options.maxFiles) || MAX_FILES;
  root=path.resolve(root);
  const absolute = walk(root, limit);
  const nodes = [];
  const byPath = new Map();
  for (const file of absolute) {
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      continue;
    }
    const id = path.relative(root, file).split(path.sep).join("/");
    const node = {
      id,
      name: path.basename(file),
      dir: id.includes("/") ? id.slice(0, id.lastIndexOf("/")) : ".",
      group: id.includes("/") ? id.split("/")[0] : ".",
      ext: path.extname(file).toLowerCase().slice(1),
      mtime: Math.round(stat.mtimeMs),
      size: stat.size,
      loc: 0,
      imports: 0,
    };
    nodes.push(node);
    byPath.set(file, node);
  }

  const index = languages.context(root,byPath);
  const edges = [];
  let external = 0, unresolved = 0, unreadable = 0, truncatedFiles=0;
  const unsupportedLanguages=new Set();
  for (const node of nodes) {
    const file = path.join(root, node.id);
    if (!languages.supported.has(node.ext)) {unsupportedLanguages.add(node.ext);continue;}
    if(node.size>MAX_READ_BYTES)truncatedFiles++;
    let source;
    try {
      const handle = fs.openSync(file, "r");
      try {
        const buffer = Buffer.alloc(MAX_READ_BYTES);
        const read = fs.readSync(handle, buffer, 0, MAX_READ_BYTES, 0);
        source = buffer.subarray(0, read).toString("utf8");
      } finally {
        fs.closeSync(handle);
      }
    } catch {
      unreadable++;continue;
    }
    if (node.size > 0) node.loc = source.split("\n").length;

    const seen = new Set();
    const add=target=>{if(!target||target.id===node.id||seen.has(target.id))return;seen.add(target.id);edges.push({from:node.id,to:target.id});node.imports++;};
    const extracted=languages.dependencies(source,file,index);
    if(extracted!==null){for(const dep of extracted){if(dep.kind==='external')external++;else if(dep.kind==='unresolved')unresolved++;else for(const target of dep.files)add(index.byPath.get(target));}continue;}
    for (const spec of specifiersOf(source, `.${node.ext}`)) {
      if (!isLocalSpecifier(spec)) {external++;continue;}
      const target = resolveSpecifier(file, spec, index);
      if(!target){unresolved++;continue;}add(target);
    }
  }

  return { root, nodes, edges, external, unresolved, unreadable, truncatedFiles, unsupportedLanguages:[...unsupportedLanguages].sort(), analysisMode:"bounded-static-heuristic", truncated: absolute.length >= limit };
}

/* -------------------------------------------------------------------- changes */

function readGitChanges(root) {
  return workspaceChanges(root, { timeoutMs: GIT_TIMEOUT_MS });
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

  const graph = buildGraph(root);
  const git = readGitChanges(root);

  const nodes = graph.nodes.map((node) => ({ ...node, change: git.changes[node.id] || null }));
  const changed = nodes.filter((node) => node.change);
  const deleted = Object.keys(git.changes)
    .filter((file) => git.changes[file] === "deleted" && !graph.nodes.some((node) => node.id === file))
    .map((file) => ({ id: file, change: "deleted" }));

  const data = {
    ok: true,
    root,
    isRepo: git.repo,
    gitStatusError: git.errorCode || null,
    nodes,
    edges: graph.edges,
    deleted,
    externalImports: graph.external,
    unresolvedImports:graph.unresolved, unsupportedLanguages:graph.unsupportedLanguages, unreadableFiles:graph.unreadable, truncatedFiles:graph.truncatedFiles, analysisMode:graph.analysisMode,
    truncated: graph.truncated,
    stats: {
      files: nodes.length,
      edges: graph.edges.length,
      changed: changed.length,
      groups: new Set(nodes.map((node) => node.group)).size,
    },
    scannedAt: now,
  };
  cache = { root, at: now, data };
  return data;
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
  return { ok: true };
}

async function onUnload() {
  cache = { root: null, at: 0, data: null };
  const api = hostPi();
  if (api && api.commands && typeof api.commands.unregister === "function") {
    try {
      await api.commands.unregister("graphdock.open");
    } catch {
      /* unloading anyway */
    }
  }
}

async function onPanelInvoke(channel, payload = {}) {
  try {
    switch (channel) {
      case "graph.data":
        return { ok: true, data: await graphData(payload) };
      case "graph.impact": {
        const graph=await graphData({});if(!graph.ok)return graph;
        if(payload.root&&graph.root!==payload.root)return {ok:false,error:"Workspace changed; refresh the graph."};
        return {ok:true,data:require("./shared/impact.cjs").impactOf(graph,payload.id)};
      }
      case "graph.reveal": {
        const target = typeof payload.path === "string" ? payload.path : "";
        if (!target) return { ok: false, error: "A path is required." };
        const api = hostPi();
        if (!api || !api.fs || typeof api.fs.reveal !== "function") {
          return { ok: false, error: "This build cannot reveal files." };
        }
        const root=await resolveRoot();
        if(!root||payload.root&&payload.root!==root)return {ok:false,error:"Workspace changed or closed; refresh the graph."};
        const absolute=path.resolve(root,target),relative=path.relative(root,absolute);
        if(!relative||relative===".."||relative.startsWith(".."+path.sep)||path.isAbsolute(relative))return {ok:false,error:"File is outside the current workspace."};
        await api.fs.reveal(absolute);
        return { ok: true };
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
  __internals: { buildGraph, specifiersOf, changeState, readGitChanges, graphData },
};
