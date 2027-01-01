import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  fileExists,
  getCurrentGitBranch,
  gitExec,
  gitOutput,
  hasBranch,
  hasDevelopBranch,
  hasDirtyNonGovernanceFiles,
  isAuditArtifactPath,
  isDocsOnlyDiff,
  normalizeTicketId,
  readBlobs,
  readChangeSet,
  readConfiguredBranching,
  readFileSafe,
  resolveDefaultBaseBranch,
  resolveEffectiveDiffBase,
  resolveGitCommonRepoRoot,
  resolveRange,
  verifyCleanThreeWayMergeTrees
} from './git.mjs';
import { loadConfig, loadEffectivePolicy } from './config.mjs';
import {
  issueGateReceipt,
  readActiveSession,
  readCommitAuditState,
  readEffectiveRepoLevel,
  readSessionStore,
  verifyAuditChain,
  verifyGateReceipt,
  verifyStagedMergeAuditChain,
  writeActiveSession
} from './receipt.mjs';
import { checkArchRings, checkSpecDrift } from './drift.mjs';
import { scanDiffSecrets } from './measure.mjs';
import {
  applyBranchProtection,
  buildHookTemplates,
  buildManagedHookBlock,
  collectContextPointers,
  inspectHooks,
  installHooks,
  mergeHookContent,
  resolveMergeSourceState,
  resolveSafeWorktreePath,
  uninstallHooks,
  verifyPreToolGuard
} from './hooks.mjs';

export {
  applyBranchProtection,
  buildHookTemplates,
  buildManagedHookBlock,
  inspectHooks,
  installHooks,
  mergeHookContent,
  uninstallHooks,
  verifyPreToolGuard
};

export const PROTECTED_BRANCHES = Object.freeze(['main', 'master', 'develop']);
const isProtectedBranch = (name) => PROTECTED_BRANCHES.includes(String(name || '').trim().toLowerCase());

function slugifyBranchTitle(title) {
  return String(title || 'work').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'work';
}

function allocateNextLocalId(sessions = {}) {
  let maxN = 0;
  for (const key of Object.keys(sessions)) {
    const m = String(key).match(/^L-(\d+)$/i);
    if (m && Number(m[1]) > maxN) maxN = Number(m[1]);
  }
  return `L-${maxN + 1}`;
}

export function beginSession({
  issueId = null, title = 'change', type = 'feat', branch = null,
  baseBranch = null, checkout = false, worktree = null, repoRoot = '.'
} = {}) {
  const absRoot = path.resolve(repoRoot);
  const explicitBase = baseBranch !== null && baseBranch !== undefined ? String(baseBranch).trim() : null;
  const resolvedBase = explicitBase || resolveDefaultBaseBranch(absRoot);
  let resolvedId = normalizeTicketId(issueId);
  let reservedId = null;
  const existingSessions = readSessionStore(absRoot).sessions || {};
  const isFreshReservation = (s) => Boolean(s?.reserved && (!s.startedAt || Date.now() - Date.parse(s.startedAt) < 60_000));
  if (resolvedId && isFreshReservation(existingSessions[resolvedId])) {
    return { success: false, error: `Session id '${resolvedId}' is being created by another begin; retry or pick another id.` };
  }
  if (!resolvedId) {
    writeActiveSession(absRoot, (store) => {
      for (const [k, v] of Object.entries(store.sessions || {})) {
        if (v?.reserved && !isFreshReservation(v)) delete store.sessions[k];
      }
      reservedId = allocateNextLocalId(store.sessions);
      store.sessions[reservedId] = { active: false, reserved: true, issueId: reservedId, startedAt: new Date().toISOString() };
      return store;
    });
    resolvedId = reservedId;
  }
  const fail = (error) => {
    if (reservedId) {
      writeActiveSession(absRoot, (store) => {
        if (store.sessions[reservedId]?.reserved) delete store.sessions[reservedId];
        return store;
      });
    }
    return { success: false, error };
  };

  let resolvedExplicitBaseSha = '';
  if (explicitBase !== null) {
    if (!explicitBase || explicitBase === 'HEAD' || explicitBase.startsWith('-')) {
      return fail(`Invalid base branch '${explicitBase}'.`);
    }
    const baseRefOk = gitExec(['check-ref-format', '--branch', explicitBase], absRoot);
    const baseSha = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${explicitBase}^{commit}`], absRoot) || '').trim();
    if (baseRefOk.error || baseRefOk.status !== 0 || !baseSha) {
      return fail(`Base branch '${explicitBase}' does not resolve to an existing branch commit.`);
    }
    resolvedExplicitBaseSha = baseSha;
  }

  const prefix = ['feat', 'fix', 'hotfix', 'chore', 'docs', 'refactor'].includes(String(type).toLowerCase()) ? String(type).toLowerCase() : 'feat';
  const curBranch = getCurrentGitBranch(absRoot);
  const defaultBranchName = `${prefix}/${/^\d+$/.test(resolvedId) ? `issue-${resolvedId}` : resolvedId}-${slugifyBranchTitle(title)}`;
  const targetBranch = branch || (!checkout && !worktree && curBranch && !isProtectedBranch(curBranch) ? curBranch : defaultBranchName);

  if (isProtectedBranch(targetBranch)) {
    return fail(`Cannot start session on protected branch '${targetBranch}'. Pass --checkout or switch to a feature branch.`);
  }
  if (targetBranch === 'HEAD' || targetBranch.startsWith('-')) return fail(`Invalid branch name '${targetBranch}'.`);
  if (explicitBase && explicitBase.toLowerCase() === targetBranch.toLowerCase()) {
    return fail(`Base branch '${explicitBase}' cannot equal target branch '${targetBranch}'.`);
  }
  if (explicitBase && !checkout && !worktree && curBranch && !isProtectedBranch(curBranch)) {
    const headShaNow = (gitOutput(['rev-parse', '--verify', '-q', 'HEAD^{commit}'], absRoot) || '').trim();
    const defBaseSha = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${resolveDefaultBaseBranch(absRoot)}^{commit}`], absRoot) || '').trim();
    if (headShaNow && resolvedExplicitBaseSha === headShaNow && headShaNow !== defBaseSha) {
      return fail(`Base branch '${explicitBase}' resolves to current HEAD commit; choose an ancestor base branch instead.`);
    }
  }
  const refCheck = gitExec(['check-ref-format', '--branch', targetBranch], absRoot);
  if (refCheck.error || refCheck.status !== 0) return fail(`Invalid branch name '${targetBranch}'.`);

  const existingById = existingSessions[resolvedId];
  if (!reservedId && existingById && existingById.active !== false && !existingById.reserved && existingById.branch && existingById.branch !== targetBranch) {
    return fail(`Active session '${resolvedId}' is already bound to branch '${existingById.branch}'; close it with 'sealit end --issue ${resolvedId}' or choose another id.`);
  }

  let resolvedWorktree = null;
  if (worktree) {
    resolvedWorktree = resolveSafeWorktreePath(absRoot, worktree);
    if (!resolvedWorktree) {
      return fail(`Worktree path '${worktree}' must be a new directory directly next to the repository ('../<name>') or under '<repo>/.worktrees/', and not a dot-name.`);
    }
    try { fs.mkdirSync(path.dirname(resolvedWorktree), { recursive: true }); } catch (err) {
      return fail(`Failed to create worktree parent directory: ${err.message}`);
    }
    const wtArgs = hasBranch(targetBranch, absRoot)
      ? ['worktree', 'add', resolvedWorktree, targetBranch]
      : ['worktree', 'add', '-b', targetBranch, resolvedWorktree, resolvedBase];
    const wtRes = gitExec(wtArgs, absRoot);
    if (wtRes.error || wtRes.status !== 0) return fail(`Failed to create git worktree: ${wtRes.stderr || wtRes.error?.message}`);
  } else if (checkout && curBranch !== targetBranch) {
    const hasLocalBranch = gitExec(['show-ref', '--verify', '--quiet', `refs/heads/${targetBranch}`], absRoot).status === 0;
    const hasOriginBranch = gitExec(['show-ref', '--verify', '--quiet', `refs/remotes/origin/${targetBranch}`], absRoot).status === 0;
    const baseCommitExists = Boolean((gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${resolvedBase}^{commit}`], absRoot) || '').trim());
    const coArgs = hasLocalBranch
      ? ['checkout', targetBranch, '--']
      : hasOriginBranch
        ? ['checkout', '-b', targetBranch, '--track', `origin/${targetBranch}`]
        : (explicitBase || (baseCommitExists && curBranch && !isProtectedBranch(curBranch)))
          ? ['checkout', '-b', targetBranch, resolvedBase, '--']
          : ['checkout', '-b', targetBranch];
    const coRes = gitExec(coArgs, absRoot);
    if (coRes.error || coRes.status !== 0) return fail(`Failed to checkout branch '${targetBranch}': ${coRes.stderr || coRes.error?.message}`);
  }

  const now = new Date().toISOString();
  let savedSession = null;
  let lostReservation = false;
  try {
    writeActiveSession(absRoot, (store) => {
      if (reservedId && !store.sessions[reservedId]?.reserved) {
        lostReservation = true;
        return store;
      }
      const prev = store.sessions[resolvedId]?.reserved ? {} : store.sessions[resolvedId] || {};
      const nextBase = explicitBase || prev.baseBranch || resolvedBase;
      const baseChanged = Boolean(prev.baseBranch && prev.baseBranch !== nextBase);
      savedSession = {
        active: true, issueId: resolvedId, title: String(title || prev.title || '').trim() || null,
        type: prefix, branch: targetBranch, baseBranch: nextBase,
        worktree: resolvedWorktree || prev.worktree || null, peerReview: prev.peerReview || null,
        lastGate: baseChanged ? null : (prev.lastGate || null), startedAt: prev.startedAt || now, updatedAt: now
      };
      store.sessions[resolvedId] = savedSession;
      store.activeSessionId = resolvedId;
      return store;
    });
  } catch (err) {
    if (resolvedWorktree) gitExec(['worktree', 'remove', '--force', '--', resolvedWorktree], resolveGitCommonRepoRoot(absRoot));
    throw err;
  }
  if (lostReservation) {
    if (resolvedWorktree) gitExec(['worktree', 'remove', '--force', '--', resolvedWorktree], resolveGitCommonRepoRoot(absRoot));
    return { success: false, error: `Session id '${resolvedId}' was claimed by another begin while this one ran; retry.` };
  }
  return { success: true, session: savedSession, branch: targetBranch, worktree: resolvedWorktree };
}

function resolveSessionDiffContext(repoRoot = '.', explicitBase = null) {
  const branch = getCurrentGitBranch(repoRoot);
  const session = readActiveSession(repoRoot, branch);
  const range = resolveRange({ baseBranch: explicitBase || session?.baseBranch || null, head: 'HEAD', repoRoot });
  const cs = readChangeSet({ ...range, source: 'worktree', repoRoot });
  return { branch, session, range, cs };
}

export function getSessionStatus(repoRoot = '.') {
  const { branch, session, range, cs } = resolveSessionDiffContext(repoRoot);
  const modifiedFiles = cs.paths;
  const mode = isDocsOnlyDiff(cs) ? 'docs-only' : 'code';
  const drift = checkSpecDrift({ ticketId: session?.issueId || null, baseBranch: range.effectiveBase, changeSet: cs, repoRoot });
  const headSha = range.headSha;
  const dirty = hasDirtyNonGovernanceFiles(repoRoot, { allowAuditChain: true });

  const gateFresh = Boolean(session?.lastGate?.passed && !dirty && headSha && session.lastGate.headSha === headSha);
  const reviewOk = mode === 'docs-only' || Boolean(session?.peerReview?.verdict === 'approve' && session.peerReview.headSha === headSha);

  return { active: Boolean(session), advisory: true, source: 'worktree', branch, headSha, dirty, mode, modifiedFiles, drift, session, readyForReceipt: Boolean(session && gateFresh && reviewOk && drift.passed) };
}

export function commitAndVerifyAuditReceipt({ receiptId = 'Stage 7', branch = null, storage = null, repoRoot = '.' } = {}) {
  if (storage === 'notes') {
    const curHead = (gitOutput(['rev-parse', '--verify', 'HEAD'], repoRoot) || '').trim() || null;
    const ver = verifyGateReceipt({ headSha: curHead, branch, repoRoot });
    return ver.valid
      ? { success: true, storedInNotes: true, commitSha: curHead, verify: ver, prBody: buildPrSummary(repoRoot) }
      : { success: false, commitSha: curHead, verify: ver, reason: `Git-notes receipt failed verification: ${ver.reason}` };
  }
  const stageTargets = [
    ...(fileExists(path.resolve(repoRoot, 'docs/AUDIT_CHAIN.jsonl')) ? ['docs/AUDIT_CHAIN.jsonl'] : []),
    ...(fileExists(path.resolve(repoRoot, 'docs/audit/records')) ? ['docs/audit/records'] : [])
  ];
  if (stageTargets.length === 0) stageTargets.push('docs/AUDIT_CHAIN.jsonl');
  const addRes = gitExec(['add', '--', ...stageTargets], repoRoot);
  if (addRes.error || addRes.status !== 0) {
    return { success: false, reason: `Failed to stage audit receipt (${stageTargets.join(', ')}): ${addRes.stderr || addRes.error?.message}` };
  }
  const commitRes = gitExec(['commit', '-m', `chore(audit): seal Stage 7 receipt (${receiptId})`], repoRoot);
  if (commitRes.error || commitRes.status !== 0) {
    return { success: false, reason: `Failed to commit audit receipt: ${commitRes.stderr || commitRes.error?.message}` };
  }
  const newHead = (gitOutput(['rev-parse', '--verify', 'HEAD'], repoRoot) || '').trim() || null;
  const ver = verifyGateReceipt({ headSha: newHead, branch, repoRoot });
  if (!ver.valid) return { success: false, commitSha: newHead, verify: ver, reason: `Committed receipt failed verification: ${ver.reason}` };
  return { success: true, commitSha: newHead, verify: ver, prBody: buildPrSummary(repoRoot) };
}

export function recordReviewVerdict({
  verdict, reviewer = '@sealit-gate', prNumber = null, notes = '', peerReview = '', archReview = '',
  commit = false, storageOverride = null, repoRoot = '.', execFn = execFileSync
} = {}) {
  const normVerdict = String(verdict || '').toLowerCase().trim();
  if (normVerdict !== 'approve' && normVerdict !== 'request-changes') {
    return { success: false, reason: `Invalid --verdict '${verdict}'. Expected 'approve' or 'request-changes'.` };
  }
  if (prNumber && !/^[1-9]\d*$/.test(String(prNumber).trim())) return { success: false, reason: `Invalid pull request number '${prNumber}'.` };
  if (normVerdict === 'approve' && hasDirtyNonGovernanceFiles(repoRoot, { allowAuditChain: true })) {
    return { success: false, reason: 'Cannot record an approved review on a dirty working tree. Commit or stash changes first.' };
  }
  const branch = getCurrentGitBranch(repoRoot);
  const active = readActiveSession(repoRoot, branch);
  if (!active) return { success: false, reason: `No active session found for branch '${branch}'.` };

  const headSha = (gitOutput(['rev-parse', '--verify', 'HEAD'], repoRoot) || '').trim() || null;
  const combinedNotes = [notes, peerReview, archReview].map((s) => String(s || '').trim()).filter(Boolean).join('\n\n');
  const reviewObj = { verdict: normVerdict, reviewer: String(reviewer || '@sealit-gate').trim(), headSha, notes: combinedNotes || null, recordedAt: new Date().toISOString() };
  const savePeerReview = () => writeActiveSession(repoRoot, (store) => {
    const key = String(normalizeTicketId(active.issueId) || active.issueId);
    if (store.sessions[key]) { store.sessions[key].peerReview = reviewObj; store.sessions[key].updatedAt = reviewObj.recordedAt; }
    return store;
  });

  let [receiptRes, commitRes] = [null, null];
  if (normVerdict === 'approve') {
    receiptRes = issueGateReceipt({ repoRoot, reviewerOverride: reviewObj.reviewer, peerReviewOverride: reviewObj, storageOverride });
    if (!receiptRes.success) return { success: false, review: reviewObj, reason: receiptRes.reason };
    savePeerReview();
    if (commit) {
      commitRes = commitAndVerifyAuditReceipt({ receiptId: receiptRes.receipt?.receiptId, branch, storage: receiptRes.storage, repoRoot });
      if (!commitRes.success) return { success: false, review: reviewObj, receipt: receiptRes.receipt, reason: commitRes.reason };
    }
  } else {
    savePeerReview();
  }

  let prCommented = false;
  if (prNumber) {
    const summaryBody = [
      `### Sealit Gate Review (${normVerdict.toUpperCase()})`,
      `- **Ticket**: \`${active.issueId}\` | **Branch**: \`${branch}\` | **Commit**: \`${headSha?.slice(0, 8) || 'unknown'}\``,
      `- **Reviewer**: \`${reviewObj.reviewer}\``,
      ...(receiptRes?.receipt ? [`- **Signed Receipt**: \`${receiptRes.receipt.receiptId}\``] : []),
      ...(combinedNotes ? ['', combinedNotes] : [])
    ].join('\n');
    try {
      execFn('gh', ['pr', 'comment', String(prNumber).trim(), '--body', summaryBody], { cwd: path.resolve(repoRoot), stdio: 'pipe', encoding: 'utf8' });
      prCommented = true;
    } catch (err) {
      return { success: false, review: reviewObj, receipt: receiptRes?.receipt || null, reason: `Failed to post PR comment: ${err.message}` };
    }
  }
  return {
    success: true, review: reviewObj, receipt: receiptRes?.receipt || null, storage: receiptRes?.storage || null,
    committed: Boolean(commitRes?.success && !commitRes?.storedInNotes), storedInNotes: Boolean(commitRes?.storedInNotes || receiptRes?.storage === 'notes'),
    commitSha: commitRes?.commitSha || null, verified: Boolean(commitRes?.verify?.valid), prBody: commitRes?.prBody || null, prCommented
  };
}

export function endSession({ issueId = null, repoRoot = '.' } = {}) {
  const absRoot = path.resolve(repoRoot);
  const curBranch = getCurrentGitBranch(absRoot);
  let worktreeToClean = null;
  let closedId = null;

  writeActiveSession(absRoot, (store) => {
    const targetId =
      normalizeTicketId(issueId) ||
      Object.keys(store.sessions || {}).find((k) => store.sessions[k]?.branch === curBranch && store.sessions[k]?.active !== false);
    if (!targetId || !store.sessions[targetId]) return store;

    closedId = String(targetId);
    worktreeToClean = store.sessions[closedId].worktree || null;
    store.sessions[closedId].active = false;
    store.sessions[closedId].endedAt = new Date().toISOString();

    // Only update activeSessionId if we just closed the currently active session!
    if (String(store.activeSessionId) === closedId) {
      const nextOpen = Object.keys(store.sessions).find((k) => store.sessions[k]?.active !== false);
      store.activeSessionId = nextOpen || null;
    }
    return store;
  });

  if (!closedId) {
    return {
      success: false,
      error: issueId ? `No session '${issueId}' found to close.` : `No active session for branch '${curBranch || 'HEAD'}'. Pass --issue <id>.`
    };
  }

  let worktreeRemoved = false;
  let worktreePreservedReason = null;
  if (worktreeToClean && fileExists(worktreeToClean)) {
    const commonRoot = resolveGitCommonRepoRoot(absRoot);
    // Never pass --force: preserve uncommitted user files!
    const rmRes = gitExec(['worktree', 'remove', '--', worktreeToClean], commonRoot);
    if (!rmRes.error && rmRes.status === 0) {
      worktreeRemoved = true;
      gitExec(['worktree', 'prune'], commonRoot);
    } else {
      worktreePreservedReason = (rmRes.stderr || rmRes.error?.message || 'Worktree contains uncommitted files').trim();
    }
  }

  return {
    success: true,
    issueId: closedId,
    worktreeRemoved,
    worktreePreservedReason
  };
}

export function verifyCommitGuard({ repoRoot = '.' } = {}) {
  const branch = getCurrentGitBranch(repoRoot);
  const level = readEffectiveRepoLevel(repoRoot);
  if (level < 3) {
    return { allowed: true, layer: 'PASSED', level, branch };
  }
  if (isProtectedBranch(branch)) {
    return {
      allowed: false,
      layer: 'LAYER_1_PROTECTED_BRANCH',
      branch,
      message: `Direct commits to '${branch}' are forbidden (INV-01). Run 'sealit begin --checkout' to work on a feature branch.`
    };
  }
  const session = readActiveSession(repoRoot, branch);
  if (!session || session.branch !== branch) {
    return {
      allowed: false,
      layer: 'LAYER_2_MISSING_SESSION',
      branch,
      message: `No active Sealit session bound to branch '${branch}' (INV-02). Run 'sealit begin --title "<desc>"' first.`
    };
  }
  return { allowed: true, layer: 'PASSED', branch, issueId: session.issueId };
}

export function verifyDocsOnlyBypass({ headSha = null, branch = null, baseBranch = null, repoRoot = '.' } = {}) {
  const absRoot = path.resolve(repoRoot);
  const chain = verifyAuditChain(absRoot);
  if (!chain.valid) return { valid: false, reason: `Audit hash chain corrupted: ${chain.error}` };

  let targetSha = headSha ? String(headSha).trim() : null;
  if (targetSha && /^[0-9a-f]{1,6}$/i.test(targetSha)) return { valid: false, reason: 'Short commit SHA prefix must be at least 7 hex characters.' };
  if (targetSha) {
    targetSha = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${targetSha}^{commit}`], absRoot) || '').trim() || null;
  } else if (branch && branch !== 'HEAD') {
    for (const c of [branch, `refs/heads/${branch}`, `refs/remotes/origin/${branch}`]) {
      const r = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${c}^{commit}`], absRoot) || '').trim();
      if (r) { targetSha = r; break; }
    }
  } else {
    targetSha = (gitOutput(['rev-parse', '--verify', '-q', 'HEAD^{commit}'], absRoot) || '').trim() || null;
  }
  if (!targetSha) return { valid: false, reason: 'Cannot resolve commit for docs-only check.' };

  const targetCommitChain = readCommitAuditState(targetSha, absRoot);
  if (targetCommitChain.present && !targetCommitChain.valid) {
    return { valid: false, reason: `Audit hash chain in ${targetSha} corrupted: ${targetCommitChain.error}` };
  }

  const effBase = resolveEffectiveDiffBase(baseBranch, absRoot);
  let baseTip = '';
  for (const cand of [`origin/${effBase}`, effBase]) {
    const sha = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${cand}^{commit}`], absRoot) || '').trim();
    if (sha) { baseTip = sha; break; }
  }
  const isMulti = Boolean((gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${targetSha}^2`], absRoot) || '').trim());
  const parentSha = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', isMulti ? `${targetSha}^1` : `${targetSha}~1`], absRoot) || '').trim();
  let anchorSha = '';
  let isOnTargetBranch = !baseTip || baseTip === targetSha;
  if (!isOnTargetBranch) {
    const mb = (gitOutput(['merge-base', '--end-of-options', baseTip, targetSha], absRoot) || '').trim();
    if (!mb) return { valid: false, reason: 'Orphan commit cannot bypass receipt verification.' };
    if (mb === targetSha) { anchorSha = parentSha; isOnTargetBranch = true; }
    else anchorSha = mb;
  } else {
    anchorSha = parentSha;
  }
  if (!anchorSha) return { valid: false, reason: 'Cannot resolve base commit for docs-only check.' };

  const checkDocsRange = (fromSha, toSha = targetSha) => {
    const cs = readChangeSet({ baseSha: fromSha, headSha: toSha, source: 'commit', repoRoot: absRoot });
    if (cs.entries.length === 0 || !isDocsOnlyDiff(cs)) return null;
    for (const polBase of [...new Set([anchorSha, baseTip].filter(Boolean))]) {
      const policy = loadEffectivePolicy({ repoRoot: absRoot, baseSha: polBase, headSha: toSha, changedPaths: cs.paths });
      if (policy.config?.receipts?.requireForDocsOnly === true) return null;
    }
    const secrets = scanDiffSecrets(absRoot, { baseBranch: effBase, changeSet: cs, runNpmAudit: false });
    if (!secrets.passed) return null;
    const drift = checkSpecDrift({ baseBranch: effBase, changeSet: cs, repoRoot: absRoot });
    if (!drift.passed) return null;
    return { valid: true, docsOnlyBypass: true, targetSha, baseSha: fromSha, mode: 'docs-only' };
  };

  const isTrustedOnBaseAncestor = (startSha) => {
    let curBase = startSha;
    for (let i = 0; i < 32 && curBase; i++) {
      if (verifyGateReceipt({ headSha: curBase, repoRoot: absRoot }).valid) return true;
      const p1 = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${curBase}^1`], absRoot) || '').trim();
      if (!p1) return readCommitAuditState(curBase, absRoot).gateReceiptsCount === 0;
      const p1Blobs = readBlobs([`${p1}:.agent/sealit-config.json`, `${p1}:.agent/sdlc-config.json`], absRoot);
      const p1HadCfg = p1Blobs.get(`${p1}:.agent/sealit-config.json`) !== null || p1Blobs.get(`${p1}:.agent/sdlc-config.json`) !== null;
      if (!p1HadCfg && readCommitAuditState(curBase, absRoot).gateReceiptsCount === 0) return true;
      if (!checkDocsRange(p1, curBase)) return false;
      curBase = p1;
    }
    return false;
  };

  const direct = checkDocsRange(anchorSha);
  if (direct && (!isOnTargetBranch || isTrustedOnBaseAncestor(anchorSha))) return direct;

  let cur = targetSha;
  for (let step = 0; step < 8; step++) {
    const prev = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${cur}^1`], absRoot) || '').trim();
    if (!prev || prev === anchorSha) break;
    const anc = gitExec(['merge-base', '--is-ancestor', '--end-of-options', anchorSha, prev], absRoot);
    if (anc.error || anc.status !== 0) break;
    const subDocs = checkDocsRange(prev);
    if (!subDocs) break;
    if (verifyGateReceipt({ headSha: prev, branch, baseBranch: effBase, repoRoot: absRoot }).valid) return subDocs;
    cur = prev;
  }
  return { valid: false, reason: 'Diff is not eligible for docs-only receipt bypass.' };
}

export function verifyGuardTarget({ headSha = null, branch = null, baseBranch = null, repoRoot = '.' } = {}) {
  const level = readEffectiveRepoLevel(repoRoot, { targetSha: headSha, baseBranch });
  if (level < 3) return { valid: true, level, skippedReceipt: true };
  const ver = verifyGateReceipt({ headSha, branch, baseBranch, repoRoot });
  if (ver.valid) return ver;
  const docsBypass = verifyDocsOnlyBypass({ headSha, branch, baseBranch, repoRoot });
  return docsBypass.valid ? docsBypass : ver;
}

export function verifyMergeGuard({ targetBranch = null, sourceBranch = null, sourceSha = null, repoRoot = '.' } = {}) {
  const currentTarget = targetBranch || getCurrentGitBranch(repoRoot) || 'main';
  const { sourceSha: resolvedSha, sourceBranch: resolvedBranch } = resolveMergeSourceState(repoRoot, sourceSha, sourceBranch);
  const level = readEffectiveRepoLevel(repoRoot, { targetSha: resolvedSha, baseBranch: currentTarget });
  if (level < 3 || !isProtectedBranch(currentTarget)) {
    return { allowed: true, level, targetBranch: currentTarget, message: `Merge into '${currentTarget}' permitted.` };
  }

  const targetLower = String(currentTarget).toLowerCase();
  const normSourceBranch = resolvedBranch ? String(resolvedBranch).replace(/^refs\/(?:heads|remotes\/origin)\//, '').replace(/^origin\//, '') : null;

  if ((targetLower === 'main' || targetLower === 'master') && hasDevelopBranch(repoRoot, 'HEAD')) {
    if (normSourceBranch && normSourceBranch !== 'develop') {
      return {
        allowed: false,
        layer: 'LAYER_3_GIT_FLOW_BRANCH_POLICY',
        reasonCode: 'DIRECT_MERGE_TO_MAIN_FORBIDDEN',
        targetBranch: currentTarget,
        sourceBranch: resolvedBranch,
        message: `Merges into '${currentTarget}' must originate exclusively from 'develop' (got '${resolvedBranch}').`
      };
    }
    if (resolvedSha) {
      const devSha = (
        gitOutput(['rev-parse', '--verify', '-q', 'refs/heads/develop'], repoRoot) ||
        gitOutput(['rev-parse', '--verify', '-q', 'refs/remotes/origin/develop'], repoRoot) ||
        ''
      ).trim();
      if (devSha && resolvedSha !== devSha) {
        return {
          allowed: false,
          layer: 'LAYER_3_GIT_FLOW_BRANCH_POLICY',
          reasonCode: 'DIRECT_MERGE_TO_MAIN_FORBIDDEN',
          targetBranch: currentTarget,
          sourceBranch: resolvedBranch || resolvedSha,
          message: `Merges into '${currentTarget}' must originate exclusively from 'develop' (${devSha.slice(0, 7)}).`
        };
      }
    }
  }

  // When MERGE_HEAD is active during pre-merge-commit, verify staged index tree matches clean 3-way merge
  const mergeHeadPresent = Boolean((gitOutput(['rev-parse', '--verify', '-q', 'MERGE_HEAD'], repoRoot) || '').trim());
  let indexTree = '';
  if (mergeHeadPresent && resolvedSha) {
    indexTree = (gitOutput(['write-tree'], repoRoot) || '').trim();
    const mbSha = (gitOutput(['merge-base', '--end-of-options', 'HEAD', resolvedSha], repoRoot) || '').trim();
    if (!indexTree || !mbSha || !verifyCleanThreeWayMergeTrees({ mbSha, p1Ref: 'HEAD', p2Ref: resolvedSha, targetRef: indexTree, repoRoot })) {
      return {
        allowed: false,
        layer: 'LAYER_3_DIRTY_MERGE_INDEX',
        reasonCode: 'EVIL_MERGE_INDEX_DETECTED',
        targetBranch: currentTarget,
        sourceBranch: resolvedBranch,
        message: `Cannot merge into '${currentTarget}': staged merge index introduces modifications outside clean 3-way merge.`
      };
    }
  }

  const effectiveCheckBranch = (targetLower === 'main' || targetLower === 'master') && normSourceBranch === 'develop' ? null : normSourceBranch;
  const receiptCheck = verifyGateReceipt({
    headSha: resolvedSha,
    branch: effectiveCheckBranch,
    baseBranch: currentTarget,
    repoRoot
  });
  const docsBypass = !receiptCheck.valid
    ? verifyDocsOnlyBypass({ headSha: resolvedSha, branch: effectiveCheckBranch, baseBranch: currentTarget, repoRoot })
    : { valid: false };

  if (!receiptCheck.valid && !docsBypass.valid) {
    return {
      allowed: false,
      layer: 'LAYER_3_GATE_RECEIPT_REQUIRED',
      reasonCode: 'MISSING_STAGE_7_GATE_RECEIPT',
      targetBranch: currentTarget,
      sourceBranch: resolvedBranch,
      message: `Cannot merge into '${currentTarget}': ${receiptCheck.reason}`
    };
  }

  if (mergeHeadPresent && indexTree && resolvedSha && (!docsBypass.valid || readCommitAuditState('HEAD', repoRoot).present || readCommitAuditState(resolvedSha, repoRoot).present)) {
    const stagedAudit = verifyStagedMergeAuditChain({
      indexTree,
      headRef: 'HEAD',
      p2Ref: resolvedSha,
      receiptSig: receiptCheck.valid ? receiptCheck.receipt?.signature?.value : null,
      externalReceipt: Boolean(receiptCheck.external),
      repoRoot
    });
    if (!stagedAudit.valid) {
      return {
        allowed: false,
        layer: 'LAYER_3_DIRTY_MERGE_INDEX',
        reasonCode: 'STAGED_AUDIT_CHAIN_TAMPERED',
        targetBranch: currentTarget,
        sourceBranch: resolvedBranch,
        message: `Cannot merge into '${currentTarget}': ${stagedAudit.reason}`
      };
    }
  }

  return {
    allowed: true,
    layer: 'PASSED',
    targetBranch: currentTarget,
    ...(docsBypass.valid ? { docsOnlyBypass: true, receipt: null } : { receipt: receiptCheck.receipt })
  };
}

function isProtectedAncestor(sha, repoRoot) {
  for (const ref of ['refs/heads/main', 'refs/heads/master', 'refs/heads/develop', 'refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/remotes/origin/develop']) {
    const r = gitExec(['merge-base', '--is-ancestor', '--end-of-options', sha, ref], repoRoot);
    if (!r.error && r.status === 0) return true;
  }
  return false;
}

function evaluatePushCommitRange({ destBranch, sessionBranch = null, localSha, repoRoot }) {
  const session = (sessionBranch && readActiveSession(repoRoot, sessionBranch)) || readActiveSession(repoRoot, destBranch);
  const rawBase = session?.baseBranch || null;
  const safeBase = rawBase && rawBase !== destBranch && rawBase !== sessionBranch ? rawBase : null;
  const range = resolveRange({ baseBranch: safeBase, head: localSha, branchHint: destBranch, repoRoot });
  if (!range.headSha) {
    return { allowed: false, layer: 'LAYER_4_UNRESOLVED_SHA', branch: destBranch, message: `Push blocked: cannot resolve commit '${localSha}' for '${destBranch}'.` };
  }
  const cs = readChangeSet({ baseSha: range.baseSha, headSha: range.headSha, source: 'commit', repoRoot });
  const secrets = scanDiffSecrets(repoRoot, { baseBranch: range.effectiveBase, changeSet: cs, runNpmAudit: false });
  if (!secrets.passed) {
    const details = secrets.secretViolations.map((v) => `${v.file} (${v.pattern || v.type})`).join(', ');
    return { allowed: false, layer: 'LAYER_4_SECRET_LEAK', branch: destBranch, secrets, message: `Push blocked: secret leak or scan error detected in diff: ${details}` };
  }
  const drift = checkSpecDrift({ ticketId: session?.issueId || null, baseBranch: range.effectiveBase, changeSet: cs, repoRoot });
  if (!drift.passed) {
    return {
      allowed: false,
      layer: 'LAYER_4_UNDECLARED_SPEC_DRIFT',
      branch: destBranch,
      drift,
      message: `Push blocked: ${drift.message}${drift.remediationCommand ? `\nRun: ${drift.remediationCommand}` : ''}`
    };
  }
  return { allowed: true, layer: 'PASSED', branch: destBranch };
}

export function verifyPushGuard({ remoteBranch = null, stdinText = '', stdinError = null, stdinProvided = false, repoRoot = '.' } = {}) {
  const level = readEffectiveRepoLevel(repoRoot, { baseBranch: remoteBranch });
  if (level <= 1) {
    return { allowed: true, layer: 'PASSED', level, branch: remoteBranch || getCurrentGitBranch(repoRoot) || null };
  }
  if (stdinError) {
    return {
      allowed: false,
      layer: 'LAYER_4_STDIN_UNREADABLE',
      message: `Push blocked: unable to read pre-push ref updates from stdin (${stdinError.message || stdinError}).`
    };
  }
  const lines = String(stdinText || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  if (stdinProvided && lines.length === 0) {
    return { allowed: true, layer: 'PASSED', branch: null };
  }

  if (lines.length > 0) {
    let lastCheckedBranch = null;
    for (const line of lines) {
      const parts = line.split(/\s+/);
      if (parts.length < 4) {
        return { allowed: false, layer: 'LAYER_4_STDIN_UNREADABLE', message: `Push blocked: malformed pre-push stdin line '${line}'.` };
      }
      const [localRef, localSha, remoteRef] = parts;
      const isDelete = /^0+$/.test(localSha) || localRef === '(delete)';
      if (remoteRef.startsWith('refs/tags/') || (localRef.startsWith('refs/tags/') && !remoteRef.startsWith('refs/heads/'))) {
        if (isDelete || isProtectedAncestor(localSha, repoRoot)) continue;
        const checked = evaluatePushCommitRange({ destBranch: remoteRef, sessionBranch: getCurrentGitBranch(repoRoot), localSha, repoRoot });
        if (!checked.allowed) return checked;
        continue;
      }
      if (remoteRef.startsWith('refs/heads/')) {
        const destBranch = remoteRef.slice('refs/heads/'.length);
        if (level >= 3 && isProtectedBranch(destBranch)) {
          return { allowed: false, layer: 'LAYER_4_PROTECTED_PUSH', branch: destBranch, message: `Direct pushes to '${destBranch}' via refspec are forbidden (INV-01).` };
        }
        if (isDelete) continue;
        const sessionBranch = localRef.startsWith('refs/heads/')
          ? localRef.slice('refs/heads/'.length)
          : localRef === 'HEAD'
            ? getCurrentGitBranch(repoRoot)
            : destBranch;
        const checked = evaluatePushCommitRange({ destBranch, sessionBranch, localSha, repoRoot });
        if (!checked.allowed) return { ...checked, branch: destBranch };
        lastCheckedBranch = destBranch;
      } else if (!isDelete) {
        const checked = evaluatePushCommitRange({ destBranch: remoteRef, sessionBranch: localRef === 'HEAD' ? getCurrentGitBranch(repoRoot) : null, localSha, repoRoot });
        if (!checked.allowed) return checked;
      }
    }
    return { allowed: true, layer: 'PASSED', branch: lastCheckedBranch };
  }

  const target = remoteBranch || getCurrentGitBranch(repoRoot) || '';
  if (level >= 3 && isProtectedBranch(target)) {
    return { allowed: false, layer: 'LAYER_4_PROTECTED_PUSH', branch: target, message: `Direct pushes to '${target}' are forbidden (INV-01).` };
  }
  return evaluatePushCommitRange({ destBranch: target, sessionBranch: target, localSha: 'HEAD', repoRoot });
}

export function postMergeCleanup({ repoRoot = '.' } = {}) {
  const curBranch = getCurrentGitBranch(repoRoot);
  if (!isProtectedBranch(curBranch)) return { cleaned: 0 };
  // Only branches brought in by THIS merge: ancestor of HEAD but not of ORIG_HEAD (pre-merge tip).
  const origHead = (gitOutput(['rev-parse', '--verify', '-q', 'ORIG_HEAD'], repoRoot) || '').trim();
  if (!origHead) return { cleaned: 0 };
  const isAncestor = (ref, of) => {
    const r = gitExec(['merge-base', '--is-ancestor', ref, of], repoRoot);
    return !r.error && r.status === 0;
  };
  let cleaned = 0;
  writeActiveSession(repoRoot, (store) => {
    for (const [k, sess] of Object.entries(store.sessions || {})) {
      if (!sess || sess.active === false || !sess.branch) continue;
      const branchRef = `refs/heads/${sess.branch}`;
      if (isAncestor(branchRef, 'HEAD') && !isAncestor(branchRef, origHead)) {
        sess.active = false;
        sess.endedAt = new Date().toISOString();
        cleaned++;
        if (String(store.activeSessionId) === k) store.activeSessionId = null;
      }
    }
    if (!store.activeSessionId) {
      store.activeSessionId = Object.keys(store.sessions || {}).find((k) => store.sessions[k]?.active !== false) || null;
    }
    return store;
  });
  return { cleaned };
}

export function buildReviewPlan(repoRoot = '.', { baseBranch = null } = {}) {
  const { session, range, cs } = resolveSessionDiffContext(repoRoot, baseBranch);
  const { effectiveBase, baseSha: mergeBase, headSha } = range;
  const modifiedFiles = cs.paths;
  const mode = isDocsOnlyDiff(cs) ? 'docs-only' : 'code';
  let fullDiff = '';
  let changedLines = 0;
  for (const chunk of cs.patches.values()) {
    fullDiff += `${chunk}\n`;
    changedLines += chunk.split('\n').filter((l) => (l.startsWith('+') && !l.startsWith('+++')) || (l.startsWith('-') && !l.startsWith('---'))).length;
  }
  const diffTruncated = fullDiff.length > 32000;
  const boundedDiff = diffTruncated ? `${fullDiff.slice(0, 32000)}\n... [diff truncated at 32kB]` : fullDiff;
  const truncNote = diffTruncated ? '\nIMPORTANT: Diff above is truncated at 32kB; inspect omitted modifiedFiles directly via git diff before issuing a verdict.' : '';

  const policy = loadEffectivePolicy({ repoRoot, baseSha: mergeBase, headSha: null, changedPaths: modifiedFiles });
  const pendingExemptions = policy.pendingExemptions;
  const contextPointers = collectContextPointers(repoRoot, modifiedFiles);
  const sessionLine = session ? `\nSession: #${session.issueId}${session.title ? ` (${session.title})` : ''}` : '';
  const ptrLine = contextPointers.length > 0 ? `\nContext pointers: ${contextPointers.join(', ')}` : '';
  const pendNote = pendingExemptions.length > 0 ? `\nPending mutant exemptions (inactive until merged): ${pendingExemptions.map((e) => `${e.file}::${e.id}`).join(', ')}` : '';

  const reviewers =
    mode === 'docs-only'
      ? [{ role: 'Docs Alignment Reviewer', axis: 'docs', focus: 'Verify clarity, glossary alignment, link accuracy, and zero unintended spec drift.' }]
      : [
          {
            role: 'Spec Fidelity & Peer Reviewer',
            axis: 'spec',
            focus: 'Verify faithful implementation of spec/ticket requirements, flag unrequested scope creep, and audit public-seam behavioral tests (no tautological assertions).',
            prompt: `Review branch diff (${mergeBase?.slice(0, 7) || effectiveBase}..${headSha?.slice(0, 7) || 'HEAD'}) on the Spec Fidelity axis (advisory: includes uncommitted changes).${sessionLine}${ptrLine}\nModified files: ${modifiedFiles.join(', ')}${truncNote}\nReport separately without merging into style notes: (a) missing/partial spec requirements, (b) unrequested scope creep, (c) behavioral or public-seam TDD defects (tautological assertions, private-helper coupling).\nReturn structured verdict: approve | request-changes, blockers: [], notes.\n\nDiff:\n${boundedDiff}`
          },
          {
            role: 'Architecture & Security Reviewer',
            axis: 'standards-architecture',
            focus: 'Verify Concentric Clean Architecture ring boundaries, fail-closed error handling, shell-free execution (INV-04), repo coding standards, and deep-module vs. Fowler code smells.',
            prompt: `Audit security and architecture invariants on diff (${mergeBase?.slice(0, 7) || effectiveBase}..${headSha?.slice(0, 7) || 'HEAD'}) (advisory: includes uncommitted changes).${sessionLine}${ptrLine}\nModified files: ${modifiedFiles.join(', ')}${pendNote}${truncNote}\nDistinguish hard violations (Concentric ring inversions, shell interpolation INV-04, secret/path traversal leaks, documented repo standards) from heuristic code-smell judgement calls (Feature Envy, Shotgun Surgery, Divergent Change, Primitive Obsession, Speculative Generality).\nReturn structured verdict: approve | request-changes, blockers: [], notes.\n\nDiff:\n${boundedDiff}`
          }
        ];

  return { advisory: true, source: 'worktree', mode, baseBranch: effectiveBase, mergeBase, headSha, changedLines, diffTruncated, modifiedFiles, contextPointers, pendingExemptions, reviewers };
}

export function buildPrSummary(repoRoot = '.', { baseBranch = null } = {}) {
  const { branch, session, range, cs } = resolveSessionDiffContext(repoRoot, baseBranch);
  const nonLedgerEntries = cs.entries.filter((e) => !isAuditArtifactPath(e.path));
  const modifiedFiles = nonLedgerEntries.map((e) => e.path);
  const ver = range.headSha ? verifyGateReceipt({ headSha: range.headSha, branch, repoRoot }) : { valid: false };
  const rec = ver?.valid ? ver.receipt : null;
  const mode = nonLedgerEntries.length === 0 ? rec?.mode || 'docs-only' : isDocsOnlyDiff({ entries: nonLedgerEntries }) ? 'docs-only' : 'code';
  const drift = checkSpecDrift({ ticketId: session?.issueId || null, baseBranch: range.effectiveBase, changeSet: cs, repoRoot });
  let arch = { passed: true, violations: [] };
  try {
    const { config: cfg } = loadConfig(repoRoot);
    if (cfg?.archlens?.enabled !== false) arch = checkArchRings({ repoRoot, policyPath: cfg?.archlens?.policyPath || '.archlens/policy.json' });
  } catch {
    arch = checkArchRings({ repoRoot });
  }
  const lastGate = session?.lastGate?.headSha === range.headSha ? session.lastGate : null;

  const door = drift.triggers.length > 0 ? 'One-Way' : 'Two-Way';
  const hasHighScope = drift.triggers.some((t) => t.scope === 'contract' || t.scope === 'architectural');
  const blastRadius = hasHighScope || modifiedFiles.length > 12 ? 'High' : drift.triggers.length > 0 || modifiedFiles.length > 4 ? 'Medium' : 'Low';
  const fileTree = modifiedFiles.length > 0 ? modifiedFiles.slice(0, 20).map((f) => `- \`${f}\``).join('\n') : '- _(no modified files)_';
  const covNum = typeof lastGate?.diffCoveragePct === 'number' ? lastGate.diffCoveragePct : typeof rec?.diffCoveragePct === 'number' ? rec.diffCoveragePct : null;
  const mutNum = typeof lastGate?.mutationPct === 'number' ? lastGate.mutationPct : typeof rec?.mutationPct === 'number' ? rec.mutationPct : null;
  const covText = covNum !== null ? `${covNum.toFixed(1)}%` : mode === 'docs-only' ? 'n/a (docs-only)' : 'pending gate';
  const mutText = mutNum !== null ? `${mutNum.toFixed(1)}%` : lastGate?.mutationStatus || rec?.mutationStatus || (mode === 'docs-only' ? 'n/a (docs-only)' : 'pending gate');

  const markdown = [
    '## Summary',
    `- **Branch**: \`${branch || 'HEAD'}\` -> \`${range.effectiveBase}\`${session ? ` (Ticket \`#${session.issueId}\`${session.title ? `: ${session.title}` : ''})` : ''}`,
    fileTree,
    '',
    '## Evidence',
    `- **Gate Mode**: \`${mode}\` | **Layer Rules**: \`${arch.passed ? 'PASS' : 'FAIL'}\` | **Spec/ADR Drift**: \`${drift.passed ? 'PASS' : 'DRIFT'}\``,
    `- **Measured Proof**: Diff Coverage \`${covText}\` | Diff Mutation \`${mutText}\` | Merge Receipt \`${rec?.receiptId || 'unsigned'}\``,
    '',
    '## Merge Danger',
    `**Door:** ${door} (${door === 'One-Way' ? 'hard-to-undo change' : 'easy-to-undo change'})`,
    `**Blast Radius:** ${blastRadius}`,
    drift.triggers.length > 0
      ? `- Structural triggers (${drift.triggers.length}): ${drift.triggers.map((t) => `\`${t.file}\` (${t.type})`).join(', ')}`
      : '- Reversible change within existing module seams and contracts.'
  ].join('\n');

  return { branch, baseBranch: range.effectiveBase, headSha: range.headSha, mode, door, blastRadius, triggers: drift.triggers, receiptId: rec?.receiptId || null, markdown };
}
