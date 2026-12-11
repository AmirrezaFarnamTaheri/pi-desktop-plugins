"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TMP_DIRNAME = "Temp";
const WIN = process.platform === "win32";
const CASE_INSENSITIVE = WIN || process.platform === "darwin";

function expandEnv(input) {
  let out = String(input ?? "");
  const replaceName = (name, original) => {
    const value = process.env[name];
    return value == null ? original : value;
  };
  if (WIN) {
    out = out.replace(/%([^%]+)%/g, (all, name) => replaceName(name, all));
  }
  out = out.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (all, name) => replaceName(name, all));
  if (!WIN) {
    out = out.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (all, name) => replaceName(name, all));
  }
  return out;
}

function expandUser(input) {
  const raw = expandEnv(String(input ?? "").trim());
  if (!raw) return raw;
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return raw;
}

function isAbsolutePath(target) {
  if (!target) return false;
  if (path.isAbsolute(target)) return true;
  if (WIN && /^[a-zA-Z]:[\\/]/.test(target)) return true;
  if (target.startsWith("\\\\") || target.startsWith("//")) return true;
  return false;
}

/**
 * A UNC share (`\\server\share\x`) or a Windows device path (`\\?\C:\x`).
 *
 * The guard must refuse these before it touches the filesystem: `lstatSync` on a
 * UNC path is a synchronous SMB round-trip, so an unreachable or black-holed host
 * blocks the whole tool call for seconds, and the probe itself contacts a host the
 * user never named. Look at the string, not at the disk.
 */
function isNetworkPath(target) {
  const raw = String(target ?? "").trim();
  if (!raw) return false;
  const expanded = expandEnv(raw);
  return expanded.startsWith("\\\\") || expanded.startsWith("//");
}

function resolvePath(input, base) {
  const expanded = expandUser(input);
  try {
    if (base && expanded && !isAbsolutePath(expanded)) {
      return path.resolve(resolvePath(base), expanded);
    }
    return path.resolve(expanded);
  } catch {
    return path.resolve(String(input ?? ""));
  }
}

function compareKey(target) {
  const normalized = path.normalize(String(target || ""));
  return CASE_INSENSITIVE ? normalized.toLowerCase() : normalized;
}

function isRelativeTo(target, root) {
  if (!target || !root) return false;
  const resolvedTarget = resolvePath(target);
  const resolvedRoot = resolvePath(root);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel === "") return true;
  if (path.isAbsolute(rel)) return false;
  const prefix = `..${path.sep}`;
  if (rel === ".." || rel.startsWith(prefix)) return false;
  if (CASE_INSENSITIVE) {
    const relCi = path.relative(compareKey(resolvedRoot), compareKey(resolvedTarget));
    if (relCi === "") return true;
    if (path.isAbsolute(relCi) || relCi === ".." || relCi.startsWith(prefix)) return false;
  }
  return true;
}

function canonicalPath(target) {
  const resolved = resolvePath(target);
  let current = resolved;
  const tail = [];
  while (true) {
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") return { ok: false };
      const parent = path.dirname(current);
      if (parent === current) return { ok: false };
      tail.unshift(path.basename(current));
      current = parent;
      continue;
    }
    let real;
    try {
      real = fs.realpathSync(current);
    } catch {
      return { ok: false };
    }
    return {
      ok: true,
      path: path.resolve(real, ...tail),
      hadSymlink: stat.isSymbolicLink() || compareKey(real) !== compareKey(current),
    };
  }
}

function driveOf(target) {
  const resolved = resolvePath(target);
  const parsed = path.parse(resolved);
  const root = String(parsed.root || "").replace(/\\/g, "/").toLowerCase();
  if (root && /^[a-z]:/.test(root)) return root.slice(0, 2);
  if (resolved.startsWith("\\\\") || resolved.startsWith("//")) return "unc";
  if (root === "/") return "/";
  return "";
}

function systemDrive() {
  if (!WIN) return "";
  const raw = process.env.SystemDrive || "C:";
  return `${String(raw).replace(/[:\\]/g, "").slice(0, 1).toLowerCase()}:`;
}

function uniquePaths(items) {
  const unique = [];
  const seen = new Set();
  for (const item of items) {
    if (!item) continue;
    const resolved = resolvePath(item);
    const key = compareKey(resolved);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(resolved);
  }
  return unique;
}

function home() {
  return resolvePath(os.homedir());
}

function piHome() {
  return resolvePath(path.join(os.homedir(), ".pi-desktop"));
}

function piAgentHome() {
  return resolvePath(path.join(os.homedir(), ".pi"));
}

function codexHome() {
  const fromEnv = process.env.CODEX_HOME;
  return resolvePath(fromEnv ? fromEnv : path.join(os.homedir(), ".codex"));
}

function scratchRoot() {
  const fallback = resolvePath(path.join(piHome(), "scratch"));
  const fromEnv = process.env.PI_SCRATCH_DIR;
  if (fromEnv && String(fromEnv).trim()) {
    const selected = safeScratchCandidate(fromEnv);
    if (selected) return selected;
  }
  return safeScratchCandidate(fallback) || fallback;
}

function readXdgUserDirs(h) {
  const file = path.join(h, ".config", "user-dirs.dirs");
  const out = {};
  let text = "";
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 64 * 1024) return out;
    text = fs.readFileSync(file, "utf8");
  } catch {
    return out;
  }
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^XDG_([A-Z_]+)_DIR="?([^"]+)"?/);
    if (!match) continue;
    let value = expandEnv(match[2]);
    if (value.startsWith("$HOME")) value = h + value.slice(5);
    out[match[1].toLowerCase()] = value;
  }
  return out;
}

const USER_MEDIA_XDG = {
  Desktop: "desktop",
  Downloads: "download",
  Documents: "documents",
  Pictures: "pictures",
  Music: "music",
  Videos: "videos",
  Movies: "videos",
};

function userMediaRoots(h) {
  const xdg = readXdgUserDirs(h);
  const roots = Object.entries(USER_MEDIA_XDG).map(([name, xdgKey]) => {
    return xdg[xdgKey] || path.join(h, name);
  });
  roots.push(path.join(h, "OneDrive", "Desktop"));
  roots.push(path.join(h, "OneDrive", "Documents"));
  roots.push(path.join(h, "OneDrive", "Downloads"));
  const pub = process.env.PUBLIC;
  if (pub) {
    roots.push(path.join(pub, "Desktop"));
    roots.push(path.join(pub, "Documents"));
    roots.push(path.join(pub, "Downloads"));
  }
  return roots;
}

function windowsSystemRoots() {
  if (!WIN) return [];
  const systemRoot = process.env.SystemRoot || process.env.windir;
  const systemDriveLetter = systemDrive();
  const driveRoot = systemDriveLetter ? `${systemDriveLetter}\\` : "";
  return [
    process.env.TEMP,
    process.env.TMP,
    process.env.TMPDIR,
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Temp"),
    systemRoot && path.join(systemRoot, "Temp"),
    systemRoot,
    process.env.ProgramFiles,
    process.env["ProgramFiles(x86)"],
    process.env.ProgramW6432,
    process.env.ProgramData,
    driveRoot && path.join(driveRoot, "Temp"),
    driveRoot && path.join(driveRoot, "Windows"),
  ];
}

function posixSystemRoots() {
  if (WIN) return [];
  return [
    "/tmp",
    "/var/tmp",
    "/var/cache",
    "/var/log",
    "/private/tmp",
    "/private/var/tmp",
    "/usr",
    "/bin",
    "/sbin",
    "/etc",
    "/opt",
    "/System",
    "/Library",
    "/Applications",
  ];
}

/**
 * Directories whose contents run at sign-in. A write here is logon persistence,
 * not junk: `%APPDATA%\...\Start Menu\Programs\Startup\x.cmd` is a command and
 * `~/.config/autostart/x.desktop` is an autostart entry.
 */
function persistenceRoots() {
  const h = home();
  return uniquePaths([
    path.join(h, "AppData", "Roaming", "Microsoft", "Windows", "Start Menu"),
    process.env.APPDATA && path.join(process.env.APPDATA, "Microsoft", "Windows", "Start Menu"),
    path.join(h, "AppData", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs", "Startup"),
    path.join(h, ".config", "autostart"),
    path.join(h, "Library", "LaunchAgents"),
    path.join(h, "Library", "LaunchDaemons"),
  ]);
}

function junkRoots() {
  const h = home();
  const roots = [
    ...userMediaRoots(h),
    ...persistenceRoots(),
    os.tmpdir(),
    path.join(h, "AppData", "Local", "Temp"),
    path.join(h, "Library", "Caches"),
    path.join(h, "Library", "Logs"),
    path.join(h, ".cache"),
    process.env.XDG_CACHE_HOME,
    path.join(piHome(), "logs"),
    path.join(piHome(), "cache"),
    path.join(codexHome(), "visualizations"),
    path.join(codexHome(), "tmp"),
    path.join(codexHome(), ".tmp"),
    path.join(h, ".codex", "visualizations"),
    path.join(h, ".codex", "tmp"),
    path.join(h, ".codex", ".tmp"),
    ...windowsSystemRoots(),
    ...posixSystemRoots(),
    process.env.TEMP,
    process.env.TMP,
    process.env.TMPDIR,
  ];
  return uniquePaths(roots);
}
function isFilesystemRoot(target) {
  const resolved = resolvePath(target);
  return compareKey(resolved) === compareKey(path.parse(resolved).root);
}

function isTempDumpName(target) {
  return path.basename(resolvePath(target)).toLowerCase() === TMP_DIRNAME.toLowerCase();
}

function isReservedRoot(target) {
  const resolved = resolvePath(target);
  if (isFilesystemRoot(resolved) || isTempDumpName(resolved)) return true;
  const exact = uniquePaths([
    home(),
    piHome(),
    piAgentHome(),
    codexHome(),
    path.join(home(), ".codex"),
    path.join(home(), "AppData"),
    path.join(home(), "AppData", "Local"),
    path.join(home(), "AppData", "Roaming"),
    path.join(home(), "AppData", "LocalLow"),
    process.env.LOCALAPPDATA,
    process.env.APPDATA,
  ]);
  if (exact.some((item) => compareKey(item) === compareKey(resolved))) return true;
  if (
    junkRoots().some((junk) => {
      const info = canonicalPath(junk);
      return info.ok && compareKey(info.path) === compareKey(resolved);
    })
  ) {
    return true;
  }
  const nested = uniquePaths([
    os.tmpdir(),
    path.join(home(), "AppData", "Local", "Temp"),
    process.env.TEMP,
    process.env.TMP,
    process.env.TMPDIR,
    process.env.SystemRoot,
    process.env.windir,
    process.env.ProgramFiles,
    process.env["ProgramFiles(x86)"],
    process.env.ProgramW6432,
    process.env.ProgramData,
    path.join(piHome(), "logs"),
    path.join(piHome(), "cache"),
    path.join(codexHome(), "visualizations"),
    path.join(codexHome(), "tmp"),
    path.join(codexHome(), ".tmp"),
    path.join(home(), ".codex", "visualizations"),
    path.join(home(), ".codex", "tmp"),
    path.join(home(), ".codex", ".tmp"),
    ...(WIN
      ? []
      : [
          "/tmp",
          "/var/tmp",
          "/var/cache",
          "/var/log",
          "/private/tmp",
          "/private/var/tmp",
          "/usr",
          "/bin",
          "/sbin",
          "/etc",
          "/opt",
          "/System",
          "/Library",
          "/Applications",
        ]),
  ]);
  return nested.some((root) => {
    const info = canonicalPath(root);
    if (!info.ok) return false;
    return compareKey(info.path) === compareKey(resolved) || isRelativeTo(resolved, info.path);
  });
}

function owningProjectFromTemp(target) {
  let current = resolvePath(target);
  let found = null;
  while (true) {
    if (isTempDumpName(current)) {
      const parent = path.dirname(current);
      if (parent !== current && !isFilesystemRoot(parent)) {
        const junkHit = junkRoots().some((junk) => {
          const info = canonicalPath(junk);
          return info.ok && (compareKey(info.path) === compareKey(current) || isRelativeTo(current, info.path));
        });
        if (!junkHit && !isReservedRoot(parent)) found = parent;
      }
    }
    const next = path.dirname(current);
    if (next === current) break;
    current = next;
  }
  return found;
}

function requireDirectory(target) {
  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    return "project root does not exist";
  }
  return stat.isDirectory() ? null : "project root is not a directory";
}

function validateProjectRoot(input) {
  const expanded = expandUser(input);
  if (!isAbsolutePath(expanded)) {
    return { ok: false, error: "project root must be an absolute path" };
  }
  if (isNetworkPath(expanded)) {
    return { ok: false, error: "project root must be a local path, not a UNC/network share" };
  }
  const resolved = resolvePath(expanded);
  // A root that does not exist cannot own anything: canonicalPath() used to
  // canonicalize the nearest existing ancestor and return the candidate anyway,
  // which blessed `C:\no\such\dir` as a project root.
  const missing = requireDirectory(resolved);
  if (missing) return { ok: false, error: missing };
  const owner = owningProjectFromTemp(resolved);
  const candidate = owner || resolved;
  if (candidate !== resolved) {
    const ownerProblem = requireDirectory(candidate);
    if (ownerProblem) return { ok: false, error: ownerProblem };
  }
  const info = canonicalPath(candidate);
  if (!info.ok || info.hadSymlink) {
    return { ok: false, error: "project root cannot be safely canonicalized" };
  }
  if (isFilesystemRoot(info.path) || isReservedRoot(info.path)) {
    return { ok: false, error: "project root is a reserved system or junk directory" };
  }
  return { ok: true, projectRoot: candidate };
}

function safeScratchCandidate(input) {
  const expanded = expandUser(input);
  if (!isAbsolutePath(expanded)) return null;
  if (isNetworkPath(expanded)) return null; // never stat a share to find out
  const resolved = resolvePath(expanded);
  const info = canonicalPath(resolved);
  if (!info.ok || info.hadSymlink || isFilesystemRoot(info.path)) return null;
  const blocked = junkRoots().some((junk) => {
    const junkInfo = canonicalPath(junk);
    return junkInfo.ok && isRelativeTo(info.path, junkInfo.path);
  });
  if (blocked) return null;
  // A candidate that *is* a reserved root, or would contain the home directory, is
  // not a scratch directory: `PI_SCRATCH_DIR=%USERPROFILE%` made every path under
  // home "inside PI scratch", including `AppData\Roaming`. Reserved roots are
  // refused as project roots for the same reason they are refused here.
  if (isReservedRoot(resolved) || isReservedRoot(info.path)) return null;
  if (isRelativeTo(home(), info.path)) return null;
  // A credential store is not a scratch directory either: with `PI_SCRATCH_DIR`
  // pointing at `~/.ssh` (or `secrets/`) every temp file the tools write would
  // land in a private-key store. Refuse the candidate and fall back to the
  // default scratch, so the environment variable cannot widen the write target.
  if (credentialStoreOf(resolved)) return null;
  return resolved;
}

function safeRelativeTo(target, root) {
  const info = canonicalPath(root);
  return info.ok && isRelativeTo(target, info.path);
}

/**
 * The one allowed exception is the plugin's own directory: it may rewrite its own
 * files. The list used to also bless `~/.codex/AGENTS.md`, `config.toml`,
 * `~/.pi/agent` and the whole `plugins` directory, which makes `explicit:true` a
 * self-asserted write to the agent's instructions and to another plugin's code.
 */
function allowedExceptions() {
  return uniquePaths([path.resolve(__dirname)]);
}

const PLUGIN_DIR_NAME = path.basename(path.resolve(__dirname));

/** Agent instructions and another plugin's code: `explicit` cannot lift these. */
function isProtectedToolPath(target) {
  const resolved = resolvePath(target);
  const configFiles = uniquePaths([
    path.join(codexHome(), "AGENTS.md"),
    path.join(codexHome(), "config.toml"),
    path.join(piAgentHome(), "AGENTS.md"),
    path.join(piAgentHome(), "config.toml"),
    path.join(piAgentHome(), "agent", "AGENTS.md"),
  ]);
  if (configFiles.some((file) => compareKey(file) === compareKey(resolved))) return true;
  const plugins = path.join(piHome(), "plugins");
  if (!isRelativeTo(resolved, plugins)) return false;
  const owner = path.relative(resolvePath(plugins), resolved).split(/[\\/]+/)[0];
  return compareKey(owner) !== compareKey(PLUGIN_DIR_NAME);
}

function isToolInternal(target) {
  const roots = uniquePaths([
    path.join(codexHome(), "visualizations"),
    path.join(codexHome(), "tmp"),
    path.join(codexHome(), ".tmp"),
    path.join(home(), ".codex", "visualizations"),
    path.join(home(), ".codex", "tmp"),
    path.join(home(), ".codex", ".tmp"),
    path.join(piHome(), "logs"),
    path.join(piHome(), "cache"),
  ]);
  return roots.some((root) => safeRelativeTo(target, root));
}

/**
 * Credential stores: whole directories whose contents are secret, and single files
 * that always are. Project output has no business there, and neither has a write
 * the model merely *claims* the user asked for — `explicit` is unverifiable, so it
 * cannot lift a credential store. This is also the write-side mirror of the read
 * policy in `lib/permission-policy.cjs`, which refuses `cat ~/.ssh/id_rsa`; the two
 * halves must not disagree about whether `.ssh` is ordinary.
 */
function credentialRoots() {
  const h = home();
  return uniquePaths([
    path.join(h, ".ssh"),
    path.join(h, ".aws"),
    path.join(h, ".gnupg"),
    path.join(h, ".kube"),
    path.join(h, ".docker"),
    path.join(h, ".config", "gh"),
    path.join(h, ".config", "gcloud"),
    path.join(piHome(), "secrets"),
  ]);
}

function credentialFiles() {
  const h = home();
  return uniquePaths([
    path.join(h, ".netrc"),
    path.join(h, ".pypirc"),
    path.join(h, ".npmrc"),
    path.join(h, ".pgpass"),
    path.join(h, ".git-credentials"),
  ]);
}

/** One path component as Win32 resolves it: no `:stream` suffix, no trailing dots. */
function sanitizeComponent(part) {
  return String(part).replace(/:[^\\/]*$/, "").replace(/[. ]+$/, "");
}

/**
 * The path with every component sanitised, for comparison only.
 *
 * `.npmrc:ads` is an alternate data stream of `.npmrc` (proven to create and read
 * in this runtime), and Win32 strips a trailing dot before it resolves a name, so
 * `.netrc.` is the directory `.netrc`. Comparing canonical paths alone let both of
 * those walk past the credential-file list.
 */
function sanitizedPath(target) {
  const resolved = resolvePath(target);
  const parsed = path.parse(resolved);
  const parts = resolved
    .slice(parsed.root.length)
    .split(/[\\/]+/)
    .filter(Boolean)
    .map(sanitizeComponent);
  if (!parts.length) return resolved;
  return path.join(parsed.root || path.sep, ...parts);
}

/** The credential store that contains this path, or null. */
function credentialStoreOf(target) {
  const info = canonicalPath(target);
  if (!info.ok) return null;
  for (const root of credentialRoots()) {
    const rootInfo = canonicalPath(root);
    if (rootInfo.ok && isRelativeTo(info.path, rootInfo.path)) return rootInfo.path;
  }
  for (const file of credentialFiles()) {
    const fileInfo = canonicalPath(file);
    if (fileInfo.ok && compareKey(fileInfo.path) === compareKey(info.path)) return fileInfo.path;
  }
  // The same names reached through a rewrite: an ADS suffix, a trailing dot, or a
  // credential *file* used as a directory (`.netrc./x`). Node's own fs answers
  // ENOENT for the dotted forms, but a shell resolves them, so refuse on the
  // string rather than on what this process can open.
  const sanitized = sanitizedPath(target);
  for (const root of credentialRoots()) {
    const rootInfo = canonicalPath(root);
    const rootPath = rootInfo.ok ? sanitizedPath(rootInfo.path) : sanitizedPath(root);
    if (isRelativeTo(sanitized, rootPath)) return rootPath;
  }
  for (const file of credentialFiles()) {
    const fileInfo = canonicalPath(file);
    const filePath = fileInfo.ok ? sanitizedPath(fileInfo.path) : sanitizedPath(file);
    if (isRelativeTo(sanitized, filePath)) return filePath;
  }
  return null;
}

function defaultProjectRoot({ workspace, explicit } = {}) {
  const resolved = resolveToolRoot({ workspace, explicit });
  if (!resolved.ok) throw new Error(resolved.error);
  return resolved.projectRoot;
}

function resolveToolRoot({ explicit, workspace } = {}) {
  const candidate = explicit || workspace;
  if (candidate) return validateProjectRoot(candidate);
  return {
    ok: false,
    error: "workspace unavailable; pass root or open a workspace",
  };
}

function tmpLayout(projectRoot) {
  const tmp = path.join(resolvePath(projectRoot), TMP_DIRNAME);
  return {
    tmp,
    tests: path.join(tmp, "tests"),
    scripts: path.join(tmp, "scripts"),
    cache: path.join(tmp, "cache"),
    out: path.join(tmp, "out"),
  };
}

function envAssignments({ projectRoot, scratch } = {}) {
  const layout = tmpLayout(projectRoot);
  const ephemeral = scratch ? safeScratchCandidate(scratch) || scratchRoot() : layout.tmp;
  const cache = layout.cache;
  return {
    TMP: ephemeral,
    TEMP: ephemeral,
    TMPDIR: ephemeral,
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONPYCACHEPREFIX: path.join(ephemeral, "pycache"),
    PIP_CACHE_DIR: path.join(cache, "pip"),
    UV_CACHE_DIR: path.join(cache, "uv"),
    npm_config_cache: path.join(cache, "npm"),
    npm_config_tmp: ephemeral,
    GOCACHE: path.join(cache, "go"),
    GOTMPDIR: ephemeral,
    XDG_CACHE_HOME: cache,
    CARGO_TARGET_DIR: path.join(layout.tmp, "target"),
    HF_HOME: path.join(cache, "huggingface"),
  };
}

function defaultShell() {
  return WIN ? "powershell" : "bash";
}

function validateEnvKey(key) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
    throw new Error(`invalid environment variable name: ${key}`);
  }
}

function bashQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function powershellQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function formatEnv(mapping, shell) {
  const dialect = shell || defaultShell();
  const entries = Object.entries(mapping);
  for (const [key] of entries) validateEnvKey(key);
  if (dialect === "json") return `${JSON.stringify(mapping, null, 2)}\n`;
  if (dialect === "powershell") {
    return `${entries
      .map(([key, value]) => `$env:${key} = ${powershellQuote(value)}`)
      .join("\n")}\n`;
  }
  if (dialect === "cmd") {
    for (const [, value] of entries) {
      if (/["%!\0\r\n]/.test(String(value))) {
        throw new Error(
          "cmd env assignments cannot contain double quotes, percent signs, exclamation marks, or control characters"
        );
      }
    }
    return `${entries
      .map(([key, value]) => `set "${key}=${value}"`)
      .join("\r\n")}\r\n`;
  }
  return `${entries
    .map(([key, value]) => `export ${key}=${bashQuote(value)}`)
    .join("\n")}\n`;
}

function classify(inputPath, projectRoot, options = {}) {
  const root = resolvePath(projectRoot);
  const scratch = options.scratch
    ? safeScratchCandidate(options.scratch) || scratchRoot()
    : scratchRoot();
  const target = resolvePath(inputPath, root);
  // A UNC/device path is refused on the string alone, before any fs call: stat-ing
  // a share is a synchronous SMB round-trip that can block the tool call for
  // seconds and contacts a host the user never named.
  if (isNetworkPath(inputPath) || isNetworkPath(target)) {
    return {
      path: target,
      projectRoot: root,
      scratch,
      allowed: false,
      reasons: ["UNC/network path: refused without contacting the share"],
    };
  }
  const rootPolicy = validateProjectRoot(projectRoot);
  if (!rootPolicy.ok) {
    return {
      path: target,
      projectRoot: root,
      scratch,
      allowed: false,
      reasons: [rootPolicy.error],
    };
  }

  const targetInfo = canonicalPath(target);
  const rootInfo = canonicalPath(root);
  const scratchInfo = canonicalPath(scratch);
  if (!targetInfo.ok || !rootInfo.ok || !scratchInfo.ok) {
    return {
      path: target,
      projectRoot: root,
      scratch,
      allowed: false,
      reasons: ["path could not be safely canonicalized"],
    };
  }
  if (targetInfo.hadSymlink) {
    return {
      path: target,
      projectRoot: root,
      scratch,
      allowed: false,
      reasons: ["path contains a symbolic link"],
    };
  }

  const canonicalTarget = targetInfo.path;
  const canonicalRoot = rootInfo.path;
  const canonicalScratch = scratchInfo.path;
  // Both containment approvals come after this: a project root opened at ~/.ssh,
  // or PI_SCRATCH_DIR=~/.ssh, is still a credential store, and containment is a
  // statement about junk — not about secrets. Moving this check first is what
  // makes `check_path({path: "id_rsa", root: "~/.ssh"})` refuse.
  const credential = credentialStoreOf(canonicalTarget);
  if (credential) {
    const reasons = [
      `credential store ${credential} is never writable through this tool, even with explicit:true`,
    ];
    // Only claim "outside project root" when it is actually outside; a store
    // inside the root is refused because of the store, not because of containment.
    if (!isRelativeTo(canonicalTarget, canonicalRoot)) reasons.push("outside project root");
    return { path: target, projectRoot: root, scratch, allowed: false, reasons };
  }

  if (isRelativeTo(canonicalTarget, canonicalRoot)) {
    return {
      path: target,
      projectRoot: root,
      scratch,
      allowed: true,
      reasons: ["inside project root"],
    };
  }

  if (isRelativeTo(canonicalTarget, canonicalScratch)) {
    return {
      path: target,
      projectRoot: root,
      scratch,
      allowed: true,
      reasons: ["inside PI scratch"],
    };
  }

  if (allowedExceptions().some((exception) => safeRelativeTo(canonicalTarget, exception))) {
    return {
      path: target,
      projectRoot: root,
      scratch,
      allowed: Boolean(options.explicit),
      reasons: options.explicit
        ? ["tool-home exception"]
        : ["outside project root", "home-config path needs an explicit user request"],
    };
  }

  const reasons = ["outside project root"];
  const targetDrive = driveOf(canonicalTarget);
  const rootDrive = driveOf(canonicalRoot);
  const osDrive = systemDrive();

  if (targetDrive && rootDrive && targetDrive !== rootDrive) {
    reasons.push(`different volume ${targetDrive} vs project ${rootDrive}`);
    if (osDrive && targetDrive === osDrive) {
      reasons.push("system volume is blocked for project junk");
    }
  }

  if (isToolInternal(canonicalTarget)) {
    reasons.push("PI/Codex internal temp/log/visualization path");
  }

  for (const junk of junkRoots()) {
    if (safeRelativeTo(canonicalTarget, junk)) {
      reasons.push(`system/user junk path ${junk}`);
      break;
    }
  }

  // Logon persistence and self-asserted writes to the agent's own instructions or
  // to another plugin's code: `explicit` cannot lift these, because the claim is
  // the model's and the effect outlives the session. Lexical on purpose — the
  // Startup folder may not exist yet, and a shell resolves the dotted forms.
  if (persistenceRoots().some((persist) => isRelativeTo(canonicalTarget, persist))) {
    reasons.push("logon-persistence path: Startup/autostart entries run at sign-in");
  }
  if (isProtectedToolPath(canonicalTarget)) {
    reasons.push("agent instructions or another plugin's code: refused, explicit cannot lift it");
  }

  const blockedByPolicy = reasons.some(
    (reason) =>
      reason.startsWith("system/user junk path") ||
      reason.includes("internal temp/log/visualization") ||
      reason.startsWith("logon-persistence path") ||
      reason.startsWith("agent instructions")
  );

  if (options.explicit && !blockedByPolicy) {
    return {
      path: target,
      projectRoot: root,
      scratch,
      allowed: true,
      reasons: ["explicit destination named by the user", ...reasons],
    };
  }

  return {
    path: target,
    projectRoot: root,
    scratch,
    allowed: false,
    reasons,
  };
}

module.exports = {
  TMP_DIRNAME,
  classify,
  credentialRoots,
  credentialStoreOf,
  defaultProjectRoot,
  defaultShell,
  driveOf,
  envAssignments,
  formatEnv,
  isNetworkPath,
  isRelativeTo,
  isReservedRoot,
  junkRoots,
  owningProjectFromTemp,
  resolvePath,
  resolveToolRoot,
  scratchRoot,
  systemDrive,
  tmpLayout,
};
