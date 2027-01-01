import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  GIT_MAX_BUFFER,
  assertNoSymlinkAncestors,
  fileExists,
  normalizeTicketId,
  parseCommandArgv,
  parseEnvFile,
  parseTicketId,
  readFileSafe,
  resolveInsideRepo,
  runConfiguredCommand,
  sameShaPrefix,
  withFileLock,
  writeFileAtomic
} from './io.mjs';

export {
  GIT_MAX_BUFFER,
  assertNoSymlinkAncestors,
  fileExists,
  normalizeTicketId,
  parseCommandArgv,
  parseEnvFile,
  parseTicketId,
  readFileSafe,
  resolveInsideRepo,
  runConfiguredCommand,
  sameShaPrefix,
  withFileLock,
  writeFileAtomic
};

export const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const EMPTY_BLOB_SHA = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';
const MAX_SYNTHETIC_DIFF_BYTES = 16 * 1024 * 1024;

export const TRUE_BINARY_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|ico|bmp|tiff?|avif|mp[34]|mov|avi|mkv|wav|ogg|flac|woff2?|ttf|otf|eot|pdf|zip|tar|gz|tgz|bz2|xz|7z|rar|wasm|pyc|class|jar|so|dylib|dll|exe|bin|sqlite3?|db)$/i;

export class ChangeSetParseError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ChangeSetParseError';
    this.code = 'CHANGESET_PARSE_ERROR';
  }
}

const STRIPPED_GIT_ENV_KEYS = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_EXTERNAL_DIFF', 'GIT_DIFF_OPTS',
  'GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS'
];

export function cleanGitEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const k of STRIPPED_GIT_ENV_KEYS) delete env[k];
  return env;
}

export function gitExecBuffer(args, repoRoot = '.', input = undefined) {
  const absRoot = path.resolve(repoRoot);
  const res = spawnSync('git', ['-C', absRoot, '-c', 'core.quotepath=false', ...args], {
    cwd: absRoot, env: cleanGitEnv(), input, maxBuffer: GIT_MAX_BUFFER
  });
  return {
    status: res.status,
    stdout: Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout || '', 'utf8'),
    stderr: Buffer.isBuffer(res.stderr) ? res.stderr.toString('utf8') : res.stderr || '',
    error: res.error || null
  };
}

export function gitExec(args, repoRoot = '.') {
  const res = gitExecBuffer(args, repoRoot);
  return { status: res.status, stdout: res.stdout.toString('utf8'), stderr: res.stderr, error: res.error };
}

export function gitOutput(args, repoRoot = '.') {
  const res = gitExec(args, repoRoot);
  if (res.error || res.status !== 0) return null;
  return res.stdout;
}

export function resolveGitToplevel(cwd = '.') {
  const absCwd = path.resolve(cwd);
  const top = (gitOutput(['rev-parse', '--show-toplevel'], absCwd) || '').trim();
  return top ? path.resolve(top) : absCwd;
}

export function resolveGitCommonRepoRoot(repoRoot = '.') {
  const absRoot = path.resolve(repoRoot);
  try {
    const dotGit = path.join(absRoot, '.git');
    if (fs.lstatSync(dotGit).isDirectory() && !fileExists(path.join(dotGit, 'commondir'))) return absRoot;
  } catch {}
  const commonRaw = (gitOutput(['rev-parse', '--git-common-dir'], absRoot) || '').trim();
  if (!commonRaw) return absRoot;
  const absCommon = path.resolve(absRoot, commonRaw);
  if (path.basename(absCommon) === '.git') {
    return path.dirname(absCommon);
  }
  return absRoot;
}

export function resolveGitHooksDir(repoRoot = '.') {
  const absRoot = path.resolve(repoRoot);
  const hooksRaw = (gitOutput(['rev-parse', '--git-path', 'hooks'], absRoot) || '').trim();
  if (hooksRaw) return path.resolve(absRoot, hooksRaw);
  return path.join(resolveGitCommonRepoRoot(absRoot), '.git', 'hooks');
}

function readGitRefsMap(repoRoot = '.') {
  const map = new Map();
  const out = gitOutput(['show-ref', '--head'], repoRoot) || '';
  for (const line of out.split('\n')) {
    const idx = line.indexOf(' ');
    if (idx > 0) map.set(line.slice(idx + 1).trim(), line.slice(0, idx).trim());
  }
  return map;
}

export function getCurrentGitBranch(repoRoot = '.') {
  try {
    const dotGit = path.resolve(repoRoot, '.git');
    if (fs.lstatSync(dotGit).isDirectory()) {
      const headRaw = (readFileSafe(path.join(dotGit, 'HEAD')) || '').trim();
      if (headRaw.startsWith('ref: refs/heads/')) {
        const branch = headRaw.slice('ref: refs/heads/'.length).trim();
        if (branch) return branch;
      } else if (/^[0-9a-f]{40,64}$/i.test(headRaw)) {
        return 'HEAD';
      }
    }
  } catch {}
  return (
    gitOutput(['symbolic-ref', '-q', '--short', 'HEAD'], repoRoot) ||
    gitOutput(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot) ||
    ''
  ).trim();
}

export function hasBranch(branchName, repoRoot = '.', refsMap = null) {
  const cleanBranch = String(branchName || '').trim();
  if (!cleanBranch) return false;
  const refs = refsMap || readGitRefsMap(repoRoot);
  if (refs.has(`refs/heads/${cleanBranch}`) || refs.has(`refs/remotes/origin/${cleanBranch}`)) return true;
  for (const ref of refs.keys()) {
    if (ref.startsWith('refs/remotes/')) {
      const rest = ref.slice('refs/remotes/'.length);
      const slash = rest.indexOf('/');
      if (slash > 0 && rest.slice(slash + 1) === cleanBranch) return true;
    }
  }
  return false;
}

export function readConfiguredBranching(repoRoot = '.', commitRef = null) {
  try {
    const raw = commitRef
      ? readBlobs([`${commitRef}:.agent/sealit-config.json`], repoRoot).get(`${commitRef}:.agent/sealit-config.json`) ?? null
      : readFileSafe(path.resolve(repoRoot, '.agent/sealit-config.json'));
    if (!raw) return null;
    const b = JSON.parse(raw)?.branching;
    return b === 'trunk' || b === 'gitflow' ? b : null;
  } catch {
    return null;
  }
}

export function hasDevelopBranch(repoRoot = '.', commitRef = null) {
  if (readConfiguredBranching(repoRoot, commitRef) === 'trunk') return false;
  return hasBranch('develop', repoRoot);
}

export function resolveDefaultBaseBranch(repoRoot = '.', refsMap = null) {
  const refs = refsMap || readGitRefsMap(repoRoot);
  if (readConfiguredBranching(repoRoot) !== 'trunk' && hasBranch('develop', repoRoot, refs)) return 'develop';
  if (hasBranch('main', repoRoot, refs)) return 'main';
  if (refs.has('refs/remotes/origin/HEAD')) {
    const originHead = (gitOutput(['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'], repoRoot) || '').trim();
    if (originHead.startsWith('origin/')) {
      const target = originHead.slice('origin/'.length).trim();
      if (target) return target;
    }
  }
  if (hasBranch('master', repoRoot, refs)) return 'master';
  return 'main';
}

export const CI_BRANCH_ENV_KEYS = Object.freeze([
  'GITHUB_ACTIONS', 'GITHUB_BASE_REF', 'GITHUB_REF', 'GITHUB_REF_NAME', 'GITHUB_REF_TYPE', 'GITHUB_HEAD_REF',
  'GITLAB_CI', 'CI_MERGE_REQUEST_TARGET_BRANCH_NAME', 'CI_MERGE_REQUEST_SOURCE_BRANCH_NAME', 'CI_COMMIT_BRANCH', 'CI_COMMIT_REF_NAME', 'CI_COMMIT_TAG',
  'BITBUCKET_BUILD_NUMBER', 'BITBUCKET_PR_DESTINATION_BRANCH', 'BITBUCKET_BRANCH',
  'TF_BUILD', 'SYSTEM_PULLREQUEST_TARGETBRANCH', 'SYSTEM_PULLREQUEST_SOURCEBRANCH', 'BUILD_SOURCEBRANCH', 'BUILD_SOURCEBRANCHNAME'
]);

function cleanCiBranchRef(raw) {
  const cleaned = String(raw || '').trim().replace(/^refs\/heads\//, '').trim();
  return !cleaned || cleaned.startsWith('refs/') || cleaned.startsWith('-') ? '' : cleaned;
}

export function readCiTargetBranch(env = process.env) {
  if (env.GITHUB_ACTIONS === 'true' && env.GITHUB_BASE_REF) return cleanCiBranchRef(env.GITHUB_BASE_REF);
  if (env.GITLAB_CI === 'true' && env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME) return cleanCiBranchRef(env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME);
  if (env.BITBUCKET_BUILD_NUMBER && env.BITBUCKET_PR_DESTINATION_BRANCH) return cleanCiBranchRef(env.BITBUCKET_PR_DESTINATION_BRANCH);
  if ((env.TF_BUILD === 'True' || env.TF_BUILD === 'true') && env.SYSTEM_PULLREQUEST_TARGETBRANCH) return cleanCiBranchRef(env.SYSTEM_PULLREQUEST_TARGETBRANCH);
  return '';
}

function readCiCurrentBranch(env = process.env) {
  if (env.GITHUB_ACTIONS === 'true') {
    if (env.GITHUB_REF) return cleanCiBranchRef(env.GITHUB_REF);
    if (env.GITHUB_REF_TYPE === 'tag') return '';
    if (env.GITHUB_REF_NAME) return cleanCiBranchRef(env.GITHUB_REF_NAME);
  }
  if (env.GITLAB_CI === 'true') {
    if (env.CI_COMMIT_TAG) return '';
    return cleanCiBranchRef(env.CI_MERGE_REQUEST_SOURCE_BRANCH_NAME || env.CI_COMMIT_BRANCH || env.CI_COMMIT_REF_NAME);
  }
  if (env.BITBUCKET_BUILD_NUMBER && env.BITBUCKET_BRANCH) return cleanCiBranchRef(env.BITBUCKET_BRANCH);
  if (env.TF_BUILD === 'True' || env.TF_BUILD === 'true') {
    return cleanCiBranchRef(env.SYSTEM_PULLREQUEST_SOURCEBRANCH || env.BUILD_SOURCEBRANCH);
  }
  return '';
}

export function resolveEffectiveDiffBase(baseBranch = null, repoRoot = '.', refsMap = null, curBranchOverride = null) {
  if (baseBranch && String(baseBranch).trim()) return String(baseBranch).trim();
  const ciTarget = readCiTargetBranch();
  if (ciTarget) return ciTarget;
  let curBranch = curBranchOverride !== null ? String(curBranchOverride).trim() : getCurrentGitBranch(repoRoot);
  if (curBranch === 'HEAD') {
    const ciBranch = readCiCurrentBranch();
    if (ciBranch) curBranch = ciBranch;
  }
  const refs = refsMap || readGitRefsMap(repoRoot);
  if (curBranch === 'develop' && hasBranch('main', repoRoot, refs)) return 'main';
  if ((curBranch === 'main' || curBranch === 'master') && hasBranch(curBranch, repoRoot, refs)) return curBranch;
  return resolveDefaultBaseBranch(repoRoot, refs);
}

export function resolveRange({ baseBranch = null, head = 'HEAD', branchHint = null, repoRoot = '.' } = {}) {
  const refs = readGitRefsMap(repoRoot);
  const rawBranch = branchHint !== null ? String(branchHint).trim() : head === 'HEAD' ? getCurrentGitBranch(repoRoot) : '';
  const curBranch = rawBranch === 'HEAD' ? readCiCurrentBranch() || 'HEAD' : rawBranch;
  const effectiveBase = resolveEffectiveDiffBase(baseBranch, repoRoot, refs, curBranch);
  const headSha =
    head === 'HEAD'
      ? refs.get('HEAD') || (gitOutput(['rev-parse', '--verify', '-q', 'HEAD^{commit}'], repoRoot) || '').trim() || null
      : (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${head}^{commit}`], repoRoot) || '').trim() || null;
  if (!headSha) return { effectiveBase, baseSha: EMPTY_TREE_SHA, headSha: null };
  for (const candidate of [`origin/${effectiveBase}`, effectiveBase]) {
    let refSha = refs.get(`refs/remotes/${candidate}`) || refs.get(`refs/heads/${candidate}`) || '';
    if (!refSha && !candidate.startsWith('origin/')) {
      refSha = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${candidate}^{commit}`], repoRoot) || '').trim();
    }
    if (!refSha) continue;
    const isPushOnBase = refSha === headSha && head === 'HEAD' && !readCiTargetBranch() && (curBranch === effectiveBase || curBranch === 'HEAD');
    if (isPushOnBase) {
      const parentSha = (gitOutput(['rev-parse', '--verify', '-q', `${headSha}~1^{commit}`], repoRoot) || '').trim();
      return { effectiveBase, baseSha: parentSha || EMPTY_TREE_SHA, headSha };
    }
    if (refSha === headSha) return { effectiveBase, baseSha: headSha, headSha };
    const mb = (gitOutput(['merge-base', '--end-of-options', refSha, headSha], repoRoot) || '').trim();
    return { effectiveBase, baseSha: mb || EMPTY_TREE_SHA, headSha };
  }
  const parentSha = (gitOutput(['rev-parse', '--verify', '-q', `${headSha}~1^{commit}`], repoRoot) || '').trim();
  return { effectiveBase, baseSha: parentSha || EMPTY_TREE_SHA, headSha };
}

export function unquoteGitPath(raw) {
  const trimmed = String(raw || '').trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    const inner = trimmed.slice(1, -1);
    const bytes = [];
    for (let i = 0; i < inner.length; i++) {
      if (inner[i] === '\\' && i + 1 < inner.length) {
        const oct = inner.slice(i + 1).match(/^[0-7]{3}/);
        if (oct) {
          bytes.push(parseInt(oct[0], 8));
          i += 3;
          continue;
        }
        const ch = inner[++i];
        const mapped = ch === 't' ? '\t' : ch === 'n' ? '\n' : ch === 'r' ? '\r' : ch === 'b' ? '\b' : ch === 'f' ? '\f' : ch;
        bytes.push(...Buffer.from(mapped, 'utf8'));
      } else {
        bytes.push(...Buffer.from(inner[i], 'utf8'));
      }
    }
    return Buffer.from(bytes).toString('utf8');
  }
  return trimmed;
}

export function readBlobs(specs = [], repoRoot = '.') {
  const out = new Map();
  if (!Array.isArray(specs) || specs.length === 0) return out;
  const uniqueValid = [...new Set(specs.filter((s) => typeof s === 'string' && s && !s.includes('\n') && !s.includes('\0')))];
  for (const s of specs) out.set(s, null);
  if (uniqueValid.length === 0) return out;
  const res = gitExecBuffer(['cat-file', '--batch'], repoRoot, Buffer.from(`${uniqueValid.join('\n')}\n`, 'utf8'));
  if (res.error || res.status !== 0) throw new Error(`git cat-file --batch failed: ${res.stderr || res.error?.message}`);
  const buf = res.stdout;
  let pos = 0;
  for (const spec of uniqueValid) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl === -1) break;
    const hdr = buf.subarray(pos, nl).toString('utf8');
    pos = nl + 1;
    if (hdr.endsWith(' missing') || /^[0-9a-f]{40,64}\s+submodule$/i.test(hdr)) continue;
    const m = hdr.match(/^([0-9a-f]{40,64})\s+(\S+)\s+(\d+)$/i);
    if (!m) throw new Error(`Malformed cat-file --batch header: ${hdr}`);
    const size = Number(m[3]);
    const body = buf.subarray(pos, pos + size);
    pos += size + 1;
    if (m[2] === 'blob') out.set(spec, body.toString('utf8'));
  }
  return out;
}

export function listTree(sha, prefix = '', repoRoot = '.') {
  const cleanSha = String(sha || '').trim();
  if (!cleanSha) return [];
  const res = gitExecBuffer(['ls-tree', '-r', '-z', '--name-only', '--full-tree', '--end-of-options', cleanSha], repoRoot);
  if (res.error || res.status !== 0) return [];
  const normPrefix = String(prefix || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  return res.stdout
    .toString('utf8')
    .split('\0')
    .filter((p) => p && (!normPrefix || p === normPrefix || p.startsWith(`${normPrefix}/`)))
    .sort();
}

function parsePatchSections(rawDiff, knownPaths) {
  const patches = new Map();
  const renames = new Map();
  if (!rawDiff) return { patches, renames };
  for (const section of String(rawDiff).replace(/\r\n/g, '\n').split(/(?=^diff --git )/m)) {
    if (!section.startsWith('diff --git ')) continue;
    const nl = section.indexOf('\n');
    const hdr = nl === -1 ? section : section.slice(0, nl);
    const plusMatch = section.match(/^\+\+\+ (?:"b\/(.+?)"|b\/(.+))$/m);
    const renFromMatch = section.match(/^rename from (.+)$/m);
    const renMatch = section.match(/^rename to (.+)$/m);
    let cleanPath = null;
    if (plusMatch) cleanPath = plusMatch[1] ? unquoteGitPath(`"${plusMatch[1]}"`) : plusMatch[2].trim();
    else if (renMatch) cleanPath = unquoteGitPath(renMatch[1]);
    else {
      for (const kp of knownPaths) {
        if (hdr === `diff --git a/${kp} b/${kp}`) { cleanPath = kp; break; }
      }
      if (!cleanPath) {
        const q = hdr.match(/ "b\/((?:\\.|[^"\\])+)"$/);
        if (q) cleanPath = unquoteGitPath(`"${q[1]}"`);
      }
    }
    if (!cleanPath) continue;
    cleanPath = cleanPath.replace(/\\/g, '/').replace(/^\.\//, '');
    if (renFromMatch && renMatch) {
      renames.set(cleanPath, unquoteGitPath(renFromMatch[1]).replace(/\\/g, '/').replace(/^\.\//, ''));
    }
    const prev = patches.get(cleanPath);
    patches.set(cleanPath, prev ? `${prev}\n${section}` : section);
  }
  return { patches, renames };
}

function synthesizeUntrackedPatch(relFile, absFile) {
  if (TRUE_BINARY_EXT_RE.test(relFile)) return `diff --git a/${relFile} b/${relFile}\nBinary files /dev/null and b/${relFile} differ`;
  const st = fs.lstatSync(absFile);
  if (st.isSymbolicLink()) return `diff --git a/${relFile} b/${relFile}\nnew file mode 120000\n--- /dev/null\n+++ b/${relFile}\n@@ -0,0 +1 @@\n+${fs.readlinkSync(absFile)}`;
  if (!st.isFile() || st.size === 0) return `diff --git a/${relFile} b/${relFile}\nnew file mode 100644`;
  if (st.size > MAX_SYNTHETIC_DIFF_BYTES) throw new ChangeSetParseError(`File '${relFile}' exceeds ${MAX_SYNTHETIC_DIFF_BYTES} bytes.`);
  const rawBuf = fs.readFileSync(absFile);
  if (rawBuf.includes(0)) return `diff --git a/${relFile} b/${relFile}\nBinary files /dev/null and b/${relFile} differ`;
  const lines = rawBuf.toString('utf8').replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  return `diff --git a/${relFile} b/${relFile}\n--- /dev/null\n+++ b/${relFile}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}`;
}

export function readChangeSet({ baseSha, headSha = null, source = 'commit', repoRoot = '.', _rawPatchOverride = undefined } = {}) {
  const effBase = String(baseSha || EMPTY_TREE_SHA).trim();
  if (source !== 'commit' && source !== 'worktree') throw new ChangeSetParseError(`Invalid ChangeSet source '${source}'.`);
  if (source === 'commit') {
    const effHead = String(headSha || '').trim();
    if (!effHead || effBase === effHead) return { source, baseSha: effBase, headSha: effHead || null, paths: [], entries: [], patches: new Map(), renames: new Map() };
    const rawRes = gitExecBuffer(['diff-tree', '-r', '-z', '--raw', '--no-renames', '--end-of-options', effBase, effHead], repoRoot);
    if (rawRes.error || rawRes.status !== 0) throw new ChangeSetParseError(`diff-tree --raw failed: ${rawRes.stderr}`);
    const patchRes = _rawPatchOverride !== undefined ? { status: 0, stdout: Buffer.from(_rawPatchOverride, 'utf8'), stderr: '', error: null } : gitExecBuffer(['diff-tree', '-r', '-p', '-U0', '-M', '--no-ext-diff', '--no-textconv', '--end-of-options', effBase, effHead], repoRoot);
    if (patchRes.error || patchRes.status !== 0) throw new ChangeSetParseError(`diff-tree -p failed: ${patchRes.stderr}`);
    return buildChangeSetFromPlumbing(source, effBase, effHead, rawRes.stdout.toString('utf8'), patchRes.stdout.toString('utf8'), repoRoot);
  }
  const rawRes = gitExecBuffer(['diff-index', '-z', '--raw', '--no-renames', '--end-of-options', effBase], repoRoot);
  if (rawRes.error || rawRes.status !== 0) throw new ChangeSetParseError(`diff-index --raw failed: ${rawRes.stderr}`);
  const patchRes = _rawPatchOverride !== undefined ? { status: 0, stdout: Buffer.from(_rawPatchOverride, 'utf8'), stderr: '', error: null } : gitExecBuffer(['diff-index', '-p', '-U0', '-M', '--no-ext-diff', '--no-textconv', '--end-of-options', effBase], repoRoot);
  if (patchRes.error || patchRes.status !== 0) throw new ChangeSetParseError(`diff-index -p failed: ${patchRes.stderr}`);
  return buildChangeSetFromPlumbing(source, effBase, headSha, rawRes.stdout.toString('utf8'), patchRes.stdout.toString('utf8'), repoRoot);
}

function buildChangeSetFromPlumbing(source, baseSha, headSha, rawText, patchText, repoRoot) {
  const tokens = rawText ? rawText.split('\0') : [];
  let entries = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    if (!tokens[i]) continue;
    const m = tokens[i].match(/^:(\d{6}) (\d{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ([A-Z])\d*$/i);
    if (!m) throw new ChangeSetParseError(`Malformed raw diff header: ${tokens[i]}`);
    entries.push({ path: tokens[i + 1].replace(/\\/g, '/'), status: m[5].toUpperCase(), oldMode: m[1], newMode: m[2], oldOid: m[3], newOid: m[4] });
  }
  const { patches, renames } = parsePatchSections(patchText, new Set(entries.map((e) => e.path)));
  if (source === 'worktree') {
    entries = entries.filter((e) => {
      if (e.status !== 'M' || !/^0+$/.test(e.newOid) || e.oldMode !== e.newMode || patches.has(e.path)) return true;
      try {
        const buf = fs.readFileSync(path.resolve(repoRoot, e.path));
        const alg = e.oldOid.length === 64 ? 'sha256' : 'sha1';
        const hashBlob = (b) => crypto.createHash(alg).update(`blob ${b.length}\0`).update(b).digest('hex');
        if (hashBlob(buf) === e.oldOid) return false;
        const lfBuf = Buffer.from(buf.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
        return hashBlob(lfBuf) !== e.oldOid;
      } catch {
        return true;
      }
    });
    const seen = new Set(entries.map((e) => e.path));
    const cachedRaw = gitExecBuffer(['diff-index', '--cached', '-z', '--raw', '--no-renames', '--end-of-options', baseSha], repoRoot);
    if (!cachedRaw.error && cachedRaw.status === 0 && cachedRaw.stdout.length > 0) {
      const cToks = cachedRaw.stdout.toString('utf8').split('\0');
      const cachedMissing = [];
      for (let i = 0; i + 1 < cToks.length; i += 2) {
        if (!cToks[i] || seen.has(cToks[i + 1].replace(/\\/g, '/'))) continue;
        const m = cToks[i].match(/^:(\d{6}) (\d{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ([A-Z])\d*$/i);
        if (m) cachedMissing.push({ path: cToks[i + 1].replace(/\\/g, '/'), status: m[5].toUpperCase(), oldMode: m[1], newMode: m[2], oldOid: m[3], newOid: m[4] });
      }
      if (cachedMissing.length > 0) {
        const cachedPatch = gitExecBuffer(['diff-index', '--cached', '-p', '-U0', '-M', '--no-ext-diff', '--no-textconv', '--end-of-options', baseSha], repoRoot);
        const { patches: cPatches, renames: cRenames } = parsePatchSections(cachedPatch.stdout.toString('utf8'), new Set(cachedMissing.map((e) => e.path)));
        for (const ce of cachedMissing) {
          seen.add(ce.path);
          entries.push(ce);
          if (cPatches.has(ce.path)) patches.set(ce.path, cPatches.get(ce.path));
          if (cRenames.has(ce.path)) renames.set(ce.path, cRenames.get(ce.path));
        }
      }
    }
    const untrackedRes = gitExecBuffer(['ls-files', '-z', '--others', '--exclude-standard'], repoRoot);
    for (const uf of (untrackedRes.error || untrackedRes.status !== 0 ? '' : untrackedRes.stdout.toString('utf8')).split('\0').filter(Boolean)) {
      const norm = uf.replace(/\\/g, '/');
      if (seen.has(norm)) continue;
      const abs = path.resolve(repoRoot, norm);
      const st = fs.lstatSync(abs, { throwIfNoEntry: false });
      if (!st) continue;
      const newMode = st.isSymbolicLink() ? '120000' : st.mode & 0o111 ? '100755' : '100644';
      entries.push({ path: norm, status: 'A', oldMode: '000000', newMode, oldOid: '0'.repeat(40), newOid: '0'.repeat(40) });
      patches.set(norm, synthesizeUntrackedPatch(norm, abs));
    }
  }
  for (const e of entries) {
    if (e.status === 'D' || (!/^0+$/.test(e.oldOid) && e.oldOid === e.newOid && e.oldMode !== e.newMode)) continue;
    if (e.newMode === '160000' || TRUE_BINARY_EXT_RE.test(e.path) || e.newOid === EMPTY_BLOB_SHA) continue;
    if (!patches.has(e.path)) throw new ChangeSetParseError(`Missing patch section for changed entry '${e.path}'.`);
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const paths = [...new Set(entries.map((e) => e.path))].sort();
  return { source, baseSha, headSha, paths, entries, patches, renames };
}

export const AUDIT_RECORD_FILE_RE = /^docs\/audit\/records\/\d{4}\/\d{2}\/[A-Za-z0-9._-]+\.json$/;

export function isAuditArtifactPath(relPath = '') {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  return norm === 'docs/AUDIT_CHAIN.jsonl' || norm === 'docs/audit/records/.gitkeep' || AUDIT_RECORD_FILE_RE.test(norm);
}

export function hashTreeBlobMap(blobMap) {
  if (!blobMap) return null;
  const lines = [...blobMap.entries()].map(([rel, meta]) => `${meta}\t${rel}`).sort();
  return crypto.createHash('sha256').update(lines.join('\n')).digest('hex');
}

export function computeContentTreeSha(commitRef = 'HEAD', repoRoot = '.') {
  return hashTreeBlobMap(readTreeBlobMap(commitRef, repoRoot));
}

const EXCLUDED_FROM_DOCS_ONLY_RE =
  /^(?:PRODUCT\.md|docs\/PRD\.md|docs\/SRS\.md|docs\/specs\/|docs\/adr\/|docs\/AUDIT_CHAIN\.jsonl|docs\/audit\/|docs\/audit-archive\/)|(?:^|\/)(?:AGENTS\.md|CLAUDE\.md|llms\.txt|\.)/i;

const CONTRACT_OR_MANIFEST_RE =
  /(?:^|\/)(?:requirements[^/]*\.txt|constraints[^/]*\.txt|CMakeLists\.txt|package(?:-lock)?\.json|Cargo\.(?:toml|lock)|pyproject\.toml|go\.(?:mod|sum)|pom\.xml|build\.gradle(?:\.kts)?|[^/]*(?:openapi|swagger)[^/]*\.(?:ya?ml|json))$/i;

const PURE_DOC_ALLOW_RE =
  /(?:\.(?:md|rst|adoc)$|^(?:LICENSE|NOTICE|AUTHORS|CHANGELOG|CONTRIBUTING|SECURITY|CODE_OF_CONDUCT)(?:\.(?:txt|md|rst|adoc))?$|^(?:docs|media)\/.*\.(?:svg|png|jpe?g|webp|gif)$)/i;

export function isDocsOnlyFile(relPath = '') {
  const norm = String(relPath || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm) return false;
  if (EXCLUDED_FROM_DOCS_ONLY_RE.test(norm)) return false;
  if (CONTRACT_OR_MANIFEST_RE.test(norm)) return false;
  return PURE_DOC_ALLOW_RE.test(norm);
}

export function isDocsOnlyDiff(filesOrChangeSet = []) {
  if (filesOrChangeSet && !Array.isArray(filesOrChangeSet) && Array.isArray(filesOrChangeSet.entries)) {
    const entries = filesOrChangeSet.entries;
    if (entries.length === 0) return false;
    return entries.every(
      (e) =>
        (e.oldMode === '000000' || e.oldMode === '100644') &&
        (e.newMode === '000000' || e.newMode === '100644') &&
        isDocsOnlyFile(e.path)
    );
  }
  if (!Array.isArray(filesOrChangeSet) || filesOrChangeSet.length === 0) return false;
  return filesOrChangeSet.every((f) => isDocsOnlyFile(f));
}

export function readTreeBlobMap(treeOrCommitRef, repoRoot = '.') {
  const ref = String(treeOrCommitRef || '').trim();
  if (!ref) return null;
  const out = gitOutput(['ls-tree', '-r', '--full-tree', '--end-of-options', ref], repoRoot);
  if (out === null) return null;
  const map = new Map();
  for (const line of out.replace(/\r\n/g, '\n').split('\n')) {
    if (!line.trim()) continue;
    const tabIdx = line.indexOf('\t');
    if (tabIdx === -1) continue;
    const meta = line.slice(0, tabIdx).trim();
    const rel = unquoteGitPath(line.slice(tabIdx + 1)).replace(/\\/g, '/');
    if (isAuditArtifactPath(rel)) continue;
    map.set(rel, meta);
  }
  return map;
}

export function verifyCleanThreeWayBlobMaps(mapMb, mapP1, mapP2, mapTarget) {
  if (!mapMb || !mapP1 || !mapP2 || !mapTarget) return false;
  const allFiles = new Set([...mapMb.keys(), ...mapP1.keys(), ...mapP2.keys(), ...mapTarget.keys()]);
  for (const f of allFiles) {
    const eMb = mapMb.get(f);
    const e1 = mapP1.get(f);
    const e2 = mapP2.get(f);
    const eT = mapTarget.get(f);
    if (e1 === e2) {
      if (eT !== e1) return false;
    } else if (e1 === eMb) {
      if (eT !== e2) return false;
    } else if (e2 === eMb) {
      if (eT !== e1) return false;
    } else {
      return false;
    }
  }
  return true;
}

export function verifyCleanThreeWayMergeTrees({ mbSha, p1Ref, p2Ref, targetRef, repoRoot = '.' } = {}) {
  if (!mbSha || !p1Ref || !p2Ref || !targetRef) return false;
  return verifyCleanThreeWayBlobMaps(
    readTreeBlobMap(mbSha, repoRoot),
    readTreeBlobMap(p1Ref, repoRoot),
    readTreeBlobMap(p2Ref, repoRoot),
    readTreeBlobMap(targetRef, repoRoot)
  );
}

export function hasDirtyNonGovernanceFiles(repoRoot = '.', { allowAuditChain = false } = {}) {
  const out = gitOutput(['status', '--porcelain', '--untracked-files=all'], repoRoot);
  if (out === null) return true;
  for (const line of out.replace(/\r\n/g, '\n').split('\n')) {
    if (!line.trim()) continue;
    const rawRel = line.slice(3);
    const arrowIdx = rawRel.indexOf(' -> ');
    const targetRel = unquoteGitPath(arrowIdx !== -1 ? rawRel.slice(arrowIdx + 4) : rawRel).replace(/\\/g, '/');
    if (allowAuditChain && arrowIdx === -1 && isAuditArtifactPath(targetRel)) continue;
    return true;
  }
  return false;
}

export function parseFrontmatter(markdown = '') {
  const normalized = String(markdown || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!normalized.startsWith('---\n') && normalized !== '---') {
    return { frontmatter: {}, body: normalized };
  }
  const endMatch = /\n---(?:\n|$)/.exec(normalized.slice(3));
  if (!endMatch) return { frontmatter: {}, body: normalized };
  const endIdx = 3 + endMatch.index;
  const rawYaml = normalized.slice(4, endIdx);
  const body = normalized.slice(endIdx + endMatch[0].length).trim();
  const frontmatter = {};
  const listKey = new Set();
  let curKey = null;
  for (const line of rawYaml.split('\n')) {
    const itemMatch = curKey && /^\s*-\s+(.+)$/.exec(line);
    if (itemMatch) {
      let itemVal = itemMatch[1].trim();
      if ((itemVal.startsWith("'") && itemVal.endsWith("'") && itemVal.length >= 2) || (itemVal.startsWith('"') && itemVal.endsWith('"') && itemVal.length >= 2)) {
        itemVal = itemVal.slice(1, -1);
      }
      if (!listKey.has(curKey)) {
        frontmatter[curKey] = [];
        listKey.add(curKey);
      }
      frontmatter[curKey].push(itemVal);
      continue;
    }
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) { curKey = null; continue; }
    const key = line.slice(0, colonIdx).trim();
    if (!key) { curKey = null; continue; }
    let val = line.slice(colonIdx + 1).trim();
    if ((val.startsWith("'") && val.endsWith("'") && val.length >= 2) || (val.startsWith('"') && val.endsWith('"') && val.length >= 2)) {
      val = val.slice(1, -1);
    }
    curKey = !Object.prototype.hasOwnProperty.call(frontmatter, key) ? key : null;
    if (curKey) frontmatter[key] = val; // first key wins (as decideADR rewrites the first)
  }
  return { frontmatter, body };
}

export const ADR_PATH_RE = /^docs\/adr\/(?:ADR-(?:\d{8}-[0-9a-f]{4,16}|\d+)[^/]*|\d+-[^/]+)\.md$/i;

export function normalizeCanonicalAdrId(raw, fallback = '') {
  const s = String(raw || '').trim();
  const hashMatch = s.match(/^ADR-(\d{8})-([0-9a-f]{4,16})$/i);
  if (hashMatch) return `ADR-${hashMatch[1]}-${hashMatch[2].toLowerCase()}`;
  const m = s.match(/^(?:ADR-)?(\d+)$/i);
  if (m) return `ADR-${String(Number(m[1])).padStart(3, '0')}`;
  return (s || fallback).toUpperCase();
}

export function parseAdrFilenameId(relOrBase = '') {
  const baseName = path.posix.basename(String(relOrBase || '').replace(/\\/g, '/'));
  const hashPrefix = baseName.match(/^ADR-(\d{8}-[0-9a-f]{4,16})(?=-|\.md$)/i);
  if (hashPrefix) return { id: normalizeCanonicalAdrId(`ADR-${hashPrefix[1]}`), num: null, isMadr: false };
  const adrPrefixMatch = baseName.match(/^ADR-(\d+)/i);
  if (adrPrefixMatch) return { id: normalizeCanonicalAdrId(adrPrefixMatch[1]), num: Number(adrPrefixMatch[1]), isMadr: false };
  const madrMatch = baseName.match(/^(\d+)-[^/]+\.md$/i);
  if (madrMatch) return { id: normalizeCanonicalAdrId(madrMatch[1]), num: Number(madrMatch[1]), isMadr: true };
  return { id: baseName.replace(/\.md$/i, '').toUpperCase(), num: null, isMadr: false };
}

export function computeAlignmentHashes(arg = '.') {
  const { sha = 'HEAD', repoRoot = '.' } = typeof arg === 'string' ? { repoRoot: arg } : arg || {};
  const specHasher = crypto.createHash('sha256');
  const adrHasher = crypto.createHash('sha256');
  const commitSha = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${sha}^{commit}`], repoRoot) || '').trim();
  if (!commitSha) return { specHash: specHasher.digest('hex'), adrHashes: adrHasher.digest('hex') };

  const specFiles = [
    'PRODUCT.md', 'docs/PRD.md', 'docs/SRS.md', '.archlens/policy.json',
    ...listTree(commitSha, 'docs/specs', repoRoot).filter((f) => /^docs\/specs\/.+\.md$/.test(f))
  ];
  const adrFiles = listTree(commitSha, 'docs/adr', repoRoot).filter((f) => ADR_PATH_RE.test(f));
  const blobs = readBlobs([...specFiles, ...adrFiles].map((f) => `${commitSha}:${f}`), repoRoot);

  for (const rel of specFiles) {
    const raw = blobs.get(`${commitSha}:${rel}`);
    if (raw !== null && raw !== undefined) specHasher.update(`file:${rel}:${raw.replace(/\r\n/g, '\n')}\n`);
  }
  for (const rel of adrFiles) {
    const raw = blobs.get(`${commitSha}:${rel}`);
    if (!raw) continue;
    const { frontmatter } = parseFrontmatter(raw);
    if (String(frontmatter.status || '').toLowerCase() !== 'accepted') continue;
    const id = normalizeCanonicalAdrId(frontmatter.id, parseAdrFilenameId(rel).id);
    const digest = crypto.createHash('sha256').update(raw.replace(/\r\n/g, '\n')).digest('hex');
    adrHasher.update(`${id}:${digest}\n`);
  }
  return { specHash: specHasher.digest('hex'), adrHashes: adrHasher.digest('hex') };
}
