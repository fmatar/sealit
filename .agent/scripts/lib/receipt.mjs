import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  assertNoSymlinkAncestors, cleanGitEnv, computeAlignmentHashes, computeContentTreeSha,
  fileExists, getCurrentGitBranch, gitExec, gitOutput, hasDirtyNonGovernanceFiles,
  isDocsOnlyDiff, parseEnvFile, parseTicketId, readBlobs, readChangeSet, readCiTargetBranch,
  readFileSafe, resolveEffectiveDiffBase, resolveGitCommonRepoRoot, resolveInsideRepo,
  resolveRange, sameShaPrefix, verifyCleanThreeWayMergeTrees
} from './git.mjs';
import { loadEffectivePolicy } from './config.mjs';
import {
  AUDIT_LEDGER_FILE, GENESIS_HASH, appendAuditRecord, calculateRecordHash, canonicalJSON,
  checkpointAuditChain, hasArchivedReceiptSig, mergeAuditChainFiles, reindexAuditChain,
  verifyAuditChain, verifyAuditChainContent, verifyCheckpointContinuity
} from './ledger.mjs';
import {
  computeKernelDigest, computeTreeHash, readActiveSession, readGateCache,
  readSessionStore, writeActiveSession, writeGateCache
} from './session.mjs';

export {
  AUDIT_LEDGER_FILE, GENESIS_HASH, appendAuditRecord, calculateRecordHash,
  checkpointAuditChain, computeKernelDigest, computeTreeHash, mergeAuditChainFiles, readActiveSession,
  readGateCache, readSessionStore, reindexAuditChain, verifyAuditChain,
  verifyAuditChainContent, writeActiveSession, writeGateCache
};

export const RECEIPT_KEY_FILE = '.agent/.receipt-key';
export const ALLOWED_SIGNERS_FILE = '.agent/allowed_signers';
export const SSHSIG_NAMESPACE = 'sealit-receipt';

function keyFileCommitState(checkRoot, relFile = RECEIPT_KEY_FILE, atRef = 'HEAD') {
  const ls = spawnSync('git', ['-C', checkRoot, 'ls-files', '--error-unmatch', '--', `:(icase)${relFile}`], {
    cwd: checkRoot, env: cleanGitEnv(), stdio: 'pipe'
  });
  if (ls.error || (ls.status !== 0 && ls.status !== 1)) return 'unknown';
  if (ls.status === 0) return 'committed';

  const tree = spawnSync('git', ['-C', checkRoot, 'ls-tree', '-r', '--name-only', '-z', '--end-of-options', atRef], {
    cwd: checkRoot, env: cleanGitEnv(), encoding: 'utf8', stdio: 'pipe', maxBuffer: 64 * 1024 * 1024
  });
  if (tree.error) return 'unknown';
  if (tree.status === 0) {
    const targetLower = String(relFile).toLowerCase();
    return String(tree.stdout || '').split('\0').some((p) => p.toLowerCase() === targetLower) ? 'committed' : 'clean';
  }
  if (tree.status === 128) {
    const rev = spawnSync('git', ['-C', checkRoot, 'rev-parse', '--verify', '-q', '--end-of-options', `${atRef}^{commit}`], {
      cwd: checkRoot, env: cleanGitEnv(), stdio: 'pipe'
    });
    if (!rev.error && rev.status === 1) return 'clean';
  }
  return 'unknown';
}

function makeUnusableKeyError(state, relFile = RECEIPT_KEY_FILE) {
  const err = new Error(
    state === 'committed'
      ? `${relFile} is committed to git; run 'git rm --cached ${relFile}' and rotate the key.`
      : `Cannot confirm ${relFile} is untracked (git unavailable or repository unreadable); refusing to trust key file.`
  );
  err.code = 'RECEIPT_KEY_UNUSABLE';
  return err;
}

function readKeyFromObj(obj = {}) {
  for (const k of ['SEALIT_RECEIPT_KEY', 'SDLC_RECEIPT_KEY']) {
    if (Object.prototype.hasOwnProperty.call(obj, k) && obj[k] !== undefined) {
      const val = String(obj[k]).trim();
      if (val) return val;
    }
  }
  return null;
}

export function loadReceiptKey(repoRoot = '.', { create = false } = {}) {
  const procVal = readKeyFromObj(process.env);
  if (procVal) return Buffer.from(procVal, 'utf8');

  const absRoot = path.resolve(repoRoot);
  const commonRoot = resolveGitCommonRepoRoot(absRoot);
  const dotEnvVal = readKeyFromObj(parseEnvFile(absRoot));
  if (dotEnvVal) {
    const envState = keyFileCommitState(absRoot, '.env');
    if (envState !== 'clean') throw makeUnusableKeyError(envState, '.env');
    return Buffer.from(dotEnvVal, 'utf8');
  }
  const localKeyPath = path.resolve(absRoot, RECEIPT_KEY_FILE);
  const sharedKeyPath = path.resolve(commonRoot, RECEIPT_KEY_FILE);
  const keyPath = fileExists(localKeyPath) ? localKeyPath : sharedKeyPath;
  const checkRoot = keyPath === sharedKeyPath ? commonRoot : absRoot;

  if (fileExists(keyPath)) {
    const commitState = keyFileCommitState(checkRoot);
    if (commitState !== 'clean') {
      throw makeUnusableKeyError(commitState);
    }
    const raw = fs.readFileSync(keyPath, 'utf8').trim();
    if (raw) return Buffer.from(raw, 'utf8');
  }

  if (!create) return null;

  const targetCreatePath = sharedKeyPath;
  assertNoSymlinkAncestors(commonRoot, path.dirname(targetCreatePath));
  const key = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(path.dirname(targetCreatePath), { recursive: true });
  try {
    fs.writeFileSync(targetCreatePath, key + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    if (process.platform !== 'win32') {
      fs.chmodSync(targetCreatePath, 0o600);
    }
    return Buffer.from(key, 'utf8');
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      const stateAfterRace = keyFileCommitState(commonRoot);
      if (stateAfterRace !== 'clean') throw makeUnusableKeyError(stateAfterRace);
      const existing = fs.readFileSync(targetCreatePath, 'utf8').trim();
      if (existing) return Buffer.from(existing, 'utf8');
    }
    throw err;
  }
}

const SSH_KEY_TYPE_RE = /\b(?:ssh-(?:ed25519|rsa|dss)|ecdsa-sha2-nistp(?:256|384|521)|sk-(?:ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com)\s+[A-Za-z0-9+/=]{16,}/;

export function inspectReceiptKeyStatus(repoRoot = '.') {
  const absRoot = path.resolve(repoRoot);
  let signersPath = null;
  try {
    signersPath = resolveInsideRepo(absRoot, ALLOWED_SIGNERS_FILE);
  } catch {
    signersPath = null;
  }
  if (signersPath && fileExists(signersPath)) {
    const rawSigners = readFileSafe(signersPath) || '';
    const signerLines = rawSigners
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#') && SSH_KEY_TYPE_RE.test(l));
    if (signerLines.length > 0) {
      const commonRoot = resolveGitCommonRepoRoot(absRoot);
      const localKeyPath = path.resolve(absRoot, RECEIPT_KEY_FILE);
      const sharedKeyPath = path.resolve(commonRoot, RECEIPT_KEY_FILE);
      const keyPath = fileExists(localKeyPath) ? localKeyPath : sharedKeyPath;
      const checkRoot = keyPath === sharedKeyPath ? commonRoot : absRoot;
      if (fileExists(keyPath)) {
        const keyState = keyFileCommitState(checkRoot);
        if (keyState === 'committed') {
          return { source: 'sshsig', usable: false, committed: true, mode: null, signersCount: signerLines.length, error: makeUnusableKeyError('committed').message };
        }
      }
      if (readKeyFromObj(parseEnvFile(absRoot)) && keyFileCommitState(absRoot, '.env') === 'committed') {
        return { source: 'sshsig', usable: false, committed: true, mode: null, signersCount: signerLines.length, error: makeUnusableKeyError('committed', '.env').message };
      }
      return {
        source: 'sshsig',
        usable: true,
        committed: false,
        mode: null,
        signersCount: signerLines.length,
        sshKeyConfigured: Boolean(resolveSshSigningKey(absRoot)),
        error: null
      };
    }
  }
  if (readKeyFromObj(process.env)) {
    return { source: 'env', usable: true, committed: false, mode: null, error: null };
  }
  if (readKeyFromObj(parseEnvFile(absRoot))) {
    const envState = keyFileCommitState(absRoot, '.env');
    if (envState !== 'clean') {
      return { source: 'dotenv', usable: false, committed: envState === 'committed', mode: null, error: makeUnusableKeyError(envState, '.env').message };
    }
    return { source: 'env', usable: true, committed: false, mode: null, error: null };
  }
  const commonRoot = resolveGitCommonRepoRoot(absRoot);
  const localKeyPath = path.resolve(absRoot, RECEIPT_KEY_FILE);
  const sharedKeyPath = path.resolve(commonRoot, RECEIPT_KEY_FILE);
  const keyPath = fileExists(localKeyPath) ? localKeyPath : sharedKeyPath;
  const checkRoot = keyPath === sharedKeyPath ? commonRoot : absRoot;

  if (!fileExists(keyPath)) {
    return { source: 'none', usable: false, committed: false, mode: null, error: null };
  }

  let mode = null;
  try {
    mode = fs.statSync(keyPath).mode & 0o777;
  } catch {}
  const state = keyFileCommitState(checkRoot);
  if (state !== 'clean') {
    return {
      source: 'file',
      usable: false,
      committed: state === 'committed',
      mode,
      error: makeUnusableKeyError(state).message
    };
  }
  const hasContent = Boolean((readFileSafe(keyPath) || '').trim());
  return {
    source: 'file',
    usable: hasContent,
    committed: false,
    mode,
    error: hasContent ? null : `${RECEIPT_KEY_FILE} is empty.`
  };
}

export function signReceiptPayload(payload, key) {
  return crypto.createHmac('sha256', key).update(canonicalJSON(payload)).digest('hex');
}

function hasAllowedSignersContent(raw) {
  return Boolean(raw && String(raw).split(/\r?\n/).some((l) => l.trim() && !l.trim().startsWith('#')));
}

function expandUserPath(rawPath) {
  const s = String(rawPath || '').trim();
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(os.homedir(), s.slice(2));
  return s;
}

export function resolveSshSigningKey(repoRoot = '.') {
  const envKey = String(process.env.SEALIT_SIGNING_KEY || '').trim();
  if (envKey) return envKey.startsWith('key::') ? envKey : expandUserPath(envKey);
  const gpgFmt = (gitOutput(['config', '--get', 'gpg.format'], repoRoot) || '').trim().toLowerCase();
  const gitKey = (gitOutput(['config', '--get', 'user.signingkey'], repoRoot) || '').trim();
  if (gitKey && (gpgFmt === 'ssh' || gitKey.endsWith('.pub') || gitKey.startsWith('key::'))) {
    return gitKey.startsWith('key::') ? gitKey : expandUserPath(gitKey);
  }
  return null;
}

function findPrincipalForPubKey(keyPath, allowedSignersRaw) {
  const pubRaw = keyPath.startsWith('key::') ? keyPath.slice(5) : readFileSafe(keyPath.endsWith('.pub') ? keyPath : `${keyPath}.pub`);
  if (!pubRaw) return null;
  const parts = pubRaw.trim().split(/\s+/);
  if (parts.length < 2) return null;
  const needle = `${parts[0]} ${parts[1]}`;
  for (const line of String(allowedSignersRaw || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || !trimmed.includes(needle)) continue;
    const nsMatch = trimmed.match(/\bnamespaces="([^"]+)"/);
    if (nsMatch && !nsMatch[1].split(',').map((x) => x.trim()).some((n) => n === SSHSIG_NAMESPACE || n === '*')) continue;
    const principal = trimmed.split(/\s+/)[0].split(',')[0].trim();
    if (principal) return { principal, keyId: crypto.createHash('sha256').update(needle).digest('hex').slice(0, 16) };
  }
  return null;
}

export function signReceiptSsh(payload, keyPath, allowedSignersContent) {
  const canonical = canonicalJSON(payload);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-sshsig-'));
  try {
    let keyArg = keyPath;
    if (keyPath.startsWith('key::')) {
      keyArg = path.join(tmpDir, 'signing.pub');
      fs.writeFileSync(keyArg, `${keyPath.slice(5).trim()}\n`, { encoding: 'utf8', mode: 0o600 });
    }
    const sig = execFileSync('ssh-keygen', ['-Y', 'sign', '-f', keyArg, '-n', SSHSIG_NAMESPACE], {
      input: canonical, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe']
    }).trim();
    const signersFile = path.join(tmpDir, 'allowed_signers');
    const sigFile = path.join(tmpDir, 'receipt.sig');
    fs.writeFileSync(signersFile, allowedSignersContent, { encoding: 'utf8', mode: 0o600 });
    fs.writeFileSync(sigFile, `${sig}\n`, { encoding: 'utf8', mode: 0o600 });
    const fp = spawnSync('ssh-keygen', ['-Y', 'find-principals', '-f', signersFile, '-s', sigFile], {
      encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe']
    });
    const fpPrincipals = !fp.error && fp.status === 0 ? fp.stdout.trim().split(/\r?\n/).flatMap((l) => l.split(',')) : [];
    const filePrincipals = String(allowedSignersContent || '').split(/\r?\n/)
      .map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
      .flatMap((l) => l.split(/\s+/)[0].split(','));
    const candidates = [...new Set([...fpPrincipals, ...filePrincipals].map((s) => s.trim()).filter(Boolean))];
    let principal = '';
    for (const cand of candidates) {
      const ver = spawnSync('ssh-keygen', ['-Y', 'verify', '-f', signersFile, '-I', cand, '-n', SSHSIG_NAMESPACE, '-s', sigFile], {
        input: canonical, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe']
      });
      if (!ver.error && ver.status === 0) { principal = cand; break; }
    }
    if (!principal) throw new Error(`Signing key '${keyPath}' is not authorized for namespace '${SSHSIG_NAMESPACE}' in ${ALLOWED_SIGNERS_FILE}.`);
    const pubMatch = findPrincipalForPubKey(keyPath, allowedSignersContent);
    const keyId = pubMatch?.keyId || crypto.createHash('sha256').update(principal).digest('hex').slice(0, 16);
    return { alg: 'SSHSIG', principal, keyId, value: sig };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

function toSshVerifyTimeUtc(isoOrCompact) {
  const s = String(isoOrCompact || '').trim();
  if (/^\d{14}Z$/.test(s)) return s;
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().replace(/[-:]/g, '').slice(0, 15).replace('T', '') + 'Z';
}

export function verifyReceiptSsh(receipt, allowedSignersContent, { verifyTime = null } = {}) {
  if (!receipt || !receipt.signature || !hasAllowedSignersContent(allowedSignersContent)) return false;
  const { signature, ...payload } = receipt;
  if (signature.alg !== 'SSHSIG' || typeof signature.value !== 'string' || !signature.value.includes('BEGIN SSH SIGNATURE') || typeof signature.principal !== 'string' || !signature.principal.trim() || payload.reviewer !== signature.principal) return false;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-sshsig-ver-'));
  try {
    const signersFile = path.join(tmpDir, 'allowed_signers');
    const sigFile = path.join(tmpDir, 'receipt.sig');
    fs.writeFileSync(signersFile, allowedSignersContent, { encoding: 'utf8', mode: 0o600 });
    fs.writeFileSync(sigFile, `${signature.value.trim()}\n`, { encoding: 'utf8', mode: 0o600 });
    const vt = verifyTime ? toSshVerifyTimeUtc(verifyTime) : null;
    const vtArgs = vt ? ['-O', `verify-time=${vt}`] : [];
    const vr = spawnSync('ssh-keygen', ['-Y', 'verify', '-f', signersFile, '-I', signature.principal, '-n', SSHSIG_NAMESPACE, '-s', sigFile, ...vtArgs], { input: canonicalJSON(payload), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
    return !vr.error && vr.status === 0;
  } catch { return false; } finally { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
}

export function verifyReceiptSignature(receipt, key) {
  if (!receipt || !receipt.signature || !key) return false;
  const { signature, ...payload } = receipt;
  if (signature.alg !== 'HMAC-SHA256' || typeof signature.value !== 'string' || !/^[0-9a-f]{64}$/i.test(signature.value)) {
    return false;
  }
  const expected = signReceiptPayload(payload, key);
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(signature.value, 'hex');
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

function isAuditOnlyCommitRange(fromSha, toSha, repoRoot) {
  if (!fromSha || !toSha) return false;
  if (fromSha === toSha) return true;
  const anc = gitExec(['merge-base', '--is-ancestor', '--end-of-options', fromSha, toSha], repoRoot);
  if (anc.error || anc.status !== 0) return false;
  const merges = gitOutput(['rev-list', '--merges', '--end-of-options', `${fromSha}..${toSha}`], repoRoot);
  if (merges === null || merges.trim() !== '') return false;
  try {
    const cs = readChangeSet({ baseSha: fromSha, headSha: toSha, source: 'commit', repoRoot });
    return cs.paths.every((f) => f === AUDIT_LEDGER_FILE);
  } catch {
    return false;
  }
}

function isProtectedBranchHistory(commitSha, repoRoot) {
  for (const ref of ['refs/heads/main', 'refs/heads/master', 'refs/heads/develop', 'refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/remotes/origin/develop']) {
    const res = gitExec(['merge-base', '--is-ancestor', '--end-of-options', commitSha, ref], repoRoot);
    if (!res.error && res.status === 0) return true;
  }
  return false;
}

function readCommitChain(commitSha, repoRoot) {
  if (!commitSha) return { present: false, valid: true, records: [], recordsCount: 0, gateReceiptsCount: 0, chainHead: GENESIS_HASH };
  const raw = readBlobs([`${commitSha}:${AUDIT_LEDGER_FILE}`], repoRoot).get(`${commitSha}:${AUDIT_LEDGER_FILE}`);
  if (raw === null || raw === undefined) return { present: false, valid: true, records: [], recordsCount: 0, gateReceiptsCount: 0, chainHead: GENESIS_HASH };
  return { present: true, ...verifyAuditChainContent(raw) };
}

export function verifyStagedMergeAuditChain({ indexTree, headRef = 'HEAD', p2Ref, receiptSig, repoRoot = '.' } = {}) {
  if (!indexTree || !p2Ref) return { valid: false, reason: 'Missing merge index tree or source commit.' };
  const indexChain = readCommitChain(indexTree, repoRoot);
  if (!indexChain.present || !indexChain.valid) {
    return { valid: false, reason: `Staged ${AUDIT_LEDGER_FILE} in merge index is missing or corrupted.` };
  }
  const headChain = readCommitChain(headRef, repoRoot);
  if (headChain.present && !extendsLedgerStrict(indexChain, headChain, { repoRoot, commitRef: indexTree })) {
    return { valid: false, reason: 'Staged merge index truncates or rewrites target branch audit history.' };
  }
  const p2Chain = readCommitChain(p2Ref, repoRoot);
  if (p2Chain.present && !preservesLedgerRecords(indexChain, p2Chain)) {
    return { valid: false, reason: 'Staged merge index omits audit records from merged branch.' };
  }
  if (receiptSig && !hasReceiptSig(indexChain, receiptSig)) {
    return { valid: false, reason: 'Staged merge index does not contain the verified Stage 7 receipt.' };
  }
  return { valid: true };
}

function hasReceiptSig(chainObj, sigValue, opts = null) {
  if (!sigValue || !chainObj?.valid) return false;
  if ((chainObj.records || []).some((r) => r.metadata?.signature?.value === sigValue)) return true;
  if (opts && chainObj.records?.[0]?.event === 'EPOCH_CHECKPOINT') return hasArchivedReceiptSig(chainObj, sigValue, opts);
  return false;
}

function extendsLedgerStrict(activeChain, baseChain, opts = null) {
  if (!baseChain?.present) return true;
  if (!baseChain.valid) return false;
  if (baseChain.recordsCount === 0 || (activeChain.recordsCount >= baseChain.recordsCount && activeChain.records[baseChain.recordsCount - 1]?.currentHash === baseChain.chainHead)) return true;
  if (opts && activeChain.records?.[0]?.event === 'EPOCH_CHECKPOINT') return verifyCheckpointContinuity(activeChain, baseChain, opts);
  return false;
}

function preservesLedgerRecords(activeChain, otherChain) {
  if (extendsLedgerStrict(activeChain, otherChain)) return true;
  if (!otherChain?.valid || activeChain.recordsCount < otherChain.recordsCount) return false;
  const activeSet = new Set((activeChain.records || []).map((r) => `${r.event}:${canonicalJSON(r.metadata)}`));
  return (otherChain.records || []).every((r) => activeSet.has(`${r.event}:${canonicalJSON(r.metadata)}`));
}

function verifySquashedProtectedParent(receipt, p1, p2, repoRoot) {
  if (!receipt?.treeSha || !isProtectedBranchHistory(p2, repoRoot) || computeContentTreeSha(p2, repoRoot) !== receipt.treeSha) return false;
  const sigVal = receipt.signature?.value;
  const p2Chain = readCommitChain(p2, repoRoot);
  if (!p2Chain.present || !p2Chain.valid || !hasReceiptSig(p2Chain, sigVal) || hasReceiptSig(readCommitChain(p1, repoRoot), sigVal, { repoRoot, commitRef: p1 })) return false;
  let sqCommit = p2;
  while (true) {
    const prev = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${sqCommit}^1`], repoRoot) || '').trim();
    const prev2 = prev ? (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${sqCommit}^2`], repoRoot) || '').trim() : '';
    if (!prev || prev2 || !isAuditOnlyCommitRange(prev, sqCommit, repoRoot)) break;
    sqCommit = prev;
  }
  const sqParent = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${sqCommit}^1`], repoRoot) || '').trim();
  if (sqParent) {
    const sqParentChain = readCommitChain(sqParent, repoRoot);
    if (hasReceiptSig(sqParentChain, sigVal, { repoRoot, commitRef: sqParent }) || !preservesLedgerRecords(p2Chain, sqParentChain)) return false;
    const resolvedHead = receipt.headSha ? (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${receipt.headSha}^{commit}`], repoRoot) || '').trim() : '';
    if (resolvedHead) {
      const sqMb = (gitOutput(['merge-base', '--end-of-options', sqParent, resolvedHead], repoRoot) || '').trim();
      if (!verifyCleanThreeWayMergeTrees({ mbSha: sqMb, p1Ref: sqParent, p2Ref: resolvedHead, targetRef: sqCommit, repoRoot })) return false;
    }
  }
  return true;
}

function verifyTwoParentCleanMerge(receipt, targetSha, repoRoot, depth = 0) {
  const receiptHeadSha = receipt?.headSha;
  const p1 = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${targetSha}^1`], repoRoot) || '').trim();
  const p2 = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${targetSha}^2`], repoRoot) || '').trim();
  const p3 = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${targetSha}^3`], repoRoot) || '').trim();
  if (!p1 || !p2 || p3 || !isProtectedBranchHistory(p1, repoRoot)) return false;
  if (hasReceiptSig(readCommitChain(p1, repoRoot), receipt?.signature?.value, { repoRoot, commitRef: p1 })) return false;

  const p2MultiParent = Boolean((gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${p2}^2`], repoRoot) || '').trim());
  const p2Matches =
    receiptHeadSha === p2 ||
    isAuditOnlyCommitRange(receiptHeadSha, p2, repoRoot) ||
    (depth === 0 && !p2MultiParent && verifySquashedProtectedParent(receipt, p1, p2, repoRoot)) ||
    (depth < 1 && p2MultiParent && verifyTwoParentCleanMerge(receipt, p2, repoRoot, depth + 1));
  if (!p2Matches) return false;

  const mb = (gitOutput(['merge-base', '--end-of-options', p1, p2], repoRoot) || '').trim();
  return verifyCleanThreeWayMergeTrees({ mbSha: mb, p1Ref: p1, p2Ref: p2, targetRef: targetSha, repoRoot });
}

export function issueGateReceipt({ repoRoot = '.', docsOnly = false, reviewerOverride = null, peerReviewOverride = null } = {}) {
  if (hasDirtyNonGovernanceFiles(repoRoot, { allowAuditChain: true })) {
    return {
      success: false,
      reason: 'Refusing to issue gate receipt: working tree has dirty uncommitted non-governance files.'
    };
  }

  const headSha = (gitOutput(['rev-parse', '--verify', 'HEAD'], repoRoot) || '').trim();
  if (!headSha) {
    return { success: false, reason: 'Refusing to issue gate receipt: cannot resolve HEAD commit.' };
  }

  const branch = getCurrentGitBranch(repoRoot) || 'feature/unknown';
  const session = readActiveSession(repoRoot, branch);
  if (!session) {
    return {
      success: false,
      reason: `Refusing to issue gate receipt: no active session found for branch '${branch}'. Run 'sealit begin' and 'sealit gate' first.`
    };
  }

  const baseBranchArg = session.baseBranch && session.baseBranch !== branch ? session.baseBranch : null;
  const range = resolveRange({ baseBranch: baseBranchArg, head: headSha, branchHint: branch, repoRoot });
  const cs = readChangeSet({ ...range, source: 'commit', repoRoot });
  const isDocsDiff = isDocsOnlyDiff(cs);
  if (docsOnly && !isDocsDiff) {
    return {
      success: false,
      reason: 'Refusing --docs-only receipt: git diff contains non-documentation, spec, manifest, or contract files.'
    };
  }

  const lastGate = session.lastGate;
  if (!lastGate || lastGate.passed !== true) {
    return {
      success: false,
      reason: 'Refusing to issue gate receipt: no passing sealit gate measurement recorded for this session.'
    };
  }

  if (lastGate.headSha !== headSha && !isAuditOnlyCommitRange(lastGate.headSha, headSha, repoRoot)) {
    return {
      success: false,
      reason: `Refusing to issue gate receipt: lastGate measurement (${lastGate.headSha}) does not match current HEAD (${headSha}). Re-run 'sealit gate'.`
    };
  }

  const treeSha = computeContentTreeSha(headSha, repoRoot);
  if (!treeSha || (lastGate.treeSha && lastGate.treeSha !== treeSha)) {
    return {
      success: false,
      reason: 'Refusing to issue gate receipt: lastGate treeSha does not match current HEAD content tree. Re-run sealit gate.'
    };
  }

  const liveHashes = computeAlignmentHashes({ sha: headSha, repoRoot });
  if (!lastGate.specHash || lastGate.specHash !== liveHashes.specHash || lastGate.adrHashes !== liveHashes.adrHashes) {
    return { success: false, reason: 'Refusing to issue gate receipt: specHash or adrHashes changed since lastGate measurement. Re-run sealit gate.' };
  }
  if (lastGate.baseSha && range.baseSha && lastGate.baseSha !== range.baseSha) {
    return { success: false, reason: `Refusing to issue gate receipt: lastGate baseSha (${lastGate.baseSha.slice(0, 8)}) does not match current base (${range.baseSha.slice(0, 8)}). Re-run 'sealit gate'.` };
  }
  if (!isDocsDiff && lastGate.mode === 'docs-only') {
    return { success: false, reason: 'Refusing to issue gate receipt: lastGate was measured as docs-only, but branch diff contains non-doc code changes. Re-run sealit gate.' };
  }

  const effectiveMode = isDocsDiff ? (lastGate.mode || 'docs-only') : 'code';
  const { config } = loadEffectivePolicy({ repoRoot, baseSha: range.baseSha, headSha, changedPaths: cs.paths });
  const mods = config?.modules || [];

  if (effectiveMode === 'code') {
    const measuredByMod = new Map((lastGate.modules || []).map((m) => [m.module, m]));
    for (const mod of mods) {
      const mRec = measuredByMod.get(mod.name);
      const covFloor = typeof mod.thresholds?.diffCoverage === 'number' ? mod.thresholds.diffCoverage : null;
      const actualCov = mRec ? mRec.diffCoveragePct : lastGate.diffCoveragePct;
      if (covFloor !== null && (typeof actualCov !== 'number' || actualCov < covFloor)) {
        return {
          success: false,
          reason: `Refusing to issue gate receipt: module '${mod.name}' diff coverage (${actualCov ?? 'unmeasured'}%) is below threshold ${covFloor}%.`
        };
      }
      const mutFloor = typeof mod.thresholds?.mutationScore === 'number' ? mod.thresholds.mutationScore : null;
      const actualMut = mRec ? mRec.mutationPct : lastGate.mutationPct;
      const mutStat = mRec ? mRec.mutationStatus : lastGate.mutationStatus;
      const emptyMutSkip = mutStat === 'diff-no-mutated-sources' || mutStat === 'diff-zero-mutants';
      if (mutFloor !== null && !emptyMutSkip && (typeof actualMut !== 'number' || actualMut < mutFloor)) {
        return {
          success: false,
          reason: `Refusing to issue gate receipt: module '${mod.name}' mutation score (${actualMut ?? 'unmeasured'}%) is below threshold ${mutFloor}%.`
        };
      }
    }
  }

  let reviewer = reviewerOverride || null;
  if (effectiveMode === 'code') {
    const pr = peerReviewOverride || session.peerReview;
    if (!pr || pr.verdict !== 'approve') {
      return {
        success: false,
        reason: "Refusing to issue gate receipt: code changes require an approved peer review ('sealit review record --verdict approve')."
      };
    }
    if (pr.headSha !== headSha && !isAuditOnlyCommitRange(pr.headSha, headSha, repoRoot)) {
      return {
        success: false,
        reason: `Refusing to issue gate receipt: peer review was recorded for ${pr.headSha}, which does not match HEAD ${headSha}.`
      };
    }
    reviewer = reviewer || pr.reviewer || '@sealit-gate';
  } else {
    reviewer = reviewer || session.peerReview?.reviewer || '@docs-only-gate';
  }

  const parsedIssueId = parseTicketId(session.issueId) ?? session.issueId;
  const issueRef = typeof parsedIssueId === 'number' ? `#${parsedIssueId}` : String(parsedIssueId);
  const absRoot = path.resolve(repoRoot);
  const trust = resolveReceiptTrustContext({ absRoot, targetSha: headSha, baseBranch: session.baseBranch || null, isMultiParent: false, forIssuance: true });

  let key = null;
  let keyLoadErr = null;
  try { key = loadReceiptKey(absRoot, { create: false }); } catch (err) { keyLoadErr = err; }
  const activeAllowedSigners = selectActiveAllowedSigners(trust, key);
  const useSsh = Boolean(activeAllowedSigners);
  let sshKeyPath = null;

  if (useSsh) {
    sshKeyPath = resolveSshSigningKey(absRoot);
    if (!sshKeyPath) {
      return {
        success: false,
        reason: `${ALLOWED_SIGNERS_FILE} is configured, but no SSH signing key found. Set SEALIT_SIGNING_KEY or 'git config gpg.format ssh && git config user.signingkey <path>'.`
      };
    }
    const pubMatch = findPrincipalForPubKey(sshKeyPath, activeAllowedSigners);
    if (pubMatch?.principal) reviewer = pubMatch.principal;
  } else {
    if (keyLoadErr) return { success: false, reason: keyLoadErr.message };
    if (!key) {
      try { key = loadReceiptKey(absRoot, { create: true }); } catch (err) { return { success: false, reason: err.message }; }
    }
    if (!key) return { success: false, reason: 'No usable receipt signing key available.' };
  }

  const payload = {
    receiptId: `GATE-RECEIPT-${issueRef}-${headSha.slice(0, 8)}`,
    version: '0.1.0',
    issueId: parsedIssueId,
    branch,
    baseBranch: range.effectiveBase || null,
    headSha,
    treeSha,
    mode: effectiveMode,
    specHash: lastGate.specHash || null,
    adrHashes: lastGate.adrHashes || null,
    diffCoveragePct: lastGate.diffCoveragePct ?? null,
    mutationPct: lastGate.mutationPct ?? null,
    mutationStatus: lastGate.mutationStatus || (effectiveMode === 'docs-only' ? 'docs-only' : 'not-configured'),
    peerReviewApproved: true,
    reviewer,
    driftPassed: true,
    driftCheckPassed: true,
    archPassed: lastGate.archPassed !== false,
    issuedAt: new Date().toISOString()
  };

  let signature;
  if (useSsh) {
    try {
      signature = signReceiptSsh(payload, sshKeyPath, activeAllowedSigners);
      if (signature.principal !== payload.reviewer) {
        payload.reviewer = signature.principal;
        signature = signReceiptSsh(payload, sshKeyPath, activeAllowedSigners);
      }
    } catch (err) {
      return { success: false, reason: `SSH receipt signing failed: ${err.message}` };
    }
  } else {
    signature = {
      alg: 'HMAC-SHA256',
      keyId: crypto.createHash('sha256').update(key).digest('hex').slice(0, 16),
      value: signReceiptPayload(payload, key)
    };
  }

  const receipt = { ...payload, signature };

  const auditRes = appendAuditRecord({
    event: 'STAGE_7_GATE_RECEIPT_SIGNED',
    metadata: receipt,
    repoRoot
  });

  return {
    success: true,
    receipt: { ...receipt, chainHash: auditRes.record.currentHash },
    auditRecord: auditRes.record
  };
}

function resolveReceiptTrustContext({ absRoot, targetSha, baseBranch = null, isMultiParent = false, forIssuance = false }) {
  const ciTarget = readCiTargetBranch();
  const hasExplicitBase = Boolean(baseBranch || ciTarget);
  const effBase = resolveEffectiveDiffBase(baseBranch, absRoot);
  const preferLocalBase = !ciTarget && Boolean(baseBranch) && getCurrentGitBranch(absRoot) === effBase;
  const baseCandidates = preferLocalBase ? [effBase, `origin/${effBase}`] : [`origin/${effBase}`, effBase];
  let baseTip = '';
  for (const cand of baseCandidates) {
    const cSha = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${cand}^{commit}`], absRoot) || '').trim();
    if (cSha) { baseTip = cSha; break; }
  }
  const parentOfTarget = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', isMultiParent ? `${targetSha}^1` : `${targetSha}~1`], absRoot) || '').trim();
  const isMergedProtectedCommit =
    !forIssuance &&
    !hasExplicitBase &&
    isProtectedBranchHistory(targetSha, absRoot);
  let trustAnchorCommit = '';
  let ledgerBaseCommit = '';
  let orphanCommit = false;
  let isHistorical = false;
  if (forIssuance && baseTip) {
    trustAnchorCommit = baseTip;
    const mb = baseTip === targetSha ? baseTip : (gitOutput(['merge-base', '--end-of-options', baseTip, targetSha], absRoot) || '').trim();
    orphanCommit = !mb;
    ledgerBaseCommit = mb || parentOfTarget;
  } else if (isMergedProtectedCommit) {
    trustAnchorCommit = parentOfTarget;
    ledgerBaseCommit = parentOfTarget;
    isHistorical = true;
  } else if (baseTip && baseTip !== targetSha) {
    const mb = (gitOutput(['merge-base', '--end-of-options', baseTip, targetSha], absRoot) || '').trim();
    if (mb === targetSha) {
      trustAnchorCommit = parentOfTarget;
      ledgerBaseCommit = parentOfTarget;
      isHistorical = true;
    } else {
      trustAnchorCommit = baseTip;
      orphanCommit = !mb;
      ledgerBaseCommit = isMultiParent ? (parentOfTarget || mb) : mb;
    }
  } else {
    trustAnchorCommit = parentOfTarget;
    ledgerBaseCommit = parentOfTarget;
    isHistorical = Boolean(baseTip && baseTip === targetSha);
  }
  const signerSpecs = [...new Set([...(trustAnchorCommit ? [`${trustAnchorCommit}:${ALLOWED_SIGNERS_FILE}`] : []), `${targetSha}:${ALLOWED_SIGNERS_FILE}`])];
  const signerBlobs = readBlobs(signerSpecs, absRoot);
  const anchorSignersRaw = trustAnchorCommit ? signerBlobs.get(`${trustAnchorCommit}:${ALLOWED_SIGNERS_FILE}`) ?? null : null;
  const headSignersRaw = signerBlobs.get(`${targetSha}:${ALLOWED_SIGNERS_FILE}`) ?? null;
  const anchorChain = trustAnchorCommit ? readCommitChain(trustAnchorCommit, absRoot) : { present: false, valid: true, recordsCount: 0, gateReceiptsCount: 0 };
  const baseChain = ledgerBaseCommit === trustAnchorCommit ? anchorChain : (ledgerBaseCommit ? readCommitChain(ledgerBaseCommit, absRoot) : { present: false, valid: true, recordsCount: 0, gateReceiptsCount: 0 });
  return { effBase, trustAnchorCommit, ledgerBaseCommit, orphanCommit, isHistorical, anchorSignersRaw, headSignersRaw, anchorChain, baseChain };
}

function selectActiveAllowedSigners(trust, hmacKey) {
  if (hasAllowedSignersContent(trust.anchorSignersRaw)) return trust.anchorSignersRaw;
  const anchorCheckpointed = trust.anchorChain?.records?.[0]?.event === 'EPOCH_CHECKPOINT';
  if (!trust.orphanCommit && !hmacKey && !anchorCheckpointed && trust.anchorChain.gateReceiptsCount === 0 && hasAllowedSignersContent(trust.headSignersRaw)) {
    return trust.headSignersRaw;
  }
  return null;
}

export function verifyGateReceipt({ headSha = null, branch = null, baseBranch = null, repoRoot = '.' } = {}) {
  const chain = verifyAuditChain(repoRoot);
  if (!chain.valid) return { valid: false, reason: `Audit hash chain corrupted: ${chain.error}` };
  const absRoot = path.resolve(repoRoot);
  let targetSha = headSha ? String(headSha).trim() : null;
  if (targetSha && /^[0-9a-f]{1,6}$/i.test(targetSha)) return { valid: false, targetSha, branch, reason: 'Short commit SHA prefix must be at least 7 hex characters.' };
  if (targetSha) {
    const resolved = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${targetSha}^{commit}`], absRoot) || '').trim();
    if (!resolved) return { valid: false, targetSha, branch, reason: `Cannot resolve commit '${targetSha}'.` };
    targetSha = resolved;
  } else if (branch && branch !== 'HEAD') {
    for (const candidate of [branch, `refs/heads/${branch}`, `refs/remotes/origin/${branch}`]) {
      const resolved = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${candidate}^{commit}`], absRoot) || '').trim();
      if (resolved) { targetSha = resolved; break; }
    }
  } else {
    targetSha = (gitOutput(['rev-parse', '--verify', '-q', 'HEAD^{commit}'], absRoot) || '').trim() || null;
  }
  if (!targetSha) return { valid: false, targetSha: null, branch, reason: 'No target commit SHA or branch ref resolved for receipt verification.' };

  const normBranchArg = branch ? String(branch).trim().replace(/^refs\/(?:heads|remotes\/origin)\//, '').replace(/^origin\//, '') : '';
  const effectiveBranch = normBranchArg && !['HEAD', 'develop', 'main', 'master'].includes(normBranchArg) ? normBranchArg : null;
  const targetTreeSha = computeContentTreeSha(targetSha, absRoot);
  const isMultiParent = Boolean((gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${targetSha}^2`], absRoot) || '').trim());
  const trust = resolveReceiptTrustContext({ absRoot, targetSha, baseBranch, isMultiParent });
  const baseCommit = trust.ledgerBaseCommit;
  const baseChain = trust.baseChain;

  if (trust.orphanCommit && trust.anchorChain.recordsCount > 0) {
    return { valid: false, targetSha, branch, reason: 'Audit ledger continuity broken: orphan commit has no common ancestor with base branch.' };
  }

  let key = null;
  let keyLoadErr = null;
  try { key = loadReceiptKey(absRoot, { create: false }); } catch (err) { keyLoadErr = err; }
  const activeAllowedSigners = selectActiveAllowedSigners(trust, key);

  if (!activeAllowedSigners) {
    if (keyLoadErr) return { valid: false, targetSha, branch, reason: keyLoadErr.message };
    if (!key) return { valid: false, targetSha, branch, reason: `No receipt signing key (${RECEIPT_KEY_FILE}, SEALIT_RECEIPT_KEY, or ${ALLOWED_SIGNERS_FILE}); cannot verify receipts.` };
    if (keyFileCommitState(absRoot, RECEIPT_KEY_FILE, targetSha) === 'committed') {
      return { valid: false, targetSha, branch, reason: makeUnusableKeyError('committed', RECEIPT_KEY_FILE).message };
    }
  }

  const commitDateMs = trust.isHistorical ? Date.parse((gitOutput(['show', '-s', '--format=%cI', '--end-of-options', targetSha], absRoot) || '').trim()) : NaN;
  const verifySig = (m) => {
    if (!activeAllowedSigners) return verifyReceiptSignature(m, key);
    if (!trust.isHistorical) return verifyReceiptSsh(m, activeAllowedSigners);
    const issuedMs = Date.parse(m.issuedAt || '');
    const vtMs = Number.isFinite(issuedMs) && Number.isFinite(commitDateMs) ? Math.min(issuedMs, commitDateMs) : (Number.isFinite(commitDateMs) ? commitDateMs : issuedMs);
    return verifyReceiptSsh(m, activeAllowedSigners, { verifyTime: Number.isFinite(vtMs) ? new Date(vtMs).toISOString() : null });
  };
  const isReplayedReceipt = (sig) => Boolean(
    (trust.trustAnchorCommit && hasReceiptSig(trust.anchorChain, sig, { repoRoot: absRoot, commitRef: trust.trustAnchorCommit })) ||
    (baseCommit && hasReceiptSig(baseChain, sig, { repoRoot: absRoot, commitRef: baseCommit }))
  );

  let activeChain = chain;
  const findMatchingReceipt = (recordsList) =>
    (recordsList || [])
      .filter((r) => (r.event === 'STAGE_7_GATE_RECEIPT_SIGNED' || r.event === 'GATE_RECEIPT_ISSUED') && r.metadata)
      .reverse()
      .find((r) => {
        const m = r.metadata;
        if (effectiveBranch && m.branch !== effectiveBranch) return false;
        if (m.baseBranch && trust.effBase && m.baseBranch !== trust.effBase && !['develop', 'main', 'master'].includes(String(m.baseBranch).toLowerCase())) return false;
        const driftOk = m.driftPassed === true || m.driftCheckPassed === true;
        if (m.peerReviewApproved !== true || !driftOk || !verifySig(m)) return false;
        if (isReplayedReceipt(m.signature?.value)) return false;
        if (sameShaPrefix(m.headSha, targetSha) && m.headSha.length === targetSha.length) return true;
        if (isAuditOnlyCommitRange(m.headSha, targetSha, absRoot)) return true;
        if (!isMultiParent && m.treeSha && targetTreeSha && m.treeSha === targetTreeSha) return true;
        if (!effectiveBranch && verifyTwoParentCleanMerge(m, targetSha, absRoot)) return true;
        return false;
      });

  let matched = null;
  if (isMultiParent) {
    const commitChain = readCommitChain(targetSha, absRoot);
    if (!commitChain.present || !commitChain.valid) return { valid: false, targetSha, branch, reason: `Missing or corrupted committed audit hash chain in merge commit ${targetSha}.` };
    activeChain = commitChain;
    matched = findMatchingReceipt(commitChain.records);
  } else {
    matched = findMatchingReceipt(activeChain.records);
    if (!matched && targetSha) {
      const commitChain = readCommitChain(targetSha, absRoot);
      if (commitChain.present) {
        if (!commitChain.valid) return { valid: false, targetSha, branch, reason: `Audit hash chain in ${targetSha} corrupted: ${commitChain.error}` };
        matched = findMatchingReceipt(commitChain.records);
        if (matched) activeChain = commitChain;
      }
    }
  }
  if (!matched) return { valid: false, targetSha, branch, reason: `No valid signed Stage 7 gate receipt found for ${targetSha}.` };

  if (baseCommit && !extendsLedgerStrict(activeChain, baseChain, { repoRoot: absRoot, commitRef: targetSha })) {
    return { valid: false, targetSha, branch, reason: 'Audit ledger continuity broken: historical records from base commit were truncated or rewritten.' };
  }
  if (isMultiParent) {
    const p2Commit = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${targetSha}^2`], absRoot) || '').trim();
    if (p2Commit && !preservesLedgerRecords(activeChain, readCommitChain(p2Commit, absRoot))) {
      return { valid: false, targetSha, branch, reason: 'Audit ledger continuity broken: records from merged branch were truncated or omitted.' };
    }
  }
  return { valid: true, targetSha, receipt: matched.metadata, chainHash: matched.currentHash, chainHead: activeChain.chainHead };
}
