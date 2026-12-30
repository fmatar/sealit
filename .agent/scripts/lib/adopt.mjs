import path from 'node:path';
import {
  fileExists,
  gitExec,
  gitOutput,
  hasDirtyNonGovernanceFiles
} from './git.mjs';
import { checkSpecDrift, createADR, listADRs } from './drift.mjs';
import { PROTECTED_BRANCHES, beginSession, getSessionStatus } from './guard.mjs';
import { installCIWorkflow } from './workflow.mjs';
import { installFramework } from './install.mjs';

const SAFE_REMOTE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const isProtectedBranch = (name) => PROTECTED_BRANCHES.includes(String(name || '').trim().toLowerCase());

export function importForkPullRequest({
  prNumber,
  remote = 'origin',
  branch = null,
  baseBranch = null,
  provider = 'github',
  checkout = true,
  force = false,
  repoRoot = '.'
} = {}) {
  const absRoot = path.resolve(repoRoot);
  const rawNum = String(prNumber ?? '').trim().replace(/^[#!]/, '');
  if (!/^[1-9]\d*$/.test(rawNum)) {
    return { success: false, error: `Invalid pull request number '${prNumber}': expected a positive integer.` };
  }
  const num = Number(rawNum);
  const cleanRemote = String(remote || 'origin').trim();
  if (!SAFE_REMOTE_RE.test(cleanRemote)) {
    return { success: false, error: `Invalid remote name '${remote}'.` };
  }
  const normProvider = String(provider || 'github').trim().toLowerCase();
  if (normProvider !== 'github' && normProvider !== 'gitlab') {
    return { success: false, error: `Unsupported provider '${provider}'. Expected 'github' or 'gitlab'.` };
  }

  const remoteRef = normProvider === 'github' ? `refs/pull/${num}/head` : `refs/merge-requests/${num}/head`;
  const targetBranch = String(branch || (normProvider === 'github' ? `fork/pr-${num}` : `fork/mr-${num}`)).trim();
  if (!targetBranch || targetBranch === 'HEAD' || targetBranch.startsWith('-') || isProtectedBranch(targetBranch)) {
    return { success: false, error: `Invalid or protected target branch '${targetBranch}'.` };
  }
  const refOk = gitExec(['check-ref-format', '--branch', targetBranch], absRoot);
  if (refOk.error || refOk.status !== 0) {
    return { success: false, error: `Invalid target branch name '${targetBranch}'.` };
  }
  if (checkout && hasDirtyNonGovernanceFiles(absRoot)) {
    return { success: false, error: 'Refusing fork-pr import with checkout: working tree has uncommitted changes.' };
  }

  const refspec = `${force ? '+' : ''}${remoteRef}:refs/heads/${targetBranch}`;
  const fetched = gitExec(['fetch', '--no-tags', '--end-of-options', cleanRemote, refspec], absRoot);
  if (fetched.error || fetched.status !== 0) {
    return {
      success: false,
      error: `Failed to fetch '${remoteRef}' from '${cleanRemote}': ${(fetched.stderr || fetched.error?.message || 'git fetch failed').trim()}`
    };
  }

  if (checkout) {
    const co = gitExec(['checkout', '--end-of-options', targetBranch, '--'], absRoot);
    if (co.error || co.status !== 0) {
      return {
        success: false,
        error: `Failed to check out '${targetBranch}': ${(co.stderr || co.error?.message || 'git checkout failed').trim()}`
      };
    }
  }

  const label = normProvider === 'gitlab' ? 'MR' : 'PR';
  const begun = beginSession({
    issueId: `PR-${num}`,
    title: `Import fork ${label} #${num}`,
    type: 'feat',
    branch: targetBranch,
    baseBranch,
    checkout: false,
    repoRoot: absRoot
  });
  if (!begun.success) {
    return { success: false, error: begun.error };
  }

  const headSha = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `refs/heads/${targetBranch}^{commit}`], absRoot) || '').trim();
  return {
    success: true,
    prNumber: num,
    provider: normProvider,
    remote: cleanRemote,
    remoteRef,
    branch: targetBranch,
    headSha,
    session: begun.session,
    message: `Imported fork ${label} #${num} onto governed branch '${targetBranch}' (session #${begun.session.issueId}). Inspect the diff, then run 'sealit gate --no-cache' and 'sealit review record --verdict approve --commit'.`
  };
}

function detectInstalledAgents(absTarget) {
  const detected = new Set(['antigravity']);
  if (fileExists(path.join(absTarget, 'CLAUDE.md')) || fileExists(path.join(absTarget, '.claude/skills/sealit/SKILL.md'))) {
    detected.add('claude');
  }
  if (fileExists(path.join(absTarget, '.cursor/rules/sealit.mdc')) || fileExists(path.join(absTarget, '.cursor/skills/sealit/SKILL.md'))) {
    detected.add('cursor');
  }
  if (fileExists(path.join(absTarget, '.codex/skills/sealit/SKILL.md'))) {
    detected.add('codex');
  }
  if (fileExists(path.join(absTarget, '.github/copilot-instructions.md'))) {
    detected.add('copilot');
  }
  return [...detected];
}

export async function upgradeFramework({
  targetDir = '.',
  sourceRoot = undefined,
  agents = null,
  createAdr = true,
  force = false,
  yes = true
} = {}) {
  const absTarget = path.resolve(targetDir);
  const hasConfig =
    fileExists(path.join(absTarget, '.agent/sealit-config.json')) ||
    fileExists(path.join(absTarget, '.agent/sdlc-config.json'));
  if (!hasConfig) {
    return {
      success: false,
      error: "Repository is not initialized with Sealit yet; run 'sealit init' first."
    };
  }

  const resolvedAgents = agents || detectInstalledAgents(absTarget);
  const initRes = await installFramework({
    targetDir: absTarget,
    ...(sourceRoot ? { sourceRoot } : {}),
    agents: resolvedAgents,
    force: false,
    yes
  });
  if (!initRes.success) {
    return { success: false, error: (initRes.errors || []).join('; ') || 'Upgrade failed.', warnings: initRes.warnings || [] };
  }

  const wfRes = installCIWorkflow({ repoRoot: absTarget, force: Boolean(force), upgradeLegacy: true });
  if (force && fileExists(path.join(absTarget, '.gitlab-ci.yml'))) {
    installCIWorkflow({ repoRoot: absTarget, force: true, provider: 'gitlab' });
  }

  let adr = null;
  let uncoveredFiles = [];
  if (createAdr !== false && fileExists(path.join(absTarget, '.git'))) {
    const sess = getSessionStatus(absTarget);
    const drift = checkSpecDrift({
      ticketId: sess.session?.issueId || null,
      baseBranch: sess.session?.baseBranch || null,
      repoRoot: absTarget
    });
    uncoveredFiles = [...new Set((drift.uncoveredTriggers || []).map((t) => t.file).filter(Boolean))];
    if (uncoveredFiles.length > 0) {
      const existingPending = listADRs(absTarget).find(
        (a) => a.status === 'pending_approval' && a.scope === 'architectural' && /upgrade sealit/i.test(a.title)
      );
      adr =
        existingPending ||
        createADR({
          title: 'Upgrade Sealit verification kernel',
          scope: 'architectural',
          ticket: sess.session?.issueId || null,
          files: uncoveredFiles,
          context: 'Synchronize vendored Sealit kernel scripts, canonical skills, and SHA-pinned CI workflow templates with the upgraded @sealit/cli release.',
          decision: 'Adopt upgraded Sealit runtime modules and CI workflow verification steps while preserving existing .agent/sealit-config.json thresholds.',
          consequences: 'Requires human maintainer review and signed approval via sealit adr decide before running sealit gate.',
          repoRoot: absTarget
        });
    }
  }

  return {
    success: true,
    upgraded: true,
    agents: resolvedAgents,
    workflowUpgraded: Boolean(wfRes?.upgraded),
    adr,
    triggers: uncoveredFiles,
    warnings: initRes.warnings || [],
    message: `Upgraded Sealit kernel (${resolvedAgents.join(', ')})${adr ? `; pre-filled pending ${adr.id} covering ${uncoveredFiles.length} file(s) — approve with 'sealit adr decide --id ${adr.id} --status approve'` : ''}.`
  };
}
