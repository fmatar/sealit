import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { assertNoSymlinkAncestors, fileExists, gitOutput, parseFrontmatter, readFileSafe, resolveGitCommonRepoRoot, resolveInsideRepo, writeFileAtomic } from './git.mjs';
import { ADOPTION_LEVEL_DESCRIPTIONS, ADOPTION_LEVEL_NAMES, generateConfig, parseAdoptionLevel, upgradeConfigToV010, validateConfigFile } from './config.mjs';
import { createADR, decideADR, listADRs } from './drift.mjs';
import { inspectReceiptKeyStatus, loadReceiptKey, resolveSshSigningKey, verifyAuditChain } from './receipt.mjs';
import {
  CLAUDE_SEALIT_ALLOW_RULES,
  CLAUDE_SEALIT_DENY_RULES,
  SEALIT_ENGINE_CMD,
  SEALIT_GITIGNORE_ENTRIES,
  buildClaudeAllowRules,
  buildRulesBlock,
  inspectGitignore,
  inspectHooks,
  installHooks,
  resolveUserFileTarget,
  scaffoldArchlensPolicy,
  updateClaudeSettingsJson,
  upsertGitignore
} from './hooks.mjs';
import { buildCheckOnlyWorkflow, buildQualityGateWorkflow, installCIWorkflow, workflowNeedsUpgrade } from './workflow.mjs';

export {
  CLAUDE_SEALIT_ALLOW_RULES,
  CLAUDE_SEALIT_DENY_RULES,
  SEALIT_GITIGNORE_ENTRIES,
  buildCheckOnlyWorkflow,
  buildClaudeAllowRules,
  buildQualityGateWorkflow,
  buildRulesBlock,
  inspectGitignore,
  installCIWorkflow,
  scaffoldArchlensPolicy,
  upsertGitignore
};

export const CANONICAL_SKILLS = Object.freeze(['sealit', 'sealit-spec', 'sealit-adr', 'sealit-tdd', 'sealit-gate', 'sealit-flow']);
export const RETIRED_SKILLS = Object.freeze([
  'sdlc', 'sdlc-spec', 'sdlc-adr', 'sdlc-tdd', 'sdlc-gate', 'sdlc-flow',
  'sdlc-doctor', 'sdlc-product', 'sdlc-release', 'sdlc-status', 'sdlc-wiki', 'sdlc-initialize', 'sdlc-review', 'sdlc-test'
]);
export const SUPPORTED_AGENTS = Object.freeze(['antigravity', 'claude', 'cursor', 'codex', 'copilot']);

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.basename(path.resolve(THIS_DIR, '../..')) === '.agent'
  ? path.resolve(THIS_DIR, '../../..')
  : path.resolve(THIS_DIR, '../..');
const ALLOWED_NPX_SPECS = new Set(['@sealit/cli', '@fmatar/sealit', 'github:fmatar/sealit']);

function normalizeAgentList(rawAgents, warnings = null) {
  const items = Array.isArray(rawAgents) ? rawAgents : String(rawAgents || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (items.includes('all')) return [...SUPPORTED_AGENTS];
  const out = new Set();
  for (const item of items) {
    const norm = item === 'gemini' ? 'antigravity' : item;
    if (SUPPORTED_AGENTS.includes(norm)) out.add(norm);
    else if (warnings) warnings.push(`Unknown agent '${item}' ignored (supported: ${SUPPORTED_AGENTS.join(', ')}, all).`);
  }
  return out.size > 0 ? [...out] : ['antigravity', 'claude', 'cursor'];
}

function unlinkIfSymlink(targetPath) {
  try { if (fs.lstatSync(targetPath).isSymbolicLink()) { fs.unlinkSync(targetPath); return true; } } catch {}
  return false;
}

function safeWriteFile(targetPath, content, mode = undefined, baseRoot = null) {
  if (baseRoot) assertNoSymlinkAncestors(baseRoot, path.dirname(targetPath));
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  unlinkIfSymlink(targetPath);
  fs.writeFileSync(targetPath, content, typeof mode === 'number' ? { encoding: 'utf8', mode } : 'utf8');
}

function safeRemoveDir(targetDir, baseRoot = null) {
  if (baseRoot) assertNoSymlinkAncestors(baseRoot, path.dirname(targetDir));
  if (!unlinkIfSymlink(targetDir) && fileExists(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
}

function safeCopyDir(srcDir, dstDir, { chmodExecutable = false, errors = [], fsImpl = fs, baseRoot = null } = {}) {
  if (!fileExists(srcDir)) return;
  if (baseRoot) assertNoSymlinkAncestors(baseRoot, path.dirname(dstDir));
  unlinkIfSymlink(dstDir);
  fsImpl.mkdirSync(dstDir, { recursive: true });
  for (const entry of fsImpl.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    unlinkIfSymlink(dstPath);
    if (entry.isDirectory()) {
      safeCopyDir(srcPath, dstPath, { chmodExecutable, errors, fsImpl, baseRoot });
    } else if (entry.isFile()) {
      fsImpl.copyFileSync(srcPath, dstPath);
      if (chmodExecutable && entry.name.endsWith('.mjs') && process.platform !== 'win32') {
        try { fsImpl.chmodSync(dstPath, 0o755); } catch (err) { errors.push(`chmodSync failed for '${dstPath}': ${err.message}`); }
      }
    }
  }
}

const RULES_MARKER_RE = /<!-- (?:SEALIT|AGENTIC-SDLC)-RULES:START -->[\s\S]*?<!-- (?:SEALIT|AGENTIC-SDLC)-RULES:END -->/;

function upsertMarkedRulesFile(filePath, rulesBlock, baseRoot = null, warnings = []) {
  const resolvedPath = resolveUserFileTarget(filePath, baseRoot, warnings);
  const effectiveRoot = resolvedPath !== filePath && baseRoot ? fs.realpathSync(path.resolve(baseRoot)) : baseRoot;
  if (fileExists(resolvedPath)) {
    const existing = fs.readFileSync(resolvedPath, 'utf8');
    if (RULES_MARKER_RE.test(existing)) {
      const updated = existing.replace(RULES_MARKER_RE, () => rulesBlock);
      safeWriteFile(resolvedPath, updated.endsWith('\n') ? updated : `${updated}\n`, undefined, effectiveRoot);
      return;
    }
    safeWriteFile(resolvedPath, `${existing.trimEnd()}\n\n${rulesBlock}\n`, undefined, effectiveRoot);
    return;
  }
  safeWriteFile(resolvedPath, `${rulesBlock}\n`, undefined, effectiveRoot);
}

function adaptSkillContent(rawMarkdown, { globalEnginePath = null } = {}) {
  const out = String(rawMarkdown || '').replace(/\r\n/g, '\n');
  return globalEnginePath ? out.replace(/node \.agent\/scripts\/sealit-engine\.mjs/g, () => `node "${globalEnginePath}"`) : out;
}

function collectNpxManagedSkills(rootDir) {
  try { assertNoSymlinkAncestors(rootDir, path.join(rootDir, '.agents/skills')); } catch { return new Set(); }
  const realRoot = fs.realpathSync(rootDir);
  return new Set(CANONICAL_SKILLS.filter((id) => {
    try {
      const rel = path.relative(realRoot, fs.realpathSync(path.join(rootDir, '.agents/skills', id, 'SKILL.md')));
      return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
    } catch { return false; }
  }));
}

export function auditSkills(repoRoot = '.') {
  const absRoot = path.resolve(repoRoot);
  const skillsDir = path.join(absRoot, '.agent/skills');
  const findings = [];
  if (!fileExists(skillsDir)) {
    return { passed: false, skillsCount: 0, findings: [{ skill: '*', rule: 'DIR_MISSING', message: 'Missing .agent/skills directory.' }] };
  }
  const pluginPath = path.join(absRoot, '.claude-plugin/plugin.json');
  let pluginObj = null;
  let pluginMalformed = false;
  if (fileExists(pluginPath)) {
    try { pluginObj = JSON.parse(fs.readFileSync(pluginPath, 'utf8')); } catch { pluginMalformed = true; }
  }
  const hasPlugin = pluginMalformed || (pluginObj && (pluginObj.name === 'sealit' || pluginObj.name === 'agentic-sdlc'));

  for (const id of CANONICAL_SKILLS) {
    const skillPath = path.join(skillsDir, id, 'SKILL.md');
    if (!fileExists(skillPath)) {
      findings.push({ skill: id, rule: 'SKILL_MISSING', message: `Missing canonical skill '${id}/SKILL.md'.` });
      continue;
    }
    const raw = fs.readFileSync(skillPath, 'utf8').replace(/\r\n/g, '\n');
    const linesCount = raw.split('\n').length;
    const { frontmatter, body } = parseFrontmatter(raw);
    const isUserOnly = String(frontmatter['disable-model-invocation'] || '').toLowerCase() === 'true';

    if (!frontmatter.name || frontmatter.name !== id) {
      findings.push({ skill: id, rule: 'FM1', message: `Frontmatter 'name' must equal '${id}'.` });
    }
    const desc = String(frontmatter.description || '');
    if (!desc || desc.length > 220 || (!isUserOnly && !/\bUse when\b/i.test(desc))) {
      findings.push({ skill: id, rule: 'FM2', message: `Frontmatter 'description' in '${id}' must be <=220 chars${isUserOnly ? '' : " and include 'Use when'"}.` });
    }
    if (linesCount > 160) {
      findings.push({ skill: id, rule: 'LEN1', message: `Skill '${id}' exceeds 160 lines (${linesCount}).` });
    }
    for (const m of body.matchAll(/\bnpx\s+(?:--yes\s+|-y\s+)?(@?[a-z0-9._/:-]+)(?![@#/\w.:-])/gi)) {
      if (!ALLOWED_NPX_SPECS.has(m[1])) {
        findings.push({ skill: id, rule: 'RP1', message: `Unpinned npx package '${m[1]}' in '${id}/SKILL.md'.` });
      }
    }
    if (/\.\.\/(?:sealit|sdlc)-[a-z0-9-]+\/SKILL\.md/i.test(body)) {
      findings.push({ skill: id, rule: 'AS3', message: `Cross-skill relative file link detected in '${id}/SKILL.md'.` });
    }

    if (hasPlugin && isUserOnly !== (id === 'sealit')) {
      findings.push({ skill: id, rule: 'FM3', message: `Skill '${id}' must ${id === 'sealit' ? 'set' : 'omit'} 'disable-model-invocation: true'.` });
    }
    const oaiPath = path.join(skillsDir, id, 'agents/openai.yaml');
    if (fileExists(oaiPath) || hasPlugin) {
      const oaiRaw = readFileSafe(oaiPath) || '';
      const oaiDisablesImplicit = /^\s*allow_implicit_invocation:\s*false\s*(?:#.*)?$/m.test(oaiRaw);
      if (!oaiRaw || !/\bdisplay_name:/.test(oaiRaw) || !/\bshort_description:/.test(oaiRaw) || oaiDisablesImplicit !== isUserOnly) {
        findings.push({ skill: id, rule: 'OAI1', message: `Missing or out-of-sync '${id}/agents/openai.yaml' metadata.` });
      }
    }
  }

  if (hasPlugin) {
    if (pluginMalformed || !pluginObj) {
      findings.push({ skill: '*', rule: 'PLG1', message: 'Malformed .claude-plugin/plugin.json.' });
    } else {
      try {
        const pkgRaw = readFileSafe(path.join(absRoot, 'package.json'));
        const pkgVer = pkgRaw ? JSON.parse(pkgRaw).version : null;
        const expectedSkills = CANONICAL_SKILLS.map((s) => `./.agent/skills/${s}`);
        const skillsOk = Array.isArray(pluginObj.skills) && JSON.stringify(pluginObj.skills) === JSON.stringify(expectedSkills);
        if ((pkgVer && pluginObj.version !== pkgVer) || !skillsOk) {
          findings.push({ skill: '*', rule: 'PLG1', message: '.claude-plugin/plugin.json version or skills array out of sync.' });
        }
      } catch {
        findings.push({ skill: '*', rule: 'PLG1', message: 'Malformed .claude-plugin/plugin.json.' });
      }
    }
  }

  return { passed: findings.length === 0, skillsCount: CANONICAL_SKILLS.length, findings };
}

export function runDoctor({ repoRoot = '.', fix = false, gitVersionRaw = null } = {}) {
  const absRoot = path.resolve(repoRoot);
  const nodeMajor = Number(process.versions.node.split('.')[0]) || 0;
  const nodeOk = nodeMajor >= 22;
  const rawGitVer = gitVersionRaw !== null ? String(gitVersionRaw) : gitOutput(['--version'], absRoot) || '';
  const gitMatch = rawGitVer.match(/git version (\d+)\.(\d+)(?:\.(\d+))?/i);
  const gitVersion = gitMatch ? `${gitMatch[1]}.${gitMatch[2]}${gitMatch[3] ? `.${gitMatch[3]}` : ''}` : null;
  const gitOk = Boolean(gitMatch && (Number(gitMatch[1]) > 2 || (Number(gitMatch[1]) === 2 && Number(gitMatch[2]) >= 38)));

  const cfgPath = path.join(absRoot, '.agent/sealit-config.json');
  const legacyCfgPath = path.join(absRoot, '.agent/sdlc-config.json');
  const checkOnlyWfPath = path.join(absRoot, '.github/workflows/sealit-check.yml');
  if (!fileExists(cfgPath) && !fileExists(legacyCfgPath) && fileExists(checkOnlyWfPath)) {
    if (fix) {
      assertNoSymlinkAncestors(absRoot, path.dirname(checkOnlyWfPath));
      writeFileAtomic(checkOnlyWfPath, buildCheckOnlyWorkflow({ repoRoot: absRoot }));
    }
    return {
      passed: nodeOk && gitOk,
      level: 0,
      nodeVersion: process.version,
      nodeOk,
      gitVersion,
      gitOk,
      config: { valid: true, errors: [], warnings: [], legacyNeedsMigration: false },
      policyOk: true,
      gitignore: { exists: fileExists(path.join(absRoot, '.gitignore')), upToDate: true, criticalOk: true, missing: [] },
      hooks: { upToDate: true, missingHooks: [], outdatedHooks: [], chainedHooks: [] },
      workflow: { exists: true, legacyNeedsUpgrade: false, path: '.github/workflows/sealit-check.yml' },
      receiptKey: { source: 'none', usable: true, permUnsafe: false, hardwareKeyWarning: null, ciSecretHint: null },
      skills: { passed: true, skillsCount: 0, findings: [] },
      auditChain: { valid: true, recordsCount: 0, gateReceiptsCount: 0, error: null }
    };
  }
  let cfgCheck = validateConfigFile(absRoot);
  const effLevel = Number.isInteger(cfgCheck.config?.level) ? cfgCheck.config.level : 3;
  if (fix) {
    assertNoSymlinkAncestors(absRoot, path.dirname(cfgPath));
    if (!fileExists(cfgPath) && !fileExists(legacyCfgPath)) {
      writeFileAtomic(cfgPath, JSON.stringify(generateConfig(absRoot), null, 2) + '\n');
      cfgCheck = validateConfigFile(absRoot);
    } else if (cfgCheck.valid && (cfgCheck.warnings.length > 0 || (!fileExists(cfgPath) && fileExists(legacyCfgPath)))) {
      const srcCfg = fileExists(cfgPath) ? cfgPath : legacyCfgPath;
      const srcSt = fs.lstatSync(srcCfg, { throwIfNoEntry: false });
      if (srcSt && !srcSt.isSymbolicLink()) {
        const upgraded = upgradeConfigToV010(JSON.parse(fs.readFileSync(srcCfg, 'utf8')));
        if (upgraded) writeFileAtomic(cfgPath, JSON.stringify(upgraded, null, 2) + '\n');
        if (srcCfg === legacyCfgPath) { try { fs.unlinkSync(legacyCfgPath); } catch {} }
        cfgCheck = validateConfigFile(absRoot);
      }
    }
    for (const d of ['.agent/skills', '.claude/skills', '.cursor/skills', '.codex/skills']) {
      pruneRetiredSkillsInDir(path.join(absRoot, d), absRoot);
    }
    const rb = buildRulesBlock(SEALIT_ENGINE_CMD, { level: effLevel });
    for (const rf of ['AGENTS.md', 'CLAUDE.md', '.github/copilot-instructions.md', '.cursor/rules/sealit.mdc']) {
      const rp = path.join(absRoot, rf);
      if (fileExists(rp) && RULES_MARKER_RE.test(readFileSafe(rp) || '')) upsertMarkedRulesFile(rp, rb, absRoot);
    }
  }
  const legacyCfgOnly = !fileExists(cfgPath) && fileExists(legacyCfgPath);
  cfgCheck = { ...cfgCheck, legacyNeedsMigration: legacyCfgOnly };

  const policyPath = path.join(absRoot, '.archlens/policy.json');
  if (fix && effLevel >= 2 && !fileExists(policyPath)) {
    assertNoSymlinkAncestors(absRoot, path.dirname(policyPath));
    scaffoldArchlensPolicy(absRoot, { force: false });
  }
  let policyOk = effLevel < 2;
  if (fileExists(policyPath)) {
    try {
      const parsedPolicy = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
      policyOk = Boolean(parsedPolicy && typeof parsedPolicy === 'object' && !Array.isArray(parsedPolicy));
    } catch {
      policyOk = false;
    }
  }

  if (fix) upsertGitignore(absRoot);
  const gitignore = inspectGitignore(absRoot);

  const requiredHooks = effLevel === 3 ? null : effLevel === 2 ? ['pre-push'] : [];
  if (fix && effLevel >= 2 && fileExists(path.join(absRoot, '.git'))) installHooks({ repoRoot: absRoot, onlyHooks: requiredHooks });
  const hooks = inspectHooks(absRoot, { requiredHooks });

  const wfPath = path.join(absRoot, '.github/workflows/sealit-quality-gate.yml');
  const legacyWfPath = path.join(absRoot, '.github/workflows/sdlc-quality-gate.yml');
  if (fix && effLevel >= 2) installCIWorkflow({ repoRoot: absRoot, force: false, upgradeLegacy: true });
  const activeWfPath = fileExists(wfPath) ? wfPath : fileExists(legacyWfPath) ? legacyWfPath : null;
  const wfExists = effLevel < 2 ? true : Boolean(activeWfPath);
  const wfLegacy = effLevel >= 3 && Boolean(activeWfPath) && (activeWfPath === legacyWfPath || workflowNeedsUpgrade(readFileSafe(activeWfPath) || '', absRoot));

  if (fix && process.platform !== 'win32') {
    const commonRoot = resolveGitCommonRepoRoot(absRoot);
    const keyPath = fileExists(path.join(absRoot, '.agent/.receipt-key')) ? path.join(absRoot, '.agent/.receipt-key') : path.join(commonRoot, '.agent/.receipt-key');
    const st = fs.lstatSync(keyPath, { throwIfNoEntry: false });
    if (st && st.isFile() && !st.isSymbolicLink()) { try { fs.chmodSync(keyPath, 0o600); } catch {} }
  }
  const keyInfo = inspectReceiptKeyStatus(absRoot);
  const keyPermUnsafe = process.platform !== 'win32' && keyInfo.source === 'file' && keyInfo.mode !== null && (keyInfo.mode & 0o077) !== 0;
  const hardwareKeyWarning =
    effLevel >= 3 && keyInfo.source === 'sshsig' && keyInfo.usable && keyInfo.hardwareKey === false
      ? 'No hardware-backed SSH key (sk-*) found in .agent/allowed_signers; software SSH keys without agent confirmation can be invoked non-interactively.'
      : null;
  const ciSecretHint = effLevel >= 3 && Boolean(activeWfPath) && keyInfo.source === 'file' && keyInfo.usable
    ? "Provision CI secret with: tr -d '\\r\\n' < .agent/.receipt-key | gh secret set SEALIT_RECEIPT_KEY"
    : null;

  const skills = auditSkills(absRoot);
  const auditChain = verifyAuditChain(absRoot);
  const keyHealthy = effLevel < 2 ? !keyInfo.committed : (!keyInfo.committed && !keyInfo.error && !keyPermUnsafe);

  const passed =
    nodeOk && gitOk && cfgCheck.valid && !legacyCfgOnly && policyOk && gitignore.criticalOk &&
    hooks.upToDate && wfExists && !wfLegacy && keyHealthy && skills.passed && auditChain.valid;

  return {
    passed, level: effLevel, nodeVersion: process.version, nodeOk, gitVersion, gitOk, config: cfgCheck, policyOk, gitignore, hooks,
    workflow: { exists: Boolean(activeWfPath), legacyNeedsUpgrade: wfLegacy, path: '.github/workflows/sealit-quality-gate.yml' },
    receiptKey: { ...keyInfo, permUnsafe: keyPermUnsafe, hardwareKeyWarning, ciSecretHint }, skills,
    auditChain: { valid: auditChain.valid, recordsCount: auditChain.recordsCount, gateReceiptsCount: auditChain.gateReceiptsCount, error: auditChain.error || null }
  };
}

async function resolveInteractiveOptions({ agents, level, promptLevel, cfgExists, existingLevel, yes, input, output, warnings = null }) {
  const explicitLvl = level !== null && level !== undefined ? parseAdoptionLevel(level) : null;
  const inStream = input || process.stdin;
  const outStream = output || process.stdout;
  const canPrompt = !yes && Boolean(input || inStream.isTTY);
  const needLevelPrompt = explicitLvl === null && promptLevel && !cfgExists;
  const needAgentPrompt = !agents;

  let resolvedLevel = explicitLvl !== null ? explicitLvl : (cfgExists ? existingLevel : (promptLevel ? 1 : 3));
  let resolvedAgents = agents ? normalizeAgentList(agents, warnings) : ['antigravity', 'claude', 'cursor'];
  if (!canPrompt || (!needLevelPrompt && (!needAgentPrompt || resolvedLevel === 0))) {
    return { resolvedLevel, selectedAgents: resolvedLevel === 0 ? [] : resolvedAgents };
  }

  const rl = readline.createInterface({ input: inStream, output: outStream });
  const queued = [];
  let closed = false;
  let waiter = null;
  rl.on('line', (line) => {
    if (waiter) { const w = waiter; waiter = null; w(String(line || '').trim()); }
    else queued.push(String(line || '').trim());
  });
  rl.on('close', () => {
    closed = true;
    if (waiter) { const w = waiter; waiter = null; w(''); }
  });
  const ask = (q) => new Promise((resolve) => {
    if (outStream && typeof outStream.write === 'function') outStream.write(q);
    if (queued.length > 0) return resolve(queued.shift());
    if (closed) return resolve('');
    waiter = resolve;
  });

  try {
    if (needLevelPrompt) {
      if (outStream && typeof outStream.write === 'function') {
        outStream.write('Adoption levels:\n');
        for (const k of [0, 1, 2, 3]) outStream.write(`  ${ADOPTION_LEVEL_DESCRIPTIONS[k]}\n`);
      }
      const lvlAns = await ask('Select adoption level (0=check, 1=agent, 2=drift, 3=proof) [agent]: ');
      const parsed = lvlAns ? parseAdoptionLevel(lvlAns) : 1;
      resolvedLevel = parsed !== null ? parsed : 1;
    }
    if (resolvedLevel === 0) return { resolvedLevel: 0, selectedAgents: [] };
    if (needAgentPrompt) {
      const agAns = await ask(`Select AI agents to configure (${SUPPORTED_AGENTS.join(', ')}, or all) [antigravity,claude,cursor]: `);
      resolvedAgents = normalizeAgentList(agAns || 'antigravity,claude,cursor', warnings);
    }
    return { resolvedLevel, selectedAgents: resolvedAgents };
  } finally {
    rl.close();
  }
}

function pruneRetiredSkillsInDir(skillsParentDir, baseRoot = null, names = RETIRED_SKILLS) {
  if (baseRoot) assertNoSymlinkAncestors(baseRoot, skillsParentDir);
  if (!fileExists(skillsParentDir)) return;
  for (const retired of names) {
    safeRemoveDir(path.join(skillsParentDir, retired), baseRoot);
  }
}

function resolveSourceSubdir(absSource, primaryRel, globalRel) {
  const p1 = path.join(absSource, primaryRel);
  if (fileExists(p1)) return p1;
  const p2 = path.join(absSource, globalRel);
  return fileExists(p2) ? p2 : p1;
}

const STRICT_SSH_KEY_TYPE_RE = /^(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)$/;

function scaffoldAllowedSigners(absTarget, { homeDir = null, sshKey = null, explicit = false, warnings = [] } = {}) {
  const signersPath = resolveInsideRepo(absTarget, '.agent/allowed_signers');
  const st = fs.lstatSync(signersPath, { throwIfNoEntry: false });
  if (st?.isSymbolicLink()) {
    throw new Error(`Refusing symlink at '${signersPath}'.`);
  }
  const existing = st?.isFile() ? readFileSafe(signersPath) : null;
  if (existing && existing.split(/\r?\n/).some((l) => l.trim() && !l.trim().startsWith('#'))) {
    return { created: false, existed: true, path: signersPath };
  }
  const resolvedHome = path.resolve(homeDir || os.homedir());
  const expandTilde = (p) => (p.startsWith('~/') || p.startsWith('~\\') ? path.join(resolvedHome, p.slice(2)) : p);
  const candidates = [];
  if (sshKey) {
    candidates.push(expandTilde(String(sshKey).trim()));
  } else {
    if (!homeDir || String(process.env.SEALIT_SIGNING_KEY || '').trim()) {
      const configured = resolveSshSigningKey(absTarget);
      if (configured) candidates.push(configured);
    }
    for (const k of ['id_ed25519_sk.pub', 'id_ecdsa_sk.pub', 'id_ed25519.pub', 'id_ecdsa.pub', 'id_rsa.pub']) {
      candidates.push(path.join(resolvedHome, '.ssh', k));
    }
  }
  let pubLine = null;
  let signingKeyCandidate = null;
  for (const cand of candidates) {
    if (!cand) continue;
    const pubPath = cand.startsWith('key::') ? cand : cand.endsWith('.pub') ? cand : `${cand}.pub`;
    const raw = cand.startsWith('key::') ? cand.slice(5).trim() : readFileSafe(pubPath);
    if (!raw) continue;
    const parts = raw.trim().split(/\s+/);
    if (parts.length >= 2 && STRICT_SSH_KEY_TYPE_RE.test(parts[0]) && /^[A-Za-z0-9+/=]{16,}$/.test(parts[1])) {
      pubLine = `${parts[0]} ${parts[1]}`;
      const privCand = !pubPath.startsWith('key::') && pubPath.endsWith('.pub') ? pubPath.slice(0, -4) : null;
      signingKeyCandidate = privCand && fileExists(privCand) ? privCand : pubPath;
      break;
    }
  }
  if (!pubLine) {
    if (explicit) {
      warnings.push('--sshsig requested but no valid SSH public key found; pass --ssh-key <path>.pub or create .agent/allowed_signers manually.');
    }
    return { created: false, existed: false, path: signersPath };
  }
  const rawIdentity = (gitOutput(['config', '--get', 'user.email'], absTarget) || gitOutput(['config', '--get', 'user.name'], absTarget) || 'maintainer')
    .trim()
    .replace(/[^A-Za-z0-9._@+-]+/g, '-')
    .replace(/^[-#]+|-+$/g, '');
  const principal = rawIdentity ? (rawIdentity.includes('@') ? rawIdentity : `@${rawIdentity}`) : '@maintainer';
  assertNoSymlinkAncestors(absTarget, path.dirname(signersPath));
  writeFileAtomic(signersPath, `# Sealit authorized OpenSSH Stage 7 receipt signers (SSHSIG)\n${principal} namespaces="sealit-receipt" ${pubLine}\n`);
  return { created: true, existed: false, path: signersPath, principal, signingKeyCandidate };
}

export async function installFramework({
  targetDir = '.', sourceRoot = PACKAGE_ROOT, agents = null, globalMode = false,
  level = null, promptLevel = false, seedStarterAdr = true,
  homeDir = null, force = false, yes = false, sshsig = false, sshKey = null, hmac = false, input = null, output = null, fsImpl = fs
} = {}) {
  const absTarget = path.resolve(targetDir);
  const absSource = path.resolve(sourceRoot);
  const warnings = [];
  const errors = [];
  if (level !== null && level !== undefined && parseAdoptionLevel(level) === null) {
    return { success: false, errors: [`Invalid --level '${level}'. Expected 'check' (0), 'agent' (1), 'drift' (2), or 'proof' (3).`], warnings };
  }
  const preCfgPath = path.join(absTarget, '.agent/sealit-config.json');
  const preLegacyPath = path.join(absTarget, '.agent/sdlc-config.json');
  const preCfgExists = !globalMode && (fileExists(preCfgPath) || fileExists(preLegacyPath));
  let preExistingLevel = 3;
  if (preCfgExists) {
    try {
      const p = JSON.parse(readFileSafe(fileExists(preCfgPath) ? preCfgPath : preLegacyPath) || '{}');
      if (Number.isInteger(p?.level)) preExistingLevel = p.level;
    } catch {}
  }
  const { resolvedLevel, selectedAgents } = await resolveInteractiveOptions({
    agents,
    level: globalMode ? 3 : level,
    promptLevel: !globalMode && promptLevel,
    cfgExists: preCfgExists,
    existingLevel: preExistingLevel,
    yes,
    input,
    output,
    warnings
  });
  const explicitLevelPassed = level !== null && level !== undefined;
  const rulesBlock = buildRulesBlock(SEALIT_ENGINE_CMD, { level: resolvedLevel });
  const srcScriptsDir = resolveSourceSubdir(absSource, '.agent/scripts', 'scripts');
  const srcSchemasDir = resolveSourceSubdir(absSource, '.agent/schemas', 'schemas');
  const srcSkillsDir = resolveSourceSubdir(absSource, '.agent/skills', 'skills');
  const srcTemplatesDir = resolveSourceSubdir(absSource, 'docs/templates', 'templates');

  if (!globalMode && resolvedLevel === 0) {
    const checkWf = path.join(absTarget, '.github/workflows/sealit-check.yml');
    assertNoSymlinkAncestors(absTarget, path.dirname(checkWf));
    if (!fileExists(checkWf) || force) {
      writeFileAtomic(checkWf, buildCheckOnlyWorkflow({ repoRoot: absTarget }));
    }
    return {
      success: true,
      globalMode: false,
      level: 0,
      levelName: 'check',
      targetDir: absTarget,
      agents: [],
      workflowPath: '.github/workflows/sealit-check.yml',
      receiptKeyCreated: false,
      allowedSignersCreated: false,
      seededAdr: null,
      warnings,
      errors
    };
  }

  if (globalMode) {
    const resolvedHome = path.resolve(homeDir || os.homedir());
    const globalRoot = path.join(resolvedHome, '.sealit');
    safeCopyDir(srcScriptsDir, path.join(globalRoot, 'scripts'), { chmodExecutable: true, errors, fsImpl, baseRoot: resolvedHome });
    safeCopyDir(srcSchemasDir, path.join(globalRoot, 'schemas'), { chmodExecutable: false, errors, fsImpl, baseRoot: resolvedHome });
    safeCopyDir(srcSkillsDir, path.join(globalRoot, 'skills'), { chmodExecutable: false, errors, fsImpl, baseRoot: resolvedHome });
    safeCopyDir(srcTemplatesDir, path.join(globalRoot, 'templates'), { chmodExecutable: false, errors, fsImpl, baseRoot: resolvedHome });
    for (const rel of ['scripts/sdlc-engine.mjs', 'schemas/sdlc-config.schema.json']) safeRemoveDir(path.join(globalRoot, rel), resolvedHome);

    const defaultHome = path.resolve(os.homedir());
    const globalEnginePath =
      process.platform !== 'win32' && resolvedHome === defaultHome
        ? '$HOME/.sealit/scripts/sealit-engine.mjs'
        : path.join(globalRoot, 'scripts', 'sealit-engine.mjs');
    const globalEngineCmd = `node "${globalEnginePath}"`;
    const globalAllowRules = buildClaudeAllowRules(globalEngineCmd);
    const globalRulesBlock = buildRulesBlock(globalEngineCmd);

    const agentSkillDirs = {
      antigravity: path.join(resolvedHome, '.gemini/config/skills'),
      claude: path.join(resolvedHome, '.claude/skills'),
      cursor: path.join(resolvedHome, '.cursor/skills'),
      codex: path.join(resolvedHome, '.codex/skills'),
      copilot: path.join(resolvedHome, '.copilot/skills')
    };

    const globalNpxManaged = collectNpxManagedSkills(resolvedHome);
    for (const agent of selectedAgents) {
      const dstBase = agentSkillDirs[agent];
      if (!dstBase) continue;
      pruneRetiredSkillsInDir(dstBase, resolvedHome);
      if (agent === 'antigravity') {
        pruneRetiredSkillsInDir(path.join(resolvedHome, '.gemini/antigravity/skills'), resolvedHome, [...CANONICAL_SKILLS, ...RETIRED_SKILLS]);
      }
      const skipped = [];
      for (const skillId of CANONICAL_SKILLS) {
        if (globalNpxManaged.has(skillId)) { skipped.push(skillId); continue; }
        const raw = readFileSafe(path.join(srcSkillsDir, skillId, 'SKILL.md'));
        if (!raw) continue;
        safeWriteFile(path.join(dstBase, skillId, 'SKILL.md'), adaptSkillContent(raw, { globalEnginePath }), undefined, resolvedHome);
        const oaiRaw = readFileSafe(path.join(srcSkillsDir, skillId, 'agents/openai.yaml'));
        if (oaiRaw && agent === 'codex') safeWriteFile(path.join(dstBase, skillId, 'agents/openai.yaml'), oaiRaw, undefined, resolvedHome);
      }
      if (skipped.length > 0) warnings.push(`Skipped installing ${skipped.join(', ')} into '${dstBase}': managed by npx skills (~/.agents/skills/).`);
      if (agent === 'claude') {
        upsertMarkedRulesFile(path.join(resolvedHome, '.claude/CLAUDE.md'), globalRulesBlock, resolvedHome, warnings);
        updateClaudeSettingsJson(path.join(resolvedHome, '.claude/settings.json'), warnings, resolvedHome, {
          force,
          allowRules: globalAllowRules,
          resolveTargetFn: (p) => resolveUserFileTarget(p, resolvedHome, warnings, { onOutside: 'skip' })
        });
      }
    }

    return { success: errors.length === 0, globalMode: true, homeDir: resolvedHome, agents: selectedAgents, warnings, errors };
  }

  // Local repository installation
  if (absSource !== absTarget) {
    if (!fileExists(srcScriptsDir)) {
      errors.push(`Missing Sealit kernel scripts in source '${srcScriptsDir}'.`);
    } else {
      safeCopyDir(srcScriptsDir, path.join(absTarget, '.agent/scripts'), { chmodExecutable: true, errors, fsImpl, baseRoot: absTarget });
    }
    safeCopyDir(srcSchemasDir, path.join(absTarget, '.agent/schemas'), { chmodExecutable: false, errors, fsImpl, baseRoot: absTarget });
    if (resolvedLevel >= 2) {
      safeCopyDir(srcTemplatesDir, path.join(absTarget, 'docs/templates'), { chmodExecutable: false, errors, fsImpl, baseRoot: absTarget });
    }
    for (const rel of ['.agent/scripts/sdlc-engine.mjs', '.agent/schemas/sdlc-config.schema.json']) safeRemoveDir(path.join(absTarget, rel), absTarget);
  }

  pruneRetiredSkillsInDir(path.join(absTarget, '.agent/skills'), absTarget);
  for (const skillId of CANONICAL_SKILLS) {
    const srcSkillPath = path.join(srcSkillsDir, skillId, 'SKILL.md');
    const dstSkillPath = path.join(absTarget, '.agent/skills', skillId, 'SKILL.md');
    if (fileExists(srcSkillPath) && srcSkillPath !== dstSkillPath) {
      safeWriteFile(dstSkillPath, fs.readFileSync(srcSkillPath, 'utf8'), undefined, absTarget);
    }
    const srcOaiPath = path.join(srcSkillsDir, skillId, 'agents/openai.yaml');
    const dstOaiPath = path.join(absTarget, '.agent/skills', skillId, 'agents/openai.yaml');
    if (fileExists(srcOaiPath) && srcOaiPath !== dstOaiPath) {
      safeWriteFile(dstOaiPath, fs.readFileSync(srcOaiPath, 'utf8'), undefined, absTarget);
    }
  }

  // Never silently replace an existing config: invalid ones are left untouched unless --force (which backs up first).
  const cfgPath = path.join(absTarget, '.agent/sealit-config.json');
  const legacyCfgPath = path.join(absTarget, '.agent/sdlc-config.json');
  assertNoSymlinkAncestors(absTarget, path.dirname(cfgPath));
  const cfgExists = fileExists(cfgPath) || fileExists(legacyCfgPath);
  const activeCfgPath = fileExists(cfgPath) ? cfgPath : legacyCfgPath;
  const cfgCheck = cfgExists && !force ? validateConfigFile(absTarget) : null;
  if (cfgExists && force) {
    if (fs.lstatSync(activeCfgPath).isSymbolicLink()) {
      warnings.push('Not writing a backup of the symlinked .agent/sealit-config.json (its target is never copied into the repo); the symlink is replaced by a regular file.');
    } else {
      writeFileAtomic(`${cfgPath}.bak`, fs.readFileSync(activeCfgPath));
    }
    if (activeCfgPath === legacyCfgPath) { try { fs.unlinkSync(legacyCfgPath); } catch {} }
  }
  if (!cfgExists || force) {
    const genOpts = {
      level: resolvedLevel < 3 || explicitLevelPassed || promptLevel ? resolvedLevel : null,
      receipts: resolvedLevel === 3 && (explicitLevelPassed || promptLevel) ? { requireForDocsOnly: false, storage: 'notes' } : null
    };
    writeFileAtomic(cfgPath, JSON.stringify(generateConfig(absTarget, genOpts), null, 2) + '\n');
  } else if (!cfgCheck.valid) {
    warnings.push(`Invalid .agent/sealit-config.json left untouched: ${cfgCheck.errors.join('; ')}; fix it or rerun with --force to regenerate (a .bak copy is kept).`);
  } else {
    if (!fileExists(cfgPath) && fileExists(legacyCfgPath) && !fs.lstatSync(legacyCfgPath).isSymbolicLink()) {
      const upgraded = upgradeConfigToV010(JSON.parse(fs.readFileSync(legacyCfgPath, 'utf8')));
      if (upgraded) writeFileAtomic(cfgPath, JSON.stringify(upgraded, null, 2) + '\n');
      try { fs.unlinkSync(legacyCfgPath); } catch {}
    }
    if (explicitLevelPassed && fileExists(cfgPath) && !fs.lstatSync(cfgPath).isSymbolicLink()) {
      const curCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      let cfgDirty = false;
      if (curCfg.level !== resolvedLevel) {
        curCfg.level = resolvedLevel;
        cfgDirty = true;
      }
      if (resolvedLevel === 3 && preExistingLevel < 3 && !curCfg.receipts) {
        curCfg.receipts = { requireForDocsOnly: false, storage: 'notes' };
        cfgDirty = true;
      }
      if (cfgDirty) writeFileAtomic(cfgPath, JSON.stringify(curCfg, null, 2) + '\n');
    }
  }
  upsertGitignore(absTarget, { warnings });

  const hasGit = fileExists(path.join(absTarget, '.git'));
  if (resolvedLevel >= 2) {
    assertNoSymlinkAncestors(absTarget, path.join(absTarget, '.archlens'));
    scaffoldArchlensPolicy(absTarget, { force: false });
    if (hasGit) installHooks({ repoRoot: absTarget, fsImpl, onlyHooks: resolvedLevel === 2 ? ['pre-push'] : null });
    if (hasGit && !fileExists(path.join(absTarget, 'docs/AUDIT_CHAIN.jsonl'))) {
      const keepRec = resolveInsideRepo(absTarget, 'docs/audit/records/.gitkeep');
      assertNoSymlinkAncestors(absTarget, path.dirname(keepRec));
      if (!fileExists(keepRec)) writeFileAtomic(keepRec, '');
    }
  }
  const chain = resolvedLevel >= 2 ? verifyAuditChain(absTarget) : { valid: true, gateReceiptsCount: 0 };
  const keyStatusBefore = resolvedLevel >= 2 ? inspectReceiptKeyStatus(absTarget) : { source: 'none', usable: false };
  const explicitSsh = Boolean(sshsig || sshKey);
  const trySsh = resolvedLevel >= 2 && !hmac && (explicitSsh || (hasGit && (!cfgExists || preExistingLevel < 2) && chain.valid && chain.gateReceiptsCount === 0 && keyStatusBefore.source === 'none'));
  const sshsigRes = trySsh ? scaffoldAllowedSigners(absTarget, { homeDir, sshKey, explicit: explicitSsh, warnings }) : { created: false, existed: false };
  const receiptKeyCreated = resolvedLevel >= 2 && hasGit && (!cfgExists || preExistingLevel < 2) && !sshsigRes.created && !sshsigRes.existed && chain.valid && chain.gateReceiptsCount === 0 && inspectReceiptKeyStatus(absTarget).source === 'none';
  if (receiptKeyCreated) {
    loadReceiptKey(absTarget, { create: true });
    warnings.push(
      'Using symmetric HMAC-SHA256 fallback (.agent/.receipt-key): an AI agent in the same shell can sign local approvals. Configure an SSH key (preferably a hardware sk-* key) for human-bound SSHSIG approvals.'
    );
  } else if (resolvedLevel >= 2 && hmac && !sshsigRes.created && !sshsigRes.existed) {
    warnings.push(
      'HMAC-SHA256 mode selected (--hmac): an AI agent in the same shell can sign local approvals. Prefer OpenSSH SSHSIG (.agent/allowed_signers) with a hardware sk-* key.'
    );
  }
  if (resolvedLevel >= 2) {
    assertNoSymlinkAncestors(absTarget, path.join(absTarget, '.github/workflows'));
    installCIWorkflow({ repoRoot: absTarget, force: force || (cfgExists && preExistingLevel !== resolvedLevel), upgradeLegacy: true });
  }

  upsertMarkedRulesFile(path.join(absTarget, 'AGENTS.md'), rulesBlock, absTarget, warnings);

  const npxManaged = collectNpxManagedSkills(absTarget);
  if (npxManaged.size > 0) {
    warnings.push(`Detected sealit skill(s) in both '.agent/skills' and '.agents/skills' (${[...npxManaged].join(', ')}); harnesses scanning both directories may list them twice.`);
  }
  const localSkillTargets = { claude: '.claude/skills', copilot: '.claude/skills', cursor: '.cursor/skills', codex: '.codex/skills' };
  for (const relDir of new Set(selectedAgents.map((a) => localSkillTargets[a]).filter(Boolean))) {
    const absSkillBase = path.join(absTarget, relDir);
    pruneRetiredSkillsInDir(absSkillBase, absTarget);
    const skipped = [];
    for (const skillId of CANONICAL_SKILLS) {
      if (npxManaged.has(skillId)) { skipped.push(skillId); continue; }
      const raw = readFileSafe(path.join(absTarget, '.agent/skills', skillId, 'SKILL.md'));
      if (raw) safeWriteFile(path.join(absSkillBase, skillId, 'SKILL.md'), adaptSkillContent(raw), undefined, absTarget);
      if (relDir === '.codex/skills') {
        const oaiRaw = readFileSafe(path.join(absTarget, '.agent/skills', skillId, 'agents/openai.yaml'));
        if (oaiRaw) safeWriteFile(path.join(absSkillBase, skillId, 'agents/openai.yaml'), oaiRaw, undefined, absTarget);
      }
    }
    if (skipped.length > 0) warnings.push(`Skipped installing ${skipped.join(', ')} into '${relDir}': managed by npx skills (.agents/skills/).`);
  }

  for (const agent of selectedAgents) {
    if (agent === 'claude') {
      upsertMarkedRulesFile(path.join(absTarget, 'CLAUDE.md'), rulesBlock, absTarget, warnings);
      updateClaudeSettingsJson(path.join(absTarget, '.claude/settings.json'), warnings, absTarget, {
        force,
        level: resolvedLevel,
        resolveTargetFn: (p) => resolveUserFileTarget(p, absTarget, warnings, { onOutside: 'skip' })
      });
    } else if (agent === 'cursor') {
      const rulesDir = path.join(absTarget, '.cursor/rules');
      assertNoSymlinkAncestors(absTarget, rulesDir);
      if (fileExists(rulesDir)) {
        for (const name of fs.readdirSync(rulesDir)) {
          if (/^(?:sealit|sdlc|agentic-sdlc).*\.mdc$/i.test(name)) safeRemoveDir(path.join(rulesDir, name), absTarget);
        }
      }
      safeWriteFile(
        path.join(absTarget, '.cursor/rules/sealit.mdc'),
        `---\ndescription: "Sealit Governance Rules"\nalwaysApply: true\n---\n\n${rulesBlock}\n`,
        undefined,
        absTarget
      );
    } else if (agent === 'copilot') {
      upsertMarkedRulesFile(path.join(absTarget, '.github/copilot-instructions.md'), rulesBlock, absTarget, warnings);
    }
  }

  let seededAdr = null;
  if (seedStarterAdr && resolvedLevel >= 2 && hasGit && (!cfgExists || preExistingLevel < 2) && errors.length === 0 && listADRs(absTarget).length === 0) {
    const keyAfter = inspectReceiptKeyStatus(absTarget);
    const effectiveSshKey = keyAfter.source === 'sshsig' ? resolveSshSigningKey(absTarget) || sshsigRes.signingKeyCandidate || null : null;
    const canSignNow = chain.valid && keyAfter.usable && (keyAfter.source !== 'sshsig' || Boolean(effectiveSshKey));
    if (canSignNow) {
      const adrFiles = [
        '.agent/sealit-config.json',
        '.archlens/policy.json',
        '.github/workflows/sealit-quality-gate.yml',
        ...(fileExists(path.join(absTarget, '.agent/allowed_signers')) ? ['.agent/allowed_signers'] : [])
      ];
      const recDir = path.join(absTarget, 'docs/audit/records');
      const walkRecs = (d) =>
        !fileExists(d)
          ? []
          : fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
              e.isDirectory() ? walkRecs(path.join(d, e.name)) : e.name.endsWith('.json') ? [path.join(d, e.name)] : []
            );
      const beforeRecs = new Set(walkRecs(recDir));
      let createdAdr = null;
      try {
        createdAdr = createADR({
          id: 'ADR-001',
          title: 'Adopt Sealit verification kernel',
          scope: 'architectural',
          files: adrFiles,
          context: 'Initialize Sealit Alignment and Proof Kernel governance, concentric ring verification, and pre-install Stage 7 merge receipt verification.',
          decision: 'Adopt .agent/sealit-config.json, .archlens/policy.json, and SHA-pinned CI quality gate workflows.',
          consequences: 'Protected branches require passing sealit gate measurements and cryptographically signed Stage 7 receipts.',
          repoRoot: absTarget
        });
        const decided = decideADR({
          adrId: createdAdr.id,
          status: 'approve',
          reviewer: sshsigRes.principal || '@maintainer',
          reason: 'Initial Sealit repository onboarding',
          sshKeyPath: effectiveSshKey,
          repoRoot: absTarget
        });
        if (decided.success) {
          seededAdr = createdAdr.id;
        } else {
          fs.rmSync(path.join(absTarget, createdAdr.file), { force: true });
          for (const f of walkRecs(recDir)) {
            if (!beforeRecs.has(f)) fs.rmSync(f, { force: true });
          }
          if (keyAfter.source === 'sshsig') {
            warnings.push("Starter ADR-001 was not auto-signed (SSH private key unavailable during init); configure SEALIT_SIGNING_KEY or 'git config gpg.format ssh && git config user.signingkey <path>' if architectural policy drift requires an ADR.");
          }
        }
      } catch {
        if (createdAdr?.file) fs.rmSync(path.join(absTarget, createdAdr.file), { force: true });
        for (const f of walkRecs(recDir)) {
          if (!beforeRecs.has(f)) fs.rmSync(f, { force: true });
        }
      }
    } else if (chain.valid && keyAfter.source === 'sshsig' && keyAfter.usable) {
      warnings.push("Starter ADR-001 was not auto-signed (no SSH signing key configured yet); set SEALIT_SIGNING_KEY or 'git config gpg.format ssh && git config user.signingkey <path>' if architectural policy drift requires an ADR.");
    }
  }

  return {
    success: errors.length === 0,
    globalMode: false,
    level: resolvedLevel,
    levelName: ADOPTION_LEVEL_NAMES[resolvedLevel] || 'proof',
    targetDir: absTarget,
    agents: selectedAgents,
    receiptKeyCreated,
    allowedSignersCreated: sshsigRes.created,
    seededAdr,
    warnings,
    errors
  };
}
