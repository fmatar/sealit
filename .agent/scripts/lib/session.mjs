import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EMPTY_TREE_SHA,
  assertNoSymlinkAncestors,
  computeContentTreeSha,
  fileExists,
  getCurrentGitBranch,
  gitExec,
  gitOutput,
  hasDirtyNonGovernanceFiles,
  normalizeTicketId,
  readBlobs,
  readFileSafe,
  resolveEffectiveDiffBase,
  resolveGitCommonRepoRoot,
  resolveRange,
  withFileLock,
  writeFileAtomic
} from './git.mjs';
import { stableJson } from './io.mjs';

const DEFAULT_SCRIPTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function computeKernelDigest(scriptsDir = null) {
  const baseDir = path.resolve(scriptsDir || DEFAULT_SCRIPTS_DIR);
  const hash = crypto.createHash('sha256');
  const collect = (dir, prefix = '') => {
    if (!fileExists(dir)) return [];
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...collect(full, rel));
      else if (entry.isFile() && /\.[cm]?js$/i.test(entry.name)) out.push([rel, full]);
    }
    return out;
  };
  const files = collect(baseDir).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  for (const [rel, full] of files) {
    hash.update(`file:${rel}\0`);
    hash.update(fs.readFileSync(full));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function resolveSessionPaths(repoRoot = '.') {
  const commonRoot = resolveGitCommonRepoRoot(repoRoot);
  return {
    sessionPath: path.join(commonRoot, '.agent', '.sealit-session.json'),
    lockPath: path.join(commonRoot, '.agent', '.sealit-session.lock')
  };
}

export function readSessionStore(repoRoot = '.') {
  const { sessionPath } = resolveSessionPaths(repoRoot);
  if (!fileExists(sessionPath)) {
    return { activeSessionId: null, sessions: {} };
  }
  const raw = fs.readFileSync(sessionPath, 'utf8').trim();
  if (!raw) return { activeSessionId: null, sessions: {} };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const corruptErr = new Error(`Corrupted session store at '${sessionPath}': ${err.message}`);
    corruptErr.code = 'SESSION_CORRUPT';
    throw corruptErr;
  }
  if (parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object') {
    return {
      activeSessionId: parsed.activeSessionId !== undefined && parsed.activeSessionId !== null ? String(parsed.activeSessionId) : null,
      sessions: parsed.sessions
    };
  }
  if (parsed && typeof parsed === 'object' && parsed.issueId !== undefined) {
    const id = String(normalizeTicketId(parsed.issueId) || parsed.issueId);
    return {
      activeSessionId: id,
      sessions: { [id]: parsed }
    };
  }
  return { activeSessionId: null, sessions: {} };
}

export function readActiveSession(repoRoot = '.', targetBranch = null) {
  const store = readSessionStore(repoRoot);
  const branch = targetBranch || getCurrentGitBranch(repoRoot);
  const entries = Object.values(store.sessions || {});
  if (branch) {
    const byBranch = entries.filter((s) => s && s.active !== false && s.branch === branch);
    if (byBranch.length > 0) {
      const preferred = byBranch.find((s) => String(normalizeTicketId(s.issueId) || s.issueId) === store.activeSessionId);
      return preferred || byBranch[byBranch.length - 1];
    }
  }
  if (store.activeSessionId && store.sessions[store.activeSessionId] && store.sessions[store.activeSessionId].active !== false) {
    if (!branch) return store.sessions[store.activeSessionId];
  }
  return null;
}

export function writeActiveSession(repoRoot, updater) {
  const { sessionPath, lockPath } = resolveSessionPaths(repoRoot);
  return withFileLock(lockPath, () => {
    const current = readSessionStore(repoRoot);
    const updated = updater(structuredClone(current)) || current;
    writeFileAtomic(sessionPath, JSON.stringify(updated, null, 2) + '\n', 0o600);
    return updated;
  });
}

export function computeTreeHash({
  repoRoot = '.',
  modulePath = '.',
  checkType = '',
  baseBranch = null,
  modulePolicy = null,
  precomputed = null,
  kernelDir = null
} = {}) {
  const absRoot = path.resolve(repoRoot);
  const hash = crypto.createHash('sha256');
  const kernelDigest = computeKernelDigest(kernelDir);
  const policySig = modulePolicy ? stableJson(modulePolicy) : '';
  const nodeMajor = String(process.versions?.node || process.version || '').replace(/^v/, '').split('.')[0] || '';
  hash.update(`kernel:${kernelDigest}\nmodule:${modulePath}\nnodeMajor:${nodeMajor}\ncheckType:${checkType}\npolicy:${policySig}\n`);

  const range = precomputed?.range || resolveRange({ baseBranch, head: 'HEAD', repoRoot: absRoot });
  const dirty = precomputed?.cleanTree === true ? false : hasDirtyNonGovernanceFiles(absRoot, { allowAuditChain: true });
  if (!range.headSha || dirty) {
    return { hash: hash.digest('hex'), cacheable: false };
  }
  const treeSha = precomputed?.treeSha || computeContentTreeSha(range.headSha, absRoot);
  const baseTreeSha =
    precomputed?.baseTreeSha ||
    (!range.baseSha || range.baseSha === EMPTY_TREE_SHA ? 'empty' : computeContentTreeSha(range.baseSha, absRoot));
  if (!treeSha || !baseTreeSha) return { hash: hash.digest('hex'), cacheable: false };
  hash.update(`baseTree:${baseTreeSha}\ntree:${treeSha}\n`);
  return { hash: hash.digest('hex'), cacheable: true };
}

function resolveGateCachePaths(repoRoot = '.') {
  const cacheDir = path.join(resolveGitCommonRepoRoot(repoRoot), '.agent', '.cache');
  return {
    cachePath: path.join(cacheDir, 'gate-cache.json'),
    lockPath: path.join(cacheDir, '.gate-cache.lock')
  };
}

export function isTrackedGateCache(repoRoot = '.') {
  const absRoot = path.resolve(repoRoot);
  const res = gitExec(['ls-files', '--', ':(icase).agent/.cache'], absRoot);
  if (res.error || res.status !== 0) return false;
  return Boolean(String(res.stdout || '').trim());
}

function parseConfigLevel(raw) {
  if (raw === null || raw === undefined) return null;
  try {
    const p = JSON.parse(raw);
    return Number.isInteger(p?.level) && p.level >= 0 && p.level <= 3 ? p.level : 3;
  } catch {
    return 3;
  }
}

export function readEffectiveRepoLevel(repoRoot = '.', { targetSha = null, baseBranch = null } = {}) {
  const absRoot = path.resolve(repoRoot);
  const levels = [];
  const wtRaw = readFileSafe(path.join(absRoot, '.agent/sealit-config.json')) ?? readFileSafe(path.join(absRoot, '.agent/sdlc-config.json'));
  if (wtRaw !== null) levels.push(parseConfigLevel(wtRaw));
  const effBase = resolveEffectiveDiffBase(baseBranch, absRoot);
  const headCommit = (gitOutput(['rev-parse', '--verify', '-q', 'HEAD^{commit}'], absRoot) || '').trim();
  const resolvedTarget = targetSha ? (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${targetSha}^{commit}`], absRoot) || '').trim() : '';
  let baseTip = '';
  for (const cand of [`origin/${effBase}`, effBase]) {
    const sha = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${cand}^{commit}`], absRoot) || '').trim();
    if (sha) { baseTip = sha; break; }
  }
  const mb = baseTip && (resolvedTarget || headCommit)
    ? (gitOutput(['merge-base', '--end-of-options', baseTip, resolvedTarget || headCommit], absRoot) || '').trim()
    : '';
  const commits = [...new Set([headCommit, resolvedTarget, baseTip, mb].filter(Boolean))];
  if (commits.length > 0) {
    const specs = commits.flatMap((c) => [`${c}:.agent/sealit-config.json`, `${c}:.agent/sdlc-config.json`, `${c}:.github/workflows/sealit-check.yml`]);
    const blobs = readBlobs(specs, absRoot);
    for (const c of commits) {
      const cRaw = blobs.get(`${c}:.agent/sealit-config.json`) ?? blobs.get(`${c}:.agent/sdlc-config.json`);
      if (cRaw !== null && cRaw !== undefined) levels.push(parseConfigLevel(cRaw));
    }
    if (levels.length === 0 && (fileExists(path.join(absRoot, '.github/workflows/sealit-check.yml')) || commits.some((c) => blobs.get(`${c}:.github/workflows/sealit-check.yml`) !== null))) {
      return 0;
    }
  } else if (levels.length === 0 && fileExists(path.join(absRoot, '.github/workflows/sealit-check.yml'))) {
    return 0;
  }
  return levels.length > 0 ? Math.max(...levels) : 3;
}

export function readGateCache(repoRoot = '.', moduleName = 'root', treeHash = '') {
  if (!treeHash || isTrackedGateCache(repoRoot)) return null;
  const commonRoot = resolveGitCommonRepoRoot(repoRoot);
  const { cachePath } = resolveGateCachePaths(repoRoot);
  try {
    assertNoSymlinkAncestors(commonRoot, path.dirname(cachePath));
    const st = fs.lstatSync(cachePath, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.isSymbolicLink()) return null;
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    return parsed?.entries?.[`${moduleName}:${treeHash}`] ?? null;
  } catch {
    return null;
  }
}

export function writeGateCache(repoRoot = '.', moduleName = 'root', treeHash = '', value = {}) {
  if (!treeHash) return;
  const { cachePath, lockPath } = resolveGateCachePaths(repoRoot);
  withFileLock(lockPath, () => {
    let existing = { entries: {} };
    if (fileExists(cachePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
        if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') {
          existing = parsed;
        }
      } catch {
        existing = { entries: {} };
      }
    }
    existing.entries[`${moduleName}:${treeHash}`] = {
      ...value,
      cachedAt: new Date().toISOString()
    };
    const keys = Object.keys(existing.entries);
    if (keys.length > 200) {
      keys.sort((a, b) => String(existing.entries[a]?.cachedAt || '').localeCompare(String(existing.entries[b]?.cachedAt || '')));
      for (const oldKey of keys.slice(0, keys.length - 200)) delete existing.entries[oldKey];
    }
    writeFileAtomic(cachePath, JSON.stringify(existing, null, 2) + '\n');
  });
}
