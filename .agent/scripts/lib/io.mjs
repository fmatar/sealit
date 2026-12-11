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

export function assertNoSymlinkAncestors(baseRoot, targetPath) {
  const absBase = path.resolve(baseRoot);
  const absTarget = path.resolve(targetPath);
  if (absTarget !== absBase && !absTarget.startsWith(absBase + path.sep)) {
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
      if (realCheck !== realBase && !realCheck.startsWith(realBase + path.sep)) {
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

export function withFileLock(lockPath, fn, { timeoutMs = 5000, staleMs = 30000 } = {}) {
  const absLock = path.resolve(lockPath);
  fs.mkdirSync(path.dirname(absLock), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  while (Date.now() <= deadline) {
    try {
      const payload = JSON.stringify({ pid: process.pid, createdAt: Date.now() });
      fs.writeFileSync(absLock, payload, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      acquired = true;
      break;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      try {
        let stale = false;
        try {
          const parsed = JSON.parse(fs.readFileSync(absLock, 'utf8'));
          stale = !isPidAlive(parsed?.pid) || Date.now() - Number(parsed?.createdAt || 0) > staleMs;
        } catch {
          stale = Date.now() - fs.statSync(absLock).mtimeMs > staleMs;
        }
        if (stale) {
          const reclaimPath = `${absLock}.reclaim.${process.pid}.${Date.now()}`;
          fs.renameSync(absLock, reclaimPath);
          fs.unlinkSync(reclaimPath);
          continue;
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
      fs.unlinkSync(absLock);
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

export function parseCommandArgv(cmdSpec) {
  if (Array.isArray(cmdSpec)) {
    const cleaned = cmdSpec.map((item) => String(item));
    if (cleaned.length === 0 || !cleaned[0].trim()) {
      throw new Error('Configured command argv array must contain at least an executable name.');
    }
    return { file: cleaned[0], args: cleaned.slice(1) };
  }

  if (typeof cmdSpec !== 'string' || !cmdSpec.trim()) {
    throw new Error('Configured command must be a non-empty string or argv array.');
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

    if (ch === '\\' && next !== undefined) {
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
  return { file: tokens[0], args: tokens.slice(1) };
}

export function runConfiguredCommand(cmdSpec, options = {}) {
  const { file, args } = parseCommandArgv(cmdSpec);
  const childEnv = { ...(options.env || process.env) };
  if (!options.env) { delete childEnv.NODE_TEST_CONTEXT; delete childEnv.NODE_V8_COVERAGE; }
  return execFileSync(file, args, { maxBuffer: GIT_MAX_BUFFER, ...options, env: childEnv, shell: false });
}
