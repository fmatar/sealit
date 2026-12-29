import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTempGitRepo, git, withoutReceiptEnv } from '../helpers/test-harness.mjs';
import { appendAuditRecord } from '../../.agent/scripts/lib/ledger.mjs';
import { verifyGateReceipt } from '../../.agent/scripts/lib/receipt.mjs';
import { verifyPushGuard } from '../../.agent/scripts/lib/guard.mjs';
import { runCLI } from '../../.agent/scripts/sealit-engine.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ENGINE_PATH = path.join(REPO_ROOT, '.agent/scripts/sealit-engine.mjs');

const cleanups = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()();
});

function gitOk(dir, ...args) {
  const res = git(dir, ...args);
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}${res.stdout}`);
  return res.stdout.trim();
}

function setMergeDriver(dir, enabled) {
  const attrPath = path.join(dir, '.git/info/attributes');
  if (enabled) {
    gitOk(dir, 'config', 'merge.sealit-audit.name', 'Sealit audit chain merge driver');
    gitOk(dir, 'config', 'merge.sealit-audit.driver', `${ JSON.stringify(process.execPath) } ${ JSON.stringify(ENGINE_PATH) } audit merge-driver %O %A %B`);
    fs.mkdirSync(path.dirname(attrPath), { recursive: true });
    fs.writeFileSync(attrPath, 'docs/AUDIT_CHAIN.jsonl merge=sealit-audit\n', 'utf8');
  } else {
    fs.rmSync(attrPath, { force: true });
  }
}

async function sealBranch(dir, branch, fileName, content) {
  const begun = await runCLI(
    ['begin', '--branch', branch, '--base', 'develop', '--checkout', '--title', branch, '--type', 'feat'],
    null,
    dir,
    { isTTY: false }
  );
  assert.equal(begun.success, true, begun.error);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', fileName), content, 'utf8');
  gitOk(dir, 'add', '-A');
  gitOk(dir, 'commit', '-qm', `feat: ${branch}`);
  const gated = await runCLI(['gate', '--no-cache'], null, dir, { isTTY: false });
  assert.equal(gated.success, true, JSON.stringify(gated.gate));
  const sealed = await runCLI(
    ['review', 'record', '--verdict', 'approve', '--reviewer', '@me', '--commit'],
    null,
    dir,
    { isTTY: false }
  );
  assert.equal(sealed.success, true, sealed.error);
  return gitOk(dir, 'rev-parse', 'HEAD');
}

describe('Parallel Worktree & Server-Merge Scenarios (Legacy AUDIT_CHAIN.jsonl Baseline)', () => {
  it('pins legacy single-file AUDIT_CHAIN.jsonl server-merge conflicts, reindex limits, and push guard behavior', async () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    await withoutReceiptEnv(async () => {
      process.env.SEALIT_RECEIPT_KEY = 'parallel-legacy-test-key-0123456789abcdef';
      try {
        // Simulate server-side merges (no local hooks, no custom git merge driver)
        fs.mkdirSync(path.join(dir, '.git/nohooks'), { recursive: true });
        gitOk(dir, 'config', 'core.hooksPath', '.git/nohooks');
        gitOk(dir, 'config', 'commit.gpgsign', 'false');

        fs.mkdirSync(path.join(dir, '.agent'), { recursive: true });
        fs.writeFileSync(
          path.join(dir, '.agent/sealit-config.json'),
          JSON.stringify(
            {
              version: '0.1.0',
              archlens: { enabled: false, policyPath: '.archlens/policy.json' },
              modules: [
                {
                  name: 'root',
                  path: '.',
                  commands: { lint: null, build: null, test: null, coverage: null, coverageFile: null, mutation: null },
                  thresholds: { diffCoverage: null, mutationScore: null }
                }
              ],
              exemptions: []
            },
            null,
            2
          ) + '\n',
          'utf8'
        );
        // Seed legacy docs/AUDIT_CHAIN.jsonl so repo operates in legacy single-file chain mode
        appendAuditRecord({ event: 'BOOTSTRAP', metadata: { note: 'legacy-seed' }, repoRoot: dir });
        gitOk(dir, 'add', '-A');
        gitOk(dir, 'commit', '-qm', 'chore: legacy baseline');

        // Cut and seal two parallel branches from the same develop commit
        const aHead = await sealBranch(dir, 'feat/a', 'a.js', 'export const a = 1;\n');
        const bHead = await sealBranch(dir, 'feat/b', 'b.js', 'export const b = 2;\n');
        assert.ok(aHead && bHead);

        // Row 1: Branch B verifies before develop moves
        assert.equal(verifyGateReceipt({ headSha: bHead, branch: 'feat/b', baseBranch: 'develop', repoRoot: dir }).valid, true);

        // First branch A merges cleanly on the server
        gitOk(dir, 'checkout', '-q', 'develop');
        gitOk(dir, 'merge', '--no-ff', '-m', 'Merge feat/a into develop', 'feat/a');
        const devAfterA = gitOk(dir, 'rev-parse', 'develop');
        assert.equal(verifyGateReceipt({ headSha: devAfterA, repoRoot: dir }).valid, true);

        // Row 5: Stale sealed Branch B still verifies against advanced develop
        assert.equal(verifyGateReceipt({ headSha: bHead, branch: 'feat/b', baseBranch: 'develop', repoRoot: dir }).valid, true);

        // Row 2: Plain "Update branch" (merging develop into feat/b without driver) conflicts on AUDIT_CHAIN.jsonl
        gitOk(dir, 'checkout', '-q', 'feat/b');
        const plainUpdate = git(dir, 'merge', '--no-ff', '-m', 'Update branch', 'develop');
        assert.notEqual(plainUpdate.status, 0);
        assert.match(git(dir, 'diff', '--name-only', '--diff-filter=U').stdout, /docs\/AUDIT_CHAIN\.jsonl/);
        git(dir, 'merge', '--abort');

        // With merge driver, Update branch merges cleanly, but invalidates B's receipt (needs re-gate + re-seal)
        setMergeDriver(dir, true);
        gitOk(dir, 'merge', '--no-ff', '-m', 'Update branch with driver', 'develop');
        setMergeDriver(dir, false);
        assert.equal(verifyGateReceipt({ headSha: gitOk(dir, 'rev-parse', 'HEAD'), branch: 'feat/b', baseBranch: 'develop', repoRoot: dir }).valid, false);
        gitOk(dir, 'reset', '-q', '--hard', bHead);

        // Row 4: Plain server merge of stale sealed B into develop conflicts on AUDIT_CHAIN.jsonl
        gitOk(dir, 'checkout', '-q', 'develop');
        const plainDirectMerge = git(dir, 'merge', '--no-ff', '-m', 'Server merge feat/b', 'feat/b');
        assert.notEqual(plainDirectMerge.status, 0);
        assert.match(git(dir, 'diff', '--name-only', '--diff-filter=U').stdout, /docs\/AUDIT_CHAIN\.jsonl/);
        git(dir, 'merge', '--abort');

        // Local merge with driver succeeds and verifies on --no-ff merge commit, but pushing develop is blocked by LAYER_4_PROTECTED_PUSH
        setMergeDriver(dir, true);
        gitOk(dir, 'merge', '--no-ff', '-m', 'Local driver merge feat/b', 'feat/b');
        setMergeDriver(dir, false);
        const localMergedDev = gitOk(dir, 'rev-parse', 'HEAD');
        assert.equal(verifyGateReceipt({ headSha: localMergedDev, repoRoot: dir }).valid, true);
        const pushCheck = verifyPushGuard({
          stdinText: `refs/heads/develop ${localMergedDev} refs/heads/develop ${'0'.repeat(40)}\n`,
          stdinProvided: true,
          repoRoot: dir
        });
        assert.equal(pushCheck.allowed, false);
        assert.equal(pushCheck.layer, 'LAYER_4_PROTECTED_PUSH');
        gitOk(dir, 'reset', '-q', '--hard', devAfterA);

        // Row 6 & Row 7: `audit reindex --write` validates B, yet plain server merge & squash STILL conflict on AUDIT_CHAIN.jsonl
        gitOk(dir, 'checkout', '-q', 'feat/b');
        const reindexed = await runCLI(['audit', 'reindex', '--base', 'develop', '--write'], null, dir, { isTTY: false });
        assert.equal(reindexed.success, true);
        gitOk(dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
        gitOk(dir, 'commit', '-qm', 'chore(audit): reindex');
        const bReindexed = gitOk(dir, 'rev-parse', 'HEAD');
        assert.equal(verifyGateReceipt({ headSha: bReindexed, branch: 'feat/b', baseBranch: 'develop', repoRoot: dir }).valid, true);

        gitOk(dir, 'checkout', '-q', 'develop');
        const serverReindexMerge = git(dir, 'merge', '--no-ff', '-m', 'Server merge reindexed B', 'feat/b');
        assert.notEqual(serverReindexMerge.status, 0);
        git(dir, 'merge', '--abort');

        const serverReindexSquash = git(dir, 'merge', '--squash', 'feat/b');
        assert.notEqual(serverReindexSquash.status, 0);
        gitOk(dir, 'reset', '-q', '--hard', devAfterA);
      } finally {
        delete process.env.SEALIT_RECEIPT_KEY;
      }
    });
  });
});
