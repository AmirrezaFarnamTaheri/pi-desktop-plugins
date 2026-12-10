"use strict";

/**
 * Symbol layer for Graph Dock.
 *
 * File→file imports answer "what depends on what". They cannot answer "who calls
 * this function", which is the question a reviewer asks before changing a
 * signature. Proper symbol extraction needs a real parser (tree-sitter and its
 * grammars, native or WASM); that is a dependency this plugin does not take.
 *
 * So this module is explicitly heuristic: declaration patterns for the languages
 * the dock already scans, brace/indentation matching for the body, and word
 * matching for calls. Everything it produces is therefore tagged INFERRED or
 * AMBIGUOUS, never EXTRACTED — a wrong "who calls this" is worse than no answer,
 * so the confidence tag carries the warning.
 */

const supported = new Set(["js", "jsx", "ts", "tsx", "mjs", "cjs", "py", "go", "rs"]);

/** Beyond this the file is a generated bundle, not something to symbol-scan. */
const MAX_SOURCE_LINES = 20000;
/** A symbol body longer than this is scanned for calls only up to the cut. */
const MAX_BODY_LINES = 400;
/** Imported names considered per symbol; keeps the matching quadratic-bounded. */
const MAX_CANDIDATES = 400;

const JS_KEYWORDS = new Set([
  "if", "for", "while", "switch", "catch", "function", "return", "do", "else",
  "new", "typeof", "delete", "void", "await", "yield", "constructor",
]);

function normalizeExt(ext) {
  return String(ext || "").replace(/^\./, "").toLowerCase();
}

/**
 * The interior of comments, strings, template literals and regex literals
 * replaced by spaces — newlines and offsets kept exactly.
 *
 * Brace counting must not see the `}` inside `/[}]/` or the `{` inside a
 * template, and a line-local strip cannot know that a template or a block
 * comment spans lines. Masking the whole source once keeps every offset, and so
 * every line index, where it was; a body is then measured against code only.
 */
const REGEX_PRECEDERS = new Set([..."(,=:[!&|?{};+-*/%<>~^"]);
const REGEX_KEYWORDS = new Set([
  "return", "typeof", "case", "in", "of", "do", "else", "yield", "await",
  "void", "delete", "instanceof", "new", "throw",
]);
/** Index just past the closing quote, or the end of an unterminated literal. */
function quoteEnd(text, start, quote) {
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") { i += 2; continue; }
    if (ch === quote) return i + 1;
    // A quoted string cannot span lines; a template can.
    if (quote !== "`" && (ch === "\n" || ch === "\r")) return i;
    i += 1;
  }
  return text.length;
}

/**
 * Index just past the closing slash of a regex literal, or 0 when this `\/` is
 * division. A regex cannot span a line, and a `;` or `,` outside a character
 * class means the `/` was an operator — the same guard a real tokenizer uses to
 * tell `a / b` from `/[}]/`.
 */
function regexEnd(text, start) {
  let inClass = false;
  for (let i = start + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\n" || ch === "\r") return 0;
    if (ch === "\\") { i += 1; continue; }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) return i + 1;
    else if (!inClass && (ch === ";" || ch === ",")) return 0;
  }
  return 0;
}

function regexCanStart(previous, lastWord) {
  if (!previous) return true;
  if (REGEX_PRECEDERS.has(previous)) return true;
  return Boolean(lastWord) && REGEX_KEYWORDS.has(lastWord);
}

function maskSource(source) {
  const text = String(source ?? "");
  const out = text.split("");
  const length = text.length;
  const blank = (from, to) => {
    for (let i = Math.max(0, from); i < Math.min(length, to); i += 1) {
      if (out[i] !== "\n" && out[i] !== "\r") out[i] = " ";
    }
  };
  let i = 0;
  let previous = "";
  let word = "";
  let lastWord = "";
  while (i < length) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === "/" && next === "/") {
      const end = text.indexOf("\n", i);
      const stop = end < 0 ? length : end;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      blank(i, end < 0 ? length : end);
      i = end < 0 ? length : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const stop = quoteEnd(text, i, ch);
      blank(i + 1, stop - 1);
      i = stop;
      previous = ch;
      word = "";
      continue;
    }
    if (ch === "/" && regexCanStart(previous, lastWord)) {
      const stop = regexEnd(text, i);
      if (stop > 0) {
        blank(i + 1, stop - 1);
        i = stop;
        previous = "/";
        word = "";
        continue;
      }
    }
    if (/[\w$]/.test(ch)) word += ch;
    else if (word) {
      lastWord = word;
      word = "";
    }
    if (!/\s/.test(ch)) previous = ch;
    i += 1;
  }
  return out.join("");
}
/** Index of the line that closes the block opened on `startLine`. */
function braceBlockEnd(masked, startLine) {
  let depth = 0;
  let opened = false;
  const first = masked[startLine] || "";
  // Begin after the declaration's own parameter list. `lastIndexOf(")")` is wrong:
  // in `function run() { initialize();` it finds the call's paren, so the scan starts
  // inside the body and misses the brace — and the body then reports no calls at all.
  const open = first.indexOf("(");
  let close = -1;
  if (open !== -1) {
    let depth = 0;
    for (let i = open; i < first.length; i += 1) {
      if (first[i] === "(") depth += 1;
      else if (first[i] === ")") {
        depth -= 1;
        if (depth === 0) { close = i; break; }
      }
    }
  }
  // An unmatched paren means a multi-line signature; scan from the start instead.
  const start = close === -1 ? 0 : close + 1;
  const tail = first.slice(start);
  // An arrow with an expression body owns only its own line.
  if (tail.includes("=>") && !tail.includes("{")) return startLine + 1;
  for (let i = startLine; i < masked.length; i += 1) {
    const text = i === startLine ? tail : masked[i];
    for (const char of text) {
      if (char === "{") {
        depth += 1;
        opened = true;
      } else if (char === "}") {
        depth -= 1;
        if (opened && depth <= 0) return i + 1;
      }
    }
    if (!opened && i > startLine + 2) return startLine + 1;
  }
  return Math.min(masked.length, startLine + 1);
}

/** Index of the last line belonging to a Python block defined at `startLine`. */
function indentationBlockEnd(lines, startLine) {
  const base = (lines[startLine].match(/^\s*/) || [""])[0].length;
  let last = startLine + 1;
  for (let i = startLine + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    const indent = (line.match(/^\s*/) || [""])[0].length;
    if (indent <= base) break;
    last = i + 1;
  }
  return last;
}

function pushSymbol(list, seen, symbol) {
  const key = `${symbol.name}:${symbol.line}:${symbol.kind}`;
  if (seen.has(key)) return;
  seen.add(key);
  list.push(symbol);
}

function scanJsLike(lines, push) {
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const classMatch = /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(line);
    if (classMatch) {
      const endLine = braceBlockEnd(lines, i);
      push({ name: classMatch[1], kind: "class", line: i + 1, endLine, exported: /^\s*export\b/.test(line) });
      for (let j = i + 1; j < endLine - 1; j += 1) {
        const method = /^\s{1,}(?:public\s+|private\s+|protected\s+|static\s+|async\s+|readonly\s+)*([A-Za-z_$][\w$]*)\s*\([^;]*\)\s*(?::\s*[^{]+)?\{/.exec(lines[j]);
        if (!method || JS_KEYWORDS.has(method[1])) continue;
        push({
          name: method[1],
          kind: "method",
          line: j + 1,
          endLine: braceBlockEnd(lines, j),
          exported: false,
        });
      }
      continue;
    }

    const fnMatch = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/.exec(line);
    if (fnMatch) {
      push({
        name: fnMatch[1],
        kind: "function",
        line: i + 1,
        endLine: braceBlockEnd(lines, i),
        exported: /^\s*export\b/.test(line),
      });
      continue;
    }

    const arrow = /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\s*\*?\s*[A-Za-z_$]*\s*\(|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/.exec(line);
    if (arrow) {
      push({
        name: arrow[1],
        kind: "arrow-fn",
        line: i + 1,
        endLine: braceBlockEnd(lines, i),
        exported: /^\s*export\b/.test(line),
      });
    }
  }
}

function scanPython(lines, push) {
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const def = /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(line);
    if (def) {
      push({
        name: def[2],
        kind: def[1] ? "method" : "function",
        line: i + 1,
        endLine: indentationBlockEnd(lines, i),
        exported: !def[2].startsWith("_"),
      });
      continue;
    }
    const cls = /^(\s*)class\s+([A-Za-z_]\w*)/.exec(line);
    if (cls) {
      push({
        name: cls[2],
        kind: "class",
        line: i + 1,
        endLine: indentationBlockEnd(lines, i),
        exported: !cls[2].startsWith("_"),
      });
    }
  }
}

function scanGo(lines, push) {
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const fn = /^func\s+(?:\(\s*\w*\s*\*?\s*[A-Za-z_]\w*\s*\)\s*)?([A-Za-z_]\w*)\s*\(/.exec(line);
    if (fn) {
      push({
        name: fn[1],
        kind: fn[1] === "main" || /^func\s*\(/.test(line) === false ? "function" : "method",
        line: i + 1,
        endLine: braceBlockEnd(lines, i),
        exported: /^[A-Z]/.test(fn[1]),
      });
      continue;
    }
    const typeDecl = /^type\s+([A-Za-z_]\w*)\s+(struct|interface)\b/.exec(line);
    if (typeDecl) {
      push({
        name: typeDecl[1],
        kind: "class",
        line: i + 1,
        endLine: braceBlockEnd(lines, i),
        exported: /^[A-Z]/.test(typeDecl[1]),
      });
    }
  }
}

function scanRust(lines, push) {
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const fn = /^\s*(pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]*"\s+)?fn\s+([A-Za-z_]\w*)/.exec(line);
    if (fn) {
      push({
        name: fn[2],
        kind: "function",
        line: i + 1,
        endLine: braceBlockEnd(lines, i),
        exported: Boolean(fn[1]),
      });
      continue;
    }
    const typeDecl = /^\s*(pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)/.exec(line);
    if (typeDecl) {
      push({
        name: typeDecl[2],
        kind: "class",
        line: i + 1,
        endLine: braceBlockEnd(lines, i),
        exported: Boolean(typeDecl[1]),
      });
    }
  }
}

/** The masked source, split into lines that line up with the raw source. */
function maskLines(source) {
  return maskSource(source).split(/\r?\n/);
}

/**
 * Names a module makes visible to another file — ESM `export { … }` lists *and*
 * CommonJS `module.exports` assignments.
 *
 * The ESM list may span lines, so it is matched across the whole source;
 * `export { helper as runHelper }` exports `helper` *and* `runHelper`, which is
 * the only name any other file can see.
 *
 * CommonJS was invisible here, which is the style most of this repository is
 * written in: `module.exports = { helper, renamed: other }` reported zero
 * exports, so no exported name could ever be a call target and `graph.callers`
 * could not answer at all. `counts` is returned rather than kept private so a
 * syntax this still misses is visible as a number instead of as silence.
 *
 * Returns the alias map (`runHelper → helper`) so a call made through the alias
 * resolves back to the declaration that holds the body.
 */
function markExports(source, symbols) {
  const text = String(source || "");
  const aliases = new Map();
  const names = new Set();
  const counts = { esm: 0, cjs: 0, marked: 0 };

  for (const match of text.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const part of match[1].split(",")) {
      const bits = part.trim().split(/\s+as\s+/);
      const name = bits[0].trim();
      if (!/^[A-Za-z_$][\w$]*$/.test(name)) continue;
      counts.esm += 1;
      names.add(name);
      const alias = bits.length === 2 ? bits[1].trim() : "";
      if (/^[A-Za-z_$][\w$]*$/.test(alias) && alias !== name) aliases.set(alias, name);
    }
  }

  // `module.exports = { … }`: one brace-matched block, entries split at depth 0.
  for (const match of text.matchAll(/module\.exports\s*=\s*\{/g)) {
    const open = match.index + match[0].length - 1;
    const close = matchBrace(text, open);
    if (close < 0) continue;
    for (const part of splitTopLevel(text.slice(open + 1, close))) {
      const entry = commonJsEntry(part);
      if (!entry) continue;
      counts.cjs += 1;
      names.add(entry.name);
      // `renamed: other` also marks the declaration that holds the body, so the
      // caller's `other()` is reachable exactly as the ESM list makes it.
      if (entry.target && entry.target !== entry.name) {
        names.add(entry.target);
        aliases.set(entry.name, entry.target);
      }
    }
  }
  // `exports.x = …` / `module.exports.x = …`: the name is the whole story.
  for (const match of text.matchAll(/(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/g)) {
    counts.cjs += 1;
    names.add(match[1]);
  }

  for (const symbol of symbols) {
    if (!names.has(symbol.name)) continue;
    symbol.exported = true;
    counts.marked += 1;
  }
  return { aliases, counts };
}

/** Index of the `}` that closes the `{` at `open`, or -1. */
function matchBrace(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === "`") { i = quoteEnd(text, i, ch) - 1; continue; }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Split an object literal's body on commas that are not nested. */
function splitTopLevel(body) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '"' || ch === "'" || ch === "`") { i = quoteEnd(body, i, ch) - 1; continue; }
    if (ch === "{" || ch === "(" || ch === "[") depth += 1;
    else if (ch === "}" || ch === ")" || ch === "]") depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts;
}

/**
 * One `module.exports` entry as `{ name, target }`, or null when it names
 * nothing this module can see (a spread, a call, an expression).
 */
function commonJsEntry(part) {
  const text = String(part || "").trim();
  if (!text || text.startsWith("...")) return null;
  const named = /^(?:["']([^"'\n]+)["']|([A-Za-z_$][\w$]*))/.exec(text);
  if (!named) return null;
  const name = named[1] || named[2];
  // `renamed: other` exports under the key and the body lives in `other`.
  const value = /^\s*:\s*([A-Za-z_$][\w$]*)\s*$/.exec(text.slice(named[0].length));
  return { name, target: value ? value[1] : name };
}

/**
 * Declarations in one file.
 * Never throws: malformed or enormous input yields fewer (or no) symbols.
 *
 * The declaration patterns run over the *masked* source, so a commented-out
 * `function` is not a declaration and a brace inside a string cannot move a
 * body; line indices are identical to the raw source.
 */
function extractSymbols(source, ext) {
  const language = normalizeExt(ext);
  const result = {
    symbols: [],
    truncated: false,
    aliases: new Map(),
    exports: { esm: 0, cjs: 0, marked: 0 },
  };
  if (!supported.has(language) || typeof source !== "string" || !source) return result;

  const lines = maskLines(source);
  if (lines.length > MAX_SOURCE_LINES) {
    lines.length = MAX_SOURCE_LINES;
    result.truncated = true;
  }

  const seen = new Set();
  const push = (symbol) => pushSymbol(result.symbols, seen, symbol);

  try {
    if (language === "py") scanPython(lines, push);
    else if (language === "go") scanGo(lines, push);
    else if (language === "rs") scanRust(lines, push);
    else scanJsLike(lines, push);
  } catch {
    // A pathological file must not fail the whole scan; keep what was found.
  }

  if (language !== "py") {
    const marked = markExports(source, result.symbols);
    result.aliases = marked.aliases;
    result.exports = marked.counts;
  }
  result.symbols.sort((a, b) => a.line - b.line || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return result;
}

function escapeForWord(name) {
  return name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Symbols plus cross-file call edges.
 *
 * `entries` is `[{ id, source, ext }]` — sources are supplied by the caller so
 * this never touches the filesystem. `edges` is the import graph, used only to
 * know which files a symbol could be calling into.
 */
/** Local import aliases: `import { helper as runHelper }` maps runHelper → helper. */
function importAliases(source) {
  const aliases = new Map();
  for (const match of String(source || "").matchAll(/import\s+(?:\w+\s*,\s*)?\{([^}]*)\}\s*from/g)) {
    for (const part of match[1].split(",")) {
      const bits = part.trim().split(/\s+as\s+/);
      if (bits.length === 2 && bits[0] && bits[1]) aliases.set(bits[1].trim(), bits[0].trim());
    }
  }
  return aliases;
}

/** Parameter names on a declaration line; they shadow an import of the same name. */
function parameterNames(line) {
  const match = /\(([^)]*)\)/.exec(String(line || ""));
  if (!match) return [];
  return match[1]
    .split(",")
    .map((part) => part.trim().split(/[:=]/)[0].trim())
    .filter((name) => /^[A-Za-z_$][\w$]*$/.test(name));
}

/**
 * Symbols plus cross-file call edges.
 *
 * `entries` is `[{ id, source, ext }]` — sources are supplied by the caller so
 * this never touches the filesystem. `edges` is the import graph, used only to
 * know which files a symbol could be calling into.
 *
 * Three rules keep the edge set honest: a name must be imported (or aliased) to
 * be a candidate, a local declaration or parameter shadows the import, and the
 * body must actually call the name — comments and strings are stripped first.
 */
function buildSymbolGraph(entries, edges, options) {
  const maxFiles = positiveInt(options && options.maxFiles, 400);
  const maxSymbols = positiveInt(options && options.maxSymbols, 4000);
  const list = Array.isArray(entries) ? entries : [];

  const imports = new Map();
  for (const edge of edges || []) {
    if (!edge || typeof edge.from !== "string" || typeof edge.to !== "string") continue;
    if (edge.from === edge.to) continue;
    if (!imports.has(edge.from)) imports.set(edge.from, new Set());
    imports.get(edge.from).add(edge.to);
  }

  const symbols = [];
  const byFile = new Map();
  const exportedNames = new Map();
  const aliasByFile = new Map();
  const linesById = new Map();
  const maskedById = new Map();
  const exportCounts = { esm: 0, cjs: 0, marked: 0 };
  let skipped = 0;
  let files = 0;

  for (const entry of list) {
    if (!entry || typeof entry.id !== "string" || typeof entry.source !== "string") {
      skipped += 1;
      continue;
    }
    if (!supported.has(normalizeExt(entry.ext))) {
      skipped += 1;
      continue;
    }
    if (files >= maxFiles || symbols.length >= maxSymbols) {
      skipped += 1;
      continue;
    }
    files += 1;
    aliasByFile.set(entry.id, importAliases(entry.source));
    linesById.set(entry.id, entry.source.split(/\r?\n/));
    maskedById.set(entry.id, maskLines(entry.source));

    const extracted = extractSymbols(entry.source, entry.ext);
    for (const key of ["esm", "cjs", "marked"]) exportCounts[key] += (extracted.exports || {})[key] || 0;
    const local = [];
    const used = new Map();
    for (const symbol of extracted.symbols) {
      if (symbols.length >= maxSymbols) break;
      // Two declarations may share a name in one file; the id must still be unique.
      const base = `${entry.id}#${symbol.name}`;
      const seen = used.get(base) || 0;
      used.set(base, seen + 1);
      const record = {
        id: seen === 0 ? base : `${base}#${seen + 1}`,
        file: entry.id,
        name: symbol.name,
        kind: symbol.kind,
        line: symbol.line,
        endLine: symbol.endLine,
        exported: symbol.exported === true,
      };
      local.push(record);
      symbols.push(record);
    }
    byFile.set(entry.id, local);

    const names = new Map();
    for (const record of local) {
      if (!record.exported) continue;
      if (!names.has(record.name)) names.set(record.name, record);
    }
    // A renamed export is reachable from other files only under its alias, so the
    // map carries both; a declaration that genuinely owns the alias name wins.
    for (const [alias, original] of extracted.aliases || []) {
      if (names.has(alias)) continue;
      const record = names.get(original);
      if (record) names.set(alias, record);
    }
    exportedNames.set(entry.id, names);
  }

  const bodyOf = (symbol, members) => {
    const lines = maskedById.get(symbol.file) || [];
    const from = Math.max(0, symbol.line - 1);
    const to = Math.min(lines.length, Math.min(symbol.endLine || symbol.line, from + MAX_BODY_LINES));
    // A class body must not inherit its members' calls, so member line ranges are
    // blanked out before matching; code outside the members stays eligible.
    const skip = new Set();
    for (const member of members || []) {
      const last = member.endLine || member.line;
      for (let line = member.line; line <= last; line += 1) skip.add(line);
    }
    // Comments and literals are stripped: a mention is not a call.
    return lines
      .slice(from, to)
      .map((line, index) => (skip.has(from + index + 1) ? "" : line))
      .join("\n");
  };

  // Declaration names per file, built once and reused by every symbol in it.
  const ownNamesCache = new Map();
  const ownNamesFor = (file) => {
    if (!ownNamesCache.has(file)) {
      ownNamesCache.set(file, (byFile.get(file) || []).map((record) => record.name));
    }
    return ownNamesCache.get(file);
  };

  const calls = [];
  const seenCall = new Set();

  for (const symbol of symbols) {
    const imported = imports.get(symbol.file);
    if (!imported || imported.size === 0) continue;

    const own = byFile.get(symbol.file) || [];
    const shadow = new Set(ownNamesFor(symbol.file));
    const declaration = (linesById.get(symbol.file) || [])[symbol.line - 1] || "";
    for (const name of parameterNames(declaration)) shadow.add(name);

    const reverseAlias = new Map();
    for (const [localName, original] of aliasByFile.get(symbol.file) || []) {
      reverseAlias.set(original, localName);
    }

    const candidates = new Map();
    let examined = 0;
    for (const targetFile of imported) {
      const names = exportedNames.get(targetFile);
      if (!names) continue;
      for (const [exported, record] of names) {
        if (examined >= MAX_CANDIDATES) break;
        examined += 1;
        // The body uses the local name; the alias decides which export that is.
        const localName = reverseAlias.get(exported) || exported;
        if (localName === symbol.name) continue;
        if (shadow.has(localName)) continue;
        if (!candidates.has(localName)) candidates.set(localName, []);
        candidates.get(localName).push(record);
      }
      if (examined >= MAX_CANDIDATES) break;
    }
    if (candidates.size === 0) continue;

    // A call inside a method belongs to the method, not also to its class.
    const members = symbol.kind === "class"
      ? own.filter((record) => record !== symbol
        && record.line > symbol.line
        && (record.endLine || record.line) <= (symbol.endLine || symbol.line))
      : [];
    const body = bodyOf(symbol, members);
    // One pass over the body for every candidate name, not one pass — and one
    // RegExp — per name: a body is the expensive thing to scan, and a symbol
    // whose import exports twenty names used to re-scan it twenty times.
    const called = new Set();
    if (candidates.size > 0) {
      const alternatives = [...candidates.keys()].map(escapeForWord).join("|");
      const pattern = new RegExp(`(?:^|[^\\w$])(${alternatives})\\s*\\(`, "g");
      let match;
      while ((match = pattern.exec(body)) !== null) {
        called.add(match[1]);
        if (match.index === pattern.lastIndex) pattern.lastIndex += 1;
      }
    }
    for (const [localName, targets] of candidates) {
      if (!called.has(localName)) continue;
      // One observed target is only unique when discovery was not truncated: if the
      // candidate scan hit its cap, a second file exporting the name was never seen.
      const confidence = targets.length === 1 && examined < MAX_CANDIDATES ? "INFERRED" : "AMBIGUOUS";
      for (const target of targets) {
        const key = `${symbol.id}->${target.id}`;
        if (seenCall.has(key)) continue;
        seenCall.add(key);
        calls.push({ from: symbol.id, to: target.id, confidence, line: symbol.line });
      }
    }
  }

  calls.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0)
    || (a.to < b.to ? -1 : a.to > b.to ? 1 : 0));

  return {
    symbols,
    calls,
    stats: {
      files,
      symbols: symbols.length,
      calls: calls.length,
      skipped,
      // How much of the export surface was understood. A file style this module
      // cannot parse shows up here as zero instead of as "no callers anywhere".
      exportsEsm: exportCounts.esm,
      exportsCommonJs: exportCounts.cjs,
      exportsMarked: exportCounts.marked,
      // The cap can cut the last file in half, so the caller must not read `skipped`
      // alone as the completeness signal.
      truncated: symbols.length >= maxSymbols,
    },
  };
}

/** Callers and callees of one symbol, from a built symbol graph. */
function callersOf(graph, symbolId) {
  const symbols = (graph && graph.symbols) || [];
  const calls = (graph && graph.calls) || [];
  const known = symbols.find((symbol) => symbol.id === symbolId);
  if (!known) return null;
  const callers = [];
  const callees = [];
  for (const call of calls) {
    if (call.to === symbolId) callers.push({ id: call.from, confidence: call.confidence, line: call.line });
    if (call.from === symbolId) callees.push({ id: call.to, confidence: call.confidence, line: call.line });
  }
  const sortById = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  callers.sort(sortById);
  callees.sort(sortById);
  return { symbol: known, callers, callees };
}

/**
 * Coverage flag for a symbol response: the collection was cut short, or the
 * builder hit its symbol cap. The builder reports the cap inside `stats`, so
 * reading a top-level `truncated` said "complete" exactly when it was not.
 */
function isPartial(collectedTruncated, built) {
  if (collectedTruncated === true) return true;
  if (!built || typeof built !== "object") return false;
  const stats = built.stats;
  if (stats && typeof stats === "object" && stats.truncated === true) return true;
  return built.truncated === true;
}

function positiveInt(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

module.exports = {
  supported,
  extractSymbols,
  buildSymbolGraph,
  callersOf,
  isPartial,
};
