import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTempGitRepo, git } from '../helpers/test-harness.mjs';
import {
  buildManagedHookBlock,
  inspectHooks,
  installHooks,
  mergeHookContent
} from '../../.agent/scripts/lib/hooks.mjs';

const cleanups = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()();
});

describe('Ring 2: lib/hooks.mjs — Marker-Delimited Hook Chaining & Husky/Lefthook Coexistence', () => {
  it('chains pre-existing Husky/Lefthook/custom hooks without overwriting user commands or injecting global set -e', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    // Simulate Husky via core.hooksPath = .husky
    const huskyDir = path.join(dir, '.husky');
    fs.mkdirSync(huskyDir, { recursive: true });
    git(dir, 'config', 'core.hooksPath', '.husky');

    const huskyPreCommit = '#!/usr/bin/env sh\n. "$(dirname -- "$0")/_/husky.sh"\n\nnpx lint-staged\n';
    fs.writeFileSync(path.join(huskyDir, 'pre-commit'), huskyPreCommit, { encoding: 'utf8', mode: 0o755 });

    // Pre-existing hook without shebang using exec
    fs.writeFileSync(path.join(huskyDir, 'pre-push'), 'exec lefthook run pre-push "$@"\n', { encoding: 'utf8', mode: 0o755 });

    const res = installHooks({ repoRoot: dir });
    assert.equal(res.success, true);
    assert.equal(path.basename(res.hooksDir), '.husky');
    assert.deepEqual(res.chained.sort(), ['pre-commit', 'pre-push']);

    // Verify pre-commit preserves shebang, runs Sealit block first, keeps lint-staged intact, and omits global `set -e`
    const finalPreCommit = fs.readFileSync(path.join(huskyDir, 'pre-commit'), 'utf8');
    assert.ok(finalPreCommit.startsWith('#!/usr/bin/env sh\n# SEALIT-HOOK:START (pre-commit)\n'));
    assert.ok(finalPreCommit.includes('npx lint-staged'));
    assert.equal(/^set -e$/m.test(finalPreCommit), false);
    assert.ok(finalPreCommit.indexOf('# SEALIT-HOOK:END (pre-commit)') < finalPreCommit.indexOf('npx lint-staged'));

    // Verify pre-push runs Sealit block BEFORE `exec lefthook`
    const finalPrePush = fs.readFileSync(path.join(huskyDir, 'pre-push'), 'utf8');
    assert.ok(finalPrePush.startsWith('#!/usr/bin/env bash\n# SEALIT-HOOK:START (pre-push)\n'));
    assert.ok(finalPrePush.indexOf('# SEALIT-HOOK:END (pre-push)') < finalPrePush.indexOf('exec lefthook run pre-push'));

    // inspectHooks validates the managed block SHA-256 and reports chained hooks as up-to-date
    const inspected = inspectHooks(dir);
    assert.equal(inspected.upToDate, true);
    assert.deepEqual(inspected.missingHooks, []);
    assert.deepEqual(inspected.outdatedHooks, []);
    assert.deepEqual(inspected.chainedHooks.sort(), ['pre-commit', 'pre-push']);

    // Idempotent re-install keeps user commands once and does not duplicate marker blocks
    const res2 = installHooks({ repoRoot: dir });
    assert.deepEqual(res2.chained.sort(), ['pre-commit', 'pre-push']);
    const afterReinstall = fs.readFileSync(path.join(huskyDir, 'pre-commit'), 'utf8');
    assert.equal(afterReinstall.split('# SEALIT-HOOK:START (pre-commit)').length - 1, 1);
    assert.equal(afterReinstall.split('npx lint-staged').length - 1, 1);

    // Tampering inside the managed block is caught by inspectHooks
    fs.writeFileSync(path.join(huskyDir, 'pre-commit'), afterReinstall.replace('guard pre-commit', 'guard noop'), 'utf8');
    const tampered = inspectHooks(dir);
    assert.equal(tampered.upToDate, false);
    assert.deepEqual(tampered.outdatedHooks, ['pre-commit']);
  });

  it('upgrades legacy standalone Sealit v0.0.1 hooks cleanly and replaces external symlinks safely', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    const legacyV001 = [
      '#!/usr/bin/env bash',
      '# sealit v0.0.1 4-Layer Git Guard (pre-commit)',
      'set -e',
      'if [ -f ".agent/scripts/sealit-engine.mjs" ]; then',
      '  node .agent/scripts/sealit-engine.mjs guard pre-commit',
      'elif [ -f "$HOME/.sealit/scripts/sealit-engine.mjs" ]; then',
      '  node "$HOME/.sealit/scripts/sealit-engine.mjs" guard pre-commit',
      'elif command -v sealit >/dev/null 2>&1;',
      'then',
      '  sealit guard pre-commit',
      'else',
      '  echo "Sealit Git Guard (pre-commit): missing sealit-engine.mjs; failing closed." >&2',
      '  exit 1',
      'fi',
      ''
    ].join('\n');
    const mergedLegacy = mergeHookContent(legacyV001.replace(';\nthen', '; then'), 'pre-commit');
    assert.equal(mergedLegacy.chained, false);
    assert.ok(mergedLegacy.content.includes(buildManagedHookBlock('pre-commit')));
    assert.equal(mergedLegacy.content.includes('v0.0.1'), false);

    // Symlink target outside repo must never be overwritten
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-hook-ext-'));
    cleanups.push(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
    const victim = path.join(outsideDir, 'victim.sh');
    fs.writeFileSync(victim, 'DO_NOT_OVERWRITE\n', 'utf8');
    const hookPath = path.join(dir, '.git/hooks/pre-commit');
    fs.mkdirSync(path.dirname(hookPath), { recursive: true });
    fs.symlinkSync(victim, hookPath);

    const res = installHooks({ repoRoot: dir });
    assert.equal(res.success, true);
    assert.equal(fs.readFileSync(victim, 'utf8'), 'DO_NOT_OVERWRITE\n');
    assert.equal(fs.lstatSync(hookPath).isSymbolicLink(), false);
    assert.equal(inspectHooks(dir).upToDate, true);
  });

  it('preserves stdin for downstream chained pre-push hooks, hoists out-of-order blocks, and blocks symlinked hooksDir', async () => {
    const { spawnSync } = await import('node:child_process');
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    // Copy real engine into scratch repo so chained pre-push hook actually executes Sealit + downstream hook
    const srcEngineRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    fs.cpSync(path.join(srcEngineRoot, '.agent/scripts'), path.join(dir, '.agent/scripts'), { recursive: true });
    git(dir, 'checkout', '-q', '-b', 'feat/stdin-pass', 'develop');
    const headSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();

    const capturedFile = path.join(dir, 'captured-stdin.txt');
    const prePushPath = path.join(dir, '.git/hooks/pre-push');
    fs.writeFileSync(prePushPath, `#!/usr/bin/env sh\ncat > "${capturedFile.replace(/\\/g, '/')}"\n`, { encoding: 'utf8', mode: 0o755 });
    installHooks({ repoRoot: dir });

    const refLine = `refs/heads/feat/stdin-pass ${headSha} refs/heads/feat/stdin-pass ${'0'.repeat(40)}\n`;
    const run = process.platform === 'win32'
      ? spawnSync('bash', [prePushPath, 'origin', 'https://example.invalid/repo.git'], { cwd: dir, input: refLine, encoding: 'utf8' })
      : spawnSync(prePushPath, ['origin', 'https://example.invalid/repo.git'], { cwd: dir, input: refLine, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(fs.readFileSync(capturedFile, 'utf8'), refLine, 'downstream chained pre-push hook must receive full stdin');

    // Out-of-order block (user `exit 0` before Sealit block) fails inspectHooks and is hoisted to the top on re-install
    const outOfOrder = `#!/usr/bin/env sh\nexit 0\n${buildManagedHookBlock('pre-commit')}\n`;
    fs.writeFileSync(path.join(dir, '.git/hooks/pre-commit'), outOfOrder, { encoding: 'utf8', mode: 0o755 });
    assert.equal(inspectHooks(dir).outdatedHooks.includes('pre-commit'), true);
    installHooks({ repoRoot: dir });
    const hoisted = fs.readFileSync(path.join(dir, '.git/hooks/pre-commit'), 'utf8');
    assert.ok(hoisted.indexOf('# SEALIT-HOOK:END (pre-commit)') < hoisted.indexOf('exit 0'));
    assert.equal(inspectHooks(dir).upToDate, true);

    // Invalid subcommand throws
    assert.throws(() => buildManagedHookBlock('invalid-hook'), /Invalid Sealit hook subcommand/);

    // Symlinked core.hooksPath directory pointing outside repo is refused
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-husky-ext-'));
    cleanups.push(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
    fs.symlinkSync(outsideDir, path.join(dir, '.husky'));
    git(dir, 'config', 'core.hooksPath', '.husky');
    assert.throws(() => installHooks({ repoRoot: dir }), /Path traversal refused|symlink/i);
  });

  it('v0.0.5: refuses global hooksPath outside repo, non-shell shebang hooks, malformed orphan markers; chains Husky v9 (.husky/_) and warns on symlinked hooks', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    // Non-shell shebang hook is refused without corrupting user script
    const pyHook = path.join(dir, '.git/hooks/pre-commit');
    fs.writeFileSync(pyHook, '#!/usr/bin/env python3\nprint("user")\n', { mode: 0o755 });
    assert.throws(() => installHooks({ repoRoot: dir }), (e) => e.code === 'NON_SHELL_HOOK');
    assert.match(fs.readFileSync(pyHook, 'utf8'), /print\("user"\)/);

    // Malformed orphan start marker without end marker is refused
    fs.writeFileSync(pyHook, '#!/usr/bin/env sh\n# SEALIT-HOOK:START (pre-commit)\necho broken\n', { mode: 0o755 });
    assert.throws(() => installHooks({ repoRoot: dir }), (e) => e.code === 'MALFORMED_HOOK');
    fs.unlinkSync(pyHook);

    // Symlinked hook emits warning when replaced
    const targetScript = path.join(dir, 'custom-hook.sh');
    fs.writeFileSync(targetScript, '#!/usr/bin/env sh\necho custom\n', { mode: 0o755 });
    fs.symlinkSync(targetScript, pyHook);
    const symInstall = installHooks({ repoRoot: dir });
    assert.ok(symInstall.warnings.some((w) => /symlink/i.test(w)));

    // Husky v9 (.husky/_) writes into .husky/ instead of .husky/_/
    fs.mkdirSync(path.join(dir, '.husky/_'), { recursive: true });
    git(dir, 'config', 'core.hooksPath', '.husky/_');
    const huskyRes = installHooks({ repoRoot: dir });
    assert.equal(huskyRes.hooksDir, path.join(dir, '.husky'));
    assert.equal(fs.existsSync(path.join(dir, '.husky/pre-commit')), true);

    // Global core.hooksPath outside repo is refused
    const globalHooks = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-global-hooks-'));
    cleanups.push(() => fs.rmSync(globalHooks, { recursive: true, force: true }));
    git(dir, 'config', 'core.hooksPath', globalHooks);
    assert.throws(() => installHooks({ repoRoot: dir }), /outside repository root/i);

    // Bug 14: pre-push INT/TERM trap exits non-zero (does not swallow Ctrl+C) AND bare-repo worktrees allow git-common-dir/hooks
    const prePushBlock = buildManagedHookBlock('pre-push');
    assert.match(prePushBlock, /exit 130' INT/);
    assert.match(prePushBlock, /exit 143' TERM/);

    const bareDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-bare-'));
    const wtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-bare-wt-'));
    fs.rmSync(wtDir, { recursive: true, force: true });
    cleanups.push(() => fs.rmSync(bareDir, { recursive: true, force: true }));
    cleanups.push(() => fs.rmSync(wtDir, { recursive: true, force: true }));
    assert.equal(git(bareDir, 'clone', '--bare', '-q', dir, bareDir).status, 0);
    assert.equal(git(bareDir, 'worktree', 'add', '-q', wtDir, 'develop').status, 0);
    const bareRes = installHooks({ repoRoot: wtDir });
    assert.equal(bareRes.installed.length, 4);
    assert.equal(fs.existsSync(path.join(bareDir, 'hooks/pre-push')), true);
  });
});
