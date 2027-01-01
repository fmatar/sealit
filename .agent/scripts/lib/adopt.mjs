import fs from 'node:fs';
import path from 'node:path';
import {
  assertNoSymlinkAncestors,
  fileExists,
  gitExec,
  gitOutput,
  hasDirtyNonGovernanceFiles,
  readFileSafe,
  writeFileAtomic
} from './git.mjs';
import { ADOPTION_LEVEL_NAMES, loadConfig, parseAdoptionLevel } from './config.mjs';
import { checkSpecDrift, createADR, listADRs } from './drift.mjs';
import { PROTECTED_BRANCHES, beginSession, getSessionStatus } from './guard.mjs';
import { CLAUDE_SEALIT_ALLOW_RULES, CLAUDE_SEALIT_DENY_RULES, uninstallHooks } from './hooks.mjs';
import { installCIWorkflow } from './workflow.mjs';
import { CANONICAL_SKILLS, RETIRED_SKILLS, installFramework } from './install.mjs';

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
  level = null,
  hmac = false,
  sshsig = false,
  sshKey = null,
  homeDir = null,
  agents = null,
  createAdr = true,
  force = false,
  yes = true
} = {}) {
  const absTarget = path.resolve(targetDir);
  const hasConfig =
    fileExists(path.join(absTarget, '.agent/sealit-config.json')) ||
    fileExists(path.join(absTarget, '.agent/sdlc-config.json'));
  const hasLevelZeroWf = fileExists(path.join(absTarget, '.github/workflows/sealit-check.yml'));
  if (!hasConfig && !hasLevelZeroWf) {
    return {
      success: false,
      error: "Repository is not initialized with Sealit yet; run 'sealit init' first."
    };
  }
  const currentLevel = hasConfig ? (Number.isInteger(loadConfig(absTarget).config?.level) ? loadConfig(absTarget).config.level : 3) : 0;
  let targetLevel = currentLevel;
  if (level !== null && level !== undefined) {
    const parsed = parseAdoptionLevel(level);
    if (parsed === null) {
      return { success: false, error: `Invalid --level '${level}'. Expected 'check' (0), 'agent' (1), 'drift' (2), or 'proof' (3).` };
    }
    targetLevel = parsed;
  }

  const resolvedAgents = agents || detectInstalledAgents(absTarget);
  const initRes = await installFramework({
    targetDir: absTarget,
    ...(sourceRoot ? { sourceRoot } : {}),
    ...(level !== null && level !== undefined ? { level: targetLevel } : {}),
    seedStarterAdr: false,
    agents: resolvedAgents,
    hmac: Boolean(hmac),
    sshsig: Boolean(sshsig),
    sshKey,
    homeDir,
    force: false,
    yes
  });
  if (!initRes.success) {
    return { success: false, error: (initRes.errors || []).join('; ') || 'Upgrade failed.', warnings: initRes.warnings || [] };
  }

  const wfRes = targetLevel >= 2
    ? installCIWorkflow({ repoRoot: absTarget, force: Boolean(force || targetLevel !== currentLevel), upgradeLegacy: true })
    : { upgraded: false };
  if (targetLevel >= 2 && force && fileExists(path.join(absTarget, '.gitlab-ci.yml'))) {
    installCIWorkflow({ repoRoot: absTarget, force: true, provider: 'gitlab' });
  }

  let adr = null;
  let uncoveredFiles = [];
  if (targetLevel >= 2 && createAdr !== false && fileExists(path.join(absTarget, '.git'))) {
    const sess = getSessionStatus(absTarget);
    const drift = checkSpecDrift({
      ticketId: sess.session?.issueId || null,
      baseBranch: sess.session?.baseBranch || null,
      repoRoot: absTarget
    });
    uncoveredFiles = [...new Set((drift.uncoveredTriggers || []).map((t) => t.file).filter(Boolean))];
    if (uncoveredFiles.length === 0 && targetLevel >= 2 && targetLevel > currentLevel) {
      uncoveredFiles = ['.agent/sealit-config.json', '.archlens/policy.json', '.github/workflows/sealit-quality-gate.yml'].filter((f) =>
        fileExists(path.join(absTarget, f))
      );
    }
    if (uncoveredFiles.length > 0) {
      const existingPending = listADRs(absTarget).find(
        (a) => a.status === 'pending_approval' && a.scope === 'architectural' && /upgrade sealit|adopt sealit/i.test(a.title)
      );
      adr =
        existingPending ||
        createADR({
          title: `Upgrade Sealit verification kernel (level ${targetLevel}: ${ADOPTION_LEVEL_NAMES[targetLevel]})`,
          scope: 'architectural',
          ticket: sess.session?.issueId || null,
          files: uncoveredFiles,
          context: 'Synchronize vendored Sealit kernel scripts, canonical skills, and SHA-pinned CI workflow templates with the target adoption level.',
          decision: `Adopt Level ${targetLevel} (${ADOPTION_LEVEL_NAMES[targetLevel]}) Sealit runtime modules and CI workflow verification steps.`,
          consequences: 'Requires human maintainer review and signed approval via sealit adr decide before running sealit gate.',
          repoRoot: absTarget
        });
    }
  }

  return {
    success: true,
    upgraded: true,
    level: targetLevel,
    levelName: ADOPTION_LEVEL_NAMES[targetLevel] || 'proof',
    agents: resolvedAgents,
    workflowUpgraded: Boolean(wfRes?.upgraded),
    adr,
    triggers: uncoveredFiles,
    warnings: initRes.warnings || [],
    message: `Upgraded Sealit to level ${targetLevel} (${ADOPTION_LEVEL_NAMES[targetLevel] || 'proof'}; ${resolvedAgents.join(', ')})${adr ? `; pre-filled pending ${adr.id} covering ${uncoveredFiles.length} file(s) — approve with 'sealit adr decide --id ${adr.id} --status approve'` : ''}.`
  };
}

const RULES_STRIP_RE = /\n*<!-- (?:SEALIT|AGENTIC-SDLC)-RULES:START -->[\s\S]*?<!-- (?:SEALIT|AGENTIC-SDLC)-RULES:END -->\n*/g;

export function uninstallFramework({ targetDir = '.' } = {}) {
  const absTarget = path.resolve(targetDir);
  const removed = [];
  const hookRes = uninstallHooks({ repoRoot: absTarget });

  for (const rel of ['AGENTS.md', 'CLAUDE.md', '.github/copilot-instructions.md']) {
    const absFile = path.join(absTarget, rel);
    if (!fileExists(absFile)) continue;
    assertNoSymlinkAncestors(absTarget, path.dirname(absFile));
    const st = fs.lstatSync(absFile, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink()) continue;
    const raw = readFileSafe(absFile) || '';
    if (!RULES_STRIP_RE.test(raw)) continue;
    const next = raw.replace(RULES_STRIP_RE, '\n').trim();
    if (!next) {
      fs.unlinkSync(absFile);
      removed.push(rel);
    } else {
      writeFileAtomic(absFile, `${next}\n`);
    }
  }

  const claudeSettings = path.join(absTarget, '.claude/settings.json');
  try { assertNoSymlinkAncestors(absTarget, path.dirname(claudeSettings)); } catch {}
  if (fileExists(claudeSettings) && !fs.lstatSync(claudeSettings).isSymbolicLink()) {
    try {
      const parsed = JSON.parse(readFileSafe(claudeSettings) || '{}');
      const allowSet = new Set(CLAUDE_SEALIT_ALLOW_RULES);
      const denySet = new Set(CLAUDE_SEALIT_DENY_RULES);
      if (parsed.permissions && typeof parsed.permissions === 'object') {
        if (Array.isArray(parsed.permissions.allow)) {
          parsed.permissions.allow = parsed.permissions.allow.filter((r) => !allowSet.has(r) && !String(r).includes('sealit-engine.mjs'));
          if (parsed.permissions.allow.length === 0) delete parsed.permissions.allow;
        }
        if (Array.isArray(parsed.permissions.deny)) {
          parsed.permissions.deny = parsed.permissions.deny.filter((r) => !denySet.has(r));
          if (parsed.permissions.deny.length === 0) delete parsed.permissions.deny;
        }
        if (Object.keys(parsed.permissions).length === 0) delete parsed.permissions;
      }
      if (parsed.hooks && typeof parsed.hooks === 'object') {
        for (const k of Object.keys(parsed.hooks)) {
          if (Array.isArray(parsed.hooks[k])) {
            parsed.hooks[k] = parsed.hooks[k].filter((e) => !JSON.stringify(e).includes('sealit-engine.mjs'));
            if (parsed.hooks[k].length === 0) delete parsed.hooks[k];
          }
        }
        if (Object.keys(parsed.hooks).length === 0) delete parsed.hooks;
      }
      if (Object.keys(parsed).length === 0) {
        fs.unlinkSync(claudeSettings);
        removed.push('.claude/settings.json');
      } else {
        writeFileAtomic(claudeSettings, `${JSON.stringify(parsed, null, 2)}\n`);
      }
    } catch {}
  }

  for (const baseRel of ['.claude/skills', '.cursor/skills', '.codex/skills']) {
    const baseAbs = path.join(absTarget, baseRel);
    try { assertNoSymlinkAncestors(absTarget, path.dirname(baseAbs)); } catch { continue; }
    const baseSt = fs.lstatSync(baseAbs, { throwIfNoEntry: false });
    if (!baseSt || baseSt.isSymbolicLink()) continue;
    for (const sk of [...CANONICAL_SKILLS, ...RETIRED_SKILLS]) {
      const skAbs = path.join(baseAbs, sk);
      const skSt = fs.lstatSync(skAbs, { throwIfNoEntry: false });
      if (!skSt) continue;
      if (skSt.isSymbolicLink()) fs.unlinkSync(skAbs);
      else fs.rmSync(skAbs, { recursive: true, force: true });
      removed.push(`${baseRel}/${sk}`);
    }
  }

  for (const rel of [
    '.cursor/rules/sealit.mdc',
    '.github/workflows/sealit-check.yml',
    '.github/workflows/sealit-quality-gate.yml',
    '.github/workflows/sdlc-quality-gate.yml',
    '.agent'
  ]) {
    const absPath = path.join(absTarget, rel);
    try { assertNoSymlinkAncestors(absTarget, path.dirname(absPath)); } catch { continue; }
    const st = fs.lstatSync(absPath, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isSymbolicLink()) fs.unlinkSync(absPath);
    else fs.rmSync(absPath, { recursive: true, force: true });
    removed.push(rel);
  }

  const archPolicy = path.join(absTarget, '.archlens/policy.json');
  if (fileExists(archPolicy) && !fs.lstatSync(archPolicy).isSymbolicLink()) {
    try {
      const pol = JSON.parse(readFileSafe(archPolicy) || '{}');
      if (Array.isArray(pol.levels) && pol.levels.length === 0) {
        fs.unlinkSync(archPolicy);
        removed.push('.archlens/policy.json');
      }
    } catch {}
  }

  for (const emptyCandidate of ['.claude/skills', '.claude', '.cursor/rules', '.cursor/skills', '.cursor', '.codex/skills', '.codex', '.archlens', '.github/workflows', '.github']) {
    const absDir = path.join(absTarget, emptyCandidate);
    try {
      if (fileExists(absDir) && fs.lstatSync(absDir).isDirectory() && fs.readdirSync(absDir).length === 0) {
        fs.rmdirSync(absDir);
      }
    } catch {}
  }

  return {
    success: true,
    uninstalled: true,
    removed,
    hooksRemoved: hookRes.removed,
    hooksPreserved: hookRes.preserved,
    message: `Uninstalled Sealit artifacts (${removed.length} path(s) removed).`
  };
}
