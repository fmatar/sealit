import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { assertNoSymlinkAncestors, fileExists, gitOutput, hasBranch, resolveGitCommonRepoRoot, resolveGitHooksDir } from './git.mjs';
import { DEFAULT_QUALITY_GATE_CHECK, loadConfig } from './config.mjs';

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

export function installHooks({ repoRoot = '.', fsImpl = fs } = {}) {
  const absRoot = path.resolve(repoRoot);
  if (!fileExists(path.join(absRoot, '.git'))) {
    throw new Error('Not a git repository. Cannot install git hooks.');
  }
  const hooksDir = resolveInstallHooksDir(absRoot);
  assertSafeHooksDir(absRoot, hooksDir, fsImpl);
  fsImpl.mkdirSync(hooksDir, { recursive: true });
  const installed = [];
  const chained = [];
  const warnings = [];

  for (const [name, sub] of Object.entries(HOOK_SUBCOMMANDS)) {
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

export function inspectHooks(repoRoot = '.') {
  const absRoot = path.resolve(repoRoot);
  const hooksDir = resolveInstallHooksDir(absRoot);
  const missingHooks = [];
  const outdatedHooks = [];
  const chainedHooks = [];

  for (const [name, sub] of Object.entries(HOOK_SUBCOMMANDS)) {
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
  const resolvedBranches = Array.isArray(branches) && branches.length > 0
    ? branches
    : [
        hasBranch('main', repoRoot) ? 'main' : hasBranch('master', repoRoot) ? 'master' : 'main',
        ...(hasBranch('develop', repoRoot) ? ['develop'] : [])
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
