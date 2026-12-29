import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertNoSymlinkAncestors,
  fileExists,
  gitOutput,
  readBlobs,
  resolveEffectiveDiffBase,
  resolveGitCommonRepoRoot,
  resolveInsideRepo,
  withFileLock,
  writeFileAtomic
} from './git.mjs';

export const AUDIT_LEDGER_FILE = 'docs/AUDIT_CHAIN.jsonl';
export const AUDIT_ARCHIVE_DIR = 'docs/audit-archive';
export const GENESIS_HASH = '0000000000000000000000000000000000000000000000000000000000000000';
export const CURRENT_RECORD_VERSION = '0.2.0';
export const SUPPORTED_RECORD_VERSIONS = Object.freeze(new Set(['0.1.0', '0.2.0']));

export function isSupportedRecordVersion(ver, { allowLegacyUnversioned = false } = {}) {
  if (ver === undefined && allowLegacyUnversioned) return true;
  return typeof ver === 'string' && SUPPORTED_RECORD_VERSIONS.has(ver);
}

export function canonicalJSON(value) {
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? 'null' : canonicalJSON(v))).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .filter((k) => value[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJSON(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

export function calculateRecordHash({ index, timestamp, event, metadata, previousHash }) {
  const payload = JSON.stringify({ index, timestamp, event, metadata, previousHash });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function assertSafeAuditPath(absRoot) {
  const auditPath = path.join(absRoot, AUDIT_LEDGER_FILE);
  assertNoSymlinkAncestors(absRoot, path.dirname(auditPath));
  const st = fs.lstatSync(auditPath, { throwIfNoEntry: false });
  if (st && st.isSymbolicLink()) {
    const err = new Error(`Refusing symlink at '${AUDIT_LEDGER_FILE}'.`);
    err.code = 'OUTSIDE_REPO_PATH';
    throw err;
  }
  return auditPath;
}

export function verifyAuditChainContent(rawContent = '') {
  const content = String(rawContent || '').trim();
  if (!content) {
    return { valid: true, recordsCount: 0, gateReceiptsCount: 0, chainHead: GENESIS_HASH, merkleRoot: GENESIS_HASH, records: [], message: 'Audit chain is empty.' };
  }

  const lines = content.replace(/\r\n/g, '\n').split('\n').filter(Boolean);
  let expectedPrevHash = GENESIS_HASH;
  let gateReceiptsCount = 0;
  const records = [];

  for (let i = 0; i < lines.length; i++) {
    let parsed;
    try {
      parsed = JSON.parse(lines[i]);
    } catch (err) {
      return { valid: false, errorIndex: i, error: `Malformed JSON at line ${i + 1}: ${err.message}`, recordsCount: lines.length, gateReceiptsCount };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { valid: false, errorIndex: i, error: `Malformed record at line ${i + 1}: expected JSON object.`, recordsCount: lines.length, gateReceiptsCount };
    }
    if (!isSupportedRecordVersion(parsed.version, { allowLegacyUnversioned: true })) {
      return { valid: false, errorIndex: i, error: `Unsupported audit record format version '${parsed.version}' at line ${i + 1}.`, recordsCount: lines.length, gateReceiptsCount };
    }
    if (parsed.index !== i) {
      return { valid: false, errorIndex: i, error: `Index mismatch at record ${i}: expected ${i}, found ${parsed.index}`, recordsCount: lines.length, gateReceiptsCount };
    }
    if (parsed.previousHash !== expectedPrevHash) {
      return { valid: false, errorIndex: i, error: `Cryptographic chain broken at record ${i}: previousHash mismatch.`, recordsCount: lines.length, gateReceiptsCount };
    }
    const recalculated = calculateRecordHash({ index: parsed.index, timestamp: parsed.timestamp, event: parsed.event, metadata: parsed.metadata, previousHash: parsed.previousHash });
    if (recalculated !== parsed.currentHash) {
      return { valid: false, errorIndex: i, error: `SHA-256 tampering detected at record ${i}.`, recordsCount: lines.length, gateReceiptsCount };
    }
    if (parsed.event === 'STAGE_7_GATE_RECEIPT_SIGNED' || parsed.event === 'GATE_RECEIPT_ISSUED') gateReceiptsCount++;
    expectedPrevHash = parsed.currentHash;
    records.push(parsed);
  }

  return { valid: true, recordsCount: records.length, gateReceiptsCount, chainHead: expectedPrevHash, merkleRoot: expectedPrevHash, records, message: `Audit chain verified (${records.length} records, ${gateReceiptsCount} signed gate receipts).` };
}

export function verifyAuditChain(repoRoot = '.') {
  const absRoot = path.resolve(repoRoot);
  let auditPath;
  try {
    auditPath = assertSafeAuditPath(absRoot);
  } catch (err) {
    return { valid: false, errorIndex: 0, error: err.message, recordsCount: 0, gateReceiptsCount: 0 };
  }
  if (!fileExists(auditPath)) {
    return verifyAuditChainContent('');
  }
  return verifyAuditChainContent(fs.readFileSync(auditPath, 'utf8'));
}

export function appendAuditRecord({ event, metadata = {}, repoRoot = '.' } = {}) {
  const absRoot = path.resolve(repoRoot);
  const lockPath = path.join(resolveGitCommonRepoRoot(absRoot), '.agent', '.audit-chain.lock');
  return withFileLock(lockPath, () => {
    const auditPath = assertSafeAuditPath(absRoot);
    fs.mkdirSync(path.dirname(auditPath), { recursive: true });

    let previousHash = GENESIS_HASH;
    let index = 0;
    let separator = '';

    if (fileExists(auditPath)) {
      const rawContent = fs.readFileSync(auditPath, 'utf8');
      const content = rawContent.trim();
      if (rawContent.length > 0 && !rawContent.endsWith('\n')) separator = '\n';
      if (content) {
        const integrity = verifyAuditChainContent(rawContent);
        if (!integrity.valid) {
          throw new Error(`Refusing to append to corrupted audit ledger (${AUDIT_LEDGER_FILE}): ${integrity.error}`);
        }
        const last = integrity.records[integrity.records.length - 1];
        if (last) {
          index = last.index + 1;
          previousHash = last.currentHash;
        }
      }
    }

    const timestamp = new Date().toISOString();
    const currentHash = calculateRecordHash({ index, timestamp, event, metadata, previousHash });
    const record = { index, timestamp, event, metadata, previousHash, currentHash };
    fs.appendFileSync(auditPath, `${separator}${JSON.stringify(record)}\n`, 'utf8');
    return { success: true, record, auditPath };
  });
}

function recordDedupKey(r) {
  const sigVal = r?.metadata?.signature?.value;
  if (sigVal && (r.event === 'STAGE_7_GATE_RECEIPT_SIGNED' || r.event === 'GATE_RECEIPT_ISSUED')) {
    return `sig:${sigVal}`;
  }
  return `evt:${r.event}:${r.timestamp || ''}:${canonicalJSON(r.metadata || {})}`;
}

export function serializeAuditRecords(records = []) {
  return records.length > 0 ? `${records.map((r) => JSON.stringify(r)).join('\n')}\n` : '';
}

function extendsStrict(child, parent) {
  return (
    parent.recordsCount === 0 ||
    (child.recordsCount >= parent.recordsCount && child.records[parent.recordsCount - 1]?.currentHash === parent.chainHead)
  );
}

function preservesRecordsByFingerprint(supersetChain, subsetChain) {
  if (!subsetChain || subsetChain.recordsCount === 0) return true;
  if (!supersetChain?.valid || supersetChain.recordsCount < subsetChain.recordsCount) return false;
  const counts = new Map();
  for (const r of supersetChain.records || []) {
    const fp = recordDedupKey(r);
    counts.set(fp, (counts.get(fp) || 0) + 1);
  }
  for (const r of subsetChain.records || []) {
    const fp = recordDedupKey(r);
    const n = counts.get(fp) || 0;
    if (n <= 0) return false;
    counts.set(fp, n - 1);
  }
  return true;
}

function relinkRecordsOntoBase(baseChain, incomingChain) {
  const baseRecords = baseChain.records || [];
  const seen = new Set(baseRecords.map(recordDedupKey));
  const merged = [...baseRecords];
  let previousHash = baseChain.chainHead || GENESIS_HASH;
  let appended = 0;

  for (const rec of incomingChain.records || []) {
    const key = recordDedupKey(rec);
    if (seen.has(key)) continue;
    seen.add(key);
    const index = merged.length;
    const timestamp = rec.timestamp;
    const event = rec.event;
    const metadata = rec.metadata;
    const currentHash = calculateRecordHash({ index, timestamp, event, metadata, previousHash });
    merged.push({ index, timestamp, event, metadata, previousHash, currentHash });
    previousHash = currentHash;
    appended++;
  }

  return { records: merged, appended, chainHead: previousHash };
}

export function reindexAuditChain({ baseBranch = null, repoRoot = '.', write = false } = {}) {
  const absRoot = path.resolve(repoRoot);
  const effBase = resolveEffectiveDiffBase(baseBranch, absRoot);
  let baseCommit = '';
  for (const cand of [`origin/${effBase}`, effBase]) {
    const sha = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${cand}^{commit}`], absRoot) || '').trim();
    if (sha) { baseCommit = sha; break; }
  }
  if (!baseCommit) {
    return { success: false, baseBranch: effBase, error: `Cannot resolve base branch '${effBase}' for ledger reindex.` };
  }

  const headCommit = (gitOutput(['rev-parse', '--verify', '-q', 'HEAD^{commit}'], absRoot) || '').trim();
  const mbCommit = headCommit
    ? (gitOutput(['merge-base', '--end-of-options', baseCommit, headCommit], absRoot) || '').trim()
    : '';
  const blobSpecs = [`${baseCommit}:${AUDIT_LEDGER_FILE}`, ...(mbCommit && mbCommit !== baseCommit ? [`${mbCommit}:${AUDIT_LEDGER_FILE}`] : [])];
  const blobs = readBlobs(blobSpecs, absRoot);

  const baseChain = verifyAuditChainContent(blobs.get(`${baseCommit}:${AUDIT_LEDGER_FILE}`) || '');
  if (!baseChain.valid) {
    return { success: false, baseBranch: effBase, error: `Base branch audit ledger is corrupted: ${baseChain.error}` };
  }

  const ancestorChain = mbCommit
    ? (mbCommit === baseCommit ? baseChain : verifyAuditChainContent(blobs.get(`${mbCommit}:${AUDIT_LEDGER_FILE}`) || ''))
    : null;
  if (ancestorChain && !ancestorChain.valid) {
    return { success: false, baseBranch: effBase, error: `Merge-base audit ledger is corrupted: ${ancestorChain.error}` };
  }
  if (ancestorChain && !extendsStrict(baseChain, ancestorChain)) {
    return { success: false, baseBranch: effBase, error: `Refusing ledger reindex: base branch '${effBase}' truncated or rewrote merge-base history.` };
  }

  const execute = () => {
    const auditPath = assertSafeAuditPath(absRoot);
    const localRaw = fileExists(auditPath) ? fs.readFileSync(auditPath, 'utf8') : '';
    const localChain = verifyAuditChainContent(localRaw);
    if (!localChain.valid) {
      return { success: false, baseBranch: effBase, error: `Local audit ledger is corrupted: ${localChain.error}` };
    }
    if (ancestorChain && !extendsStrict(localChain, ancestorChain) && !preservesRecordsByFingerprint(localChain, ancestorChain)) {
      return { success: false, baseBranch: effBase, error: 'Refusing ledger reindex: local audit ledger truncated or rewrote merge-base history.' };
    }

    if (extendsStrict(localChain, baseChain)) {
      return {
        success: true,
        baseBranch: effBase,
        baseCommit,
        changed: false,
        written: false,
        baseRecordsCount: baseChain.recordsCount,
        recordsCount: localChain.recordsCount,
        appendedCount: localChain.recordsCount - baseChain.recordsCount,
        chainHead: localChain.chainHead,
        message: `Audit ledger already extends '${effBase}' cleanly (${localChain.recordsCount} records).`
      };
    }

    const relinked = relinkRecordsOntoBase(baseChain, localChain);
    const serialized = serializeAuditRecords(relinked.records);
    const verified = verifyAuditChainContent(serialized);
    if (!verified.valid) {
      return { success: false, baseBranch: effBase, error: `Reindexed ledger failed verification: ${verified.error}` };
    }

    if (write) {
      writeFileAtomic(auditPath, serialized);
    }

    return {
      success: true,
      baseBranch: effBase,
      baseCommit,
      changed: true,
      written: Boolean(write),
      baseRecordsCount: baseChain.recordsCount,
      recordsCount: verified.recordsCount,
      appendedCount: relinked.appended,
      chainHead: verified.chainHead,
      message: write
        ? `Reindexed ${relinked.appended} branch record(s) onto '${effBase}' (${verified.recordsCount} total records).`
        : `Dry-run: would reindex ${relinked.appended} branch record(s) onto '${effBase}' (${verified.recordsCount} total records). Pass --write to apply.`
    };
  };

  if (write) {
    const lockPath = path.join(resolveGitCommonRepoRoot(absRoot), '.agent', '.audit-chain.lock');
    return withFileLock(lockPath, execute);
  }
  return execute();
}

export function mergeAuditChainFiles({ basePath, oursPath, theirsPath, preferTheirs = null } = {}) {
  if (!basePath || !oursPath || !theirsPath) {
    return { success: false, error: 'audit merge-driver requires <base> <ours> <theirs> file paths.' };
  }
  for (const [label, p] of [['base', basePath], ['ours', oursPath], ['theirs', theirsPath]]) {
    if (!fileExists(p)) {
      return { success: false, error: `Refusing ledger merge: missing ${label} file '${p}'.` };
    }
  }
  const baseChain = verifyAuditChainContent(fs.readFileSync(basePath, 'utf8'));
  if (!baseChain.valid) return { success: false, error: `Merge ancestor ledger corrupted: ${baseChain.error}` };
  const oursChain = verifyAuditChainContent(fs.readFileSync(oursPath, 'utf8'));
  if (!oursChain.valid) return { success: false, error: `Ours ledger corrupted: ${oursChain.error}` };
  const theirsChain = verifyAuditChainContent(fs.readFileSync(theirsPath, 'utf8'));
  if (!theirsChain.valid) return { success: false, error: `Theirs ledger corrupted: ${theirsChain.error}` };

  if (!extendsStrict(oursChain, baseChain)) {
    return { success: false, error: 'Refusing ledger merge: ours truncated or rewrote ancestor history.' };
  }
  if (!extendsStrict(theirsChain, baseChain)) {
    return { success: false, error: 'Refusing ledger merge: theirs truncated or rewrote ancestor history.' };
  }

  const reflogAction = String(process.env.GIT_REFLOG_ACTION || '').trim();
  const mergingProtectedIntoBranch = preferTheirs === true || (preferTheirs === null && /^(?:merge|pull)\b.*\b(?:origin\/)?(?:develop|main|master)\b/i.test(reflogAction));
  const merged = extendsStrict(theirsChain, oursChain)
    ? { records: theirsChain.records, appended: theirsChain.recordsCount - oursChain.recordsCount, chainHead: theirsChain.chainHead }
    : extendsStrict(oursChain, theirsChain)
      ? { records: oursChain.records, appended: 0, chainHead: oursChain.chainHead }
      : mergingProtectedIntoBranch
        ? relinkRecordsOntoBase(theirsChain, oursChain)
        : relinkRecordsOntoBase(oursChain, theirsChain);

  const serialized = serializeAuditRecords(merged.records);
  const verified = verifyAuditChainContent(serialized);
  if (!verified.valid) return { success: false, error: `Merged ledger failed verification: ${verified.error}` };
  writeFileAtomic(path.resolve(oursPath), serialized);
  return {
    success: true,
    recordsCount: verified.recordsCount,
    appendedCount: merged.appended,
    chainHead: verified.chainHead,
    message: `Merged audit chain cleanly (${verified.recordsCount} records, +${merged.appended} re-linked).`
  };
}

const ARCHIVE_FILE_RE = /^docs\/audit-archive\/[A-Za-z0-9._-]+\.jsonl$/;

function loadVerifiedArchiveHop(cp, { repoRoot = '.', commitRef = null } = {}) {
  if (!cp || typeof cp.archivedFile !== 'string') return null;
  const relArchive = cp.archivedFile.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!ARCHIVE_FILE_RE.test(relArchive)) return null;
  const absRoot = path.resolve(repoRoot);
  let archivedRaw = null;
  if (commitRef) {
    archivedRaw = readBlobs([`${commitRef}:${relArchive}`], absRoot).get(`${commitRef}:${relArchive}`) ?? null;
  } else {
    try {
      const absArch = resolveInsideRepo(absRoot, relArchive);
      if (fileExists(absArch) && !fs.lstatSync(absArch).isSymbolicLink()) archivedRaw = fs.readFileSync(absArch, 'utf8');
    } catch { return null; }
  }
  if (typeof archivedRaw !== 'string' || !archivedRaw.trim()) return null;
  const digest = crypto.createHash('sha256').update(archivedRaw, 'utf8').digest('hex');
  if (digest !== cp.archivedChainSha256) return null;
  const archChain = verifyAuditChainContent(archivedRaw);
  if (!archChain.valid || archChain.chainHead !== cp.archivedRootHash || archChain.recordsCount !== cp.archivedRecordsCount) return null;
  if (cp.archivedGateReceiptsCount !== undefined && archChain.gateReceiptsCount !== cp.archivedGateReceiptsCount) return null;
  return { relArchive, archChain };
}

export function hasArchivedReceiptSig(chainObj, sigValue, { repoRoot = '.', commitRef = null, maxDepth = 32 } = {}) {
  if (!sigValue || !chainObj?.valid) return false;
  const visited = new Set();
  let cur = chainObj;
  for (let depth = 0; depth < maxDepth; depth++) {
    const first = cur?.records?.[0];
    if (first?.event !== 'EPOCH_CHECKPOINT') return false;
    const hop = loadVerifiedArchiveHop(first.metadata, { repoRoot, commitRef });
    if (!hop || visited.has(hop.relArchive)) return true; // fail closed on missing/corrupt/cyclic archive
    visited.add(hop.relArchive);
    if ((hop.archChain.records || []).some((r) => r.metadata?.signature?.value === sigValue)) return true;
    cur = hop.archChain;
  }
  return true; // fail closed if archive depth exceeds maxDepth
}

export function verifyCheckpointContinuity(activeChain, baseChain, { repoRoot = '.', commitRef = null, maxDepth = 32 } = {}) {
  const visited = new Set();
  const baseIsCheckpointed = baseChain?.records?.[0]?.event === 'EPOCH_CHECKPOINT';
  const baseCpKey = baseIsCheckpointed ? canonicalJSON(baseChain.records[0].metadata) : null;
  let cur = activeChain;
  let retained = [];
  let matchedCheckpointedBase = false;

  for (let depth = 0; depth <= maxDepth; depth++) {
    const first = cur?.records?.[0];
    if (first?.event !== 'EPOCH_CHECKPOINT') break;
    if (depth === maxDepth) return false;
    const hop = loadVerifiedArchiveHop(first.metadata, { repoRoot, commitRef });
    if (!hop || visited.has(hop.relArchive)) return false;
    visited.add(hop.relArchive);
    retained = [...cur.records.slice(1), ...retained];
    if (baseIsCheckpointed && canonicalJSON(first.metadata) === baseCpKey) {
      cur = hop.archChain;
      matchedCheckpointedBase = true;
      break;
    }
    cur = hop.archChain;
  }

  if (visited.size === 0) return false;
  if (!baseChain?.present || baseChain.recordsCount === 0) return true;
  if (!baseChain.valid) return false;
  if (matchedCheckpointedBase) {
    const remainingBase = baseChain.records.slice(1);
    if (retained.length < remainingBase.length) return false;
    return remainingBase.every((br, idx) => {
      const ar = retained[idx];
      return ar && ar.event === br.event && ar.timestamp === br.timestamp && canonicalJSON(ar.metadata) === canonicalJSON(br.metadata);
    });
  }
  if (baseChain.recordsCount <= cur.recordsCount) {
    return cur.records[baseChain.recordsCount - 1]?.currentHash === baseChain.chainHead;
  }
  if (baseChain.records[cur.recordsCount - 1]?.currentHash !== cur.chainHead) return false;
  const remainingBase = baseChain.records.slice(cur.recordsCount);
  if (retained.length < remainingBase.length) return false;
  return remainingBase.every((br, idx) => {
    const ar = retained[idx];
    return ar && ar.event === br.event && ar.timestamp === br.timestamp && canonicalJSON(ar.metadata) === canonicalJSON(br.metadata);
  });
}

export function checkpointAuditChain({ keep = 50, write = false, repoRoot = '.' } = {}) {
  const keepCount = Number(keep);
  if (!Number.isInteger(keepCount) || keepCount < 0) {
    return { success: false, error: `Invalid --keep value '${keep}': expected a non-negative integer.` };
  }
  const absRoot = path.resolve(repoRoot);
  const execute = () => {
    const current = verifyAuditChain(absRoot);
    if (!current.valid) return { success: false, error: `Audit ledger corrupted: ${current.error}` };
    if (current.recordsCount <= keepCount || current.recordsCount === 0) {
      return {
        success: true,
        needed: false,
        written: false,
        recordsCount: current.recordsCount,
        message: `Audit chain has ${current.recordsCount} record(s) (<= keep=${keepCount}); no checkpoint needed.`
      };
    }
    const splitIdx = current.recordsCount - keepCount;
    const archived = current.records.slice(0, splitIdx);
    const retained = current.records.slice(splitIdx);
    const archivedContent = serializeAuditRecords(archived);
    const archivedRootHash = archived[archived.length - 1].currentHash;
    const archivedChainSha256 = crypto.createHash('sha256').update(archivedContent, 'utf8').digest('hex');
    const archivedGateReceiptsCount = archived.filter((r) => r.event === 'STAGE_7_GATE_RECEIPT_SIGNED' || r.event === 'GATE_RECEIPT_ISSUED').length;
    const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15).replace('T', '-');
    const archivedFile = `${AUDIT_ARCHIVE_DIR}/AUDIT_CHAIN-${stamp}-${archivedRootHash.slice(0, 8)}.jsonl`;

    const cpMeta = { archivedFile, archivedRecordsCount: archived.length, archivedGateReceiptsCount, archivedRootHash, archivedChainSha256 };
    const cpTs = new Date().toISOString();
    const cpHash = calculateRecordHash({ index: 0, timestamp: cpTs, event: 'EPOCH_CHECKPOINT', metadata: cpMeta, previousHash: GENESIS_HASH });
    const nextRecords = [{ index: 0, timestamp: cpTs, event: 'EPOCH_CHECKPOINT', metadata: cpMeta, previousHash: GENESIS_HASH, currentHash: cpHash }];
    let prevHash = cpHash;
    for (const r of retained) {
      const index = nextRecords.length;
      const currentHash = calculateRecordHash({ index, timestamp: r.timestamp, event: r.event, metadata: r.metadata, previousHash: prevHash });
      nextRecords.push({ index, timestamp: r.timestamp, event: r.event, metadata: r.metadata, previousHash: prevHash, currentHash });
      prevHash = currentHash;
    }
    const serialized = serializeAuditRecords(nextRecords);
    const verified = verifyAuditChainContent(serialized);
    if (!verified.valid) return { success: false, error: `Checkpointed ledger failed verification: ${verified.error}` };

    if (write) {
      const auditPath = assertSafeAuditPath(absRoot);
      const absArchive = resolveInsideRepo(absRoot, archivedFile);
      assertNoSymlinkAncestors(absRoot, path.dirname(absArchive));
      fs.mkdirSync(path.dirname(absArchive), { recursive: true });
      writeFileAtomic(absArchive, archivedContent);
      writeFileAtomic(auditPath, serialized);
    }

    return {
      success: true,
      needed: true,
      written: Boolean(write),
      archivedFile,
      archivedRecordsCount: archived.length,
      retainedRecordsCount: retained.length,
      recordsCount: verified.recordsCount,
      chainHead: verified.chainHead,
      message: write
        ? `Checkpointed ${archived.length} record(s) to '${archivedFile}' (${verified.recordsCount} active record(s) remaining).`
        : `Dry-run: would archive ${archived.length} record(s) to '${archivedFile}' and keep ${retained.length} record(s) (pass --write to apply).`
    };
  };

  if (write) {
    const lockPath = path.join(resolveGitCommonRepoRoot(absRoot), '.agent', '.audit-chain.lock');
    return withFileLock(lockPath, execute);
  }
  return execute();
}
