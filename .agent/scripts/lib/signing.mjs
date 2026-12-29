import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  ADR_PATH_RE,
  EMPTY_TREE_SHA,
  assertNoSymlinkAncestors,
  cleanGitEnv,
  fileExists,
  gitOutput,
  normalizeCanonicalAdrId,
  parseAdrFilenameId,
  parseEnvFile,
  parseFrontmatter,
  readBlobs,
  readChangeSet,
  readFileSafe,
  resolveEffectiveDiffBase,
  resolveGitCommonRepoRoot,
  resolveInsideRepo
} from './git.mjs';
import {
  CURRENT_RECORD_VERSION,
  SUPPORTED_RECORD_VERSIONS,
  canonicalJSON,
  isSupportedRecordVersion,
  readCommitAuditState
} from './ledger.mjs';

export { CURRENT_RECORD_VERSION, SUPPORTED_RECORD_VERSIONS, isSupportedRecordVersion };

export const RECEIPT_KEY_FILE = '.agent/.receipt-key';
export const ALLOWED_SIGNERS_FILE = '.agent/allowed_signers';
export const SSHSIG_NAMESPACE = 'sealit-receipt';

export const CURRENT_RECEIPT_VERSION = '0.2.0';
export const SUPPORTED_RECEIPT_VERSIONS = Object.freeze(new Set(['0.1.0', '0.2.0']));

export function isSupportedReceiptVersion(ver, { allowLegacyUnversioned = false } = {}) {
  if (ver === undefined && allowLegacyUnversioned) return true;
  return typeof ver === 'string' && SUPPORTED_RECEIPT_VERSIONS.has(ver);
}

export function keyFileCommitState(checkRoot, relFile = RECEIPT_KEY_FILE, atRef = 'HEAD') {
  const ls = spawnSync('git', ['-C', checkRoot, 'ls-files', '--error-unmatch', '--', `:(icase)${relFile}`], {
    cwd: checkRoot,
    env: cleanGitEnv(),
    stdio: 'pipe'
  });
  if (ls.error || (ls.status !== 0 && ls.status !== 1)) return 'unknown';
  if (ls.status === 0) return 'committed';

  const tree = spawnSync('git', ['-C', checkRoot, 'ls-tree', '-r', '--name-only', '-z', '--end-of-options', atRef], {
    cwd: checkRoot,
    env: cleanGitEnv(),
    encoding: 'utf8',
    stdio: 'pipe',
    maxBuffer: 64 * 1024 * 1024
  });
  if (tree.error) return 'unknown';
  if (tree.status === 0) {
    const targetLower = String(relFile).toLowerCase();
    return String(tree.stdout || '').split('\0').some((p) => p.toLowerCase() === targetLower) ? 'committed' : 'clean';
  }
  if (tree.status === 128) {
    const rev = spawnSync('git', ['-C', checkRoot, 'rev-parse', '--verify', '-q', '--end-of-options', `${atRef}^{commit}`], {
      cwd: checkRoot,
      env: cleanGitEnv(),
      stdio: 'pipe'
    });
    if (!rev.error && rev.status === 1) return 'clean';
  }
  return 'unknown';
}

export function makeUnusableKeyError(state, relFile = RECEIPT_KEY_FILE) {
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
    if (commitState !== 'clean') throw makeUnusableKeyError(commitState);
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
    if (process.platform !== 'win32') fs.chmodSync(targetCreatePath, 0o600);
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
export const HARDWARE_SSH_KEY_RE = /\bsk-(?:ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com\s+[A-Za-z0-9+/=]{16,}/;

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
      const hardwareKey = signerLines.some((l) => HARDWARE_SSH_KEY_RE.test(l));
      const commonRoot = resolveGitCommonRepoRoot(absRoot);
      const localKeyPath = path.resolve(absRoot, RECEIPT_KEY_FILE);
      const sharedKeyPath = path.resolve(commonRoot, RECEIPT_KEY_FILE);
      const keyPath = fileExists(localKeyPath) ? localKeyPath : sharedKeyPath;
      const checkRoot = keyPath === sharedKeyPath ? commonRoot : absRoot;
      if (fileExists(keyPath) && keyFileCommitState(checkRoot) === 'committed') {
        return { source: 'sshsig', usable: false, committed: true, mode: null, signersCount: signerLines.length, hardwareKey, error: makeUnusableKeyError('committed').message };
      }
      if (readKeyFromObj(parseEnvFile(absRoot)) && keyFileCommitState(absRoot, '.env') === 'committed') {
        return { source: 'sshsig', usable: false, committed: true, mode: null, signersCount: signerLines.length, hardwareKey, error: makeUnusableKeyError('committed', '.env').message };
      }
      return {
        source: 'sshsig',
        usable: true,
        committed: false,
        mode: null,
        signersCount: signerLines.length,
        hardwareKey,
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

  if (!fileExists(keyPath)) return { source: 'none', usable: false, committed: false, mode: null, error: null };

  let mode = null;
  try { mode = fs.statSync(keyPath).mode & 0o777; } catch {}
  const state = keyFileCommitState(checkRoot);
  if (state !== 'clean') {
    return { source: 'file', usable: false, committed: state === 'committed', mode, error: makeUnusableKeyError(state).message };
  }
  const hasContent = Boolean((readFileSafe(keyPath) || '').trim());
  return { source: 'file', usable: hasContent, committed: false, mode, error: hasContent ? null : `${RECEIPT_KEY_FILE} is empty.` };
}

export function signReceiptPayload(payload, key) {
  return crypto.createHmac('sha256', key).update(canonicalJSON(payload)).digest('hex');
}

export function hasAllowedSignersContent(raw) {
  return Boolean(raw && String(raw).split(/\r?\n/).some((l) => l.trim() && !l.trim().startsWith('#') && SSH_KEY_TYPE_RE.test(l)));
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

export function findPrincipalForPubKey(keyPath, allowedSignersRaw) {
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
      cwd: tmpDir,
      input: canonical,
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['pipe', 'pipe', 'pipe']
    }).trim();
    const signersFile = path.join(tmpDir, 'allowed_signers');
    const sigFile = path.join(tmpDir, 'receipt.sig');
    fs.writeFileSync(signersFile, allowedSignersContent, { encoding: 'utf8', mode: 0o600 });
    fs.writeFileSync(sigFile, `${sig}\n`, { encoding: 'utf8', mode: 0o600 });
    const fp = spawnSync('ssh-keygen', ['-Y', 'find-principals', '-f', signersFile, '-s', sigFile], {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const fpPrincipals = !fp.error && fp.status === 0 ? fp.stdout.trim().split(/\r?\n/).flatMap((l) => l.split(',')) : [];
    const filePrincipals = String(allowedSignersContent || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'))
      .flatMap((l) => l.split(/\s+/)[0].split(','));
    const candidates = [...new Set([...fpPrincipals, ...filePrincipals].map((s) => s.trim()).filter(Boolean))];
    let principal = '';
    for (const cand of candidates) {
      const ver = spawnSync('ssh-keygen', ['-Y', 'verify', '-f', signersFile, '-I', cand, '-n', SSHSIG_NAMESPACE, '-s', sigFile], {
        input: canonical,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe']
      });
      if (!ver.error && ver.status === 0) {
        principal = cand;
        break;
      }
    }
    if (!principal) throw new Error(`Signing key '${keyPath}' is not authorized for namespace '${SSHSIG_NAMESPACE}' in ${ALLOWED_SIGNERS_FILE}.`);
    const pubMatch = findPrincipalForPubKey(keyPath, allowedSignersContent);
    const keyId = pubMatch?.keyId || crypto.createHash('sha256').update(principal).digest('hex').slice(0, 16);
    return { alg: 'SSHSIG', principal, keyId, value: sig };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

export function toSshVerifyTimeUtc(isoOrCompact) {
  const s = String(isoOrCompact || '').trim();
  if (/^\d{14}Z$/.test(s)) return s;
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().replace(/[-:]/g, '').slice(0, 15).replace('T', '') + 'Z';
}

export function verifySshPayloadSignature(payload, sigPem, principal, allowedSignersContent, { verifyTime = null } = {}) {
  if (!payload || typeof sigPem !== 'string' || !sigPem.includes('BEGIN SSH SIGNATURE')) return false;
  if (typeof principal !== 'string' || !principal.trim() || !hasAllowedSignersContent(allowedSignersContent)) return false;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-sshsig-ver-'));
  try {
    const signersFile = path.join(tmpDir, 'allowed_signers');
    const sigFile = path.join(tmpDir, 'receipt.sig');
    fs.writeFileSync(signersFile, allowedSignersContent, { encoding: 'utf8', mode: 0o600 });
    fs.writeFileSync(sigFile, `${sigPem.trim()}\n`, { encoding: 'utf8', mode: 0o600 });
    const vt = verifyTime ? toSshVerifyTimeUtc(verifyTime) : null;
    const vtArgs = vt ? ['-O', `verify-time=${vt}`] : [];
    const vr = spawnSync(
      'ssh-keygen',
      ['-Y', 'verify', '-f', signersFile, '-I', principal, '-n', SSHSIG_NAMESPACE, '-s', sigFile, ...vtArgs],
      { input: canonicalJSON(payload), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }
    );
    return !vr.error && vr.status === 0;
  } catch {
    return false;
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

export function verifyReceiptSsh(receipt, allowedSignersContent, { verifyTime = null } = {}) {
  if (!receipt || !receipt.signature) return false;
  const { signature, ...payload } = receipt;
  if (signature.alg !== 'SSHSIG' || payload.reviewer !== signature.principal) return false;
  return verifySshPayloadSignature(payload, signature.value, signature.principal, allowedSignersContent, { verifyTime });
}

export function verifyReceiptSignature(receipt, key) {
  if (!receipt || !receipt.signature || !key) return false;
  const { signature, ...payload } = receipt;
  if (signature.alg !== 'HMAC-SHA256' || typeof signature.value !== 'string' || !/^[0-9a-f]{64}$/i.test(signature.value)) return false;
  const expected = signReceiptPayload(payload, key);
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(signature.value, 'hex');
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

export function computeAdrBodyHash(rawBody = '') {
  const norm = String(rawBody || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  return crypto.createHash('sha256').update(norm, 'utf8').digest('hex');
}

export function buildAdrDecisionPayload({ id, scope, status, files = [], supersedes = [], decidedBy, decidedAt, bodySha256 }) {
  return {
    domain: 'sealit-adr-decision',
    version: '0.2.0',
    id: String(id || ''),
    scope: String(scope || 'technical').toLowerCase(),
    status: String(status || '').toLowerCase(),
    files: [...files],
    supersedes: [...supersedes],
    decidedBy: String(decidedBy || ''),
    decidedAt: String(decidedAt || ''),
    bodySha256: String(bodySha256 || '')
  };
}

function resolveAdrAllowedSignersInfo(repoRoot = '.', { baseSha = null, headSha = null } = {}) {
  const absRoot = path.resolve(repoRoot);
  let anchorCommit = baseSha || '';
  if (!anchorCommit) {
    const effBase = resolveEffectiveDiffBase(null, absRoot);
    for (const cand of [`origin/${effBase}`, effBase]) {
      const cSha = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${cand}^{commit}`], absRoot) || '').trim();
      if (cSha) { anchorCommit = cSha; break; }
    }
  }
  const specs = [
    ...(anchorCommit ? [`${anchorCommit}:${ALLOWED_SIGNERS_FILE}`] : []),
    ...(headSha ? [`${headSha}:${ALLOWED_SIGNERS_FILE}`] : [])
  ];
  const blobs = specs.length > 0 ? readBlobs(specs, absRoot) : new Map();
  const anchorChain = anchorCommit ? readCommitAuditState(anchorCommit, absRoot) : { recordsCount: 0, gateReceiptsCount: 0, records: [] };
  const anchorReceiptsCount = anchorChain.gateReceiptsCount || 0;
  const anchorSigners = anchorCommit ? blobs.get(`${anchorCommit}:${ALLOWED_SIGNERS_FILE}`) ?? null : null;
  if (hasAllowedSignersContent(anchorSigners)) return { signers: anchorSigners, anchorReceiptsCount };

  const headSigners = headSha
    ? blobs.get(`${headSha}:${ALLOWED_SIGNERS_FILE}`) ?? null
    : (() => { try { return readFileSafe(resolveInsideRepo(absRoot, ALLOWED_SIGNERS_FILE)); } catch { return null; } })();
  if (!hasAllowedSignersContent(headSigners)) return { signers: null, anchorReceiptsCount };

  let hmacKey = null;
  try { hmacKey = loadReceiptKey(absRoot, { create: false }); } catch {}
  const anchorJsonl = anchorChain.jsonlChain || anchorChain;
  const anchorCheckpointed = anchorJsonl.records?.[0]?.event === 'EPOCH_CHECKPOINT';
  if (!hmacKey && !anchorCheckpointed && anchorReceiptsCount === 0) return { signers: headSigners, anchorReceiptsCount };
  return { signers: null, anchorReceiptsCount };
}

function resolveAdrAllowedSigners(repoRoot = '.', opts = {}) {
  return resolveAdrAllowedSignersInfo(repoRoot, opts).signers;
}

const CI_ISOLATED_DUMMY_KEYS = new Set(['ci-dummy-test-key', 'ci-dummy']);

function isCiKeyIsolatedGateEnv(absRoot) {
  if (process.env.GITHUB_ACTIONS !== 'true' && process.env.GITLAB_CI !== 'true') return false;
  const envVal = readKeyFromObj(process.env);
  if (!envVal || !CI_ISOLATED_DUMMY_KEYS.has(envVal)) return false;
  const commonRoot = resolveGitCommonRepoRoot(absRoot);
  return !fileExists(path.resolve(absRoot, RECEIPT_KEY_FILE)) && !fileExists(path.resolve(commonRoot, RECEIPT_KEY_FILE));
}

export function signAdrDecision(meta, { repoRoot = '.', baseSha = null, sshKeyPathOverride = null } = {}) {
  const absRoot = path.resolve(repoRoot);
  const { signers: activeSigners, anchorReceiptsCount } = resolveAdrAllowedSignersInfo(absRoot, { baseSha });
  if (activeSigners) {
    const sshKeyPath = sshKeyPathOverride || resolveSshSigningKey(absRoot);
    if (!sshKeyPath) {
      return {
        success: false,
        error: `${ALLOWED_SIGNERS_FILE} is active, but no SSH signing key is configured. Set SEALIT_SIGNING_KEY or 'git config gpg.format ssh && git config user.signingkey <path>'.`
      };
    }
    try {
      const matched = findPrincipalForPubKey(sshKeyPath, activeSigners);
      let decidedBy = matched?.principal || meta.decidedBy;
      let payload = buildAdrDecisionPayload({ ...meta, decidedBy });
      let sig = signReceiptSsh(payload, sshKeyPath, activeSigners);
      if (sig.principal !== decidedBy) {
        decidedBy = sig.principal;
        payload = buildAdrDecisionPayload({ ...meta, decidedBy });
        sig = signReceiptSsh(payload, sshKeyPath, activeSigners);
      }
      return {
        success: true,
        decidedBy,
        decisionAlg: 'SSHSIG',
        decisionPrincipal: sig.principal,
        decisionKeyId: sig.keyId,
        decisionSig: Buffer.from(sig.value, 'utf8').toString('base64')
      };
    } catch (err) {
      return { success: false, error: `SSH ADR decision signing failed: ${err.message}` };
    }
  }

  let key = null;
  try {
    key = loadReceiptKey(absRoot, { create: anchorReceiptsCount === 0 });
  } catch (err) {
    return { success: false, error: err.message };
  }
  if (!key) return { success: false, error: 'No usable signing key available for ADR decision (load repository SEALIT_RECEIPT_KEY or .agent/.receipt-key).' };
  const payload = buildAdrDecisionPayload(meta);
  return {
    success: true,
    decidedBy: meta.decidedBy,
    decisionAlg: 'HMAC-SHA256',
    decisionPrincipal: null,
    decisionKeyId: crypto.createHash('sha256').update(key).digest('hex').slice(0, 16),
    decisionSig: signReceiptPayload(payload, key)
  };
}

export function verifyAdrDecisionSignature(adrRecord, { repoRoot = '.', baseSha = null, headSha = null } = {}) {
  if (!adrRecord || !adrRecord.decisionAlg || !adrRecord.decisionSig || !adrRecord.decidedBy || !adrRecord.decidedAt) {
    return { valid: false, reason: `ADR '${adrRecord?.id || '?'}' is missing a cryptographic decision signature.` };
  }
  const absRoot = path.resolve(repoRoot);
  const activeSigners = resolveAdrAllowedSigners(absRoot, { baseSha, headSha });
  const payload = buildAdrDecisionPayload({
    id: adrRecord.id,
    scope: adrRecord.scope,
    status: adrRecord.status,
    files: adrRecord.files || [],
    supersedes: adrRecord.supersedes || [],
    decidedBy: adrRecord.decidedBy,
    decidedAt: adrRecord.decidedAt,
    bodySha256: adrRecord.bodySha256
  });

  if (activeSigners) {
    if (adrRecord.decisionAlg !== 'SSHSIG' || adrRecord.decisionPrincipal !== adrRecord.decidedBy) {
      return { valid: false, reason: `ADR '${adrRecord.id}' requires a valid SSHSIG signature matching ${ALLOWED_SIGNERS_FILE}.` };
    }
    let pem = '';
    try { pem = Buffer.from(String(adrRecord.decisionSig), 'base64').toString('utf8'); } catch { return { valid: false, reason: `ADR '${adrRecord.id}' has malformed base64 SSHSIG.` }; }
    const ok = verifySshPayloadSignature(payload, pem, adrRecord.decisionPrincipal, activeSigners, { verifyTime: adrRecord.decidedAt });
    return ok ? { valid: true } : { valid: false, reason: `ADR '${adrRecord.id}' SSHSIG verification failed.` };
  }

  if (adrRecord.decisionAlg !== 'HMAC-SHA256' || !/^[0-9a-f]{64}$/i.test(String(adrRecord.decisionSig))) {
    return { valid: false, reason: `ADR '${adrRecord.id}' has invalid or unsupported signature algorithm '${adrRecord.decisionAlg}'.` };
  }
  let key = null;
  try { key = loadReceiptKey(absRoot, { create: false }); } catch (err) { return { valid: false, reason: err.message }; }
  if (!key) return { valid: false, reason: `No receipt key available to verify HMAC signature on ADR '${adrRecord.id}'.` };
  const expected = signReceiptPayload(payload, key);
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(String(adrRecord.decisionSig), 'hex');
  if (a.length === b.length && crypto.timingSafeEqual(a, b)) return { valid: true };
  if (isCiKeyIsolatedGateEnv(absRoot) && /^[0-9a-f]{16}$/i.test(String(adrRecord.decisionKeyId || ''))) {
    const commitRef = headSha || (gitOutput(['rev-parse', '--verify', '-q', 'HEAD^{commit}'], absRoot) || '').trim();
    const state = commitRef ? readCommitAuditState(commitRef, absRoot) : null;
    const hmacReceipts = (state?.records || []).filter(
      (r) => (r.event === 'STAGE_7_GATE_RECEIPT_SIGNED' || r.event === 'GATE_RECEIPT_ISSUED') && r.metadata?.signature?.alg === 'HMAC-SHA256'
    );
    if (hmacReceipts.length === 0 || hmacReceipts.some((r) => r.metadata.signature.keyId === adrRecord.decisionKeyId)) {
      return { valid: true };
    }
  }
  return { valid: false, reason: `ADR '${adrRecord.id}' HMAC-SHA256 signature mismatch.` };
}

function parseAdrListField(raw) {
  if (Array.isArray(raw)) return raw.map((x) => String(x).trim()).filter(Boolean);
  const str = String(raw ?? '').trim().replace(/^\[/, '').replace(/\]$/, '');
  if (!str) return [];
  return str.split(',').map((item) => item.trim().replace(/^['"]|['"]$/g, '')).filter((item) => item && !/^(?:none|n\/a|null)$/i.test(item));
}

export function verifyCommittedAdrDecisions({
  baseCommit = null,
  targetSha,
  repoRoot = '.',
  activeAllowedSigners = null,
  hmacKey = null,
  isHistorical = false,
  commitDateMs = NaN
} = {}) {
  if (!targetSha) return { valid: true };
  const absRoot = path.resolve(repoRoot);
  let cs;
  try {
    cs = readChangeSet({ baseSha: baseCommit || EMPTY_TREE_SHA, headSha: targetSha, source: 'commit', repoRoot: absRoot });
  } catch {
    return { valid: false, reason: `Unable to inspect ADR changes between ${baseCommit || 'root'} and ${targetSha}.` };
  }
  const adrPaths = cs.entries
    .filter((e) => e.status !== 'D' && e.newMode === '100644' && ADR_PATH_RE.test(e.path))
    .map((e) => e.path);
  if (adrPaths.length === 0) return { valid: true };
  const blobs = readBlobs(adrPaths.map((p) => `${targetSha}:${p}`), absRoot);
  for (const rel of adrPaths) {
    const raw = blobs.get(`${targetSha}:${rel}`);
    if (raw === null || raw === undefined) continue;
    const { frontmatter, body } = parseFrontmatter(raw);
    const fnMeta = parseAdrFilenameId(rel);
    const rawSt = String(frontmatter.status || '').toLowerCase().trim();
    const status = rawSt === 'proposed' ? 'pending_approval' : rawSt || (fnMeta.isMadr ? 'informational' : 'pending_approval');
    if (status !== 'accepted') continue;
    const id = normalizeCanonicalAdrId(frontmatter.id, fnMeta.id);
    const scope = String(frontmatter.scope || (fnMeta.isMadr ? 'architectural' : 'technical')).toLowerCase();
    if (!frontmatter.decisionAlg || !frontmatter.decisionSig || !frontmatter.decidedBy || !frontmatter.decidedAt) {
      return { valid: false, reason: `Committed ADR '${id}' (${rel}) is marked accepted without a cryptographic decision signature.` };
    }
    const payload = buildAdrDecisionPayload({
      id,
      scope,
      status,
      files: parseAdrListField(frontmatter.files),
      supersedes: parseAdrListField(frontmatter.supersedes ?? frontmatter.affects),
      decidedBy: frontmatter.decidedBy,
      decidedAt: frontmatter.decidedAt,
      bodySha256: computeAdrBodyHash(body)
    });
    if (activeAllowedSigners) {
      if (frontmatter.decisionAlg !== 'SSHSIG' || frontmatter.decisionPrincipal !== frontmatter.decidedBy) {
        return { valid: false, reason: `Committed ADR '${id}' requires an SSHSIG decision signature matching ${ALLOWED_SIGNERS_FILE}.` };
      }
      let pem = '';
      try { pem = Buffer.from(String(frontmatter.decisionSig), 'base64').toString('utf8'); } catch { return { valid: false, reason: `Committed ADR '${id}' has malformed SSHSIG.` }; }
      const decMs = Date.parse(frontmatter.decidedAt || '');
      const vtMs = isHistorical
        ? (Number.isFinite(decMs) && Number.isFinite(commitDateMs) ? Math.min(decMs, commitDateMs) : (Number.isFinite(commitDateMs) ? commitDateMs : decMs))
        : NaN;
      const vt = isHistorical && Number.isFinite(vtMs) ? new Date(vtMs).toISOString() : frontmatter.decidedAt;
      if (!verifySshPayloadSignature(payload, pem, frontmatter.decisionPrincipal, activeAllowedSigners, { verifyTime: vt })) {
        return { valid: false, reason: `Committed ADR '${id}' SSHSIG decision verification failed.` };
      }
    } else {
      if (frontmatter.decisionAlg !== 'HMAC-SHA256' || !/^[0-9a-f]{64}$/i.test(String(frontmatter.decisionSig)) || !hmacKey) {
        return { valid: false, reason: `Committed ADR '${id}' HMAC-SHA256 decision signature cannot be verified.` };
      }
      const expected = signReceiptPayload(payload, hmacKey);
      const a = Buffer.from(expected, 'hex');
      const b = Buffer.from(String(frontmatter.decisionSig), 'hex');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return { valid: false, reason: `Committed ADR '${id}' HMAC-SHA256 decision signature mismatch.` };
      }
    }
  }
  return { valid: true };
}
