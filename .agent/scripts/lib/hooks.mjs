import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { assertNoSymlinkAncestors, fileExists, gitOutput, hasBranch, readFileSafe, resolveGitCommonRepoRoot, resolveGitHooksDir, writeFileAtomic } from './git.mjs';
import { DEFAULT_QUALITY_GATE_CHECK, loadConfig } from './config.mjs';

export const SEALIT_ENGINE_CMD = 'node .agent/scripts/sealit-engine.mjs';
export const LEGACY_CLAUDE_WILDCARDS = new Set([`Bash(${SEALIT_ENGINE_CMD} *)`, 'Bash(node .agent/scripts/sdlc-engine.mjs *)']);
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
  'Edit(.agent/.sealit-session.json)', 'Write(.agent/.sealit-session.json)',
  'Edit(.agent/allowed_signers)', 'Write(.agent/allowed_signers)'
]);

export const SEALIT_GITIGNORE_ENTRIES = Object.freeze([
  '.env', '.agent/.cache/', '.agent/.sealit-session.json', '.agent/.sealit-session.lock',
  '.agent/.sealit-config.lock', '.agent/.audit-chain.lock', '.agent/.receipt-key',
  '.agent/sealit-config.json.bak', '.stryker-tmp/', '.scratch/', '.worktrees/', 'coverage/', 'reports/'
]);

const STACK_GITIGNORE_RULES = [
  [['package.json'], ['node_modules/']],
  [['pyproject.toml', 'requirements.txt'], ['__pycache__/', '.pytest_cache/', '.coverage', '.coverage.*']],
  [['Cargo.toml', 'pom.xml'], ['target/']],
  [['build.gradle', 'build.gradle.kts'], ['.gradle/', 'build/']]
];

export function resolveUserFileTarget(filePath, allowedRoot = null, warnings = [], { onOutside = 'replace' } = {}) {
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

const PROTECTED_TOOL_REL_RE = /(?:^|\/)(?:\.env(?:\.(?!example$|sample$|template$).+)?|\.agent\/(?:\.receipt-key|allowed_signers|\.sealit-session\.json|\.sdlc-session\.json))$/i;

function resolveExistingRealTarget(absTarget) {
  let probe = absTarget;
  const rest = [];
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) return absTarget;
    rest.unshift(path.basename(probe));
    probe = parent;
  }
  const rp = fs.realpathSync.native || fs.realpathSync;
  return path.join(rp(probe), ...rest);
}

export function verifyPreToolGuard(stdinText = '', { stdinError = null, repoRoot = '.' } = {}) {
  if (stdinError) {
    return { allowed: false, exitCode: 2, message: 'Sealit agent guard blocked tool call: unreadable PreToolUse stdin.' };
  }
  const raw = String(stdinText || '').trim();
  if (!raw) return { allowed: true };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { allowed: false, exitCode: 2, message: 'Sealit agent guard blocked tool call: malformed PreToolUse JSON payload.' };
  }
  const toolInput = parsed?.tool_input || parsed?.input || {};
  const candidates = [toolInput.file_path, toolInput.path, toolInput.target_file, toolInput.notebook_path]
    .filter((v) => typeof v === 'string' && v.trim())
    .map((v) => v.trim());
  if (candidates.length === 0) return { allowed: true };
  const absRoot = path.resolve(repoRoot);
  const rp = fs.realpathSync.native || fs.realpathSync;
  const realRoot = fs.existsSync(absRoot) ? rp(absRoot) : absRoot;
  for (const rawPath of candidates) {
    const slashNorm = path.posix.normalize(rawPath.replace(/\\/g, '/')).replace(/^\/+|\/+$/g, '').replace(/^\.\//, '');
    const absTarget = path.resolve(absRoot, rawPath);
    const relToRepo = path.relative(absRoot, absTarget).replace(/\\/g, '/');
    let realRel = '';
    try { realRel = path.relative(realRoot, resolveExistingRealTarget(absTarget)).replace(/\\/g, '/'); } catch {}
    if ([slashNorm, relToRepo, realRel].some((p) => p && PROTECTED_TOOL_REL_RE.test(p))) {
      return {
        allowed: false,
        exitCode: 2,
        filePath: rawPath,
        message: `Sealit agent guard blocked tool access to protected secret/governance file '${rawPath}'.`
      };
    }
  }
  return { allowed: true };
}

export function buildRulesBlock(engineCmd = SEALIT_ENGINE_CMD, { level = 3 } = {}) {
  if (level === 1 || level === 2) {
    return [
      '<!-- SEALIT-RULES:START -->',
      `# Sealit Level ${level} (${level === 1 ? 'Agent Rules' : 'Drift Guard'})`,
      '_Generated by sealit (https://sealit.dev)_',
      '',
      '## 1. Verify Changed-Line Tests Before Finishing',
      `- Before claiming work is complete, run \`${engineCmd} check --fail-on survived --format text\` and fix any surviving mutants on changed lines.`,
      '- Local commits are never blocked at this level; never read or edit `.env`, `.agent/.receipt-key`, or `.agent/allowed_signers`.',
      ...(level === 2
        ? [
            '',
            '## 2. Spec & ADR Alignment (Level 2 Drift Guard)',
            `- Hard-to-undo changes to \`PRODUCT.md\`, \`docs/specs/*\`, dependencies, schemas, or API contracts require a signed ADR (\`${engineCmd} adr create\` -> \`adr decide --status approve\`).`
          ]
        : []),
      '',
      `## ${level === 2 ? '3' : '2'}. Canonical Skills`,
      '- `/sealit`, `/sealit-spec`, `/sealit-adr`, `/sealit-tdd`, `/sealit-gate`, `/sealit-flow`.',
      '<!-- SEALIT-RULES:END -->'
    ].join('\n');
  }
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

export function buildClaudeAgentHooks(engineCmd = SEALIT_ENGINE_CMD) {
  return {
    Stop: [{ hooks: [{ type: 'command', command: `${engineCmd} check --fail-on survived --format text` }] }],
    PreToolUse: [{ matcher: 'Edit|Write|MultiEdit|Read', hooks: [{ type: 'command', command: `${engineCmd} guard pre-tool` }] }]
  };
}

export function updateClaudeSettingsJson(settingsPath, warnings, baseRoot = null, { force = false, allowRules = CLAUDE_SEALIT_ALLOW_RULES, level = 3, engineCmd = SEALIT_ENGINE_CMD, resolveTargetFn = null } = {}) {
  if (baseRoot) assertNoSymlinkAncestors(baseRoot, path.dirname(settingsPath));
  const wantAgentHooks = level === 1 || level === 2;
  const agentHooks = wantAgentHooks ? buildClaudeAgentHooks(engineCmd) : null;
  if (!fs.lstatSync(settingsPath, { throwIfNoEntry: false })) {
    const initial = {
      permissions: { allow: [...allowRules], deny: [...CLAUDE_SEALIT_DENY_RULES] },
      ...(agentHooks ? { hooks: agentHooks } : {})
    };
    writeFileAtomic(settingsPath, JSON.stringify(initial, null, 2) + '\n');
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
  if (!matchedLegacy && !missingAllowArray && !force && !wantAgentHooks) {
    const curDeny = Array.isArray(parsed?.permissions?.deny) ? parsed.permissions.deny : [];
    const missingDeny = CLAUDE_SEALIT_DENY_RULES.filter((r) => !curDeny.includes(r));
    if (missingDeny.length > 0) {
      warnings.push(`Left existing '${settingsPath}' untouched; add these permissions.deny rules manually to protect receipt keys: ${missingDeny.join(', ')}.`);
    }
    return;
  }
  const target = resolveTargetFn ? resolveTargetFn(settingsPath) : settingsPath;
  if (!target) return;
  const kept = Array.isArray(allow) ? allow.filter((r) => !isLegacySdlcRule(r)) : [];
  const keptDeny = Array.isArray(parsed?.permissions?.deny) ? parsed.permissions.deny : [];
  parsed.permissions = {
    ...(parsed.permissions || {}),
    allow: [...kept, ...allowRules.filter((r) => !kept.includes(r))],
    deny: [...keptDeny, ...CLAUDE_SEALIT_DENY_RULES.filter((r) => !keptDeny.includes(r))]
  };
  if (agentHooks) {
    const prevHooks = parsed.hooks && typeof parsed.hooks === 'object' && !Array.isArray(parsed.hooks) ? { ...parsed.hooks } : {};
    for (const [ev, entries] of Object.entries(agentHooks)) {
      const curList = Array.isArray(prevHooks[ev]) ? prevHooks[ev].filter((e) => !JSON.stringify(e).includes('sealit-engine.mjs')) : [];
      prevHooks[ev] = [...curList, ...entries];
    }
    parsed.hooks = prevHooks;
  }
  writeFileAtomic(target, JSON.stringify(parsed, null, 2) + '\n');
  if (matchedLegacy && LEGACY_CLAUDE_WILDCARDS.has(matchedLegacy)) {
    warnings.push(`Replaced legacy '${matchedLegacy}' in '${settingsPath}' with read/measure-only rules; approvals now prompt.`);
  }
}

const HOOK_SUBCOMMANDS = Object.freeze({
  'pre-commit': 'pre-commit',
  'pre-merge-commit': 'pre-merge',
  'pre-push': 'pre-push',
  'post-merge': 'post-merge'
});
const VALID_SUBCOMMANDS = new Set(Object.values(HOOK_SUBCOMMANDS));

function markerTags(sub) {
  return {
    start: `# SEALIT-HOOK:START (${sub})`,
    end: `# SEALIT-HOOK:END (${sub})`
  };
}

export function buildManagedHookBlock(sub) {
  if (!VALID_SUBCOMMANDS.has(sub)) {
    throw new Error(`Invalid Sealit hook subcommand '${sub}'.`);
  }
  const { start, end } = markerTags(sub);
  if (sub === 'pre-push') {
    return [
      start,
      `# sealit 4-Layer Git Guard (${sub})`,
      '_SEALIT_STDIN_FILE="$(mktemp "${TMPDIR:-/tmp}/sealit-pre-push.XXXXXX" 2>/dev/null || printf "%s/sealit-pre-push.%s" "${TMPDIR:-/tmp}" "$$")"',
      'trap \'rm -f "$_SEALIT_STDIN_FILE"\' EXIT',
      'trap \'rm -f "$_SEALIT_STDIN_FILE"; exit 130\' INT',
      'trap \'rm -f "$_SEALIT_STDIN_FILE"; exit 143\' TERM',
      'cat > "$_SEALIT_STDIN_FILE" || { rm -f "$_SEALIT_STDIN_FILE"; exit 1; }',
      '_sealit_rc=0',
      'if [ -f ".agent/scripts/sealit-engine.mjs" ]; then',
      '  node .agent/scripts/sealit-engine.mjs guard pre-push < "$_SEALIT_STDIN_FILE" || _sealit_rc=$?',
      'elif [ -f "$HOME/.sealit/scripts/sealit-engine.mjs" ]; then',
      '  node "$HOME/.sealit/scripts/sealit-engine.mjs" guard pre-push < "$_SEALIT_STDIN_FILE" || _sealit_rc=$?',
      'elif command -v sealit >/dev/null 2>&1; then',
      '  sealit guard pre-push < "$_SEALIT_STDIN_FILE" || _sealit_rc=$?',
      'else',
      '  echo "Sealit Git Guard (pre-push): missing sealit-engine.mjs; failing closed." >&2',
      '  _sealit_rc=1',
      'fi',
      'exec < "$_SEALIT_STDIN_FILE"',
      'if [ "$_sealit_rc" -ne 0 ]; then rm -f "$_SEALIT_STDIN_FILE"; exit "$_sealit_rc"; fi',
      'if [ "${SEALIT_NOTES_SYNCING:-0}" != "1" ] && [ -n "${1:-}" ] && git show-ref --verify --quiet refs/notes/sealit; then',
      '  if ! SEALIT_NOTES_SYNCING=1 git push --no-verify "$1" refs/notes/sealit:refs/notes/sealit </dev/null >/dev/null 2>&1; then',
      '    if git fetch --no-tags "$1" +refs/notes/sealit:refs/notes/sealit-remote </dev/null >/dev/null 2>&1; then',
      '      git notes --ref=refs/notes/sealit merge -s cat_sort_uniq refs/notes/sealit-remote </dev/null >/dev/null 2>&1 || true',
      '      git update-ref -d refs/notes/sealit-remote </dev/null >/dev/null 2>&1 || true',
      '    fi',
      '    SEALIT_NOTES_SYNCING=1 git push --no-verify "$1" refs/notes/sealit:refs/notes/sealit </dev/null >/dev/null 2>&1 || echo "Warning: Sealit failed to sync refs/notes/sealit to $1." >&2',
      '  fi',
      'fi',
      end
    ].join('\n');
  }
  return [
    start,
    `# sealit 4-Layer Git Guard (${sub})`,
    'if [ -f ".agent/scripts/sealit-engine.mjs" ]; then',
    `  node .agent/scripts/sealit-engine.mjs guard ${sub} || exit $?`,
    'elif [ -f "$HOME/.sealit/scripts/sealit-engine.mjs" ]; then',
    `  node "$HOME/.sealit/scripts/sealit-engine.mjs" guard ${sub} || exit $?`,
    'elif command -v sealit >/dev/null 2>&1; then',
    `  sealit guard ${sub} || exit $?`,
    'else',
    `  echo "Sealit Git Guard (${sub}): missing sealit-engine.mjs; failing closed." >&2`,
    '  exit 1',
    'fi',
    end
  ].join('\n');
}

export function buildHookTemplates() {
  const out = {};
  for (const [name, sub] of Object.entries(HOOK_SUBCOMMANDS)) {
    out[name] = `#!/usr/bin/env bash\n${buildManagedHookBlock(sub)}\n`;
  }
  return out;
}

function findManagedBlockSpan(text, sub) {
  const { start, end } = markerTags(sub);
  const startIdx = text.indexOf(start);
  if (startIdx === -1) return null;
  const endIdx = text.indexOf(end, startIdx + start.length);
  if (endIdx === -1) return null;
  return { startIdx, endIdx: endIdx + end.length, block: text.slice(startIdx, endIdx + end.length) };
}

function hasExecutableUserLines(text) {
  return String(text || '')
    .split('\n')
    .map((l) => l.trim())
    .some((l) => l && !l.startsWith('#'));
}

function isLegacyStandaloneSealitHook(raw, sub) {
  const norm = String(raw || '').replace(/\r\n/g, '\n');
  const hasHeader = /^# (?:sealit|agentic-sdlc)(?: v\d+\.\d+\.\d+)? 4-Layer Git Guard /m.test(norm);
  const hasGuard = norm.includes(`sealit-engine.mjs guard ${sub}`) || norm.includes(`sdlc-engine.mjs guard ${sub}`);
  if (!hasHeader || !hasGuard) return false;
  const nonBoilerplate = norm
    .split('\n')
    .map((l) => l.trim())
    .filter(
      (l) =>
        l &&
        !l.startsWith('#') &&
        l !== 'set -e' &&
        l !== 'else' &&
        l !== 'fi' &&
        !l.startsWith('if [ -f ') &&
        !l.startsWith('elif ') &&
        !l.includes('sealit-engine.mjs') &&
        !l.includes('sdlc-engine.mjs') &&
        !l.startsWith('sealit guard ') &&
        !l.startsWith('echo "Sealit Git Guard ') &&
        !l.startsWith('echo "SDLC Git Guard ') &&
        l !== 'exit 1'
    );
  return nonBoilerplate.length === 0;
}

function isShellShebang(line = '') {
  const s = String(line || '').trim();
  if (!s.startsWith('#!')) return true;
  return /^#!\s*(?:\/\S*\/)?(?:env\s+(?:-\S+\s+)*)?(?:ba|da|z|k|a)?sh(?:\s|$)/i.test(s);
}

export function mergeHookContent(existingRaw, sub) {
  const managedBlock = buildManagedHookBlock(sub);
  const standalone = `#!/usr/bin/env bash\n${managedBlock}\n`;
  if (existingRaw === null || existingRaw === undefined || !String(existingRaw).trim()) {
    return { content: standalone, chained: false };
  }

  const normalized = String(existingRaw).replace(/\r\n/g, '\n');
  const firstLine = normalized.split('\n')[0] || '';
  if (firstLine.startsWith('#!') && !isShellShebang(firstLine)) {
    const err = new Error(`Cannot inline shell guard into non-shell hook '${sub}' (${firstLine}). Convert it to a shell wrapper calling your script or set a repo-local core.hooksPath.`);
    err.code = 'NON_SHELL_HOOK';
    throw err;
  }
  const span = findManagedBlockSpan(normalized, sub);
  if (span) {
    const before = normalized.slice(0, span.startIdx);
    const after = normalized.slice(span.endIdx);
    const remainder = `${before}\n${after}`.trim();
    if (!hasExecutableUserLines(remainder) || isLegacyStandaloneSealitHook(remainder, sub)) {
      return { content: standalone, chained: false };
    }
    if (!hasExecutableUserLines(before)) {
      const updated = `${before}${managedBlock}${after}`;
      const finalContent = updated.endsWith('\n') ? updated : `${updated}\n`;
      return { content: finalContent, chained: true };
    }
    // User commands preceded the managed block: hoist managed block immediately after shebang
    const stripped = `${before.trimEnd()}\n${after.replace(/^\n+/, '')}`.trim();
    return mergeHookContent(stripped, sub);
  }
  const { start } = markerTags(sub);
  if (normalized.includes(start)) {
    const err = new Error(`Malformed hook '${sub}': found '${start}' without matching end marker.`);
    err.code = 'MALFORMED_HOOK';
    throw err;
  }

  if (isLegacyStandaloneSealitHook(normalized, sub)) {
    return { content: standalone, chained: false };
  }

  const lines = normalized.split('\n');
  if (lines[0].startsWith('#!')) {
    const rest = lines.slice(1).join('\n').replace(/^\n+/, '');
    const merged = `${lines[0]}\n${managedBlock}\n\n${rest}`;
    return { content: merged.endsWith('\n') ? merged : `${merged}\n`, chained: true };
  }

  const merged = `#!/usr/bin/env bash\n${managedBlock}\n\n${normalized.replace(/^\n+/, '')}`;
  return { content: merged.endsWith('\n') ? merged : `${merged}\n`, chained: true };
}

function isUnderDir(candidate, base) {
  const c = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
  const b = process.platform === 'win32' ? base.toLowerCase() : base;
  return c === b || c.startsWith(b + path.sep);
}

function assertSafeHooksDir(absRoot, hooksDir, fsImpl = fs) {
  const absHooks = path.resolve(hooksDir);
  const commonRoot = resolveGitCommonRepoRoot(absRoot);
  const commonGitRaw = (gitOutput(['rev-parse', '--git-common-dir'], absRoot) || '').trim();
  const absCommonGit = commonGitRaw ? path.resolve(absRoot, commonGitRaw) : null;
  const safeBases = [...new Set([absRoot, commonRoot, ...(absCommonGit ? [absCommonGit] : [])])];
  const insideKnownRepo = safeBases.some((base) => isUnderDir(absHooks, base));
  if (!insideKnownRepo) {
    const err = new Error(
      `Refusing to modify hooks directory '${absHooks}' outside repository root (likely global core.hooksPath). Set a repo-local hooks dir first: git config --local core.hooksPath .git/hooks`
    );
    err.code = 'OUTSIDE_REPO_PATH';
    throw err;
  }
  for (const base of safeBases) {
    if (isUnderDir(absHooks, base)) assertNoSymlinkAncestors(base, absHooks);
  }
  try {
    if (fsImpl.lstatSync && fsImpl.lstatSync(absHooks).isSymbolicLink()) {
      const err = new Error(`Refusing to write hooks into symlinked directory '${absHooks}'.`);
      err.code = 'OUTSIDE_REPO_PATH';
      throw err;
    }
  } catch (err) {
    if (err && err.code === 'OUTSIDE_REPO_PATH') throw err;
  }
}

function resolveInstallHooksDir(absRoot) {
  const raw = resolveGitHooksDir(absRoot);
  // Husky v9 sets core.hooksPath=.husky/_ (regenerated on `npm install`); chain into tracked .husky/ instead.
  if (path.basename(raw) === '_' && path.basename(path.dirname(raw)) === '.husky') {
    return path.dirname(raw);
  }
  return raw;
}

export function stripManagedHookContent(existingRaw, sub) {
  if (!existingRaw) return null;
  const normalized = String(existingRaw).replace(/\r\n/g, '\n');
  const span = findManagedBlockSpan(normalized, sub);
  if (!span) return isLegacyStandaloneSealitHook(normalized, sub) ? null : normalized;
  const before = normalized.slice(0, span.startIdx);
  const after = normalized.slice(span.endIdx);
  const remainder = `${before.trimEnd()}\n${after.replace(/^\n+/, '')}`.trim();
  if (!hasExecutableUserLines(remainder) || isLegacyStandaloneSealitHook(remainder, sub)) return null;
  return `${remainder}\n`;
}

export function uninstallHooks({ repoRoot = '.', fsImpl = fs, onlyRemove = null } = {}) {
  const absRoot = path.resolve(repoRoot);
  if (!fileExists(path.join(absRoot, '.git'))) return { removed: [], preserved: [] };
  const hooksDir = resolveInstallHooksDir(absRoot);
  assertSafeHooksDir(absRoot, hooksDir, fsImpl);
  const targets = Array.isArray(onlyRemove) ? new Set(onlyRemove) : null;
  const removed = [];
  const preserved = [];
  for (const [name, sub] of Object.entries(HOOK_SUBCOMMANDS)) {
    if (targets && !targets.has(name)) continue;
    const hookPath = path.join(hooksDir, name);
    const st = fsImpl.lstatSync ? fsImpl.lstatSync(hookPath, { throwIfNoEntry: false }) : null;
    if (!st || !st.isFile()) continue;
    const raw = fsImpl.readFileSync(hookPath, 'utf8');
    const stripped = stripManagedHookContent(raw, sub);
    if (stripped === null) {
      fsImpl.unlinkSync(hookPath);
      removed.push(name);
    } else if (stripped !== raw) {
      fsImpl.writeFileSync(hookPath, stripped, 'utf8');
      preserved.push(name);
    }
  }
  return { removed, preserved, hooksDir };
}

export function installHooks({ repoRoot = '.', fsImpl = fs, onlyHooks = null } = {}) {
  const absRoot = path.resolve(repoRoot);
  if (!fileExists(path.join(absRoot, '.git'))) {
    throw new Error('Not a git repository. Cannot install git hooks.');
  }
  const hooksDir = resolveInstallHooksDir(absRoot);
  assertSafeHooksDir(absRoot, hooksDir, fsImpl);
  fsImpl.mkdirSync(hooksDir, { recursive: true });
  const allowSet = Array.isArray(onlyHooks) ? new Set(onlyHooks) : null;
  if (allowSet) {
    const removeOthers = Object.keys(HOOK_SUBCOMMANDS).filter((k) => !allowSet.has(k));
    if (removeOthers.length > 0) uninstallHooks({ repoRoot: absRoot, fsImpl, onlyRemove: removeOthers });
  }
  const installed = [];
  const chained = [];
  const warnings = [];

  for (const [name, sub] of Object.entries(HOOK_SUBCOMMANDS)) {
    if (allowSet && !allowSet.has(name)) continue;
    const hookPath = path.join(hooksDir, name);
    let wasSymlink = false;
    try {
      if (fsImpl.lstatSync && fsImpl.lstatSync(hookPath).isSymbolicLink()) {
        fsImpl.unlinkSync(hookPath);
        wasSymlink = true;
        warnings.push(`Replaced symlinked hook '${name}' with a regular file without modifying its target.`);
      }
    } catch {}

    let existingRaw = null;
    if (!wasSymlink) {
      try {
        existingRaw = fsImpl.readFileSync(hookPath, 'utf8');
      } catch {
        existingRaw = null;
      }
    }

    const merged = mergeHookContent(existingRaw, sub);
    fsImpl.writeFileSync(hookPath, merged.content, 'utf8');
    if (process.platform !== 'win32') {
      fsImpl.chmodSync(hookPath, 0o755);
    }
    installed.push(name);
    if (merged.chained) chained.push(name);
  }
  return { success: true, installed, chained, warnings, hooksDir };
}

export function inspectHooks(repoRoot = '.', { requiredHooks = null } = {}) {
  const absRoot = path.resolve(repoRoot);
  const hooksDir = resolveInstallHooksDir(absRoot);
  const missingHooks = [];
  const outdatedHooks = [];
  const chainedHooks = [];
  const reqSet = Array.isArray(requiredHooks) ? new Set(requiredHooks) : null;

  for (const [name, sub] of Object.entries(HOOK_SUBCOMMANDS)) {
    if (reqSet && !reqSet.has(name)) continue;
    const hookPath = path.join(hooksDir, name);
    const st = fs.lstatSync(hookPath, { throwIfNoEntry: false });
    if (!st) {
      missingHooks.push(name);
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      outdatedHooks.push(name);
      continue;
    }
    const actual = fs.readFileSync(hookPath, 'utf8').replace(/\r\n/g, '\n');
    const span = findManagedBlockSpan(actual, sub);
    const expectedBlock = buildManagedHookBlock(sub);
    const expSha = crypto.createHash('sha256').update(expectedBlock).digest('hex');
    const actSha = span ? crypto.createHash('sha256').update(span.block).digest('hex') : null;
    const execOk = process.platform === 'win32' || (st.mode & 0o111) !== 0;
    const runsFirst = Boolean(span && !hasExecutableUserLines(actual.slice(0, span.startIdx)));

    if (!span || expSha !== actSha || !execOk || !runsFirst) {
      outdatedHooks.push(name);
    } else if (hasExecutableUserLines(actual.slice(span.endIdx))) {
      chainedHooks.push(name);
    }
  }

  return {
    upToDate: missingHooks.length === 0 && outdatedHooks.length === 0,
    missingHooks,
    outdatedHooks,
    chainedHooks,
    hooksDir
  };
}

export function resolveSafeWorktreePath(absRoot, worktree) {
  try {
    const target = path.resolve(absRoot, worktree);
    if (fs.existsSync(target) || path.basename(target).startsWith('.')) return null;
    let probe = path.dirname(target);
    const rest = [];
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) return null;
      rest.unshift(path.basename(probe));
      probe = parent;
    }
    const realpath = fs.realpathSync.native || fs.realpathSync;
    const realParent = path.join(realpath(probe), ...rest);
    const realRepo = realpath(absRoot);
    return realParent === path.dirname(realRepo) || realParent === path.join(realRepo, '.worktrees') ? target : null;
  } catch {
    return null;
  }
}

export function collectContextPointers(repoRoot, modifiedFiles = []) {
  const absRoot = path.resolve(repoRoot);
  const out = [];
  for (const cand of ['PRODUCT.md', 'GLOSSARY.md', 'CONTRIBUTING.md', '.archlens/policy.json']) {
    if (fileExists(path.join(absRoot, cand))) out.push(cand);
  }
  const specsDir = path.join(absRoot, 'docs/specs');
  const walkSpecs = (dir, relBase) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = `${relBase}/${entry.name}`;
      if (entry.isDirectory()) walkSpecs(path.join(dir, entry.name), rel);
      else if (entry.isFile() && entry.name.endsWith('.md')) out.push(rel);
    }
  };
  if (fileExists(specsDir)) walkSpecs(specsDir, 'docs/specs');
  for (const f of modifiedFiles) {
    if (/^docs\/adr\/.+\.md$/i.test(f) && !out.includes(f) && fileExists(path.join(absRoot, f))) out.push(f);
  }
  return out;
}

export function resolveMergeSourceState(repoRoot = '.', explicitSha = null, explicitBranch = null) {
  let sha = explicitSha ? String(explicitSha).trim() : null;
  let branch = explicitBranch ? String(explicitBranch).trim() : null;
  if (!sha) sha = (gitOutput(['rev-parse', '--verify', '-q', 'MERGE_HEAD'], repoRoot) || '').trim() || null;
  const gitHeadEntry = Object.entries(process.env).find(([k]) => /^GITHEAD_[0-9a-f]{40,64}$/i.test(k));
  if (gitHeadEntry) {
    if (!sha) sha = gitHeadEntry[0].slice('GITHEAD_'.length).toLowerCase();
    if (!branch && gitHeadEntry[1]) branch = String(gitHeadEntry[1]).trim();
  }
  if ((!sha || !branch) && process.env.GIT_REFLOG_ACTION) {
    const m = /^merge\s+(.+)$/i.exec(String(process.env.GIT_REFLOG_ACTION).trim());
    if (m && m[1]) {
      const refName = m[1].trim();
      if (!branch) branch = refName;
      if (!sha) sha = (gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `${refName}^{commit}`], repoRoot) || '').trim() || null;
    }
  }
  if (!sha && !branch) {
    sha =
      (gitOutput(['rev-parse', '--verify', '-q', 'HEAD^2'], repoRoot) || '').trim() ||
      (gitOutput(['rev-parse', '--verify', '-q', 'HEAD'], repoRoot) || '').trim() ||
      null;
  }
  return { sourceSha: sha, sourceBranch: branch };
}

export function applyBranchProtection({
  branches = null,
  requiredChecks = undefined,
  enforceAdmins = true,
  requiredApprovals = 0,
  strict = false,
  repoRoot = '.',
  execFn = execFileSync
} = {}) {
  const hookRes = installHooks({ repoRoot });
  const { config } = loadConfig(repoRoot);
  const checkName = config?.ci?.checkName || DEFAULT_QUALITY_GATE_CHECK;
  const hasWorkflow =
    fileExists(path.resolve(repoRoot, '.github/workflows/sealit-quality-gate.yml')) ||
    fileExists(path.resolve(repoRoot, '.github/workflows/sdlc-quality-gate.yml'));
  const checks = Array.isArray(requiredChecks) ? requiredChecks.filter(Boolean) : hasWorkflow ? [checkName] : [DEFAULT_QUALITY_GATE_CHECK];
  const isTrunk = config?.branching === 'trunk' || !hasBranch('develop', repoRoot);
  const resolvedBranches = Array.isArray(branches) && branches.length > 0
    ? branches
    : [
        hasBranch('main', repoRoot) ? 'main' : hasBranch('master', repoRoot) ? 'master' : 'main',
        ...(!isTrunk ? ['develop'] : [])
      ];

  const protectedBranches = [];
  const errors = [];
  for (const b of resolvedBranches) {
    let existing = null;
    try {
      const raw = execFn(
        'gh',
        ['api', `repos/:owner/:repo/branches/${encodeURIComponent(b)}/protection`, '-H', 'Accept: application/vnd.github+json'],
        { cwd: path.resolve(repoRoot), stdio: 'pipe', encoding: 'utf8' }
      );
      if (raw && typeof raw === 'string') existing = JSON.parse(raw);
    } catch {}
    const exRev = existing?.required_pull_request_reviews || {};
    const exRestr = existing?.restrictions
      ? {
          users: (existing.restrictions.users || []).map((u) => u?.login || u).filter(Boolean),
          teams: (existing.restrictions.teams || []).map((t) => t?.slug || t).filter(Boolean),
          ...(Array.isArray(existing.restrictions.apps) ? { apps: existing.restrictions.apps.map((a) => a?.slug || a).filter(Boolean) } : {})
        }
      : null;
    const payload = {
      required_status_checks: checks.length > 0 ? { strict: Boolean(strict), contexts: checks } : null,
      enforce_admins: Boolean(enforceAdmins),
      required_pull_request_reviews: {
        dismiss_stale_reviews: exRev.dismiss_stale_reviews ?? true,
        require_code_owner_reviews: Boolean(exRev.require_code_owner_reviews),
        required_approving_review_count: Math.max(Number(exRev.required_approving_review_count) || 0, Math.max(0, Number(requiredApprovals) || 0))
      },
      restrictions: exRestr
    };
    try {
      execFn(
        'gh',
        ['api', '--method', 'PUT', `repos/:owner/:repo/branches/${encodeURIComponent(b)}/protection`, '-H', 'Accept: application/vnd.github+json', '--input', '-'],
        { cwd: path.resolve(repoRoot), stdio: 'pipe', input: JSON.stringify(payload) }
      );
      protectedBranches.push({ branch: b, remoteProtected: true, requiredChecks: checks });
    } catch (err) {
      errors.push(`Remote branch protection failed for '${b}': ${err.message}`);
      protectedBranches.push({ branch: b, remoteProtected: false, localProtected: true });
    }
  }

  return {
    success: hookRes.success && errors.length === 0,
    localHookInstalled: hookRes.success,
    protectedBranches,
    errors
  };
}
