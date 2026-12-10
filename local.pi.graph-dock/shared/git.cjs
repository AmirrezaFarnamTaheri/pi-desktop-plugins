'use strict';

/**
 * Canonical safe Git transport and porcelain status parser for PI-Desktop plugins.
 * Always executes `git -C <repoRoot> ...` via execFile without shell interpolation.
 */

const { execFile, execFileSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

const MAX_BUFFER = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;

// Non-ASCII paths must come back readable: `git show --name-status` prints
// octal-escaped, quoted paths when core.quotepath is left at its default, and
// the panel feeds those paths straight back into `git diff`/`git blame`.
const GIT_GLOBAL_ARGS = ['-c', 'core.quotepath=false'];
/**
 * The child environment for every git invocation.
 *
 * Two values are pinned and five are removed:
 *  - LC_ALL/LANG keep porcelain and error text parseable. `status.branch` reads
 *    `## main...origin/main [ahead 1]`, and a translated message would silently
 *    yield ahead:0, or turn a "not a repository" error into an internal one.
 *  - GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE / GIT_OBJECT_DIRECTORY /
 *    GIT_ALTERNATE_OBJECT_DIRECTORIES are stripped, so an inherited value cannot
 *    redirect a command away from the repository it was scoped to with -C.
 */
function gitChildEnv() {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_OBJECT_DIRECTORY;
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_PAGER = 'cat';
  env.GIT_OPTIONAL_LOCKS = '0';
  env.LC_ALL = 'C';
  env.LANG = 'C';
  return env;
}

function gitOptions(opts = {}) {
  return {
    encoding: 'utf8',
    maxBuffer: opts.maxBuffer || MAX_BUFFER,
    timeout: opts.timeoutMs || DEFAULT_TIMEOUT_MS,
    windowsHide: true,
    env: gitChildEnv(),
  };
}

function makeGitError(error, stderr) {
  const message = String(stderr || '').trim() || error.message || 'git failed';
  const gitError = new Error(message);
  gitError.name = 'GitError';
  // Only an over-long argv is our own argument validation leaking into the
  // spawn. Everything else — a failing command, a bad revision, and a missing
  // `git` executable (ENOENT) — is a git failure, not a bad caller argument.
  gitError.code = error.code === 'ENAMETOOLONG' ? 'INVALID_ARGUMENT' : 'GIT_FAILED';
  gitError.exitCode = typeof error.code === 'number' ? error.code : null;
  gitError.stderr = String(stderr || '');
  return gitError;
}

/**
 * Decode a git C-quoted path ("docs/\344\270\255.md") back to UTF-8. With
 * core.quotepath=false git only quotes paths holding quotes, backslashes or
 * control characters; this keeps the round-trip safe on every git build.
 */
const C_ESCAPES = {
  a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r', '"': '"', '\\': '\\',
};

function unquoteGitPath(value) {
  const text = String(value ?? '');
  const quoted = text.length >= 2 && text.startsWith('"') && text.endsWith('"');
  if (!quoted) return text;
  const body = text.slice(1, -1);
  let out = '';
  let bytes = [];
  const flush = () => {
    if (!bytes.length) return;
    out += Buffer.from(bytes).toString('utf8');
    bytes = [];
  };
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch !== '\\' || i === body.length - 1) {
      flush();
      out += ch;
      continue;
    }
    const next = body[i + 1];
    const octal = body.slice(i + 1, i + 4);
    if (/^[0-7]{3}$/.test(octal)) {
      bytes.push(Number.parseInt(octal, 8));
      i += 3;
      continue;
    }
    flush();
    out += Object.hasOwn(C_ESCAPES, next) ? C_ESCAPES[next] : next;
    i += 1;
  }
  flush();
  return out;
}

function runGit(repoRoot, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', [...GIT_GLOBAL_ARGS, '-C', repoRoot, ...args], gitOptions(opts), (error, stdout, stderr) => {
      if (error) {
        reject(makeGitError(error, stderr));
        return;
      }
      resolve(stdout);
    });
  });
}

function runGitSync(repoRoot, args, opts = {}) {
  try {
    return execFileSync('git', [...GIT_GLOBAL_ARGS, '-C', repoRoot, ...args], {
      ...gitOptions(opts),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    throw makeGitError(error, error.stderr);
  }
}

function isSafeRelativePath(rel) {
  if (typeof rel !== 'string' || rel.length === 0) return false;
  if (path.isAbsolute(rel)) return false;
  const normalized = path.normalize(rel);
  if (normalized === '..' || normalized.startsWith(`..${path.sep}`)) return false;
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return false;
  return true;
}

function isSafeRef(ref) {
  if (typeof ref !== 'string' || ref.length === 0) return false;
  if (ref.startsWith('-') || /\s/.test(ref)) return false;
  return /^[A-Za-z0-9._^~:@/\\-]+$/.test(ref);
}

function parseStatusPorcelain(output) {
  const result = {
    branch: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    gone: false,
    entries: [],
    staged: [],
    unstaged: [],
    untracked: [],
    conflicts: [],
  };
  const value = String(output || '');
  const nul = value.includes('\0');
  const records = value.split(nul ? '\0' : '\n');
  for (let i = 0; i < records.length; i += 1) {
    const line = records[i];
    if (!line) continue;
    if (line.startsWith('## ')) {
      const header = line.slice(3);
      const bracket = header.indexOf(' [');
      const branchPart = bracket < 0 ? header : header.slice(0, bracket);
      const tail = bracket < 0 ? '' : header.slice(bracket + 2, header.endsWith(']') ? header.length - 1 : header.length);
      const [local, upstream] = branchPart.split('...');
      result.branch = local || null;
      result.upstream = upstream || null;
      result.gone = /gone/i.test(tail);
      result.ahead = Number(tail.match(/ahead (\d+)/)?.[1] || 0);
      result.behind = Number(tail.match(/behind (\d+)/)?.[1] || 0);
      continue;
    }
    if (line.length < 4 || line[2] !== ' ') continue;
    const x = line[0];
    const y = line[1];
    const code = x + y;
    if (code === '!!') continue;
    let file = line.slice(3);
    let origPath = null;
    if (/[RC]/.test(code)) {
      if (nul) {
        if (i + 1 >= records.length || !records[i + 1]) throw new Error('incomplete git rename record');
        origPath = records[++i];
      } else {
        const arrow = file.indexOf(' -> ');
        if (arrow >= 0) {
          origPath = file.slice(0, arrow);
          file = file.slice(arrow + 4);
        }
      }
    }
    const entry = { x, y, path: file, origPath };
    result.entries.push(entry);
    const isConflict = /^(DD|AU|UD|UA|DU|AA|UU)$/.test(code) || x === 'U' || y === 'U';
    if (isConflict) result.conflicts.push(entry);
    else if (code === '??') result.untracked.push(entry);
    else {
      if (x !== ' ') result.staged.push(entry);
      if (y !== ' ') result.unstaged.push(entry);
    }
  }
  return result;
}

const conflict=code=>/^(DD|AU|UD|UA|DU|AA|UU)$/.test(code)||code.includes('U');
function changeState(code){if(conflict(code))return 'conflict';if(code==='??')return 'untracked';if(code.includes('D'))return 'deleted';if(code.includes('R'))return 'renamed';if(code.includes('A')||code.includes('C'))return 'added';if(code.includes('M')||code.includes('T'))return 'modified';return null;}

function workspaceChanges(workspace,opts={}){
 const changes=Object.create(null);
 try{
  // Ask Git for the workspace prefix rather than comparing junction/symlink
  // spellings returned by two different filesystem implementations.
  const realWorkspace=fs.realpathSync.native(workspace);
  const prefix=runGitSync(realWorkspace,['rev-parse','--show-prefix'],opts).replace(/\r?\n$/,'');
  const status=parseStatusPorcelain(runGitSync(realWorkspace,['status','--porcelain=v1','-z','-uall'],opts));
  for(const entry of status.entries){
   const relative=entry.path.slice(prefix.length);
   if(!entry.path.startsWith(prefix)||!relative||!isSafeRelativePath(relative))continue;
   const state=changeState(entry.x+entry.y);
   if(state)changes[relative]=state;
  }
  return {repo:true,changes};
 }catch(error){return {repo:false,changes,errorCode:/not a git repository/i.test(error.message || '') ? null : error.code||'GIT_FAILED'};}
}

module.exports = {
  runGit,
  runGitSync,
  isSafeRelativePath,
  isSafeRef,
  parseStatusPorcelain,
  unquoteGitPath,
  workspaceChanges,
  changeState,
};
