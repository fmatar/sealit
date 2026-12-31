import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { assertNoSymlinkAncestors, fileExists, gitOutput, parseFrontmatter, readFileSafe, resolveGitCommonRepoRoot, resolveInsideRepo, writeFileAtomic } from './git.mjs';
import { generateConfig, upgradeConfigToV010, validateConfigFile } from './config.mjs';
import { createADR, decideADR, listADRs } from './drift.mjs';
import { inspectReceiptKeyStatus, loadReceiptKey, resolveSshSigningKey, verifyAuditChain } from './receipt.mjs';
import { inspectHooks, installHooks } from './hooks.mjs';
import { buildQualityGateWorkflow, installCIWorkflow, workflowNeedsUpgrade } from './workflow.mjs';

export { buildQualityGateWorkflow, installCIWorkflow };

export const CANONICAL_SKILLS = Object.freeze(['sealit', 'sealit-spec', 'sealit-adr', 'sealit-tdd', 'sealit-gate', 'sealit-flow']);
export const RETIRED_SKILLS = Object.freeze([
  'sdlc', 'sdlc-spec', 'sdlc-adr', 'sdlc-tdd', 'sdlc-gate', 'sdlc-flow',
  'sdlc-doctor', 'sdlc-product', 'sdlc-release', 'sdlc-status', 'sdlc-wiki', 'sdlc-initialize', 'sdlc-review', 'sdlc-test'
]);
export const SUPPORTED_AGENTS = Object.freeze(['antigravity', 'claude', 'cursor', 'codex', 'copilot']);
export const SEALIT_GITIGNORE_ENTRIES = Object.freeze([
  '.env', '.agent/.cache/', '.agent/.sealit-session.json', '.agent/.sealit-session.lock',
  '.agent/.sealit-config.lock', '.agent/.audit-chain.lock', '.agent/.receipt-key',
  '.agent/sealit-config.json.bak', '.stryker-tmp/', '.scratch/', '.worktrees/', 'coverage/', 'reports/'
]);

const SEALIT_ENGINE_CMD = 'node .agent/scripts/sealit-engine.mjs';
const LEGACY_CLAUDE_WILDCARDS = new Set([`Bash(${SEALIT_ENGINE_CMD} *)`, 'Bash(node .agent/scripts/sdlc-engine.mjs *)']);
// Read/measure commands only. Approve/sign/exempt/install/write commands (adr decide, review record, receipt,
// guard receipt, audit reindex --write, exemption add, protect, init, hooks, ci-workflow, doctor --fix) always prompt a human.
const CLAUDE_EXACT_ONLY = ['status', 'doctor', 'skill-audit', 'config check', 'session status', 'audit reindex'];
const CLAUDE_WITH_FLAGS = ['check', 'drift', 'test', 'coverage', 'mutation', 'gate', 'verify', 'guard verify', 'audit verify', 'review plan', 'review pr-body', 'pr-body', 'adr list', 'adr create', 'begin', 'end'];
export function buildClaudeAllowRules(engineCmd = SEALIT_ENGINE_CMD) {
  return Object.freeze([
    ...CLAUDE_EXACT_ONLY.flatMap((c) => [`Bash(${engineCmd} ${c})`, `Bash(${engineCmd} ${c} --json)`]),
    ...CLAUDE_WITH_FLAGS.flatMap((c) => [`Bash(${engineCmd} ${c})`, `Bash(${engineCmd} ${c} *)`])
  ]);
}
export const CLAUDE_SEALIT_ALLOW_RULES = buildClaudeAllowRules(SEALIT_ENGINE_CMD);
export const CLAUDE_SEALIT_DENY_RULES = Object.freeze([
  'Read(.agent/.receipt-key)', 'Edit(.agent/.receipt-key)', 'Write(.agent/.receipt-key)',
  'Read(.env)', 'Edit(.env)', 'Write(.env)',
  'Edit(.agent/.sealit-session.json)', 'Write(.agent/.sealit-session.json)'
]);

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

export function buildRulesBlock(engineCmd = 'node .agent/scripts/sealit-engine.mjs') {
  return [
    '<!-- SEALIT-RULES:START -->',
    '# Sealit Alignment + Proof Kernel Rules',
    '_Generated by sealit (https://sealit.dev)_',
    '',
    '## 1. Git Flow & Active Session Guard (INV-01)',
    '- Never commit, merge, or push directly to `main` or `develop`.',
    `- Every commit requires an active session in \`.agent/.sealit-session.json\` matching the current branch (\`${engineCmd} begin --checkout --title "<desc>"\`).`,
    '- Feature, fix, and chore PRs target `develop` (or `main` on trunk-only repos without `develop`); PRs targeting `main` originate exclusively from `develop` when `develop` exists.',
    '- Merges into `develop` or `main` require a signed Stage 7 `SSHSIG` or `HMAC-SHA256` Gate Receipt in `docs/audit/records/` (or legacy `docs/AUDIT_CHAIN.jsonl`).',
    '',
    '## 2. Single-Path Measured Gate & Architecture Rings (INV-02 & INV-04)',
    `- \`${engineCmd} gate\` evaluates \`docs-only\` vs \`code\` diffs, enforces \`.archlens/policy.json\` concentric rings, scans diffs for leaked secrets, and measures configured lint, build, test, diff coverage, and diff mutation thresholds.`,
    '- All configured commands execute without shell interpolation (`INV-04`).',
    '',
    '## 3. Spec & ADR Alignment (INV-03)',
    `- Changes to \`PRODUCT.md\`, \`docs/specs/*\`, \`.archlens/policy.json\`, CI workflows, gate scripts, dependencies, schemas, or API contracts require an accepted ADR (\`${engineCmd} adr create\` -> \`adr decide --status approve\`).`,
    '',
    '## 4. Canonical Skills Suite (6 Skills)',
    '- `/sealit`: Direct 1:1 CLI router (`init`, `upgrade`, `doctor`, `config`, `hooks`, `protect`, `ci-workflow`, `skill-audit`, `begin`, `fork-pr`, `status`, `drift`, `adr`, `test`, `coverage`, `mutation`, `exemption`, `gate`, `review`, `pr-body`, `receipt`, `verify`, `audit`, `end`).',
    '- `/sealit-spec`: Pure-Markdown specification and `PRODUCT.md` alignment skill.',
    '- `/sealit-adr`: Spec-drift ADR creation and human approval workflow.',
    '- `/sealit-tdd`: Red-Green-Refactor TDD and measured diff coverage/mutation runner.',
    '- `/sealit-gate`: Read-only reviewer subagent dispatch, `sealit gate`, and signed Stage 7 receipt.',
    '- `/sealit-flow`: End-to-end branch delivery orchestrator (`begin -> align -> tdd -> gate -> receipt -> end`).',
    '<!-- SEALIT-RULES:END -->'
  ].join('\n');
}

function resolveUserFileTarget(filePath, allowedRoot = null, warnings = [], { onOutside = 'replace' } = {}) {
  if (allowedRoot) assertNoSymlinkAncestors(allowedRoot, path.dirname(filePath));
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!st || !st.isSymbolicLink()) return filePath;
  try {
    const realTarget = fs.realpathSync(filePath);
    const realRoot = allowedRoot ? fs.realpathSync(path.resolve(allowedRoot)) : null;
    if (realRoot) {
      const rel = path.relative(realRoot, realTarget);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        assertNoSymlinkAncestors(realRoot, path.dirname(realTarget));
        return realTarget;
      }
    }
  } catch {}
  if (onOutside === 'skip') {
    warnings.push(`Skipped updating '${path.basename(filePath)}': symlink target is outside the allowed root.`);
    return null;
  }
  fs.unlinkSync(filePath);
  warnings.push(`Replaced symlink '${path.basename(filePath)}' (target outside allowed root) with a regular file.`);
  return filePath;
}

const STACK_GITIGNORE_RULES = [
  [['package.json'], ['node_modules/']],
  [['pyproject.toml', 'requirements.txt'], ['__pycache__/', '.pytest_cache/', '.coverage', '.coverage.*']],
  [['Cargo.toml', 'pom.xml'], ['target/']],
  [['build.gradle', 'build.gradle.kts'], ['.gradle/', 'build/']]
];

export function upsertGitignore(targetDir = '.', { warnings = [] } = {}) {
  const absTarget = path.resolve(targetDir);
  const resolvedPath = resolveUserFileTarget(path.join(absTarget, '.gitignore'), absTarget, warnings);
  const exists = fileExists(resolvedPath);
  const raw = exists ? fs.readFileSync(resolvedPath, 'utf8') : '';
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lineSet = new Set(raw.split(/\r?\n/).map((l) => l.trim()));
  const hasStackEntry = (entry) => {
    const bare = entry.replace(/^\/+|\/+$/g, '');
    return lineSet.has(entry) || lineSet.has(bare) || lineSet.has(`/${bare}`) || lineSet.has(`/${bare}/`);
  };
  const stackEntries = STACK_GITIGNORE_RULES
    .filter(([manifests]) => manifests.some((m) => fileExists(path.join(absTarget, m))))
    .flatMap(([, entries]) => entries);
  const missing = [
    ...SEALIT_GITIGNORE_ENTRIES.filter((entry) => !lineSet.has(entry)),
    ...stackEntries.filter((entry) => !hasStackEntry(entry))
  ];
  if (missing.length === 0 && exists) {
    return { updated: false, added: [], path: resolvedPath };
  }
  const block = `# Sealit local state & secrets (managed)${eol}${missing.join(eol)}${eol}`;
  const trimmed = raw.trimEnd();
  const next = trimmed ? `${trimmed}${eol}${eol}${block}` : block;
  const effectiveRoot = resolvedPath !== path.join(absTarget, '.gitignore') ? fs.realpathSync(absTarget) : absTarget;
  assertNoSymlinkAncestors(effectiveRoot, path.dirname(resolvedPath));
  writeFileAtomic(resolvedPath, next);
  return { updated: true, added: missing, path: resolvedPath };
}

export function inspectGitignore(repoRoot = '.') {
  const absRoot = path.resolve(repoRoot);
  const rawPath = path.join(absRoot, '.gitignore');
  let content = null;
  try {
    const st = fs.lstatSync(rawPath, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) {
      const realTarget = fs.realpathSync(rawPath);
      const realRoot = fs.realpathSync(absRoot);
      const rel = path.relative(realRoot, realTarget);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        content = fs.readFileSync(realTarget, 'utf8');
      }
    } else if (st?.isFile()) {
      content = fs.readFileSync(rawPath, 'utf8');
    }
  } catch {}
  const lineSet = new Set(String(content || '').split(/\r?\n/).map((l) => l.trim()));
  const missing = SEALIT_GITIGNORE_ENTRIES.filter((entry) => !lineSet.has(entry));
  return {
    exists: content !== null,
    upToDate: missing.length === 0,
    criticalOk: !missing.includes('.agent/.receipt-key') && !missing.includes('.agent/.sealit-session.json'),
    missing
  };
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

export function scaffoldArchlensPolicy(repoRoot = '.', { force = false } = {}) {
  const absRoot = path.resolve(repoRoot);
  const policyPath = path.join(absRoot, '.archlens/policy.json');
  if (fileExists(policyPath) && !force) return { created: false, path: policyPath };
  const hasRings = ['domain', 'application', 'adapters', 'entrypoints'].some((r) => fileExists(path.join(absRoot, 'src', r)));
  const defaultPolicy = {
    title: path.basename(absRoot) || 'project',
    src: hasRings || fileExists(path.join(absRoot, 'src')) ? 'src' : '.',
    hierarchical: true,
    order: hasRings ? ['domain', 'application', 'adapters', 'entrypoints'] : [],
    levels: hasRings ? [['src/domain/**'], ['src/application/**'], ['src/adapters/**'], ['src/entrypoints/**']] : [],
    omit: ['node_modules', '.git', 'coverage', 'reports', 'dist', 'build', 'target', ...(hasRings ? [] : ['.agent'])]
  };
  writeFileAtomic(policyPath, JSON.stringify(defaultPolicy, null, 2) + '\n');
  return { created: true, path: policyPath };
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
  let cfgCheck = validateConfigFile(absRoot);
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
    const rb = buildRulesBlock();
    for (const rf of ['AGENTS.md', 'CLAUDE.md', '.github/copilot-instructions.md', '.cursor/rules/sealit.mdc']) {
      const rp = path.join(absRoot, rf);
      if (fileExists(rp) && RULES_MARKER_RE.test(readFileSafe(rp) || '')) upsertMarkedRulesFile(rp, rb, absRoot);
    }
  }
  const legacyCfgOnly = !fileExists(cfgPath) && fileExists(legacyCfgPath);
  cfgCheck = { ...cfgCheck, legacyNeedsMigration: legacyCfgOnly };

  const policyPath = path.join(absRoot, '.archlens/policy.json');
  if (fix && !fileExists(policyPath)) {
    assertNoSymlinkAncestors(absRoot, path.dirname(policyPath));
    scaffoldArchlensPolicy(absRoot, { force: false });
  }
  let policyOk = false;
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

  if (fix && fileExists(path.join(absRoot, '.git'))) installHooks({ repoRoot: absRoot });
  const hooks = inspectHooks(absRoot);

  const wfPath = path.join(absRoot, '.github/workflows/sealit-quality-gate.yml');
  const legacyWfPath = path.join(absRoot, '.github/workflows/sdlc-quality-gate.yml');
  if (fix) installCIWorkflow({ repoRoot: absRoot, force: false, upgradeLegacy: true });
  const activeWfPath = fileExists(wfPath) ? wfPath : fileExists(legacyWfPath) ? legacyWfPath : null;
  const wfExists = Boolean(activeWfPath);
  const wfLegacy = wfExists && (activeWfPath === legacyWfPath || workflowNeedsUpgrade(readFileSafe(activeWfPath) || '', absRoot));

  if (fix && process.platform !== 'win32') {
    const commonRoot = resolveGitCommonRepoRoot(absRoot);
    const keyPath = fileExists(path.join(absRoot, '.agent/.receipt-key')) ? path.join(absRoot, '.agent/.receipt-key') : path.join(commonRoot, '.agent/.receipt-key');
    const st = fs.lstatSync(keyPath, { throwIfNoEntry: false });
    if (st && st.isFile() && !st.isSymbolicLink()) { try { fs.chmodSync(keyPath, 0o600); } catch {} }
  }
  const keyInfo = inspectReceiptKeyStatus(absRoot);
  const keyPermUnsafe = process.platform !== 'win32' && keyInfo.source === 'file' && keyInfo.mode !== null && (keyInfo.mode & 0o077) !== 0;
  const hardwareKeyWarning =
    keyInfo.source === 'sshsig' && keyInfo.usable && keyInfo.hardwareKey === false
      ? 'No hardware-backed SSH key (sk-*) found in .agent/allowed_signers; software SSH keys without agent confirmation can be invoked non-interactively.'
      : null;
  const ciSecretHint = wfExists && keyInfo.source === 'file' && keyInfo.usable
    ? "Provision CI secret with: tr -d '\\r\\n' < .agent/.receipt-key | gh secret set SEALIT_RECEIPT_KEY"
    : null;

  const skills = auditSkills(absRoot);
  const auditChain = verifyAuditChain(absRoot);

  const passed =
    nodeOk && gitOk && cfgCheck.valid && !legacyCfgOnly && policyOk && gitignore.criticalOk &&
    hooks.upToDate && wfExists && !wfLegacy && !keyInfo.committed && !keyInfo.error && !keyPermUnsafe && skills.passed && auditChain.valid;

  return {
    passed, nodeVersion: process.version, nodeOk, gitVersion, gitOk, config: cfgCheck, policyOk, gitignore, hooks,
    workflow: { exists: wfExists, legacyNeedsUpgrade: wfLegacy, path: '.github/workflows/sealit-quality-gate.yml' },
    receiptKey: { ...keyInfo, permUnsafe: keyPermUnsafe, hardwareKeyWarning, ciSecretHint }, skills,
    auditChain: { valid: auditChain.valid, recordsCount: auditChain.recordsCount, gateReceiptsCount: auditChain.gateReceiptsCount, error: auditChain.error || null }
  };
}

function promptLine(rl, question) {
  return new Promise((resolve) => rl.question(question, (answer) => resolve(String(answer || '').trim())));
}

async function resolveSelectedAgents({ agents, yes, input, output, warnings = null }) {
  if (agents) return normalizeAgentList(agents, warnings);
  const inStream = input || process.stdin;
  const outStream = output || process.stdout;
  if (yes || (!input && !inStream.isTTY)) return ['antigravity', 'claude', 'cursor'];
  const rl = readline.createInterface({ input: inStream, output: outStream });
  try {
    const ans = await promptLine(rl, `Select AI agents to configure (${SUPPORTED_AGENTS.join(', ')}, or all) [antigravity,claude,cursor]: `);
    return normalizeAgentList(ans || 'antigravity,claude,cursor', warnings);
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

function updateClaudeSettingsJson(settingsPath, warnings, baseRoot = null, { force = false, allowRules = CLAUDE_SEALIT_ALLOW_RULES } = {}) {
  if (baseRoot) assertNoSymlinkAncestors(baseRoot, path.dirname(settingsPath));
  if (!fs.lstatSync(settingsPath, { throwIfNoEntry: false })) {
    writeFileAtomic(settingsPath, JSON.stringify({ permissions: { allow: [...allowRules], deny: [...CLAUDE_SEALIT_DENY_RULES] } }, null, 2) + '\n');
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8') || '{}');
  } catch {
    warnings.push(`Unreadable or malformed JSON in '${settingsPath}'; left untouched so user configuration is not lost.`);
    return;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || (parsed.permissions !== undefined && (!parsed.permissions || typeof parsed.permissions !== 'object' || Array.isArray(parsed.permissions)))) {
    warnings.push(`Non-object JSON structure in '${settingsPath}'; left untouched so user configuration is not lost.`);
    return;
  }
  const allow = parsed?.permissions?.allow;
  const isLegacySdlcRule = (r) => LEGACY_CLAUDE_WILDCARDS.has(r) || String(r).startsWith('Bash(node .agent/scripts/sdlc-engine.mjs ');
  const matchedLegacy = Array.isArray(allow) ? allow.find(isLegacySdlcRule) : null;
  const missingAllowArray = allow === undefined || allow === null;
  if (!matchedLegacy && !missingAllowArray && !force) {
    const curDeny = Array.isArray(parsed?.permissions?.deny) ? parsed.permissions.deny : [];
    const missingDeny = CLAUDE_SEALIT_DENY_RULES.filter((r) => !curDeny.includes(r));
    if (missingDeny.length > 0) {
      warnings.push(`Left existing '${settingsPath}' untouched; add these permissions.deny rules manually to protect receipt keys: ${missingDeny.join(', ')}.`);
    }
    return;
  }
  const target = resolveUserFileTarget(settingsPath, baseRoot, warnings, { onOutside: 'skip' });
  if (!target) return;
  const kept = Array.isArray(allow) ? allow.filter((r) => !isLegacySdlcRule(r)) : [];
  const keptDeny = Array.isArray(parsed?.permissions?.deny) ? parsed.permissions.deny : [];
  parsed.permissions = {
    ...(parsed.permissions || {}),
    allow: [...kept, ...allowRules.filter((r) => !kept.includes(r))],
    deny: [...keptDeny, ...CLAUDE_SEALIT_DENY_RULES.filter((r) => !keptDeny.includes(r))]
  };
  writeFileAtomic(target, JSON.stringify(parsed, null, 2) + '\n');
  if (matchedLegacy && LEGACY_CLAUDE_WILDCARDS.has(matchedLegacy)) {
    warnings.push(`Replaced legacy '${matchedLegacy}' in '${settingsPath}' with read/measure-only rules; approvals now prompt.`);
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
  homeDir = null, force = false, yes = false, sshsig = false, sshKey = null, hmac = false, input = null, output = null, fsImpl = fs
} = {}) {
  const absTarget = path.resolve(targetDir);
  const absSource = path.resolve(sourceRoot);
  const warnings = [];
  const errors = [];
  const selectedAgents = await resolveSelectedAgents({ agents, yes, input, output, warnings });
  const rulesBlock = buildRulesBlock();
  const srcScriptsDir = resolveSourceSubdir(absSource, '.agent/scripts', 'scripts');
  const srcSchemasDir = resolveSourceSubdir(absSource, '.agent/schemas', 'schemas');
  const srcSkillsDir = resolveSourceSubdir(absSource, '.agent/skills', 'skills');
  const srcTemplatesDir = resolveSourceSubdir(absSource, 'docs/templates', 'templates');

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
        updateClaudeSettingsJson(path.join(resolvedHome, '.claude/settings.json'), warnings, resolvedHome, { force, allowRules: globalAllowRules });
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
    safeCopyDir(srcTemplatesDir, path.join(absTarget, 'docs/templates'), { chmodExecutable: false, errors, fsImpl, baseRoot: absTarget });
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
    writeFileAtomic(cfgPath, JSON.stringify(generateConfig(absTarget), null, 2) + '\n');
  } else if (!cfgCheck.valid) {
    warnings.push(`Invalid .agent/sealit-config.json left untouched: ${cfgCheck.errors.join('; ')}; fix it or rerun with --force to regenerate (a .bak copy is kept).`);
  } else if (!fileExists(cfgPath) && fileExists(legacyCfgPath) && !fs.lstatSync(legacyCfgPath).isSymbolicLink()) {
    const upgraded = upgradeConfigToV010(JSON.parse(fs.readFileSync(legacyCfgPath, 'utf8')));
    if (upgraded) writeFileAtomic(cfgPath, JSON.stringify(upgraded, null, 2) + '\n');
    try { fs.unlinkSync(legacyCfgPath); } catch {}
  }
  upsertGitignore(absTarget, { warnings });

  assertNoSymlinkAncestors(absTarget, path.join(absTarget, '.archlens'));
  scaffoldArchlensPolicy(absTarget, { force: false });
  const hasGit = fileExists(path.join(absTarget, '.git'));
  if (hasGit) installHooks({ repoRoot: absTarget, fsImpl });
  if (hasGit && !fileExists(path.join(absTarget, 'docs/AUDIT_CHAIN.jsonl'))) {
    const keepRec = resolveInsideRepo(absTarget, 'docs/audit/records/.gitkeep');
    assertNoSymlinkAncestors(absTarget, path.dirname(keepRec));
    if (!fileExists(keepRec)) writeFileAtomic(keepRec, '');
  }
  const chain = verifyAuditChain(absTarget);
  const keyStatusBefore = inspectReceiptKeyStatus(absTarget);
  const explicitSsh = Boolean(sshsig || sshKey);
  const trySsh = !hmac && (explicitSsh || (hasGit && !cfgExists && chain.valid && chain.gateReceiptsCount === 0 && keyStatusBefore.source === 'none'));
  const sshsigRes = trySsh ? scaffoldAllowedSigners(absTarget, { homeDir, sshKey, explicit: explicitSsh, warnings }) : { created: false, existed: false };
  const receiptKeyCreated = hasGit && !cfgExists && !sshsigRes.created && !sshsigRes.existed && chain.valid && chain.gateReceiptsCount === 0 && inspectReceiptKeyStatus(absTarget).source === 'none';
  if (receiptKeyCreated) {
    loadReceiptKey(absTarget, { create: true });
    warnings.push(
      'Using symmetric HMAC-SHA256 fallback (.agent/.receipt-key): an AI agent in the same shell can sign local approvals. Configure an SSH key (preferably a hardware sk-* key) for human-bound SSHSIG approvals.'
    );
  } else if (hmac && !sshsigRes.created && !sshsigRes.existed) {
    warnings.push(
      'HMAC-SHA256 mode selected (--hmac): an AI agent in the same shell can sign local approvals. Prefer OpenSSH SSHSIG (.agent/allowed_signers) with a hardware sk-* key.'
    );
  }
  assertNoSymlinkAncestors(absTarget, path.join(absTarget, '.github/workflows'));
  installCIWorkflow({ repoRoot: absTarget, force, upgradeLegacy: true });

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
      updateClaudeSettingsJson(path.join(absTarget, '.claude/settings.json'), warnings, absTarget, { force });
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
  if (hasGit && !cfgExists && errors.length === 0 && listADRs(absTarget).length === 0) {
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

  return { success: errors.length === 0, globalMode: false, targetDir: absTarget, agents: selectedAgents, receiptKeyCreated, allowedSignersCreated: sshsigRes.created, seededAdr, warnings, errors };
}
