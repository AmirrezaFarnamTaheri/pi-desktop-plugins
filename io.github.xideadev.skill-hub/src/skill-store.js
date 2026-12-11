"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

/**
 * Skill file management and metadata read/write module
 */

function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function atomicWrite(targetPath, content) {
  const dir = path.dirname(targetPath);
  ensureDir(dir);
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, content, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tempPath, targetPath);
}

/**
 * One definition of a legal skill id, used by save, delete and the panel's
 * config writes.
 *
 * The old validation message promised "lowercase letters, digits or hyphens"
 * while the regex accepted `A-Z`, and the renderer additionally let a dot
 * through — so the panel accepted `my.skill` and the store rejected it. A
 * leading dot is refused because the scanner skips dot-entries, which would
 * make the skill invisible to the plugin that just created it.
 */
const SKILL_ID_RE = /^[a-z0-9][a-z0-9._-]*$/;
const MAX_SKILL_ID = 64;
const SKILL_ID_MESSAGE =
  "Skill id must be lowercase letters, digits, dot, dash or underscore, must start with a letter or digit, and be at most 64 characters";

function isValidSkillId(value) {
  const id = String(value === null || value === undefined ? "" : value).trim();
  return Boolean(id) && id.length <= MAX_SKILL_ID && SKILL_ID_RE.test(id);
}

/**
 * Return every possible global skill root directory
 */
function getGlobalCandidateDirs() {
  const home = os.homedir();
  return [
    path.join(home, ".agents", "skills"),
    path.join(home, ".agent", "skills"),
    path.join(home, "agent", "skills"),
    path.join(home, "agent", "skill"),
    path.join(home, ".pi", "agent", "skills"),
  ];
}

function getPrimaryGlobalDir() {
  const candidates = getGlobalCandidateDirs();
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  return candidates[0];
}

/**
 * Return the project-scoped skill directory
 */
function getProjectSkillsDir(workspacePath) {
  if (!workspacePath) return null;
  const p1 = path.join(workspacePath, ".agents", "skills");
  if (fs.existsSync(p1)) return p1;
  const p2 = path.join(workspacePath, ".agent", "skills");
  if (fs.existsSync(p2)) return p2;
  return p1;
}

/**
 * Read `description` and `triggers` from YAML frontmatter.
 *
 * The previous version took only the remainder of the `description:` line, so a
 * skill written with a YAML block scalar — `description: >-` or `description: |`
 * — was reported with a description of ">-" or "|". Block scalars are folded the
 * way YAML folds them: `>` joins the indented lines with spaces, `|` keeps the
 * newlines.
 */
function unquoteScalar(value) {
  const trimmed = String(value || "").trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

function readFrontmatter(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return { desc: "", triggers: [] };

  const lines = match[1].split(/\r?\n/);
  const result = { desc: "", triggers: [] };

  for (let index = 0; index < lines.length; index += 1) {
    const entry = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(lines[index]);
    if (!entry) continue;
    const key = entry[1].toLowerCase();
    const rawValue = entry[2];

    if (key === "description") {
      const block = /^([>|])([+-]?)\d*$/.exec(rawValue.trim());
      if (block) {
        const collected = [];
        for (let next = index + 1; next < lines.length; next += 1) {
          const candidate = lines[next];
          if (!candidate.trim()) {
            collected.push("");
            continue;
          }
          if (!/^\s/.test(candidate)) break; // dedented: the block has ended
          collected.push(candidate.trim());
        }
        index += collected.length;
        result.desc =
          block[1] === ">"
            ? collected
                .join("\n")
                .replace(/ ?\n ?/g, " ")
                .replace(/\s{2,}/g, " ")
                .trim()
            : collected.join("\n").trim();
      } else {
        result.desc = unquoteScalar(rawValue);
      }
      continue;
    }

    if (key === "triggers") {
      const inline = /\[(.*?)\]/.exec(rawValue);
      if (inline) {
        result.triggers = inline[1]
          .split(",")
          .map((trigger) => unquoteScalar(trigger))
          .filter(Boolean);
      }
    }
  }

  return result;
}

/**
 * Parse SKILL.md or <name>.md frontmatter metadata
 */
function parseSkillFile(filePath, skillName, scope) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const content = fs.readFileSync(filePath, "utf8");
    
    const { desc: frontmatterDesc, triggers } = readFrontmatter(content);
    let desc = frontmatterDesc;

    if (!desc) {
      // Fall back to the first sentence of the body
      const lines = content.split("\n").filter(l => l.trim() && !l.startsWith("#"));
      desc = lines.length ? lines[0].slice(0, 120).trim() : "No description";
    }

    return {
      id: skillName,
      name: skillName,
      scope,
      path: filePath,
      dir: path.dirname(filePath),
      desc,
      triggers,
      content,
      updatedAt: fs.statSync(filePath).mtimeMs
    };
  } catch (err) {
    return null;
  }
}

/**
 * What an entry really is, following links.
 *
 * `entry.isDirectory()` / `entry.isFile()` are both false for symlinks and NTFS
 * junctions, so a dotfile-managed skill directory (`~/.agents/skills/foo` ->
 * `~/dotfiles/skills/foo`) was invisible to every part of the plugin. Follow
 * the link and ask the target; a broken link is simply not a skill.
 */
function entryKind(entry, fullPath) {
  if (!entry) return "other";
  if (entry.isDirectory()) return "dir";
  if (entry.isFile()) return "file";
  if (typeof entry.isSymbolicLink === "function" && entry.isSymbolicLink()) {
    try {
      const target = fs.statSync(fullPath); // statSync follows the link
      if (target.isDirectory()) return "dir";
      if (target.isFile()) return "file";
    } catch {
      return "other";
    }
  }
  return "other";
}

/**
 * Every skill under a root: subdirectory SKILL.md and single-file *.md, in a
 * defined name order so the injected index is stable across filesystems.
 */
function scanSkillsInDir(rootDir, scope) {
  const result = [];
  if (!rootDir || !fs.existsSync(rootDir)) return result;

  let entries = [];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return result;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  for (const entry of entries) {
    if (!entry.name || entry.name.startsWith(".")) continue;
    const fullPath = path.join(rootDir, entry.name);
    const kind = entryKind(entry, fullPath);

    if (kind === "dir") {
      const skillPath = path.join(fullPath, "SKILL.md");
      if (fs.existsSync(skillPath)) {
        const parsed = parseSkillFile(skillPath, entry.name, scope);
        if (parsed) result.push(parsed);
      }
    } else if (kind === "file" && entry.name.endsWith(".md") && !/^readme/i.test(entry.name)) {
      const skillName = path.basename(entry.name, ".md");
      const parsed = parseSkillFile(fullPath, skillName, scope);
      if (parsed) result.push(parsed);
    }
  }
  return result;
}

/**
 * Aggregate the global skills across every candidate root.
 *
 * The dedupe key is lowercased: on a case-insensitive filesystem `Foo` and
 * `foo` are the same skill, and the old case-sensitive `Set` listed both.
 */
function scanAllGlobalSkills() {
  const candidates = getGlobalCandidateDirs();
  const seen = new Set();
  const all = [];

  for (const dir of candidates) {
    if (!fs.existsSync(dir)) continue;
    for (const item of scanSkillsInDir(dir, "global")) {
      const key = String(item.id).toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      all.push(item);
    }
  }
  all.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return all;
}

/**
 * Save or create SKILL.md
 */
function saveSkill(payload, currentWorkspace) {
  const name = String(payload.name || payload.id || "").trim();
  if (!isValidSkillId(name)) {
    throw new Error(SKILL_ID_MESSAGE);
  }

  const scope = payload.scope === "project" ? "project" : "global";
  let targetRoot = scope === "project" 
    ? getProjectSkillsDir(currentWorkspace)
    : getPrimaryGlobalDir();

  if (!targetRoot) {
    targetRoot = getPrimaryGlobalDir();
  }

  const skillDir = path.join(targetRoot, name);
  ensureDir(skillDir);
  const targetFile = path.join(skillDir, "SKILL.md");

  let content = payload.content || "";
  if (!content.startsWith("---")) {
    const fm = [
      "---",
      `name: "${name}"`,
      `description: "${(payload.desc || "").replace(/"/g, '\\"')}"`,
      `triggers: [${(payload.triggers || []).map(t => `"${t}"`).join(", ")}]`,
      "---",
      "",
    ].join("\n");
    content = `${fm}${content}`;
  }

  atomicWrite(targetFile, content);
  return parseSkillFile(targetFile, name, scope);
}

/**
 * Delete (archive) a skill
 */
function deleteSkill(id, scope, currentWorkspace) {
  const cleanId = String(id || "").trim();
  if (!isValidSkillId(cleanId)) {
    throw new Error("Invalid skill id");
  }

  const targetRoot = scope === "project" 
    ? getProjectSkillsDir(currentWorkspace)
    : getPrimaryGlobalDir();
    
  if (!targetRoot) return false;
  const resolvedRoot = path.resolve(targetRoot);
  
  // 1. Check the directory form
  const skillDir = path.resolve(resolvedRoot, cleanId);
  if (skillDir.startsWith(resolvedRoot + path.sep) && fs.existsSync(skillDir) && fs.statSync(skillDir).isDirectory()) {
    const archiveDir = path.join(resolvedRoot, `.archived-${cleanId}-${Date.now()}`);
    fs.renameSync(skillDir, archiveDir);
    return true;
  }

  // 2. Check the single-file form
  const skillFile = path.resolve(resolvedRoot, `${cleanId}.md`);
  if (skillFile.startsWith(resolvedRoot + path.sep) && fs.existsSync(skillFile)) {
    const archiveFile = path.join(resolvedRoot, `.archived-${cleanId}-${Date.now()}.md`);
    fs.renameSync(skillFile, archiveFile);
    return true;
  }

  return false;
}

/**
 * The one normalisation for a skill description.
 *
 * Anything that reports the text a rewrite will write — the panel preview and
 * the writer itself — must go through this, or the preview promises text that
 * never reaches the file (the writer used to turn every internal double quote
 * into an apostrophe after the preview had already reported the quotes).
 */
function normalizeDescription(value) {
  return String(value || "")
    .replace(/\\+"/g, '"')
    .replace(/^["\s\\]+|["\s\\]+$/g, "")
    .replace(/"/g, "'")
    .trim();
}

/**
 * Update the description of a skill file and write it back to disk
 */
function updateSkillDescription(filePath, newDesc) {
  if (!fs.existsSync(filePath)) return false;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const cleanDesc = normalizeDescription(newDesc);

    // A description written as a YAML block scalar spans indented lines below the
    // key. Replacing only the key line would leave the folded text behind as stray
    // frontmatter, so the whole block is consumed.
    const eol = raw.includes("\r\n") ? "\r\n" : "\n";
    const lines = raw.split(/\r?\n/);
    const closeIndex = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
    const keyIndex = lines.findIndex(
      (line, index) => (closeIndex === -1 || index < closeIndex) && /^description\s*:/.test(line),
    );

    let updated;
    if (keyIndex !== -1) {
      let end = keyIndex + 1;
      if (/^description\s*:\s*[>|][+-]?\d*\s*$/.test(lines[keyIndex])) {
        while (end < lines.length) {
          const candidate = lines[end];
          if (candidate.trim() === "" || !/^\s/.test(candidate)) break;
          end += 1;
        }
      }
      updated = [...lines.slice(0, keyIndex), `description: "${cleanDesc}"`, ...lines.slice(end)].join(eol);
    } else if (raw.startsWith("---")) {
      updated = raw.replace(/^---\r?\n/, `---\ndescription: "${cleanDesc}"\n`);
    } else {
      updated = `---\ndescription: "${cleanDesc}"\n---\n\n${raw}`;
    }
    atomicWrite(filePath, updated);
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  SKILL_ID_RE,
  SKILL_ID_MESSAGE,
  MAX_SKILL_ID,
  isValidSkillId,
  getGlobalCandidateDirs,
  getPrimaryGlobalDir,
  getProjectSkillsDir,
  scanSkillsInDir,
  scanAllGlobalSkills,
  saveSkill,
  deleteSkill,
  parseSkillFile,
  updateSkillDescription,
  normalizeDescription,
  atomicWrite,
  ensureDir
};
