import crypto from 'node:crypto';
import path from 'node:path';
import {
  AUDIT_RECORD_FILE_RE, EMPTY_TREE_SHA, computeAlignmentHashes, computeContentTreeSha,
  getCurrentGitBranch, gitExec, gitOutput, hasDirtyNonGovernanceFiles, hashTreeBlobMap,
  isAuditArtifactPath, isDocsOnlyDiff, parseTicketId, readBlobs, readChangeSet,
  readCiTargetBranch, readTreeBlobMap, resolveEffectiveDiffBase, resolveRange,
  sameShaPrefix, verifyCleanThreeWayBlobMaps, verifyCleanThreeWayMergeTrees
} from './git.mjs';
import { loadEffectivePolicy } from './config.mjs';
import {
  AUDIT_LEDGER_FILE, AUDIT_RECORDS_DIR, GENESIS_HASH, SEALIT_NOTES_REF, appendAuditRecord, calculateRecordHash,
  canonicalJSON, checkpointAuditChain, hasArchivedReceiptSig, mergeAuditChainFiles,
  migrateAuditChainToRecords, readCommitAuditState, readExternalReceiptRecords, reindexAuditChain,
  usesPerRecordAuditStore, verifyAuditChain, verifyAuditChainContent, verifyCheckpointContinuity
} from './ledger.mjs';
import {
  computeKernelDigest, computeTreeHash, readActiveSession, readEffectiveRepoLevel, readGateCache,
  readSessionStore, writeActiveSession, writeGateCache
} from './session.mjs';
import {
  ALLOWED_SIGNERS_FILE, CURRENT_RECEIPT_VERSION, RECEIPT_KEY_FILE, SSHSIG_NAMESPACE,
  SUPPORTED_RECEIPT_VERSIONS, findPrincipalForPubKey, hasAllowedSignersContent,
  inspectReceiptKeyStatus, isSupportedReceiptVersion, keyFileCommitState, loadReceiptKey,
  makeUnusableKeyError, resolveSshSigningKey, signReceiptPayload, signReceiptSsh,
  verifyCommittedAdrDecisions, verifyReceiptSignature, verifyReceiptSsh
} from './signing.mjs';

export {
  ALLOWED_SIGNERS_FILE, AUDIT_LEDGER_FILE, AUDIT_RECORDS_DIR, CURRENT_RECEIPT_VERSION,
  GENESIS_HASH, RECEIPT_KEY_FILE, SEALIT_NOTES_REF, SSHSIG_NAMESPACE, SUPPORTED_RECEIPT_VERSIONS,
  appendAuditRecord, calculateRecordHash, checkpointAuditChain, computeKernelDigest,
  computeTreeHash, inspectReceiptKeyStatus, isSupportedReceiptVersion, loadReceiptKey,
  mergeAuditChainFiles, migrateAuditChainToRecords, readActiveSession, readCommitAuditState,
  readEffectiveRepoLevel, readGateCache, readSessionStore, reindexAuditChain, resolveSshSigningKey,
  signReceiptPayload, signReceiptSsh, usesPerRecordAuditStore, verifyAuditChain,
  verifyAuditChainContent, verifyReceiptSignature, verifyReceiptSsh, writeActiveSession,
  writeGateCache
};

function isValidAuditArtifactEntry(e) {
  if (!e || !isAuditArtifactPath(e.path)) return false;
  if (e.path === AUDIT_LEDGER_FILE || e.path === `${AUDIT_RECORDS_DIR}/.gitkeep`) {
    return e.status !== 'D' && e.newMode === '100644';
  }
  return AUDIT_RECORD_FILE_RE.test(e.path) && e.status === 'A' && e.newMode === '100644';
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
    return cs.entries.every((e) => isValidAuditArtifactEntry(e));
  } catch {
    return false;
  }
}

function verifyAuditRecordsImmutability(ancestorSha, targetSha, repoRoot) {
  if (!ancestorSha || !targetSha || ancestorSha === EMPTY_TREE_SHA || ancestorSha === targetSha) return true;
  try {
    const cs = readChangeSet({ baseSha: ancestorSha, headSha: targetSha, source: 'commit', repoRoot });
    for (const e of cs.entries) {
      if (e.path === AUDIT_RECORDS_DIR || e.path.startsWith(`${AUDIT_RECORDS_DIR}/`)) {
        if (!isValidAuditArtifactEntry(e)) return false;
      }
    }
    return true;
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
  return readCommitAuditState(commitSha, repoRoot);
}

function splitChainParts(chainObj) {
  const all = chainObj?.records || [];
  const jsonlRecords = chainObj?.jsonlChain?.records ?? all.filter((r) => !r?._fromRecordsDir);
  const jsonl = chainObj?.jsonlChain || {
    present: jsonlRecords.length > 0,
    valid: Boolean(chainObj?.valid),
    records: jsonlRecords,
    recordsCount: jsonlRecords.length,
    chainHead: chainObj?.chainHead || GENESIS_HASH
  };
  const filesMap = new Map();
  for (const r of all) {
    if (r?._fromRecordsDir && r._relFile) filesMap.set(r._relFile, r.recordHash || r.currentHash);
  }
  return { jsonl, filesMap };
}

export function verifyStagedMergeAuditChain({ indexTree, headRef = 'HEAD', p2Ref, receiptSig, externalReceipt = false, repoRoot = '.' } = {}) {
  if (!indexTree || !p2Ref) return { valid: false, reason: 'Missing merge index tree or source commit.' };
  const indexChain = readCommitChain(indexTree, repoRoot);
  const headChain = readCommitChain(headRef, repoRoot);
  const p2Chain = readCommitChain(p2Ref, repoRoot);
  if (!indexChain.valid || (!indexChain.present && (headChain.present || p2Chain.present || (receiptSig && !externalReceipt)))) {
    return { valid: false, reason: `Staged audit store in merge index is missing or corrupted (${AUDIT_LEDGER_FILE} / ${AUDIT_RECORDS_DIR}).` };
  }
  if (headChain.present && !extendsLedgerStrict(indexChain, headChain, { repoRoot, commitRef: indexTree })) {
    return { valid: false, reason: 'Staged merge index truncates or rewrites target branch audit history.' };
  }
  if (p2Chain.present && !preservesLedgerRecords(indexChain, p2Chain, { repoRoot, commitRef: indexTree })) {
    return { valid: false, reason: 'Staged merge index omits audit records from merged branch.' };
  }
  if (receiptSig && !externalReceipt && !hasReceiptSig(indexChain, receiptSig)) {
    return { valid: false, reason: 'Staged merge index does not contain the verified Stage 7 receipt.' };
  }
  return { valid: true };
}

function hasReceiptSig(chainObj, sigValue, opts = null) {
  if (!sigValue || !chainObj?.valid) return false;
  if ((chainObj.records || []).some((r) => r.metadata?.signature?.value === sigValue)) return true;
  const { jsonl } = splitChainParts(chainObj);
  if (opts && jsonl.records?.[0]?.event === 'EPOCH_CHECKPOINT') return hasArchivedReceiptSig(jsonl, sigValue, opts);
  return false;
}

function extendsLedgerStrict(activeChain, baseChain, opts = null) {
  if (!baseChain?.present) return true;
  if (!baseChain.valid || !activeChain?.valid) return false;
  const activeParts = splitChainParts(activeChain);
  const baseParts = splitChainParts(baseChain);
  for (const [relFile, hash] of baseParts.filesMap.entries()) {
    if (activeParts.filesMap.get(relFile) !== hash) return false;
  }
  const aJ = activeParts.jsonl;
  const bJ = baseParts.jsonl;
  if (!bJ.present || bJ.recordsCount === 0) return true;
  if (aJ.recordsCount >= bJ.recordsCount && aJ.records[bJ.recordsCount - 1]?.currentHash === bJ.chainHead) return true;
  if (opts && aJ.records?.[0]?.event === 'EPOCH_CHECKPOINT') return verifyCheckpointContinuity(aJ, bJ, opts);
  return false;
}

function preservesLedgerRecords(activeChain, otherChain, opts = null) {
  if (extendsLedgerStrict(activeChain, otherChain, opts)) return true;
  if (!otherChain?.valid || !activeChain?.valid) return false;
  const activeParts = splitChainParts(activeChain);
  const otherParts = splitChainParts(otherChain);
  for (const [relFile, hash] of otherParts.filesMap.entries()) {
    if (activeParts.filesMap.get(relFile) !== hash) return false;
  }
  if (otherParts.jsonl.recordsCount === 0) return true;
  if (activeParts.jsonl.recordsCount < otherParts.jsonl.recordsCount) return false;
  const activeSet = new Set((activeParts.jsonl.records || []).map((r) => `${r.event}:${canonicalJSON(r.metadata)}`));
  return (otherParts.jsonl.records || []).every((r) => activeSet.has(`${r.event}:${canonicalJSON(r.metadata)}`));
}

function reconstructSealedTreeMaps(receipt, sqParent, repoRoot) {
  if (!receipt?.treeSha || !sqParent) return null;
  const resolvedHead = receipt.headSha
    ? (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${receipt.headSha}^{commit}`], repoRoot) || '').trim()
    : '';
  if (resolvedHead) {
    const mapSealed = readTreeBlobMap(resolvedHead, repoRoot);
    if (!mapSealed || hashTreeBlobMap(mapSealed) !== receipt.treeSha) return null;
    const mbSha = (gitOutput(['merge-base', '--end-of-options', sqParent, resolvedHead], repoRoot) || '').trim();
    if (!mbSha) return null;
    const mapMb = readTreeBlobMap(mbSha, repoRoot);
    return mapMb ? { mbSha, mapMb, mapSealed } : null;
  }
  if (!receipt.baseSha || receipt.baseSha === EMPTY_TREE_SHA || !Array.isArray(receipt.treeDelta)) return null;
  const mbSha = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${receipt.baseSha}^{commit}`], repoRoot) || '').trim();
  if (!mbSha) return null;
  const anc = gitExec(['merge-base', '--is-ancestor', '--end-of-options', mbSha, sqParent], repoRoot);
  if (anc.error || anc.status !== 0) return null;
  const mapMb = readTreeBlobMap(mbSha, repoRoot);
  if (!mapMb) return null;
  const mapSealed = new Map(mapMb);
  for (const d of receipt.treeDelta) {
    if (!d || typeof d.path !== 'string' || !d.path || isAuditArtifactPath(d.path)) return null;
    if (d.meta === null) mapSealed.delete(d.path);
    else if (typeof d.meta === 'string' && d.meta) mapSealed.set(d.path, d.meta);
    else return null;
  }
  if (hashTreeBlobMap(mapSealed) !== receipt.treeSha) return null;
  return { mbSha, mapMb, mapSealed };
}

function resolveSingleParentSquashBase(receipt, targetSha, repoRoot, { externalReceipt = false, extRecords = [] } = {}) {
  const sigVal = receipt?.signature?.value;
  if (!receipt?.treeSha || !sigVal || !targetSha) return null;
  const targetChain = readCommitChain(targetSha, repoRoot);
  if (externalReceipt ? (targetChain.present && !targetChain.valid) : (!targetChain.present || !targetChain.valid || !hasReceiptSig(targetChain, sigVal))) {
    return null;
  }
  let sqCommit = targetSha;
  while (true) {
    const prev = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${sqCommit}^1`], repoRoot) || '').trim();
    const prev2 = prev ? (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${sqCommit}^2`], repoRoot) || '').trim() : '';
    if (!prev || prev2 || !isAuditOnlyCommitRange(prev, sqCommit, repoRoot)) break;
    sqCommit = prev;
  }
  const mapSq = readTreeBlobMap(sqCommit, repoRoot);
  if (!mapSq) return null;
  const hasReachableHead = Boolean(
    receipt.headSha && (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${receipt.headSha}^{commit}`], repoRoot) || '').trim()
  );
  const hasOwnForeignReceipt = (sha, priorChain, priorSha) => {
    const ch = readCommitChain(sha, repoRoot);
    if (
      (ch.records || []).some(
        (r) =>
          (r.event === 'STAGE_7_GATE_RECEIPT_SIGNED' || r.event === 'GATE_RECEIPT_ISSUED') &&
          r.metadata?.signature?.value &&
          r.metadata.signature.value !== sigVal &&
          (!priorChain || !hasReceiptSig(priorChain, r.metadata.signature.value, { repoRoot, commitRef: priorSha }))
      )
    ) {
      return true;
    }
    const shaTree = computeContentTreeSha(sha, repoRoot);
    return (extRecords || []).some((r) => {
      const rSig = r?.metadata?.signature?.value;
      if (!rSig || rSig === sigVal) return false;
      return r._noteObjectSha === sha || r.metadata?.headSha === sha || (Boolean(shaTree) && r.metadata?.treeSha === shaTree);
    });
  };

  const intermediateMaps = [];
  let curStep = sqCommit;
  for (let hop = 0; hop < 32; hop++) {
    const candParent = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${curStep}^1`], repoRoot) || '').trim();
    const candParent2 = candParent ? (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${curStep}^2`], repoRoot) || '').trim() : '';
    if (!candParent || candParent2 || !isProtectedBranchHistory(candParent, repoRoot)) return null;
    const candChain = readCommitChain(candParent, repoRoot);
    if (hasReceiptSig(candChain, sigVal, { repoRoot, commitRef: candParent })) return null;

    if (hop > 0) {
      if (hasOwnForeignReceipt(curStep, candChain, candParent)) return null;
      const interMap = readTreeBlobMap(curStep, repoRoot);
      if (!interMap) return null;
      intermediateMaps.push(interMap);
    }

    if (
      preservesLedgerRecords(targetChain, candChain, { repoRoot, commitRef: targetSha }) &&
      verifyAuditRecordsImmutability(candParent, targetSha, repoRoot)
    ) {
      const mapCand = readTreeBlobMap(candParent, repoRoot);
      const reconstructed = mapCand ? reconstructSealedTreeMaps(receipt, candParent, repoRoot) : null;
      if (reconstructed) {
        let candEligible = candParent === reconstructed.mbSha;
        if (!candEligible) {
          let probe = candParent;
          for (let pHop = 0; pHop < 16 && probe; pHop++) {
            if (probe === reconstructed.mbSha) { candEligible = true; break; }
            if ((gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${probe}^2`], repoRoot) || '').trim()) {
              candEligible = true;
              break;
            }
            const probeP1 = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${probe}^1`], repoRoot) || '').trim();
            if (!probeP1) break;
            if (hasOwnForeignReceipt(probe, readCommitChain(probeP1, repoRoot), probeP1)) { candEligible = true; break; }
            if (
              !isAuditOnlyCommitRange(probeP1, probe, repoRoot) &&
              !isDocsOnlyDiff(readChangeSet({ baseSha: probeP1, headSha: probe, source: 'commit', repoRoot }))
            ) {
              break;
            }
            probe = probeP1;
          }
        }
        const cleanIntermediates = candEligible && intermediateMaps.every((im) => {
          for (const [p, meta] of im.entries()) {
            if (meta !== mapCand.get(p) && reconstructed.mapSealed.get(p) === reconstructed.mapMb.get(p)) return false;
          }
          for (const [p, meta] of mapCand.entries()) {
            if (im.get(p) !== meta && reconstructed.mapSealed.get(p) === reconstructed.mapMb.get(p)) return false;
          }
          return true;
        });
        if (cleanIntermediates && verifyCleanThreeWayBlobMaps(reconstructed.mapMb, mapCand, reconstructed.mapSealed, mapSq)) {
          return candParent;
        }
      } else if (hop === 0 && !hasReachableHead && !receipt.baseSha && !Array.isArray(receipt.treeDelta)) {
        if (computeContentTreeSha(sqCommit, repoRoot) === receipt.treeSha) return candParent;
      }
    }
    curStep = candParent;
  }
  return null;
}

function verifySingleParentCleanSquash(receipt, targetSha, repoRoot, opts = {}) {
  return Boolean(resolveSingleParentSquashBase(receipt, targetSha, repoRoot, opts));
}

function verifySquashedProtectedParent(receipt, p1, p2, repoRoot, opts = {}) {
  const sigVal = receipt?.signature?.value;
  if (!sigVal || !isProtectedBranchHistory(p2, repoRoot)) return false;
  if (hasReceiptSig(readCommitChain(p1, repoRoot), sigVal, { repoRoot, commitRef: p1 })) return false;
  return verifySingleParentCleanSquash(receipt, p2, repoRoot, opts);
}

function verifyTwoParentCleanMerge(receipt, targetSha, repoRoot, depth = 0, opts = {}) {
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
    (depth === 0 && !p2MultiParent && verifySquashedProtectedParent(receipt, p1, p2, repoRoot, opts)) ||
    (depth < 1 && p2MultiParent && verifyTwoParentCleanMerge(receipt, p2, repoRoot, depth + 1, opts));
  if (!p2Matches) return false;

  const mb = (gitOutput(['merge-base', '--end-of-options', p1, p2], repoRoot) || '').trim();
  return verifyCleanThreeWayMergeTrees({ mbSha: mb, p1Ref: p1, p2Ref: p2, targetRef: targetSha, repoRoot });
}

export function issueGateReceipt({ repoRoot = '.', docsOnly = false, reviewerOverride = null, peerReviewOverride = null, storageOverride = null } = {}) {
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
  const effLevel = Number.isInteger(config?.level) ? config.level : 3;
  if (effLevel < 3) {
    return { success: false, reason: `Refusing to issue gate receipt at Level ${effLevel}: merge receipts require Level 3 (proof).` };
  }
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

  const mapBase = range.baseSha && range.baseSha !== EMPTY_TREE_SHA ? readTreeBlobMap(range.baseSha, repoRoot) : new Map();
  const mapHead = readTreeBlobMap(headSha, repoRoot) || new Map();
  const treeDelta = [];
  if (mapBase) {
    for (const rel of [...new Set([...mapBase.keys(), ...mapHead.keys()])].sort()) {
      const bMeta = mapBase.get(rel) ?? null;
      const hMeta = mapHead.get(rel) ?? null;
      if (bMeta !== hMeta) treeDelta.push({ path: rel, meta: hMeta });
    }
  }

  const payload = {
    receiptId: `GATE-RECEIPT-${issueRef}-${headSha.slice(0, 8)}`,
    version: CURRENT_RECEIPT_VERSION,
    issueId: parsedIssueId,
    branch,
    baseBranch: range.effectiveBase || null,
    baseSha: range.baseSha || null,
    headSha,
    treeSha,
    treeDelta,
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

  const effectiveStorage = ['notes', 'records', 'both'].includes(storageOverride)
    ? storageOverride
    : ['notes', 'records', 'both'].includes(config?.receipts?.storage)
      ? config.receipts.storage
      : 'records';
  const auditRes = appendAuditRecord({
    event: 'STAGE_7_GATE_RECEIPT_SIGNED',
    metadata: receipt,
    storage: effectiveStorage,
    targetSha: headSha,
    repoRoot
  });

  return {
    success: true,
    storage: auditRes.storage || effectiveStorage,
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
  const anchorJsonl = trust.anchorChain?.jsonlChain || trust.anchorChain;
  const anchorCheckpointed = anchorJsonl?.records?.[0]?.event === 'EPOCH_CHECKPOINT';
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

  const ext = readExternalReceiptRecords(absRoot, targetSha);
  if (!ext.valid) return { valid: false, targetSha, branch, reason: ext.error };
  const isCommitAncestor = (a, b) => Boolean(a && b && gitExec(['merge-base', '--is-ancestor', '--end-of-options', a, b], absRoot).status === 0);
  const isReplayedExternalRecord = (r) => {
    const m = r.metadata;
    if (r._attestationSubjectSha && r._attestationSubjectSha !== targetSha && r._attestationSubjectSha !== m?.headSha) return true;
    for (const anc of [...new Set([trust.trustAnchorCommit, baseCommit].filter(Boolean))]) {
      if (isCommitAncestor(r._noteObjectSha, anc) || isCommitAncestor(m?.headSha, anc)) return true;
      const rangeArg = m?.baseSha && m.baseSha !== EMPTY_TREE_SHA && isCommitAncestor(m.baseSha, anc) ? `${m.baseSha}..${anc}` : anc;
      const revRaw = (gitOutput(['rev-list', '--max-count=257', '--end-of-options', rangeArg], absRoot) || '').trim();
      const ancCommits = revRaw ? revRaw.split(/\r?\n/).filter(Boolean) : [];
      if (ancCommits.length > 256) return true;
      for (const c of ancCommits) {
        if (c === m?.baseSha) continue;
        if (m?.treeSha && computeContentTreeSha(c, absRoot) === m.treeSha) return true;
        if (resolveSingleParentSquashBase(m, c, absRoot, { externalReceipt: true, extRecords: ext.records })) return true;
      }
    }
    return false;
  };

  let activeChain = chain;
  let unsupportedVersion = null;
  let matchedSquashBase = null;
  const findMatchingReceipt = (recordsList) =>
    (recordsList || [])
      .filter((r) => (r.event === 'STAGE_7_GATE_RECEIPT_SIGNED' || r.event === 'GATE_RECEIPT_ISSUED') && r.metadata)
      .reverse()
      .find((r) => {
        const m = r.metadata;
        const isExt = Boolean(r._fromExternal);
        if (effectiveBranch && m.branch !== effectiveBranch) return false;
        if (m.baseBranch && trust.effBase && m.baseBranch !== trust.effBase && !['develop', 'main', 'master'].includes(String(m.baseBranch).toLowerCase())) return false;
        if (!isSupportedReceiptVersion(m.version, { allowLegacyUnversioned: !r._fromRecordsDir && !isExt })) {
          unsupportedVersion = m.version ?? 'missing';
          return false;
        }
        const driftOk = m.driftPassed === true || m.driftCheckPassed === true;
        if (m.peerReviewApproved !== true || !driftOk || !verifySig(m)) return false;
        if (isReplayedReceipt(m.signature?.value) || (isExt && isReplayedExternalRecord(r))) return false;
        if (sameShaPrefix(m.headSha, targetSha) && m.headSha.length === targetSha.length) return true;
        if (isAuditOnlyCommitRange(m.headSha, targetSha, absRoot)) return true;
        if (!isMultiParent && m.treeSha && targetTreeSha && m.treeSha === targetTreeSha) {
          if (!baseCommit) return true;
          const recBase =
            m.baseSha && m.baseSha !== EMPTY_TREE_SHA
              ? m.baseSha
              : m.headSha
                ? (gitOutput(['merge-base', '--end-of-options', baseCommit, m.headSha], absRoot) || '').trim()
                : '';
          if (recBase && (recBase === baseCommit || computeContentTreeSha(recBase, absRoot) === computeContentTreeSha(baseCommit, absRoot))) {
            return true;
          }
        }
        if (!isMultiParent && !effectiveBranch) {
          const sqBase = resolveSingleParentSquashBase(m, targetSha, absRoot, { externalReceipt: isExt, extRecords: ext.records });
          if (sqBase) {
            matchedSquashBase = sqBase;
            return true;
          }
        }
        if (!effectiveBranch && verifyTwoParentCleanMerge(m, targetSha, absRoot, 0, { externalReceipt: isExt, extRecords: ext.records })) return true;
        return false;
      });

  let matched = null;
  if (isMultiParent) {
    const commitChain = readCommitChain(targetSha, absRoot);
    if (!commitChain.valid) return { valid: false, targetSha, branch, reason: `Missing or corrupted committed audit hash chain in merge commit ${targetSha}.` };
    activeChain = commitChain;
    matched = findMatchingReceipt([...(commitChain.records || []), ...ext.records]);
    if (!commitChain.present && !matched?._fromExternal) {
      return { valid: false, targetSha, branch, reason: `Missing or corrupted committed audit hash chain in merge commit ${targetSha}.` };
    }
  } else {
    matched = findMatchingReceipt([...(activeChain.records || []), ...ext.records]);
    if (!matched && targetSha) {
      const commitChain = readCommitChain(targetSha, absRoot);
      if (commitChain.present) {
        if (!commitChain.valid) return { valid: false, targetSha, branch, reason: `Audit hash chain in ${targetSha} corrupted: ${commitChain.error}` };
        matched = findMatchingReceipt([...(commitChain.records || []), ...ext.records]);
        if (matched) activeChain = commitChain;
      }
    }
  }
  if (!matched) {
    const verDetail = unsupportedVersion !== null ? `Unsupported receipt format version '${unsupportedVersion}'.` : `No valid signed Stage 7 gate receipt found for ${targetSha}.`;
    return { valid: false, targetSha, branch, reason: verDetail };
  }

  const effectiveBaseCommit = matchedSquashBase || baseCommit;
  const effectiveBaseChain = matchedSquashBase && matchedSquashBase !== baseCommit ? readCommitChain(matchedSquashBase, absRoot) : baseChain;
  if (effectiveBaseCommit && (!extendsLedgerStrict(activeChain, effectiveBaseChain, { repoRoot: absRoot, commitRef: targetSha }) || !verifyAuditRecordsImmutability(effectiveBaseCommit, targetSha, absRoot))) {
    return { valid: false, targetSha, branch, reason: 'Audit ledger continuity broken: historical records from base commit were truncated or rewritten.' };
  }
  if (isMultiParent) {
    const p2Commit = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${targetSha}^2`], absRoot) || '').trim();
    if (p2Commit && (!preservesLedgerRecords(activeChain, readCommitChain(p2Commit, absRoot), { repoRoot: absRoot, commitRef: targetSha }) || !verifyAuditRecordsImmutability(p2Commit, targetSha, absRoot))) {
      return { valid: false, targetSha, branch, reason: 'Audit ledger continuity broken: records from merged branch were truncated or omitted.' };
    }
  }
  if (matched.metadata?.version && matched.metadata.version !== '0.1.0') {
    const adrVer = verifyCommittedAdrDecisions({
      baseCommit: effectiveBaseCommit,
      targetSha,
      repoRoot: absRoot,
      activeAllowedSigners,
      hmacKey: key,
      isHistorical: trust.isHistorical,
      commitDateMs
    });
    if (!adrVer.valid) return { valid: false, targetSha, branch, reason: adrVer.reason };
  }
  return { valid: true, external: Boolean(matched._fromExternal), targetSha, receipt: matched.metadata, chainHash: matched.currentHash, chainHead: activeChain.chainHead };
}
