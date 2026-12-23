import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const GIT_MAX_BUFFER = 64 * 1024 * 1024;

export function fileExists(filePath) {
  try {
    return fs.existsSync(filePath);
  } catch {
    return false;
  }
}

export function readFileSafe(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

export function normalizeTicketId(val) {
  if (val === null || val === undefined || val === '' || val === 'N/A') return null;
  const clean = String(val).trim().replace(/^#/, '');
  if (!clean || clean === 'N/A') return null;
  return clean;
}

export function parseTicketId(val) {
  const clean = normalizeTicketId(val);
  if (clean === null) return null;
  return /^\d+$/.test(clean) ? Number(clean) : clean;
}

export function sameShaPrefix(a, b) {
  const sa = String(a || '').trim();
  const sb = String(b || '').trim();
  if (!sa || !sb || sa === 'HEAD' || sb === 'HEAD') return false;
  if (sa.length < 7 || sb.length < 7) return false;
  return sa === sb || sa.startsWith(sb) || sb.startsWith(sa);
}

export function stableJson(val) {
  if (val === null || val === undefined || typeof val !== 'object') return JSON.stringify(val ?? null);
  if (Array.isArray(val)) return `[${val.map(stableJson).join(',')}]`;
  return `{${Object.keys(val).sort().map((k) => `${JSON.stringify(k)}:${stableJson(val[k])}`).join(',')}}`;
}

export function globSegmentToRegex(seg) {
  return seg
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '\0D\0')
    .replace(/\*{2,}/g, '\0G\0')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\0D\0/g, '(?:.+/)?')
    .replace(/\0G\0/g, '.*');
}

function isSameOrUnder(candidate, base, platform = process.platform) {
  const c = platform === 'win32' ? candidate.toLowerCase() : candidate;
  const b = platform === 'win32' ? base.toLowerCase() : base;
  return c === b || c.startsWith(b + path.sep);
}

export function assertNoSymlinkAncestors(baseRoot, targetPath) {
  const absBase = path.resolve(baseRoot);
  const absTarget = path.resolve(targetPath);
  if (!isSameOrUnder(absTarget, absBase)) {
    const err = new Error(`Path traversal refused: '${targetPath}' resolves outside repository root ('${absBase}').`);
    err.code = 'OUTSIDE_REPO_PATH';
    throw err;
  }
  const rel = path.relative(absBase, absTarget);
  if (rel) {
    let cur = absBase;
    for (const part of rel.split(path.sep).filter(Boolean)) {
      cur = path.join(cur, part);
      try {
        if (fs.lstatSync(cur).isSymbolicLink()) {
          const err = new Error(`Path traversal refused: symlink component detected at '${cur}'.`);
          err.code = 'OUTSIDE_REPO_PATH';
          throw err;
        }
      } catch (err) {
        if (err && err.code === 'OUTSIDE_REPO_PATH') throw err;
        break;
      }
    }
  }
  if (fileExists(absBase)) {
    const realBase = fs.realpathSync(absBase);
    let checkCur = absTarget;
    while (checkCur.length >= absBase.length && !fileExists(checkCur)) {
      const parent = path.dirname(checkCur);
      if (parent === checkCur) break;
      checkCur = parent;
    }
    if (fileExists(checkCur)) {
      const realCheck = fs.realpathSync(checkCur);
      if (!isSameOrUnder(realCheck, realBase)) {
        const err = new Error(`Path traversal refused: '${targetPath}' resolves outside repository root via symlink.`);
        err.code = 'OUTSIDE_REPO_PATH';
        throw err;
      }
    }
  }
  return absTarget;
}

export function resolveInsideRepo(repoRoot = '.', relPath = '') {
  const absRoot = path.resolve(repoRoot);
  const targetStr = String(relPath ?? '').trim();
  if (!targetStr) {
    const err = new Error('Path traversal refused: empty path.');
    err.code = 'OUTSIDE_REPO_PATH';
    throw err;
  }
  const resolved = path.resolve(absRoot, targetStr);
  return assertNoSymlinkAncestors(absRoot, resolved);
}

let atomicWriteCounter = 0;

export function writeFileAtomic(filePath, content, mode = undefined) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${++atomicWriteCounter}.tmp`);
  try {
    const writeOpts = typeof mode === 'number' ? { encoding: 'utf8', mode } : 'utf8';
    fs.writeFileSync(tmpPath, content, Buffer.isBuffer(content) ? (typeof mode === 'number' ? { mode } : undefined) : writeOpts);
    if (typeof mode === 'number' && process.platform !== 'win32') {
      fs.chmodSync(tmpPath, mode);
    }
    try {
      if (fs.lstatSync(filePath).isSymbolicLink()) fs.unlinkSync(filePath);
    } catch {}
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

const LOCK_WAIT_I32 = new Int32Array(new SharedArrayBuffer(4));

function isLockStale(absLock, staleMs) {
  const st = fs.lstatSync(absLock);
  if (st.isSymbolicLink()) return true;
  try {
    const parsed = JSON.parse(fs.readFileSync(absLock, 'utf8'));
    const pid = Number(parsed?.pid);
    if (Number.isInteger(pid) && pid > 0) return !isPidAlive(pid);
    return Date.now() - Number(parsed?.createdAt || 0) > staleMs;
  } catch {
    return Date.now() - st.mtimeMs > staleMs;
  }
}

function isReclaimStale(reclaimLock, reclaimStaleMs) {
  const rst = fs.lstatSync(reclaimLock);
  if (rst.isSymbolicLink()) return true;
  try {
    const pid = Number(fs.readFileSync(reclaimLock, 'utf8').trim());
    if (Number.isInteger(pid) && pid > 0) return !isPidAlive(pid);
  } catch {}
  return Date.now() - rst.mtimeMs > reclaimStaleMs;
}

export function withFileLock(lockPath, fn, { timeoutMs = 5000, staleMs = 30000 } = {}) {
  const absLock = path.resolve(lockPath);
  fs.mkdirSync(path.dirname(absLock), { recursive: true });
  const token = crypto.randomBytes(8).toString('hex');
  const reclaimLock = `${absLock}.reclaim`;
  const reclaimStaleMs = Math.min(2000, Math.max(200, Math.floor(timeoutMs / 2)));
  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  while (Date.now() <= deadline) {
    try {
      const payload = JSON.stringify({ pid: process.pid, token, createdAt: Date.now() });
      fs.writeFileSync(absLock, payload, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      acquired = true;
      break;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      try {
        if (isLockStale(absLock, staleMs)) {
          let gotReclaim = false;
          try {
            fs.writeFileSync(reclaimLock, String(process.pid), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
            gotReclaim = true;
          } catch (rErr) {
            if (rErr?.code === 'EEXIST') {
              try {
                if (isReclaimStale(reclaimLock, reclaimStaleMs)) fs.unlinkSync(reclaimLock);
              } catch {}
            }
          }
          if (gotReclaim) {
            try {
              if (isLockStale(absLock, staleMs)) fs.unlinkSync(absLock);
            } catch {} finally {
              try { fs.unlinkSync(reclaimLock); } catch {}
            }
            continue;
          }
        }
      } catch {}
      Atomics.wait(LOCK_WAIT_I32, 0, 0, 15);
    }
  }

  if (!acquired) {
    const err = new Error(`Timed out acquiring file lock '${absLock}' after ${timeoutMs}ms.`);
    err.code = 'FILE_LOCK_TIMEOUT';
    throw err;
  }

  try {
    return fn();
  } finally {
    try {
      const st = fs.lstatSync(absLock);
      if (!st.isSymbolicLink()) {
        const parsed = JSON.parse(fs.readFileSync(absLock, 'utf8'));
        if (parsed?.token === token) fs.unlinkSync(absLock);
      }
    } catch {}
  }
}

export function parseEnvFile(repoRoot = '.') {
  const envPath = path.resolve(repoRoot, '.env');
  const out = {};
  if (!fileExists(envPath)) return out;
  const raw = readFileSafe(envPath);
  if (!raw) return out;

  for (const rawLine of raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim().replace(/^export\s+/, '');
    if (!key) continue;
    let val = trimmed.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"') && val.length >= 2) || (val.startsWith("'") && val.endsWith("'") && val.length >= 2)) {
      val = val.slice(1, -1);
    } else {
      const hashIdx = val.search(/\s+#/);
      if (hashIdx !== -1) val = val.slice(0, hashIdx).trim();
    }
    out[key] = val;
  }
  return out;
}

const SHELL_EXECUTABLES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'csh', 'tcsh', 'fish', 'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe']);
const ENV_VALUE_FLAGS = new Set(['-u', '--unset', '-C', '--chdir', '-P', '-a', '--argv0']);
const WRAPPER_EXECUTABLES = new Set(['command', 'nohup', 'exec']);

function baseExecName(file) {
  return path.posix.basename(String(file || '').replace(/\\/g, '/')).toLowerCase();
}

function assertNotShellInvocation(file, args, rawSpec) {
  let curFile = file;
  let curArgs = args;
  for (let depth = 0; depth < 8; depth++) {
    const base = baseExecName(curFile);
    if (SHELL_EXECUTABLES.has(base)) {
      throw new Error(`Refusing shell interpreter '${curFile}' in configuration ('${rawSpec}'): invoke the target binary directly without a shell (INV-04).`);
    }
    if (base === 'env') {
      let i = 0;
      let optsEnded = false;
      while (i < curArgs.length) {
        const a = curArgs[i];
        if (!optsEnded) {
          if (a === '--') { optsEnded = true; i++; continue; }
          if (a === '--split-string' || a.startsWith('--split-string=')) {
            throw new Error(`Refusing 'env -S' split-string invocation in configuration ('${rawSpec}'): invoke the target binary directly (INV-04).`);
          }
          if (ENV_VALUE_FLAGS.has(a)) { i += 2; continue; }
          if (a.startsWith('--')) { i++; continue; }
          if (a.startsWith('-')) {
            let takesNext = false;
            for (let k = 1; k < a.length; k++) {
              const ch = a[k];
              if (ch === 'S') {
                throw new Error(`Refusing 'env -S' split-string invocation in configuration ('${rawSpec}'): invoke the target binary directly (INV-04).`);
              }
              if (ch === 'u' || ch === 'C' || ch === 'P' || ch === 'a') {
                takesNext = k === a.length - 1;
                break;
              }
            }
            i += takesNext ? 2 : 1;
            continue;
          }
        }
        if (a.includes('=')) { i++; continue; }
        break;
      }
      if (i >= curArgs.length) return;
      curFile = curArgs[i];
      curArgs = curArgs.slice(i + 1);
      continue;
    }
    if (WRAPPER_EXECUTABLES.has(base) || base === 'nice' || base === 'timeout') {
      let i = 0;
      while (i < curArgs.length) {
        const a = curArgs[i];
        if (a === '--') { i++; break; }
        if (base === 'nice' && (a === '-n' || a === '--adjustment')) { i += 2; continue; }
        if (base === 'timeout' && (a === '-k' || a === '-s' || a === '--kill-after' || a === '--signal')) { i += 2; continue; }
        if (a.startsWith('-')) { i++; continue; }
        break;
      }
      if (base === 'timeout') i++; // always skip duration positional even after --
      if (i >= curArgs.length) return;
      curFile = curArgs[i];
      curArgs = curArgs.slice(i + 1);
      continue;
    }
    return;
  }
  throw new Error(`Refusing deeply nested wrapper invocation in configuration ('${rawSpec}'): invoke the target binary directly (INV-04).`);
}

export function parseCommandArgv(cmdSpec, { platform = process.platform } = {}) {
  if (Array.isArray(cmdSpec)) {
    if (cmdSpec.length === 0 || !cmdSpec.every((item) => typeof item === 'string')) {
      throw new Error('Configured command argv array must contain only strings with at least an executable name.');
    }
    if (!cmdSpec[0].trim() || cmdSpec.some((s) => /[\r\n\0]/.test(s))) {
      throw new Error('Configured command argv array contains an empty executable or forbidden control characters.');
    }
    assertNotShellInvocation(cmdSpec[0], cmdSpec.slice(1), cmdSpec.join(' '));
    return { file: cmdSpec[0], args: cmdSpec.slice(1) };
  }

  if (typeof cmdSpec !== 'string' || !cmdSpec.trim()) {
    throw new Error('Configured command must be a non-empty string or argv array.');
  }
  if (/[\r\n\0]/.test(cmdSpec)) {
    throw new Error(`Refusing shell compound command in configuration ('${cmdSpec}'): control characters are not allowed.`);
  }

  const tokens = [];
  let current = '';
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < cmdSpec.length; i++) {
    const ch = cmdSpec[i];
    const next = cmdSpec[i + 1];

    if (inSingle) {
      if (ch === "'") inSingle = false;
      else current += ch;
      continue;
    }

    if (inDouble) {
      if (ch === '\\' && (next === '"' || next === '\\' || next === '$' || next === '`')) {
        current += next;
        i++;
        continue;
      }
      if (ch === '`') {
        throw new Error(`Refusing shell compound command in configuration ('${cmdSpec}'): backtick substitution is not allowed.`);
      }
      if (ch === '$' && next === '(') {
        throw new Error(`Refusing shell compound command in configuration ('${cmdSpec}'): command substitution $() is not allowed.`);
      }
      if (ch === '"') inDouble = false;
      else current += ch;
      continue;
    }

    if (platform !== 'win32' && ch === '\\' && next !== undefined) {
      current += next;
      hasToken = true;
      i++;
      continue;
    }

    if (ch === "'") { inSingle = true; hasToken = true; continue; }
    if (ch === '"') { inDouble = true; hasToken = true; continue; }
    if (';|&<>`\n\r'.includes(ch) || (ch === '$' && next === '(')) {
      throw new Error(`Refusing shell compound command in configuration ('${cmdSpec}'): specify a single executable command or argv array without shell operators.`);
    }
    if (ch === ' ' || ch === '\t') {
      if (hasToken) { tokens.push(current); current = ''; hasToken = false; }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (inSingle || inDouble) throw new Error(`Unterminated quote in configured command ('${cmdSpec}').`);
  if (hasToken) tokens.push(current);
  if (tokens.length === 0 || !tokens[0]) throw new Error('Configured command resolved to empty executable.');
  assertNotShellInvocation(tokens[0], tokens.slice(1), cmdSpec);
  return { file: tokens[0], args: tokens.slice(1) };
}

export function resolveWindowsNodeBin(file, args, cwd, platform = process.platform, execPath = process.execPath) {
  if (platform !== 'win32') return { file, args };
  const norm = file.replace(/\\/g, '/');
  if (norm === 'npm') {
    const envNpm = process.env.npm_execpath;
    if (envNpm && /^npm(?:-cli)?\.c?js$/i.test(path.basename(envNpm)) && fileExists(envNpm)) {
      return { file: execPath, args: [envNpm, ...args] };
    }
    const bundledNpm = path.join(path.dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (fileExists(bundledNpm)) return { file: execPath, args: [bundledNpm, ...args] };
  }
  if (norm.startsWith('./node_modules/.bin/') || norm.startsWith('node_modules/.bin/')) {
    const absBin = path.resolve(cwd || process.cwd(), norm);
    const cmdShim = `${absBin}.cmd`;
    if (fileExists(cmdShim)) {
      const m = (readFileSafe(cmdShim) || '').match(/"%dp0%\\([^"]+\.[cm]?js)"/i);
      if (m) {
        const jsEntry = path.resolve(path.dirname(cmdShim), m[1].replace(/\\/g, path.sep));
        if (fileExists(jsEntry)) return { file: execPath, args: [jsEntry, ...args] };
      }
    }
  }
  return { file, args };
}

export function runConfiguredCommand(cmdSpec, options = {}) {
  const parsed = parseCommandArgv(cmdSpec);
  const { file, args } = resolveWindowsNodeBin(parsed.file, parsed.args, options.cwd);
  const childEnv = { ...(options.env || process.env) };
  if (!options.env) { delete childEnv.NODE_TEST_CONTEXT; delete childEnv.NODE_V8_COVERAGE; }
  return execFileSync(file, args, { maxBuffer: GIT_MAX_BUFFER, ...options, env: childEnv, shell: false });
}
