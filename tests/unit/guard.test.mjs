import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createTempGitRepo, git, withoutReceiptEnv, cleanTestGitEnv } from '../helpers/test-harness.mjs';
import { readSessionStore, verifyAuditChain } from '../../.agent/scripts/lib/receipt.mjs';
import { runGate } from '../../.agent/scripts/lib/measure.mjs';
import {
  beginSession,
  buildReviewPlan,
  getSessionStatus,
  recordReviewVerdict,
  endSession,
  verifyCommitGuard,
  verifyMergeGuard,
  verifyPushGuard,
  postMergeCleanup,
  installHooks,
  inspectHooks,
  applyBranchProtection
} from '../../.agent/scripts/lib/guard.mjs';

const cleanups = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()();
});

describe('Ring 2: lib/guard.mjs', () => {
  it('enforces commit guard on protected branches and manages multi-session release without hijacking activeSessionId or wiping dirty worktrees', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    // Commit on develop blocked
    assert.equal(verifyCommitGuard({ repoRoot: dir }).allowed, false);

    // Start session 1 with checkout
    const s1 = beginSession({ issueId: '10', title: 'First Feature', checkout: true, repoRoot: dir });
    assert.equal(s1.success, true);
    assert.equal(verifyCommitGuard({ repoRoot: dir }).allowed, true);

    // Start session 2 in a linked worktree with uncommitted file
    const wtPath = path.join(path.dirname(dir), `${path.basename(dir)}-wt-20`);
    cleanups.push(() => {
      git(dir, 'worktree', 'remove', '--force', wtPath);
      fs.rmSync(wtPath, { recursive: true, force: true });
    });
    const s2 = beginSession({ issueId: '20', title: 'Worktree Feature', worktree: wtPath, repoRoot: dir });
    assert.equal(s2.success, true);
    fs.writeFileSync(path.join(wtPath, 'unsaved.txt'), 'important user work\n', 'utf8');

    // Switch activeSessionId back to 10 by starting/resuming on main checkout
    beginSession({ issueId: '10', branch: s1.session.branch, repoRoot: dir });
    assert.equal(readSessionStore(dir).activeSessionId, '10');

    // Releasing background session 20 preserves activeSessionId === '10' AND refuses to --force delete unsaved.txt!
    const ended20 = endSession({ issueId: '20', repoRoot: dir });
    assert.equal(ended20.success, true);
    assert.equal(readSessionStore(dir).activeSessionId, '10');
    assert.equal(fs.existsSync(path.join(wtPath, 'unsaved.txt')), true);
  });

  it('verifyPushGuard evaluates each pushed ref commit range, ignores working-tree masking, allows tags, and fails closed on unreadable stdin', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    assert.equal(verifyPushGuard({ repoRoot: dir }).allowed, false);
    assert.equal(verifyPushGuard({ stdinError: new Error('EIO'), repoRoot: dir }).layer, 'LAYER_4_STDIN_UNREADABLE');

    // Pushing a tag while HEAD is on main is allowed
    git(dir, 'checkout', '-q', 'main');
    const mainSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
    const tagPush = verifyPushGuard({
      stdinText: `refs/tags/v0.1.1 ${mainSha} refs/tags/v0.1.1 ${'0'.repeat(40)}\n`,
      repoRoot: dir
    });
    assert.equal(tagPush.allowed, true);
    git(dir, 'checkout', '-q', 'develop');

    beginSession({ issueId: '31', title: 'Push Check', checkout: true, repoRoot: dir });
    assert.equal(verifyPushGuard({ repoRoot: dir }).allowed, true);

    // 1 & 2. Secret committed then edited OR deleted only in working tree is STILL blocked!
    const fakeSecret = ['AKIA', '1234567890ABCDEF'].join('');
    fs.writeFileSync(path.join(dir, 'leak.mjs'), `export const k = "${fakeSecret}";\n`, 'utf8');
    git(dir, 'add', 'leak.mjs');
    git(dir, 'commit', '-q', '-m', 'bad: commit secret');
    fs.writeFileSync(path.join(dir, 'leak.mjs'), 'export const k = "redacted-in-worktree-only";\n', 'utf8');
    assert.equal(verifyPushGuard({ repoRoot: dir }).allowed, false, 'worktree edit must not mask committed secret');
    fs.unlinkSync(path.join(dir, 'leak.mjs'));
    assert.equal(verifyPushGuard({ repoRoot: dir }).allowed, false, 'uncommitted deletion must not mask committed secret');

    git(dir, 'reset', '--hard', 'HEAD~1');
    assert.equal(verifyPushGuard({ repoRoot: dir }).allowed, true);

    // 4 & 5. While HEAD is on develop, pushing feat/x with remoteSha 000... judges feat/x against its session baseBranch (including drift)
    git(dir, 'checkout', '-q', 'develop');
    git(dir, 'branch', 'custom-base', 'HEAD');
    git(dir, 'checkout', '-q', '-b', 'feat/custom-push', 'custom-base');
    beginSession({ issueId: '32', title: 'Custom Push', branch: 'feat/custom-push', repoRoot: dir });
    const store = readSessionStore(dir);
    store.sessions['32'].baseBranch = 'custom-base';
    fs.writeFileSync(path.join(dir, '.agent/.sealit-session.json'), JSON.stringify(store, null, 2), 'utf8');
    fs.writeFileSync(path.join(dir, 'PRODUCT.md'), '# Undeclared drift on feat/custom-push\n', 'utf8');
    git(dir, 'add', 'PRODUCT.md');
    git(dir, 'commit', '-q', '-m', 'docs: drift on feat/custom-push');
    const featSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
    git(dir, 'checkout', '-q', 'develop');

    const refBlocked = verifyPushGuard({
      stdinText: `refs/heads/feat/custom-push ${featSha} refs/heads/feat/custom-push ${'0'.repeat(40)}\n`,
      repoRoot: dir
    });
    assert.equal(refBlocked.allowed, false);
    assert.equal(refBlocked.layer, 'LAYER_4_UNDECLARED_SPEC_DRIFT');
    assert.equal(refBlocked.branch, 'feat/custom-push');

    // Pushing a sessionless feature branch while HEAD is on develop (when develop has an accepted ADR ahead of main)
    // MUST diff against develop (NOT main) and block undeclared drift!
    git(dir, 'checkout', '-q', 'develop');
    fs.mkdirSync(path.join(dir, 'docs/adr'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'docs/adr/ADR-001-dev.md'),
      '---\nid: ADR-001\ntitle: Dev ADR\nstatus: accepted\nscope: product\nticket: "1"\n---\n',
      'utf8'
    );
    git(dir, 'add', 'docs/adr/ADR-001-dev.md');
    git(dir, 'commit', '--no-verify', '-q', '-m', 'chore: accepted ADR on develop ahead of main');
    git(dir, 'checkout', '-q', '-b', 'feat/rogue-no-session', 'develop');
    fs.writeFileSync(path.join(dir, 'PRODUCT.md'), '# Rogue unapproved drift\n', 'utf8');
    git(dir, 'add', 'PRODUCT.md');
    git(dir, 'commit', '--no-verify', '-q', '-m', 'evil: unapproved drift');
    const rogueSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
    git(dir, 'checkout', '-q', 'develop');
    const roguePush = verifyPushGuard({
      stdinText: `refs/heads/feat/rogue-no-session ${rogueSha} refs/heads/feat/rogue-no-session ${'0'.repeat(40)}\n`,
      repoRoot: dir
    });
    assert.equal(roguePush.allowed, false, 'sessionless feature push while HEAD is on develop must not piggyback on develop ADRs');
    assert.equal(roguePush.layer, 'LAYER_4_UNDECLARED_SPEC_DRIFT');

    // Edge cases: malformed stdin, unresolved SHA, protected delete blocked, non-protected delete allowed, custom ref scanned
    assert.equal(verifyPushGuard({ stdinText: 'malformed-two-cols only\n', repoRoot: dir }).layer, 'LAYER_4_STDIN_UNREADABLE');
    assert.equal(
      verifyPushGuard({ stdinText: `refs/heads/feat/x ${'deadbeef'.repeat(5)} refs/heads/feat/x ${'0'.repeat(40)}\n`, repoRoot: dir }).layer,
      'LAYER_4_UNRESOLVED_SHA'
    );
    assert.equal(
      verifyPushGuard({ stdinText: `(delete) ${'0'.repeat(40)} refs/heads/develop ${rogueSha}\n`, repoRoot: dir }).layer,
      'LAYER_4_PROTECTED_PUSH'
    );
    assert.equal(
      verifyPushGuard({ stdinText: `(delete) ${'0'.repeat(40)} refs/heads/feat/old ${rogueSha}\n`, repoRoot: dir }).allowed,
      true
    );
    assert.equal(
      verifyPushGuard({ stdinText: `refs/heads/feat/rogue-no-session ${rogueSha} refs/for/review ${'0'.repeat(40)}\n`, repoRoot: dir }).allowed,
      false
    );
  });

  it('verifyMergeGuard extracts branch from GITHEAD_<sha> even when MERGE_HEAD exists, and recordReviewVerdict signs receipt', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    withoutReceiptEnv(() => {
      fs.mkdirSync(path.join(dir, '.agent'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'tests/basic.test.mjs'),
        "import fs from 'node:fs';\nfs.mkdirSync('coverage', { recursive: true });\nfs.writeFileSync('coverage/lcov.info', 'SF:tests/basic.test.mjs\\nDA:1,1\\nLF:1\\nLH:1\\nend_of_record\\n', 'utf8');\n",
        'utf8'
      );
      fs.writeFileSync(
        path.join(dir, '.agent/sealit-config.json'),
        JSON.stringify({
          version: '0.1.0',
          archlens: { enabled: false },
          modules: [
            {
              name: 'root',
              path: '.',
              commands: {
                coverage: `${process.execPath} tests/basic.test.mjs`,
                coverageFile: 'coverage/lcov.info'
              },
              thresholds: { diffCoverage: 80, mutationScore: null }
            }
          ]
        }),
        'utf8'
      );
      git(dir, 'add', '.agent/sealit-config.json', 'tests/basic.test.mjs');
      git(dir, 'commit', '-q', '-m', 'chore: setup config');
      git(dir, 'branch', '-f', 'main', 'HEAD');

      const begun = beginSession({ issueId: '44', title: 'Merge Flow', checkout: true, repoRoot: dir });
      fs.writeFileSync(path.join(dir, 'feature.mjs'), 'export const x = 44;\n', 'utf8');
      fs.writeFileSync(
        path.join(dir, 'tests/basic.test.mjs'),
        "import assert from 'node:assert/strict';\nimport fs from 'node:fs';\nimport { x } from '../feature.mjs';\nassert.equal(x, 44);\nfs.mkdirSync('coverage', { recursive: true });\nfs.writeFileSync('coverage/lcov.info', 'SF:feature.mjs\\nDA:1,1\\nLF:1\\nLH:1\\nend_of_record\\n', 'utf8');\n",
        'utf8'
      );
      git(dir, 'add', 'feature.mjs', 'tests/basic.test.mjs');
      git(dir, 'commit', '-q', '-m', 'feat: add x with covering test');

      // Run gate and record review -> issues signed receipt
      const gateRes = runGate(dir, { noCache: true });
      assert.equal(gateRes.passed, true);
      // Invalid --pr is rejected BEFORE appending a Stage 7 receipt to docs/AUDIT_CHAIN.jsonl
      const countBeforeBadPr = verifyAuditChain(dir).recordsCount;
      assert.equal(recordReviewVerdict({ verdict: 'approve', prNumber: '--repo=evil/repo', repoRoot: dir }).success, false);
      assert.equal(verifyAuditChain(dir).recordsCount, countBeforeBadPr);

      let ghArgs = null;
      const okPrRev = recordReviewVerdict({
        verdict: 'request-changes',
        prNumber: '145',
        notes: 'Needs fix',
        repoRoot: dir,
        execFn: (_cmd, args) => { ghArgs = args; return ''; }
      });
      assert.equal(okPrRev.success, true);
      assert.equal(okPrRev.prCommented, true);
      assert.equal(ghArgs[0], 'pr');
      const errPrRev = recordReviewVerdict({
        verdict: 'request-changes',
        prNumber: '145',
        repoRoot: dir,
        execFn: () => { throw new Error('gh offline'); }
      });
      assert.equal(errPrRev.success, false);
      assert.match(errPrRev.reason, /gh offline/);

      const revRes = recordReviewVerdict({
        verdict: 'approve',
        reviewer: '@gate-reviewer',
        notes: 'Clean and tested',
        repoRoot: dir
      });
      assert.equal(revRes.success, true);
      assert.ok(revRes.receipt?.receiptId);
      assert.equal(getSessionStatus(dir).readyForReceipt, true);

      git(dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
      git(dir, 'commit', '-q', '-m', 'chore: commit receipt');
      const receiptHead = git(dir, 'rev-parse', 'HEAD').stdout.trim();

      // Simulate git merge into main with spoofed GIT_REFLOG_ACTION='merge develop' while MERGE_HEAD points to featSha -> MUST block!
      git(dir, 'checkout', '-q', 'main');
      fs.writeFileSync(path.join(dir, '.git/MERGE_HEAD'), `${receiptHead}\n`, 'utf8');
      process.env.GIT_REFLOG_ACTION = 'merge develop';
      try {
        const spoofedMainMerge = verifyMergeGuard({ repoRoot: dir });
        assert.equal(spoofedMainMerge.allowed, false);
        assert.equal(spoofedMainMerge.reasonCode, 'DIRECT_MERGE_TO_MAIN_FORBIDDEN');
      } finally {
        delete process.env.GIT_REFLOG_ACTION;
        fs.unlinkSync(path.join(dir, '.git/MERGE_HEAD'));
      }

      // Simulate git merge into main with BOTH MERGE_HEAD and GITHEAD_<sha>='feat/...' -> MUST block non-develop merge to main!
      git(dir, 'checkout', '-q', 'main');
      fs.writeFileSync(path.join(dir, '.git/MERGE_HEAD'), `${receiptHead}\n`, 'utf8');
      const envKey = `GITHEAD_${receiptHead}`;
      process.env[envKey] = begun.session.branch;
      try {
        const blockedMainMerge = verifyMergeGuard({ repoRoot: dir });
        assert.equal(blockedMainMerge.allowed, false);
        assert.equal(blockedMainMerge.reasonCode, 'DIRECT_MERGE_TO_MAIN_FORBIDDEN');
      } finally {
        delete process.env[envKey];
        fs.unlinkSync(path.join(dir, '.git/MERGE_HEAD'));
      }

      // Merge into develop with receipt succeeds!
      git(dir, 'checkout', '-q', 'develop');
      const allowedDevMerge = verifyMergeGuard({ sourceSha: receiptHead, sourceBranch: begun.session.branch, repoRoot: dir });
      assert.equal(allowedDevMerge.allowed, true);

      // Fast-forward/merge onto develop and verify postMergeCleanup marks merged session inactive
      git(dir, 'merge', '--ff-only', begun.session.branch);
      const cleaned = postMergeCleanup({ repoRoot: dir });
      assert.equal(cleaned.cleaned, 1);
      assert.equal(readSessionStore(dir).sessions['44'].active, false);

      // Allocating local L-N session without issueId and blocking protected/flag/HEAD branch session start
      const blockedProtected = beginSession({ branch: 'develop', repoRoot: dir });
      assert.equal(blockedProtected.success, false);
      assert.equal(beginSession({ branch: 'HEAD', repoRoot: dir }).success, false);
      assert.equal(beginSession({ branch: '--evil-flag', repoRoot: dir }).success, false);
      assert.equal(beginSession({ branch: 'feat/bad..ref', repoRoot: dir }).success, false);

      // Refspec push smuggling (git push origin HEAD:main) blocked via stdinText
      const smuggledPush = verifyPushGuard({
        stdinText: 'refs/heads/feat/x 1111111111111111111111111111111111111111 refs/heads/main 0000000000000000000000000000000000000000\n',
        repoRoot: dir
      });
      assert.equal(smuggledPush.allowed, false);

      // verifyPushGuard honors session.baseBranch instead of always comparing against develop
      const customBaseRepo = createTempGitRepo();
      cleanups.push(customBaseRepo.cleanup);
      git(customBaseRepo.dir, 'checkout', '-q', '-b', 'release/v1', 'develop');
      fs.writeFileSync(path.join(customBaseRepo.dir, 'PRODUCT.md'), '# Release Spec\n', 'utf8');
      git(customBaseRepo.dir, 'add', 'PRODUCT.md');
      git(customBaseRepo.dir, 'commit', '-q', '-m', 'docs: release spec');
      git(customBaseRepo.dir, 'checkout', '-q', '-b', 'fix/on-release', 'release/v1');
      beginSession({ issueId: '77', title: 'Release Fix', branch: 'fix/on-release', repoRoot: customBaseRepo.dir });
      const storeCustom = readSessionStore(customBaseRepo.dir);
      storeCustom.sessions['77'].baseBranch = 'release/v1';
      fs.writeFileSync(path.join(customBaseRepo.dir, '.agent/.sealit-session.json'), JSON.stringify(storeCustom, null, 2), 'utf8');
      assert.equal(verifyPushGuard({ repoRoot: customBaseRepo.dir }).allowed, true);

      const localSess = beginSession({ title: 'Auto Local ID', checkout: true, repoRoot: dir });
      assert.equal(localSess.success, true);
      assert.match(localSess.session.issueId, /^L-\d+$/);
    });
  });

  it('installHooks installs all 4 hooks, fails loud when chmodSync throws, and inspectHooks validates SHA-256', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    const installed = installHooks({ repoRoot: dir });
    assert.equal(installed.success, true);
    assert.deepEqual(installed.installed.sort(), ['post-merge', 'pre-commit', 'pre-merge-commit', 'pre-push']);

    const health = inspectHooks(dir);
    assert.equal(health.upToDate, true);
    assert.deepEqual(health.missingHooks, []);

    // chmodSync failure throws instead of silently leaving non-executable hook (POSIX only)
    if (process.platform !== 'win32') {
      assert.throws(() =>
        installHooks({
          repoRoot: dir,
          fsImpl: {
            ...fs,
            chmodSync: () => {
              throw new Error('EPERM chmod denied');
            }
          }
        })
      );
    }

    // applyBranchProtection invokes gh api with DEFAULT_QUALITY_GATE_CHECK and preserves existing CODEOWNERS/restrictions (Bug 18)
    const calls = [];
    const prot = applyBranchProtection({
      branches: ['main'],
      repoRoot: dir,
      execFn: (cmd, args, opts) => {
        calls.push({ cmd, args, input: opts?.input });
        if (!args.includes('--method')) {
          return JSON.stringify({
            required_pull_request_reviews: { require_code_owner_reviews: true, required_approving_review_count: 2 },
            restrictions: { users: [{ login: 'octocat' }], teams: [{ slug: 'core' }] }
          });
        }
        return '';
      }
    });
    assert.equal(prot.localHookInstalled, true);
    const putCall = calls.find((c) => c.args.includes('PUT'));
    assert.ok(putCall);
    const putBody = JSON.parse(putCall.input);
    assert.equal(putBody.required_pull_request_reviews.require_code_owner_reviews, true);
    assert.equal(putBody.required_pull_request_reviews.required_approving_review_count, 2);
    assert.deepEqual(putBody.restrictions, { users: ['octocat'], teams: ['core'] });

    // Bug 18: trunk-only master repo defaults to ['master'] without 404ing on missing main/develop
    const masterOnly = createTempGitRepo({ withDevelop: false, initialBranch: 'master' });
    cleanups.push(masterOnly.cleanup);
    const masterPuts = [];
    const masterProt = applyBranchProtection({
      repoRoot: masterOnly.dir,
      execFn: (_cmd, args) => {
        if (args.includes('PUT')) masterPuts.push(args[3]);
        return '';
      }
    });
    assert.equal(masterProt.success, true);
    assert.deepEqual(masterPuts, ['repos/:owner/:repo/branches/master/protection']);

    // Installed hook fails closed (exit non-zero) when no engine exists in repo, HOME, or PATH
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-empty-home-'));
    cleanups.push(() => fs.rmSync(emptyHome, { recursive: true, force: true }));
    const hookPath = path.join(dir, '.git/hooks/pre-push');
    let hookCmd = hookPath;
    let hookArgs = [];
    let hookEnv = { HOME: emptyHome, PATH: '/usr/bin:/bin' };
    if (process.platform === 'win32') {
      const execPath = git(dir, '--exec-path').stdout.trim();
      const candidates = [
        execPath && path.resolve(execPath, '../../../bin/bash.exe'),
        execPath && path.resolve(execPath, '../../../usr/bin/bash.exe'),
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe')
      ].filter(Boolean);
      hookCmd = candidates.find((p) => fs.existsSync(p)) || 'bash';
      hookArgs = [hookPath.replace(/\\/g, '/')];
      hookEnv = {
        HOME: emptyHome,
        PATH: '/usr/bin:/bin',
        TMPDIR: emptyHome,
        ...(process.env.SYSTEMROOT ? { SYSTEMROOT: process.env.SYSTEMROOT } : {})
      };
    }
    const hookRun = spawnSync(hookCmd, hookArgs, {
      cwd: dir,
      env: hookEnv,
      encoding: 'utf8'
    });
    assert.notEqual(hookRun.status, 0);
    assert.match(hookRun.stderr, /missing|failing closed/i);
  });

  it('covers missing-session commit guard, dirty merge-index detection, unverified merge rejection, review error paths, and remote protection failure', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    withoutReceiptEnv(() => {
      // End with no active session fails cleanly
      assert.equal(endSession({ repoRoot: dir }).success, false);

      // Feature branch with no session triggers LAYER_2_MISSING_SESSION & recordReviewVerdict errors
      git(dir, 'checkout', '-q', '-b', 'feat/untracked-branch', 'develop');
      const noSessCommit = verifyCommitGuard({ repoRoot: dir });
      assert.equal(noSessCommit.allowed, false);
      assert.equal(noSessCommit.layer, 'LAYER_2_MISSING_SESSION');
      assert.equal(recordReviewVerdict({ verdict: 'banana', repoRoot: dir }).success, false);
      assert.equal(recordReviewVerdict({ verdict: 'approve', repoRoot: dir }).success, false);

      // Dirty working tree blocks approve review and marks getSessionStatus.readyForReceipt false
      beginSession({ issueId: '50', title: 'Dirty Review', branch: 'feat/untracked-branch', repoRoot: dir });
      fs.writeFileSync(path.join(dir, 'uncommitted.mjs'), 'export const u = 1;\n', 'utf8');
      const dirtyStatus = getSessionStatus(dir);
      assert.equal(dirtyStatus.dirty, true);
      assert.equal(dirtyStatus.readyForReceipt, false);
      assert.match(recordReviewVerdict({ verdict: 'approve', repoRoot: dir }).reason, /dirty working tree/i);
      git(dir, 'add', 'uncommitted.mjs');
      git(dir, 'commit', '-q', '-m', 'feat: commit unverified work');
      const unverifiedSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();

      // Merge into non-protected branch is allowed; merge into develop without receipt is blocked
      assert.equal(verifyMergeGuard({ targetBranch: 'feat/untracked-branch', repoRoot: dir }).allowed, true);
      git(dir, 'checkout', '-q', 'develop');
      const missingRecMerge = verifyMergeGuard({ sourceSha: unverifiedSha, sourceBranch: 'feat/untracked-branch', repoRoot: dir });
      assert.equal(missingRecMerge.allowed, false);
      assert.equal(missingRecMerge.reasonCode, 'MISSING_STAGE_7_GATE_RECEIPT');

      // Evil staged index during active MERGE_HEAD triggers EVIL_MERGE_INDEX_DETECTED
      git(dir, 'merge', '--no-ff', '--no-commit', 'feat/untracked-branch');
      fs.writeFileSync(path.join(dir, 'evil-index.mjs'), 'export const evil = 1;\n', 'utf8');
      git(dir, 'add', 'evil-index.mjs');
      const dirtyIndexMerge = verifyMergeGuard({ repoRoot: dir });
      assert.equal(dirtyIndexMerge.allowed, false);
      assert.equal(dirtyIndexMerge.reasonCode, 'EVIL_MERGE_INDEX_DETECTED');
      git(dir, 'merge', '--abort');

      // Outdated hook mode/content detected by inspectHooks; applyBranchProtection surfaces gh errors cleanly
      installHooks({ repoRoot: dir });
      fs.writeFileSync(path.join(dir, '.git/hooks/pre-commit'), '#!/bin/sh\nexit 0\n', 'utf8');
      assert.equal(inspectHooks(dir).upToDate, false);
      assert.ok(inspectHooks(dir).outdatedHooks.includes('pre-commit'));

      const failedProt = applyBranchProtection({
        branches: ['main', 'develop'],
        repoRoot: dir,
        execFn: () => { throw new Error('HTTP 403 Forbidden'); }
      });
      assert.equal(failedProt.success, false);
      assert.equal(failedProt.errors.length, 2);

      // Additional branch paths: postMergeCleanup on non-protected branch, GIT_REFLOG_ACTION merge source, unknown session type fallback, resume checkout
      git(dir, 'checkout', '-q', 'feat/untracked-branch');
      assert.equal(postMergeCleanup({ repoRoot: dir }).cleaned, 0);
      const fallbackType = beginSession({ issueId: '51', title: '', type: 'unknown-type', branch: 'feat/untracked-branch', checkout: true, repoRoot: dir });
      assert.equal(fallbackType.session.type, 'feat');
      git(dir, 'checkout', '-q', 'develop');
      const resumedCo = beginSession({ issueId: '51', branch: 'feat/untracked-branch', checkout: true, repoRoot: dir });
      assert.equal(resumedCo.success, true);
      git(dir, 'checkout', '-q', 'main');
      assert.equal(verifyMergeGuard({ sourceSha: unverifiedSha, repoRoot: dir }).reasonCode, 'DIRECT_MERGE_TO_MAIN_FORBIDDEN');
      process.env.GIT_REFLOG_ACTION = 'merge feat/untracked-branch';
      try {
        assert.equal(verifyMergeGuard({ repoRoot: dir }).reasonCode, 'DIRECT_MERGE_TO_MAIN_FORBIDDEN');
      } finally {
        delete process.env.GIT_REFLOG_ACTION;
      }
      assert.equal(verifyPushGuard({ remoteBranch: 'main', repoRoot: dir }).allowed, false);
      const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-not-git-'));
      cleanups.push(() => fs.rmSync(nonGitDir, { recursive: true, force: true }));
      assert.throws(() => installHooks({ repoRoot: nonGitDir }), /Not a git repository/);
    });
  });

  it('two concurrent begin --worktree without --issue get distinct L ids and both sessions persist', async () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);
    const engine = fileURLToPath(new URL('../../.agent/scripts/sealit-engine.mjs', import.meta.url));
    const wtRoot = path.dirname(dir);
    const wtName = (name) => `${path.basename(dir)}-${name}`;
    cleanups.push(() => {
      for (const n of ['race-a', 'race-b']) fs.rmSync(path.join(wtRoot, wtName(n)), { recursive: true, force: true });
    });
    const runBegin = (name) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [engine, 'begin', '--worktree', path.join(wtRoot, wtName(name)), '--title', name, '--json'], {
          cwd: dir,
          env: cleanTestGitEnv()
        });
        let out = '';
        child.stdout.on('data', (d) => { out += d; });
        child.on('close', (code) => resolve({ code, out }));
      });
    const results = await Promise.all([runBegin('race-a'), runBegin('race-b')]);
    for (const r of results) assert.equal(r.code, 0, r.out);
    const ids = results.map((r) => JSON.parse(r.out).begin.session.issueId);
    assert.notEqual(ids[0], ids[1], `ids collided: ${ids}`);
    const store = readSessionStore(dir);
    for (const id of ids) {
      assert.equal(store.sessions[id].active, true);
      assert.match(store.sessions[id].branch, new RegExp(`^feat/${id}-race-[ab]$`));
    }
    assert.equal(Object.values(store.sessions).some((s) => s.reserved), false, 'no leftover reservations');

    // A failed begin releases its reservation
    assert.equal(beginSession({ branch: 'feat/bad..ref', repoRoot: dir }).success, false);
    assert.equal(Object.values(readSessionStore(dir).sessions).some((s) => s.reserved), false);
  });

  it('end without --issue never falls back to another session; post-merge only deactivates branches brought in by this merge', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    // Session A on the main checkout, session B in a linked worktree (B becomes activeSessionId)
    const a = beginSession({ issueId: '60', title: 'A', checkout: true, repoRoot: dir });
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n', 'utf8');
    git(dir, 'add', 'a.txt');
    git(dir, 'commit', '-q', '-m', 'feat: a');
    const wtB = path.join(path.dirname(dir), `${path.basename(dir)}-wt-b`);
    cleanups.push(() => {
      git(dir, 'worktree', 'remove', '--force', wtB);
      fs.rmSync(wtB, { recursive: true, force: true });
    });
    const b = beginSession({ issueId: '61', title: 'B', worktree: wtB, repoRoot: dir });
    assert.equal(readSessionStore(dir).activeSessionId, '61');

    // Merging A into develop (ff) deactivates A but not the fresh, commit-less B
    git(dir, 'checkout', '-q', 'develop');
    git(dir, 'merge', '-q', '--ff-only', a.session.branch);
    const cleaned = postMergeCleanup({ repoRoot: dir });
    assert.equal(cleaned.cleaned, 1);
    assert.equal(readSessionStore(dir).sessions['60'].active, false);
    assert.equal(readSessionStore(dir).sessions['61'].active, true, 'fresh worktree session at the old develop tip must stay active');

    // A plain fast-forward pull of unrelated work also leaves B active
    git(dir, 'checkout', '-q', '-b', 'tmp/other');
    fs.writeFileSync(path.join(dir, 'o.txt'), 'o\n', 'utf8');
    git(dir, 'add', 'o.txt');
    git(dir, 'commit', '-q', '--no-verify', '-m', 'chore: other');
    git(dir, 'checkout', '-q', 'develop');
    git(dir, 'merge', '-q', '--ff-only', 'tmp/other');
    assert.equal(postMergeCleanup({ repoRoot: dir }).cleaned, 0);
    assert.equal(readSessionStore(dir).sessions['61'].active, true);

    // `end` on develop with no matching session fails; B and its worktree survive
    const ended = endSession({ repoRoot: dir });
    assert.equal(ended.success, false);
    assert.match(ended.error, /No active session for branch 'develop'\. Pass --issue <id>\./);
    assert.equal(readSessionStore(dir).sessions['61'].active, true);
    assert.equal(fs.existsSync(wtB), true);
    assert.equal(b.success, true);
  });

  it('begin --worktree only allows new direct children of the repo parent or <repo>/.worktrees; explicit ids never take over a reservation', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);
    const parent = path.dirname(dir);
    const scratch = fs.mkdtempSync(path.join(parent, `${path.basename(dir)}-scratch-`));
    cleanups.push(() => fs.rmSync(scratch, { recursive: true, force: true }));

    const homeDot = path.join(os.homedir(), '.claude', 'commands', `sdlc-pwn-${process.pid}`);
    const outsideHome = path.join(os.homedir(), `sdlc-wt-outside-${process.pid}`);
    fs.mkdirSync(path.join(scratch, 'tests'), { recursive: true });
    const sibling = path.join(parent, `${path.basename(dir)}-sib`);
    fs.symlinkSync(path.join(scratch, 'tests'), sibling);
    cleanups.push(() => fs.rmSync(sibling, { force: true }));
    for (const [label, wt] of [
      ['home dot-dir', homeDot],
      ['outside the repo parent', outsideHome],
      ['nested inside a sibling project', path.join(scratch, 'tests', 'pwn')],
      ['dot-name sibling', path.join(parent, `.${path.basename(dir)}-hidden`)],
      ['existing directory', scratch],
      ['symlinked sibling parent', path.join(sibling, 'wt')]
    ]) {
      const res = beginSession({ branch: `feat/wt-${label.replace(/\W+/g, '-')}`, worktree: wt, repoRoot: dir });
      assert.equal(res.success, false, label);
      assert.match(res.error, /Worktree path/, label);
      if (label !== 'existing directory') assert.equal(fs.existsSync(wt), false, `${label}: nothing created`);
    }

    // Allowed: a new sibling of the repo ('../<name>') and <repo>/.worktrees/<name>
    const okSibling = path.join(parent, `${path.basename(dir)}-wt-ok`);
    const okSib = beginSession({ branch: 'feat/wt-ok-sibling', worktree: okSibling, repoRoot: dir });
    assert.equal(okSib.success, true, okSib.error);
    cleanups.push(() => { git(dir, 'worktree', 'remove', '--force', okSibling); fs.rmSync(okSibling, { recursive: true, force: true }); });
    const okInRepo = beginSession({ branch: 'feat/wt-ok-repo', worktree: '.worktrees/ok', repoRoot: dir });
    assert.equal(okInRepo.success, true, okInRepo.error);
    cleanups.push(() => git(dir, 'worktree', 'remove', '--force', path.join(dir, '.worktrees/ok')));

    // An explicit --issue that names an in-flight reservation is refused instead of hijacking it
    const store = readSessionStore(dir);
    store.sessions['L-9'] = { active: false, reserved: true, issueId: 'L-9', startedAt: new Date().toISOString() };
    fs.writeFileSync(path.join(dir, '.agent/.sealit-session.json'), JSON.stringify(store, null, 2), 'utf8');
    const hijack = beginSession({ issueId: 'L-9', branch: 'feat/hijack', repoRoot: dir });
    assert.equal(hijack.success, false);
    assert.match(hijack.error, /being created by another/);
    assert.equal(readSessionStore(dir).sessions['L-9'].reserved, true);
  });

  it('buildReviewPlan dispatches Architecture & Security Reviewer when .agent/sealit-config.json or stryker.config.json changes', () => {
    for (const govFile of ['.agent/sealit-config.json', 'stryker.config.json']) {
      const { dir, cleanup } = createTempGitRepo();
      cleanups.push(cleanup);
      git(dir, 'checkout', '-q', '-b', 'feat/cfg-rev', 'develop');
      const full = path.join(dir, govFile);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, '{"ok":true}\n', 'utf8');
      const plan = buildReviewPlan(dir);
      assert.equal(plan.mode, 'code', govFile);
      assert.equal(plan.advisory, true);
      assert.equal(plan.source, 'worktree');
      assert.equal(plan.changedLines, 1);
      assert.ok(plan.reviewers.some((r) => r.role === 'Architecture & Security Reviewer'), `${govFile} must trigger security reviewer`);
      assert.match(plan.reviewers[0].prompt, /advisory: includes uncommitted changes/);
      assert.match(plan.reviewers[1].prompt, /Audit security and architecture invariants/);
    }

    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);
    git(dir, 'checkout', '-q', '-b', 'feat/rev-modes', 'develop');
    fs.writeFileSync(path.join(dir, 'README.md'), '# Updated Readme\n', 'utf8');
    const docsPlan = buildReviewPlan(dir);
    assert.equal(docsPlan.mode, 'docs-only');
    assert.equal(docsPlan.reviewers.length, 1);
    assert.equal(docsPlan.reviewers[0].role, 'Docs Alignment Reviewer');
    assert.equal(docsPlan.changedLines, 2);

    fs.writeFileSync(path.join(dir, 'calc.mjs'), 'export const add = (a, b) => a + b;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'GLOSSARY.md'), '# Glossary\n- **Sum**: result of addition.\n', 'utf8');
    const codeRev = buildReviewPlan(dir);
    assert.equal(codeRev.mode, 'code');
    assert.equal(codeRev.reviewers.length, 2);
    assert.equal(codeRev.reviewers[0].role, 'Spec Fidelity & Peer Reviewer');
    assert.equal(codeRev.reviewers[1].role, 'Architecture & Security Reviewer');
    assert.ok(codeRev.contextPointers.includes('GLOSSARY.md'));
    assert.match(codeRev.reviewers[0].prompt, /GLOSSARY\.md/);
    assert.match(codeRev.reviewers[1].prompt, /Feature Envy/);

    fs.writeFileSync(path.join(dir, 'huge.mjs'), `${'// l\n'.repeat(205)}export const big = "${'z'.repeat(33000)}";\n`, 'utf8');
    const twoRev = buildReviewPlan(dir);
    assert.equal(twoRev.reviewers.length, 2);
    assert.ok(twoRev.changedLines > 200);
    assert.match(twoRev.reviewers[0].prompt, /diff truncated at 32kB/);
    assert.match(twoRev.reviewers[1].prompt, /diff truncated at 32kB/);

    // Small <=200-line edits to .agent/scripts/** or packages/api/stryker.config.json also dispatch both reviewers
    fs.unlinkSync(path.join(dir, 'huge.mjs'));
    fs.mkdirSync(path.join(dir, '.agent/scripts/lib'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.agent/scripts/lib/config.mjs'), '// engine edit\n', 'utf8');
    assert.equal(buildReviewPlan(dir).reviewers.length, 2);
    fs.rmSync(path.join(dir, '.agent/scripts'), { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, 'packages/api'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'packages/api/stryker.config.json'), '{"mutate":["src/**/*.mjs"]}\n', 'utf8');
    assert.equal(buildReviewPlan(dir).reviewers.length, 2);
  });

  it('supports beginSession --base for integration-branch worktrees and generates One-Way vs Two-Way door PR summaries', async () => {
    const { buildPrSummary } = await import('../../.agent/scripts/lib/guard.mjs');
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    // Create an integration branch ahead of develop
    const integ = beginSession({ issueId: '70', title: 'Integration Epic', branch: 'feat/epic-70', checkout: true, repoRoot: dir });
    assert.equal(integ.success, true);
    fs.writeFileSync(path.join(dir, 'epic-base.mjs'), 'export const epic = true;\n', 'utf8');
    git(dir, 'add', 'epic-base.mjs');
    git(dir, 'commit', '-q', '-m', 'feat: seed integration branch');
    git(dir, 'checkout', '-q', 'develop');

    // Invalid --base fails closed
    assert.equal(beginSession({ issueId: '71', title: 'Bad Base', baseBranch: 'nonexistent-branch', checkout: true, repoRoot: dir }).success, false);
    assert.equal(beginSession({ issueId: '71', title: 'Flag Base', baseBranch: '-bad', checkout: true, repoRoot: dir }).success, false);

    // Valid --base in a linked worktree branches from feat/epic-70 and binds baseBranch
    const wtSlice = path.join(dir, '.worktrees/slice-71');
    cleanups.push(() => git(dir, 'worktree', 'remove', '--force', wtSlice));
    const slice = beginSession({
      issueId: '71',
      title: 'Vertical Slice 1',
      baseBranch: 'feat/epic-70',
      worktree: '.worktrees/slice-71',
      repoRoot: dir
    });
    assert.equal(slice.success, true, slice.error);
    assert.equal(slice.session.baseBranch, 'feat/epic-70');
    assert.equal(fs.existsSync(path.join(wtSlice, 'epic-base.mjs')), true, 'worktree must branch from feat/epic-70');

    // Two-Way door when editing internal code inside slice worktree
    fs.writeFileSync(path.join(wtSlice, 'slice.mjs'), 'export const s = 1;\n', 'utf8');
    git(wtSlice, 'add', 'slice.mjs');
    git(wtSlice, 'commit', '-q', '-m', 'feat: add slice 1');
    const twoWay = buildPrSummary(wtSlice);
    assert.equal(twoWay.door, 'Two-Way');
    assert.equal(twoWay.blastRadius, 'Low');
    assert.equal(twoWay.receiptId, null);
    assert.equal(twoWay.baseBranch, 'feat/epic-70');
    assert.match(twoWay.markdown, /\*\*Door:\*\* Two-Way/);
    assert.match(twoWay.markdown, /Reversible change within existing module seams/);
    assert.match(twoWay.markdown, /slice\.mjs/);

    // Medium blast radius on product-scope trigger; High blast radius on schema/contract trigger
    fs.writeFileSync(path.join(wtSlice, 'PRODUCT.md'), '# Product\n', 'utf8');
    git(wtSlice, 'add', 'PRODUCT.md');
    git(wtSlice, 'commit', '-q', '-m', 'docs: add product');
    const medWay = buildPrSummary(wtSlice);
    assert.equal(medWay.door, 'One-Way');
    assert.equal(medWay.blastRadius, 'Medium');

    // One-Way door when mutating a schema/contract file
    fs.writeFileSync(path.join(wtSlice, 'migration.sql'), 'CREATE TABLE items (id INT PRIMARY KEY);\n', 'utf8');
    git(wtSlice, 'add', 'migration.sql');
    git(wtSlice, 'commit', '-q', '-m', 'feat: add items table');
    const oneWay = buildPrSummary(wtSlice);
    assert.equal(oneWay.door, 'One-Way');
    assert.equal(oneWay.blastRadius, 'High');
    assert.match(oneWay.markdown, /\*\*Door:\*\* One-Way/);
    assert.match(oneWay.markdown, /`migration\.sql` \(SCHEMA_OR_CONTRACT_DRIFT\)/);

    // Remote-only origin/<branch> checkout succeeds via --track without pathspec error
    const bareRemote = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-bare-rem-'));
    cleanups.push(() => fs.rmSync(bareRemote, { recursive: true, force: true }));
    git(bareRemote, 'init', '--bare', '-q');
    git(dir, 'remote', 'add', 'origin', bareRemote);
    git(dir, 'push', '-q', 'origin', 'feat/epic-70:refs/heads/feat/remote-only-72');
    git(dir, 'fetch', '-q', 'origin');
    const remCo = beginSession({ issueId: '72', branch: 'feat/remote-only-72', checkout: true, repoRoot: dir });
    assert.equal(remCo.success, true, remCo.error);

    // Post-receipt commit (docs/AUDIT_CHAIN.jsonl at HEAD) preserves docs-only mode and receipt ID in buildPrSummary
    withoutReceiptEnv(() => {
      const docRepo = createTempGitRepo();
      cleanups.push(docRepo.cleanup);
      fs.mkdirSync(path.join(docRepo.dir, '.agent'), { recursive: true });
      fs.writeFileSync(
        path.join(docRepo.dir, '.agent/sealit-config.json'),
        JSON.stringify({ version: '0.1.0', archlens: { enabled: false }, modules: [{ name: 'root', path: '.', commands: { test: 'node --version' }, thresholds: { diffCoverage: null, mutationScore: null } }] }),
        'utf8'
      );
      git(docRepo.dir, 'add', '.agent/sealit-config.json');
      git(docRepo.dir, 'commit', '-q', '-m', 'chore: seed config');
      git(docRepo.dir, 'branch', '-f', 'main', 'HEAD');
      beginSession({ issueId: '73', title: 'Docs Receipt PR', checkout: true, repoRoot: docRepo.dir });
      fs.writeFileSync(path.join(docRepo.dir, 'README.md'), '# Updated Docs\n', 'utf8');
      git(docRepo.dir, 'add', 'README.md');
      git(docRepo.dir, 'commit', '-q', '-m', 'docs: update readme');
      assert.equal(runGate(docRepo.dir, { noCache: true }).passed, true);
      const rec = recordReviewVerdict({ verdict: 'approve', reviewer: '@sealit-gate', repoRoot: docRepo.dir });
      assert.equal(rec.success, true);
      git(docRepo.dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
      git(docRepo.dir, 'commit', '-q', '-m', 'chore(audit): record receipt');
      const postRecPr = buildPrSummary(docRepo.dir);
      assert.equal(postRecPr.mode, 'docs-only');
      assert.ok(postRecPr.receiptId);
      assert.doesNotMatch(postRecPr.markdown, /pending gate/);

      // Code-mode post-receipt commit reads diffCoveragePct & mutationPct from verified receipt
      const codeRepo = createTempGitRepo();
      cleanups.push(codeRepo.cleanup);
      fs.mkdirSync(path.join(codeRepo.dir, '.agent'), { recursive: true });
      fs.mkdirSync(path.join(codeRepo.dir, 'tests'), { recursive: true });
      fs.writeFileSync(
        path.join(codeRepo.dir, 'tests/c.test.mjs'),
        "import fs from 'node:fs';\nfs.mkdirSync('coverage', { recursive: true });\nfs.writeFileSync('coverage/lcov.info', 'SF:mod.mjs\\nDA:1,1\\nLF:1\\nLH:1\\nend_of_record\\n', 'utf8');\n",
        'utf8'
      );
      fs.writeFileSync(
        path.join(codeRepo.dir, '.agent/sealit-config.json'),
        JSON.stringify({ version: '0.1.0', archlens: { enabled: false }, modules: [{ name: 'root', path: '.', commands: { coverage: `${process.execPath} tests/c.test.mjs`, coverageFile: 'coverage/lcov.info' }, thresholds: { diffCoverage: 85, mutationScore: null } }] }),
        'utf8'
      );
      git(codeRepo.dir, 'add', '.agent/sealit-config.json', 'tests/c.test.mjs');
      git(codeRepo.dir, 'commit', '-q', '-m', 'chore: base');
      git(codeRepo.dir, 'branch', '-f', 'main', 'HEAD');
      beginSession({ issueId: '74', title: 'Code Receipt PR', checkout: true, repoRoot: codeRepo.dir });
      fs.writeFileSync(path.join(codeRepo.dir, 'mod.mjs'), 'export const v = 1;\n', 'utf8');
      git(codeRepo.dir, 'add', 'mod.mjs');
      git(codeRepo.dir, 'commit', '-q', '-m', 'feat: add mod');
      assert.equal(runGate(codeRepo.dir, { noCache: true }).passed, true);
      assert.equal(recordReviewVerdict({ verdict: 'approve', reviewer: '@sealit-gate', repoRoot: codeRepo.dir }).success, true);
      git(codeRepo.dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
      git(codeRepo.dir, 'commit', '-q', '-m', 'chore(audit): sign code receipt');
      const codePostRecPr = buildPrSummary(codeRepo.dir);
      assert.equal(codePostRecPr.mode, 'code');
      assert.match(codePostRecPr.markdown, /Diff Coverage `100\.0%`/);

      // Single-command atomic Stage 7 seal via recordReviewVerdict({ commit: true })
      fs.writeFileSync(path.join(codeRepo.dir, 'mod.mjs'), 'export const v = 2;\n', 'utf8');
      git(codeRepo.dir, 'add', 'mod.mjs');
      git(codeRepo.dir, 'commit', '-q', '-m', 'feat: update mod');
      assert.equal(runGate(codeRepo.dir, { noCache: true }).passed, true);
      const atomicSeal = recordReviewVerdict({ verdict: 'approve', reviewer: '@sealit-gate', commit: true, repoRoot: codeRepo.dir });
      assert.equal(atomicSeal.success, true, atomicSeal.error);
      assert.equal(atomicSeal.committed, true);
      assert.equal(atomicSeal.verified, true);
      assert.ok(atomicSeal.commitSha);
      assert.match(atomicSeal.prBody.markdown, /Diff Coverage `100\.0%`/);
      assert.equal(git(codeRepo.dir, 'status', '--porcelain').stdout.trim(), '');
    });
  });

  it('v0.0.5: rejects self-referential --base, active --issue clobbering, stale reservation expiry, tag push bypass, and clears activeSessionId on postMergeCleanup', () => {
    withoutReceiptEnv(() => {
      const { dir, cleanup } = createTempGitRepo();
      cleanups.push(cleanup);

      // Self-referential --base matching target branch is rejected
      git(dir, 'branch', 'feat/self-base', 'develop');
      const selfBase = beginSession({ issueId: '90', branch: 'feat/self-base', baseBranch: 'feat/self-base', repoRoot: dir });
      assert.equal(selfBase.success, false);
      assert.match(selfBase.error, /cannot equal target branch/i);

      // Start session 91 on feat/91-one; attempting to clobber issue 91 with a different branch fails closed
      const s1 = beginSession({ issueId: '91', title: 'one', checkout: true, repoRoot: dir });
      assert.equal(s1.success, true);
      const clobber = beginSession({ issueId: '91', branch: 'feat/91-other', repoRoot: dir });
      assert.equal(clobber.success, false);
      assert.match(clobber.error, /already bound to branch/i);

      // Starting a new --checkout branch while on feat/91-one forks cleanly from resolvedBase (develop), NOT feat/91-one!
      fs.writeFileSync(path.join(dir, 'only-on-91.txt'), 'secret\n', 'utf8');
      git(dir, 'add', 'only-on-91.txt');
      git(dir, 'commit', '-q', '-m', 'feat: commit on 91');
      const s2 = beginSession({ issueId: '92', title: 'two', checkout: true, repoRoot: dir });
      assert.equal(s2.success, true);
      assert.equal(fs.existsSync(path.join(dir, 'only-on-91.txt')), false, 'new --checkout branch must fork from baseBranch, not previous feature branch');

      // Self-referential session.baseBranch stored in .sealit-session.json cannot collapse push range to empty
      const sessPath = path.join(dir, '.agent/.sealit-session.json');
      const store = JSON.parse(fs.readFileSync(sessPath, 'utf8'));
      store.sessions['92'].baseBranch = s2.session.branch;
      // Also seed an expired stale reservation (> 60s old) to verify stale reservation expiration
      store.sessions['L-99'] = { issueId: 'L-99', reserved: true, startedAt: new Date(Date.now() - 120000).toISOString() };
      fs.writeFileSync(sessPath, JSON.stringify(store, null, 2), 'utf8');
      const s3 = beginSession({ title: 'three', repoRoot: dir });
      assert.equal(s3.success, true);
      assert.equal(readSessionStore(dir).sessions['L-99'], undefined, 'expired reservation must be pruned');

      // Tag push carrying a leaked secret is scanned by verifyPushGuard (even though ref is refs/tags/*)
      const fakeTagSecret = ['AKIA', '1234567890ABCDEF'].join('');
      fs.writeFileSync(path.join(dir, 'tagged.mjs'), `export const t = "${fakeTagSecret}";\n`, 'utf8');
      git(dir, 'add', 'tagged.mjs');
      git(dir, 'commit', '-q', '-m', 'feat: tagged secret leak');
      const tagSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
      const tagPush = verifyPushGuard({
        stdinText: `refs/tags/v9.9.9 ${tagSha} refs/tags/v9.9.9 ${'0'.repeat(40)}\n`,
        repoRoot: dir
      });
      assert.equal(tagPush.allowed, false);
      assert.equal(tagPush.layer, 'LAYER_4_SECRET_LEAK');

      // postMergeCleanup clears activeSessionId when the active session is deactivated
      git(dir, 'checkout', '-q', 'develop');
      git(dir, 'merge', '-q', '--ff-only', s2.session.branch);
      postMergeCleanup({ repoRoot: dir });
      assert.notEqual(readSessionStore(dir).activeSessionId, '92');

      // Case-insensitive protected branch guard
      assert.equal(verifyPushGuard({ remoteBranch: 'Develop', repoRoot: dir }).allowed, false);
      assert.equal(verifyPushGuard({ remoteBranch: 'MAIN', repoRoot: dir }).allowed, false);

      // v0.0.6: beginSession rejects --base resolving to current HEAD on a feature branch and clears lastGate when baseBranch changes
      git(dir, 'checkout', '-q', '-b', 'feat/base-head-check', 'develop');
      fs.writeFileSync(path.join(dir, 'bh.mjs'), 'export const bh = 1;\n', 'utf8');
      git(dir, 'add', 'bh.mjs');
      git(dir, 'commit', '-q', '-m', 'feat: commit ahead of develop');
      git(dir, 'branch', 'at-head', 'HEAD');
      const atHeadRes = beginSession({ issueId: '95', branch: 'feat/base-head-check', baseBranch: 'at-head', repoRoot: dir });
      assert.equal(atHeadRes.success, false);
      assert.match(atHeadRes.error, /resolves to current HEAD/i);

      const okSess = beginSession({ issueId: '96', branch: 'feat/base-head-check', baseBranch: 'develop', repoRoot: dir });
      assert.equal(okSess.success, true);
      const sp = path.join(dir, '.agent/.sealit-session.json');
      const st = JSON.parse(fs.readFileSync(sp, 'utf8'));
      st.sessions['96'].lastGate = { passed: true, mode: 'docs-only' };
      fs.writeFileSync(sp, JSON.stringify(st, null, 2), 'utf8');
      git(dir, 'branch', 'other-base', 'develop');
      const changedBase = beginSession({ issueId: '96', branch: 'feat/base-head-check', baseBranch: 'other-base', repoRoot: dir });
      assert.equal(changedBase.success, true);
      assert.equal(changedBase.session.lastGate, null, 'changing baseBranch must clear previous lastGate');

      // Bug 14: empty pre-push stdin on protected branch (e.g. up-to-date git push --tags) is a no-op push and allowed; SHA-256 GITHEAD_<64 hex> is recognized
      git(dir, 'checkout', '-q', 'develop');
      assert.equal(verifyPushGuard({ stdinText: '', stdinProvided: true, repoRoot: dir }).allowed, true);
      const fakeSha256 = 'a'.repeat(64);
      const prevGitHead256 = process.env[`GITHEAD_${fakeSha256}`];
      process.env[`GITHEAD_${fakeSha256}`] = 'feat/sha256-branch';
      try {
        const mg256 = verifyMergeGuard({ targetBranch: 'develop', repoRoot: dir });
        assert.equal(mg256.allowed, false);
        assert.equal(mg256.sourceBranch, 'feat/sha256-branch');
      } finally {
        if (prevGitHead256 === undefined) delete process.env[`GITHEAD_${fakeSha256}`];
        else process.env[`GITHEAD_${fakeSha256}`] = prevGitHead256;
      }
    });
  });

  it('keeps session.peerReview untouched when recordReviewVerdict approve fails receipt issuance and flags diffTruncated > 32kB', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    fs.writeFileSync(path.join(dir, 'index.js'), 'export const a = 1;\n', 'utf8');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'init');
    git(dir, 'checkout', '-qb', 'feat/review-atomic');

    const begun = beginSession({ issueId: 'R-1', title: 'atomic review', repoRoot: dir });
    assert.equal(begun.success, true);

    const failRec = recordReviewVerdict({ verdict: 'approve', reviewer: '@lead', repoRoot: dir });
    assert.equal(failRec.success, false);
    const stored = JSON.parse(fs.readFileSync(path.join(dir, '.agent/.sealit-session.json'), 'utf8'));
    assert.equal(stored.sessions['R-1'].peerReview, null, 'failed receipt issuance must not persist peerReview=approve');

    // Large diff (>32kB) sets diffTruncated=true and appends inspection guidance to both reviewer prompts
    fs.writeFileSync(path.join(dir, 'big.js'), `export const big = "${'x'.repeat(34000)}";\n`, 'utf8');
    const plan = buildReviewPlan(dir);
    assert.equal(plan.diffTruncated, true);
    assert.equal(plan.reviewers.length, 2);
    for (const r of plan.reviewers) {
      assert.match(r.prompt, /truncated at 32kB; inspect omitted modifiedFiles directly/i);
    }
  });

  it('v0.4.0: trunk-by-default merges pure docs-only PRs directly to main without a signed receipt (unless receipts.requireForDocsOnly=true) while failing closed on secrets or code/spec drift', async () => {
    const { runCLI } = await import('../../.agent/scripts/sealit-engine.mjs');
    const { dir, cleanup } = createTempGitRepo({ withDevelop: false });
    cleanups.push(cleanup);

    await withoutReceiptEnv(async () => {
      process.env.SEALIT_RECEIPT_KEY = 'trunk-docs-key';
      try {
        fs.mkdirSync(path.join(dir, '.agent'), { recursive: true });
        fs.writeFileSync(
          path.join(dir, '.agent/sealit-config.json'),
          JSON.stringify(
            {
              version: '0.1.0',
              level: 3,
              branching: 'trunk',
              receipts: { requireForDocsOnly: false },
              archlens: { enabled: false, policyPath: '.archlens/policy.json' },
              modules: [{ name: 'root', path: '.', commands: {}, thresholds: { diffCoverage: null, mutationScore: null } }],
              exemptions: []
            },
            null,
            2
          ) + '\n',
          'utf8'
        );
        fs.writeFileSync(path.join(dir, 'README.md'), '# App\n', 'utf8');
        fs.writeFileSync(path.join(dir, 'PRODUCT.md'), '# Product\n', 'utf8');
        git(dir, 'add', '-A');
        git(dir, 'commit', '-qm', 'chore: trunk baseline');

        // 1. Pure docs-only badge edit on trunk feature branch -> 1 PR to main, zero receipt signing!
        const s1 = beginSession({ issueId: 'DOC-1', title: 'add badge', type: 'docs', branch: 'docs/badge', checkout: true, repoRoot: dir });
        assert.equal(s1.success, true);
        assert.equal(s1.session.baseBranch, 'main');
        fs.writeFileSync(path.join(dir, 'README.md'), '# App\n\n![Sealit](https://img.shields.io/badge/sealit-checked-green)\n', 'utf8');
        git(dir, 'add', 'README.md');
        git(dir, 'commit', '-qm', 'docs: add badge');
        const docsSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();

        // Standalone `sealit verify` stays strict on cryptographic receipts
        const strictVer = await runCLI(['verify', '--sha', docsSha, '--branch', 'docs/badge'], null, dir, { isTTY: false });
        assert.equal(strictVer.success, false);

        // `sealit guard verify` and `verifyMergeGuard` permit pure docs-only PRs without a receipt
        const guardVer = await runCLI(['guard', 'verify', '--sha', docsSha, '--branch', 'docs/badge'], null, dir, { isTTY: false });
        assert.equal(guardVer.success, true, guardVer.error);
        assert.equal(guardVer.verify?.docsOnlyBypass, true);

        git(dir, 'checkout', '-q', 'main');
        const mg = verifyMergeGuard({ targetBranch: 'main', sourceBranch: 'docs/badge', sourceSha: docsSha, repoRoot: dir });
        assert.equal(mg.allowed, true, mg.message);
        assert.equal(mg.docsOnlyBypass, true);

        git(dir, 'merge', '--no-ff', '-qm', 'Merge docs/badge into main', 'docs/badge');
        const mainAfterDocs = git(dir, 'rev-parse', 'main').stdout.trim();
        const postMergeVer = await runCLI(['guard', 'verify', '--sha', mainAfterDocs], null, dir, { isTTY: false });
        assert.equal(postMergeVer.success, true, postMergeVer.error);

        // 2. Secret leaked inside README.md MUST fail closed
        beginSession({ issueId: 'DOC-2', title: 'leak secret', type: 'docs', branch: 'docs/leak', checkout: true, repoRoot: dir });
        fs.writeFileSync(path.join(dir, 'README.md'), `# App\ntoken = ghp_${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'}\n`, 'utf8');
        git(dir, 'add', 'README.md');
        git(dir, 'commit', '-qm', 'docs: leak');
        const leakSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
        git(dir, 'checkout', '-q', 'main');
        assert.equal(verifyMergeGuard({ targetBranch: 'main', sourceBranch: 'docs/leak', sourceSha: leakSha, repoRoot: dir }).allowed, false);
        assert.equal((await runCLI(['guard', 'verify', '--sha', leakSha, '--branch', 'docs/leak'], null, dir, { isTTY: false })).success, false);

        // 3. PRODUCT.md / code changes are NOT docs-only and MUST fail closed without a signed receipt
        beginSession({ issueId: 'DOC-3', title: 'product edit', type: 'docs', branch: 'docs/prod', checkout: true, repoRoot: dir });
        fs.writeFileSync(path.join(dir, 'PRODUCT.md'), '# Product v2\n', 'utf8');
        git(dir, 'add', 'PRODUCT.md');
        git(dir, 'commit', '-qm', 'docs: prod');
        const prodSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
        git(dir, 'checkout', '-q', 'main');
        assert.equal(verifyMergeGuard({ targetBranch: 'main', sourceBranch: 'docs/prod', sourceSha: prodSha, repoRoot: dir }).allowed, false);

        // 4. When receipts.requireForDocsOnly is true on main, unsigned docs-only merges are blocked
        const cfg = JSON.parse(fs.readFileSync(path.join(dir, '.agent/sealit-config.json'), 'utf8'));
        cfg.receipts = { requireForDocsOnly: true };
        fs.writeFileSync(path.join(dir, '.agent/sealit-config.json'), JSON.stringify(cfg, null, 2) + '\n', 'utf8');
        git(dir, 'add', '.agent/sealit-config.json');
        git(dir, 'commit', '-qm', 'chore: require docs receipts');

        beginSession({ issueId: 'DOC-4', title: 'strict docs', type: 'docs', branch: 'docs/strict', checkout: true, repoRoot: dir });
        fs.writeFileSync(path.join(dir, 'README.md'), '# App strict\n', 'utf8');
        git(dir, 'add', 'README.md');
        git(dir, 'commit', '-qm', 'docs: strict');
        const strictSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
        git(dir, 'checkout', '-q', 'main');
        assert.equal(verifyMergeGuard({ targetBranch: 'main', sourceBranch: 'docs/strict', sourceSha: strictSha, repoRoot: dir }).allowed, false);
        assert.equal((await runCLI(['guard', 'verify', '--sha', strictSha, '--branch', 'docs/strict'], null, dir, { isTTY: false })).success, false);

        // 5. BLK-03a: Branch cut from an OLDER ancestor before main enabled requireForDocsOnly=true MUST still honor main's requireForDocsOnly=true!
        git(dir, 'checkout', '-q', '-b', 'docs/old-base', mainAfterDocs);
        fs.writeFileSync(path.join(dir, 'README.md'), '# App old-base bypass attempt\n', 'utf8');
        git(dir, 'add', 'README.md');
        git(dir, 'commit', '-qm', 'docs: old base');
        const oldBaseSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
        git(dir, 'checkout', '-q', 'main');
        assert.equal(verifyMergeGuard({ targetBranch: 'main', sourceBranch: 'docs/old-base', sourceSha: oldBaseSha, repoRoot: dir }).allowed, false);
        assert.equal((await runCLI(['guard', 'verify', '--sha', oldBaseSha, '--branch', 'docs/old-base'], null, dir, { isTTY: false })).success, false);

        // 6. SPEC-BLK-04: On-base [unsealed_code_commit, 1_line_README_commit] on main MUST fail closed in `guard verify`!
        cfg.receipts = { requireForDocsOnly: false };
        fs.writeFileSync(path.join(dir, '.agent/sealit-config.json'), JSON.stringify(cfg, null, 2) + '\n', 'utf8');
        fs.writeFileSync(path.join(dir, 'unsealed.js'), 'export const pwn = 1;\n', 'utf8');
        git(dir, 'add', '-A');
        git(dir, 'commit', '-qm', 'evil: unsealed code commit on main');
        fs.writeFileSync(path.join(dir, 'README.md'), '# Masking docs edit\n', 'utf8');
        git(dir, 'add', 'README.md');
        git(dir, 'commit', '-qm', 'docs: 1-line readme mask');
        const maskedMainSha = git(dir, 'rev-parse', 'main').stdout.trim();
        const maskedVer = await runCLI(['guard', 'verify', '--sha', maskedMainSha], null, dir, { isTTY: false });
        assert.equal(maskedVer.success, false, 'Unsealed code commit topped by 1-line README commit on main must fail guard verify');

        // 7. SPEC-BLK-01 / BLK-01: PR working-tree level=1 downgrade (or config delete + sealit-check.yml) against Level 3 base MUST fail closed!
        git(dir, 'reset', '-q', '--hard', mainAfterDocs);
        git(dir, 'checkout', '-q', '-b', 'feat/level-downgrade', 'main');
        const dgCfg = JSON.parse(fs.readFileSync(path.join(dir, '.agent/sealit-config.json'), 'utf8'));
        dgCfg.level = 1;
        fs.writeFileSync(path.join(dir, '.agent/sealit-config.json'), JSON.stringify(dgCfg, null, 2) + '\n', 'utf8');
        fs.writeFileSync(path.join(dir, 'exploit.js'), 'export const x = 1;\n', 'utf8');
        git(dir, 'add', '-A');
        git(dir, 'commit', '-qm', 'evil: downgrade level to 1 in PR');
        const dgSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
        assert.equal((await runCLI(['guard', 'verify', '--sha', dgSha, '--branch', 'feat/level-downgrade'], null, dir, { isTTY: false })).success, false);
        assert.equal(verifyCommitGuard({ repoRoot: dir }).allowed, false, 'Working-tree level=1 downgrade without session must still enforce base Level 3');

        // Deleting sealit-config.json and adding sealit-check.yml also cannot drop level below base Level 3
        fs.rmSync(path.join(dir, '.agent/sealit-config.json'));
        fs.mkdirSync(path.join(dir, '.github/workflows'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.github/workflows/sealit-check.yml'), 'name: Check\n', 'utf8');
        git(dir, 'add', '-A');
        git(dir, 'commit', '-qm', 'evil: delete config and add level-0 workflow');
        const delCfgSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
        assert.equal((await runCLI(['guard', 'verify', '--sha', delCfgSha, '--branch', 'feat/level-downgrade'], null, dir, { isTTY: false })).success, false);

        // 8. BLK-02: Implicit gitflow repo (omitted branching + develop branch) blocks branching="trunk" PR merge into main and flags GATE_POLICY_DRIFT
        const { loadEffectivePolicy } = await import('../../.agent/scripts/lib/config.mjs');
        const gfRepo = createTempGitRepo({ withDevelop: true });
        cleanups.push(gfRepo.cleanup);
        fs.mkdirSync(path.join(gfRepo.dir, '.agent'), { recursive: true });
        fs.writeFileSync(
          path.join(gfRepo.dir, '.agent/sealit-config.json'),
          JSON.stringify({ version: '0.1.0', modules: [{ name: 'root', path: '.', commands: {}, thresholds: { diffCoverage: null, mutationScore: null } }] }, null, 2) + '\n',
          'utf8'
        );
        git(gfRepo.dir, 'add', '-A');
        git(gfRepo.dir, 'commit', '-qm', 'chore: implicit gitflow');
        git(gfRepo.dir, 'branch', '-f', 'main', 'develop');
        const gfBaseSha = git(gfRepo.dir, 'rev-parse', 'main').stdout.trim();
        git(gfRepo.dir, 'checkout', '-q', '-b', 'feat/sneak-trunk', 'develop');
        fs.writeFileSync(
          path.join(gfRepo.dir, '.agent/sealit-config.json'),
          JSON.stringify({ version: '0.1.0', branching: 'trunk', modules: [{ name: 'root', path: '.', commands: {}, thresholds: { diffCoverage: null, mutationScore: null } }] }, null, 2) + '\n',
          'utf8'
        );
        git(gfRepo.dir, 'add', '-A');
        git(gfRepo.dir, 'commit', '-qm', 'evil: set branching=trunk');
        const sneakSha = git(gfRepo.dir, 'rev-parse', 'HEAD').stdout.trim();
        const effGf = loadEffectivePolicy({ repoRoot: gfRepo.dir, baseSha: gfBaseSha, headSha: sneakSha });
        assert.equal(effGf.config.branching, 'gitflow');
        assert.ok(effGf.policyTriggers.some((t) => t.type === 'GATE_POLICY_DRIFT'));
        git(gfRepo.dir, 'checkout', '-q', 'main');
        // Stage incoming branching="trunk" in working tree as git merge --no-commit does before pre-merge-commit!
        fs.writeFileSync(path.join(gfRepo.dir, '.agent/sealit-config.json'), JSON.stringify({ version: '0.1.0', branching: 'trunk', modules: [{ name: 'root', path: '.', commands: {}, thresholds: {} }] }), 'utf8');
        const sneakMg = verifyMergeGuard({ targetBranch: 'main', sourceBranch: 'feat/sneak-trunk', sourceSha: sneakSha, repoRoot: gfRepo.dir });
        assert.equal(sneakMg.allowed, false);
        assert.equal(sneakMg.reasonCode, 'DIRECT_MERGE_TO_MAIN_FORBIDDEN');

        // 9. BLK-05: guard pre-tool fails closed with exitCode=2 on malformed stdin, dot-segment traversal, notebook_path, and symlinks!
        const badJsonPre = await runCLI(['guard', 'pre-tool'], null, dir, { readStdinFn: () => '{malformed' });
        assert.equal(badJsonPre.success, false);
        assert.equal(badJsonPre.exitCode, 2);
        fs.writeFileSync(path.join(dir, '.env'), 'SECRET=1\n', 'utf8');
        fs.symlinkSync(path.join(dir, '.env'), path.join(dir, 'sneaky-link.txt'));
        for (const payload of [
          { tool_input: { file_path: '.agent/./allowed_signers' } },
          { tool_input: { file_path: '.agent/skills/../.receipt-key' } },
          { tool_input: { path: 'src/../.env' } },
          { tool_input: { notebook_path: '.env.production' } },
          { tool_input: { file_path: path.join(dir, 'sneaky-link.txt') } }
        ]) {
          const preRes = await runCLI(['guard', 'pre-tool'], null, dir, { readStdinFn: () => JSON.stringify(payload) });
          assert.equal(preRes.success, false, `Expected guard pre-tool to block ${JSON.stringify(payload)}`);
          assert.equal(preRes.exitCode, 2);
        }

        // 10. Direct verifyDocsOnlyBypass & verifyGuardTarget boundary checks (short SHA, unresolved SHA, branch resolution, HEAD fallback)
        const { verifyDocsOnlyBypass, verifyGuardTarget } = await import('../../.agent/scripts/lib/guard.mjs');
        assert.match(verifyDocsOnlyBypass({ headSha: 'abc12', repoRoot: dir }).reason, /at least 7 hex/);
        assert.match(verifyDocsOnlyBypass({ headSha: 'f'.repeat(40), repoRoot: dir }).reason, /Cannot resolve commit/);
        assert.equal(verifyDocsOnlyBypass({ headSha: null, branch: 'docs/badge', baseBranch: 'main', repoRoot: dir }).valid, true);
        assert.equal(verifyDocsOnlyBypass({ headSha: null, branch: 'docs/missing-branch', baseBranch: 'main', repoRoot: dir }).valid, false);
        assert.equal(verifyGuardTarget({ headSha: 'f'.repeat(40), repoRoot: dir }).valid, false);
      } finally {
        delete process.env.SEALIT_RECEIPT_KEY;
      }
    });
  });
});
