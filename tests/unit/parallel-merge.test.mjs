import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTempGitRepo, git, withoutReceiptEnv } from '../helpers/test-harness.mjs';
import { appendAuditRecord, calculateStandaloneRecordHash, checkpointAuditChain, verifyAuditChain } from '../../.agent/scripts/lib/ledger.mjs';
import { verifyGateReceipt } from '../../.agent/scripts/lib/receipt.mjs';
import { applyBranchProtection, verifyPushGuard } from '../../.agent/scripts/lib/guard.mjs';
import { checkSpecDrift, createADR, decideADR } from '../../.agent/scripts/lib/drift.mjs';
import { installFramework } from '../../.agent/scripts/lib/install.mjs';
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
      process.env.SEALIT_RECEIPT_KEY = 'leg-test-key';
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

        // Row 3: Plain `git rebase develop` on stale sealed feat/b conflicts on docs/AUDIT_CHAIN.jsonl
        const legacyRebase = git(dir, 'rebase', 'develop');
        assert.notEqual(legacyRebase.status, 0);
        assert.match(git(dir, 'diff', '--name-only', '--diff-filter=U').stdout, /docs\/AUDIT_CHAIN\.jsonl/);
        git(dir, 'rebase', '--abort');
        assert.equal(gitOk(dir, 'rev-parse', 'HEAD'), bHead);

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

  it('Phase 2 Exit Test (O1, O13, O3, O4): 5 parallel sealed branches (with ADRs) merge via server --no-ff and --squash in arbitrary order with 0 conflicts and 0 re-gates', async () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    await withoutReceiptEnv(async () => {
      // 1. O3: sealit protect defaults strict to false, and --strict opts into true
      let capturedPayloads = [];
      const mockGh = (_cmd, args, opts) => {
        if (args.includes('PUT')) {
          capturedPayloads.push(JSON.parse(opts.input));
          return '';
        }
        throw new Error('none');
      };
      applyBranchProtection({ branches: ['develop'], repoRoot: dir, execFn: mockGh });
      assert.equal(capturedPayloads[0]?.required_status_checks?.strict, false);
      capturedPayloads = [];
      applyBranchProtection({ branches: ['develop'], strict: true, repoRoot: dir, execFn: mockGh });
      assert.equal(capturedPayloads[0]?.required_status_checks?.strict, true);

      // 2. Initialize fresh repo with v0.2.0 per-record storage (no AUDIT_CHAIN.jsonl)
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'parallel-app', version: '1.0.0', type: 'module' }, null, 2) + '\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'PRODUCT.md'), '# Product\n\n<!-- ADR_INDEX_START -->\n<!-- ADR_INDEX_END -->\n', 'utf8');
      fs.mkdirSync(path.join(dir, 'docs/specs'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'docs/specs/cap-01.md'), '# Spec 1\n', 'utf8');
      await installFramework({ targetDir: dir, sourceRoot: REPO_ROOT, agents: ['claude'], hmac: true, yes: true });
      // Configure fast null coverage/mutation commands so 5 gates run in <2s while exercising drift + ADRs + receipts
      const cfgPath = path.join(dir, '.agent/sealit-config.json');
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      cfg.archlens.enabled = false;
      cfg.modules[0].commands = { lint: null, build: null, test: null, coverage: null, coverageFile: null, mutation: null };
      cfg.modules[0].thresholds = { diffCoverage: null, mutationScore: null };
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');

      // Disable local hooks to simulate pure server-side GitHub/GitLab merges
      fs.mkdirSync(path.join(dir, '.git/nohooks'), { recursive: true });
      gitOk(dir, 'config', 'core.hooksPath', '.git/nohooks');
      gitOk(dir, 'config', 'commit.gpgsign', 'false');
      // Seed a removable non-governance file on develop so one parallel branch exercises treeDelta file deletion (meta === null)
      fs.writeFileSync(path.join(dir, 'OBSOLETE.txt'), 'remove me\n', 'utf8');
      gitOk(dir, 'add', '-A');
      gitOk(dir, 'commit', '-qm', 'chore: adopt sealit v0.2.0');
      gitOk(dir, 'branch', '-f', 'main', 'develop');
      const initialDevelop = gitOk(dir, 'rev-parse', 'develop');
      assert.equal(fs.existsSync(path.join(dir, 'docs/AUDIT_CHAIN.jsonl')), false, 'Fresh init must not create legacy AUDIT_CHAIN.jsonl');

      // 3. Cut parallel branches from the SAME initial develop commit (2 of them also author & sign ADRs!),
      // plus feat/p6-rebase (for Row 3 rebase test) and feat/stale-revert-attack (for BLK-2 stale-receipt revert test).
      gitOk(dir, 'checkout', '-q', 'develop');
      const p6StaleTip = await sealBranch(dir, 'feat/p6-rebase', 'mod-6.mjs', 'export const v6 = 6;\n');
      gitOk(dir, 'checkout', '-q', 'develop');
      const staleBranch = 'feat/stale-revert-attack';
      const staleTip = await sealBranch(dir, staleBranch, 'stale-only.mjs', 'export const stale = 1;\n');

      const branches = ['feat/p1', 'feat/p2', 'feat/p3', 'feat/p4', 'feat/p5'];
      for (let i = 0; i < branches.length; i++) {
        const br = branches[i];
        gitOk(dir, 'checkout', '-q', 'develop');
        assert.equal(gitOk(dir, 'rev-parse', 'HEAD'), initialDevelop);
        const begun = await runCLI(['begin', '--branch', br, '--base', 'develop', '--checkout', '--title', `slice ${i + 1}`], null, dir, { isTTY: false });
        assert.equal(begun.success, true, begun.error);
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src', `mod-${i + 1}.mjs`), `export const v${i + 1} = ${i + 1};\n`, 'utf8');
        if (i === 4) fs.unlinkSync(path.join(dir, 'OBSOLETE.txt'));

        if (i === 1 || i === 3) {
          // Author a spec file + ADR on two parallel branches; verify collision-free IDs and untouched PRODUCT.md
          const specRel = `docs/specs/slice-${i + 1}.md`;
          fs.writeFileSync(path.join(dir, specRel), `# Slice ${i + 1} Spec\n`, 'utf8');
          const adrRes = createADR({ title: `Slice ${i + 1} Architecture`, scope: 'product', ticket: `L-${i + 1}`, files: [specRel], repoRoot: dir });
          assert.match(adrRes.id, /^ADR-\d{8}-[0-9a-f]{6}$/, `Expected collision-free ADR ID, got ${adrRes.id}`);
          const decRes = decideADR({ adrId: adrRes.id, status: 'approve', reviewer: '@lead', reason: 'Approved', repoRoot: dir });
          assert.equal(decRes.success, true, decRes.error);
          assert.equal(git(dir, 'diff', '--name-only', 'PRODUCT.md').stdout.trim(), '', 'PRODUCT.md must not be rewritten by createADR/decideADR');
        }

        gitOk(dir, 'add', '-A');
        gitOk(dir, 'commit', '-qm', `feat: slice ${i + 1}`);
        const gated = await runCLI(['gate', '--no-cache'], null, dir, { isTTY: false });
        assert.equal(gated.success, true, JSON.stringify(gated.gate));
        const sealed = await runCLI(['review', 'record', '--verdict', 'approve', '--reviewer', '@lead', '--commit'], null, dir, { isTTY: false });
        assert.equal(sealed.success, true, sealed.error);
      }

      // 4. Merge all 5 branches in shuffled order [p3 (--no-ff), p1 (--squash + delete branch!), p4 (--no-ff, has ADR), p5 (--squash), p2 (--squash, has ADR)]
      // with ZERO branch updates, ZERO re-gates, ZERO merge drivers, and ZERO conflicts!
      const mergeOrder = [
        { branch: 'feat/p3', mode: 'merge' },
        { branch: 'feat/p1', mode: 'squash', deleteBranchAfterSquash: true },
        { branch: 'feat/p4', mode: 'merge' },
        { branch: 'feat/p5', mode: 'squash', deleteBranchAfterSquash: true },
        { branch: 'feat/p2', mode: 'squash', deleteBranchAfterSquash: true }
      ];

      for (const step of mergeOrder) {
        gitOk(dir, 'checkout', '-q', 'develop');
        if (step.mode === 'merge') {
          const m = git(dir, 'merge', '--no-ff', '-m', `Merge ${step.branch}`, step.branch);
          assert.equal(m.status, 0, `Server merge of ${step.branch} conflicted: ${m.stdout}\n${m.stderr}`);
        } else {
          const sq = git(dir, 'merge', '--squash', step.branch);
          assert.equal(sq.status, 0, `Server squash of ${step.branch} conflicted: ${sq.stdout}\n${sq.stderr}`);
          gitOk(dir, 'commit', '-qm', `Squash ${step.branch}`);
          if (step.deleteBranchAfterSquash) {
            const branchHeadBeforeDelete = gitOk(dir, 'rev-parse', `${step.branch}~1`);
            gitOk(dir, 'branch', '-D', step.branch);
            gitOk(dir, 'reflog', 'expire', '--expire=now', '--expire-unreachable=now', '--all');
            gitOk(dir, 'gc', '--prune=now', '-q');
            assert.notEqual(git(dir, 'cat-file', '-e', branchHeadBeforeDelete).status, 0, 'Expected squashed PR commit to be unreachable after reflog expire + gc');
          }
        }
        const devTip = gitOk(dir, 'rev-parse', 'develop');
        const ver = verifyGateReceipt({ headSha: devTip, repoRoot: dir });
        assert.equal(ver.valid, true, `develop failed receipt verification after ${step.mode} of ${step.branch}: ${ver.reason}`);
      }

      // 5. Release merge of develop -> main (whose tip is a stale-branch squash merge!) ALSO verifies cleanly!
      gitOk(dir, 'checkout', '-q', 'main');
      gitOk(dir, 'merge', '--no-ff', '-m', 'Merge pull request from develop', 'develop');
      const mainTip = gitOk(dir, 'rev-parse', 'main');
      const mainVer = verifyGateReceipt({ headSha: mainTip, repoRoot: dir });
      assert.equal(mainVer.valid, true, `main release merge failed verification: ${mainVer.reason}`);

      // MIN-7 (Row 3): `git rebase develop` on a stale v0.2.0 per-record sealed branch completes with ZERO conflicts,
      // invalidates the old commit-bound receipt until re-sealed, and verifies cleanly once re-gated & re-sealed!
      assert.equal(verifyGateReceipt({ headSha: p6StaleTip, branch: 'feat/p6-rebase', baseBranch: 'develop', repoRoot: dir }).valid, true);
      const resumeP6 = await runCLI(['begin', '--branch', 'feat/p6-rebase', '--base', 'develop', '--checkout', '--title', 'feat/p6-rebase'], null, dir, { isTTY: false });
      assert.equal(resumeP6.success, true, resumeP6.error);
      assert.equal(gitOk(dir, 'rev-parse', 'HEAD'), p6StaleTip);
      const v2Rebase = git(dir, 'rebase', 'develop');
      assert.equal(v2Rebase.status, 0, `Expected conflict-free rebase with per-record audit store: ${v2Rebase.stderr}\n${v2Rebase.stdout}`);
      const p6RebasedTip = gitOk(dir, 'rev-parse', 'HEAD');
      assert.notEqual(p6RebasedTip, p6StaleTip);
      assert.equal(
        verifyGateReceipt({ headSha: p6RebasedTip, branch: 'feat/p6-rebase', baseBranch: 'develop', repoRoot: dir }).valid,
        false,
        'Rebased branch tip must require re-gating and re-sealing because headSha and combined content tree changed'
      );
      const p6Regated = await runCLI(['gate', '--no-cache'], null, dir, { isTTY: false });
      assert.equal(p6Regated.success, true, JSON.stringify(p6Regated.gate));
      const p6Resealed = await runCLI(['review', 'record', '--verdict', 'approve', '--reviewer', '@lead', '--commit'], null, dir, { isTTY: false });
      assert.equal(p6Resealed.success, true, p6Resealed.error);
      assert.equal(
        verifyGateReceipt({ headSha: gitOk(dir, 'rev-parse', 'HEAD'), branch: 'feat/p6-rebase', baseBranch: 'develop', repoRoot: dir }).valid,
        true
      );

      // 6. Tamper tests (O1 / B6 & BLK-2):
      // (a) BLK-2: Single-parent commit on top of advanced develop reverting concurrent develop files back to an older stale receipt's treeSha MUST fail!
      // Craft single-parent commit parented on current develop whose tree reverts develop's mod-1..mod-5 back to staleTip's content tree while keeping develop's audit records
      gitOk(dir, 'checkout', '-q', '-b', 'feat/drop-concurrent', 'develop');
      for (const f of ['mod-1.mjs', 'mod-2.mjs', 'mod-3.mjs', 'mod-4.mjs', 'mod-5.mjs']) {
        fs.rmSync(path.join(dir, 'src', f), { force: true });
      }
      fs.rmSync(path.join(dir, 'docs/specs/slice-2.md'), { force: true });
      fs.rmSync(path.join(dir, 'docs/specs/slice-4.md'), { force: true });
      for (const adrF of fs.readdirSync(path.join(dir, 'docs/adr'))) {
        if (adrF !== 'ADR-001-adopt-sealit-verification-kernel.md') fs.rmSync(path.join(dir, 'docs/adr', adrF), { force: true });
      }
      fs.writeFileSync(path.join(dir, 'src/stale-only.mjs'), 'export const stale = 1;\n', 'utf8');
      // Copy staleTip's audit record file into working tree so its receipt is present
      const staleRecRel = gitOk(dir, 'diff-tree', '--no-commit-id', '--name-only', '-r', staleTip).split('\n').find((p) => p.startsWith('docs/audit/records/'));
      const staleRecContent = gitOk(dir, 'show', `${staleTip}:${staleRecRel}`);
      fs.mkdirSync(path.dirname(path.join(dir, staleRecRel)), { recursive: true });
      fs.writeFileSync(path.join(dir, staleRecRel), `${staleRecContent}\n`, 'utf8');
      gitOk(dir, 'add', '-A');
      gitOk(dir, 'commit', '-qm', 'evil: revert concurrent develop commits to match stale receipt treeSha');
      const dropVer = verifyGateReceipt({ headSha: gitOk(dir, 'rev-parse', 'HEAD'), branch: staleBranch, baseBranch: 'develop', repoRoot: dir });
      assert.equal(dropVer.valid, false, 'Stale receipt treeSha match must not allow dropping concurrent base-branch commits');

      // (b) B6: Deleting OR editing an existing audit record file EVEN WITH a freshly issued receipt for the branch MUST fail ledger continuity!
      const recDir = path.join(dir, 'docs/audit/records');
      const walkJson = (d) =>
        fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walkJson(path.join(d, e.name)) : e.name.endsWith('.json') ? [path.join(d, e.name)] : []));
      gitOk(dir, 'checkout', '-q', 'develop');
      const recordFiles = walkJson(recDir);
      assert.ok(recordFiles.length >= 5, `Expected >=5 per-file records, found ${recordFiles.length}`);

      // Case 1: Delete historical record file + seal a new receipt -> verifyGateReceipt rejects truncation!
      const begunDel = await runCLI(['begin', '--branch', 'feat/tamper-delete', '--base', 'develop', '--checkout', '--title', 'tamper del'], null, dir, { isTTY: false });
      assert.equal(begunDel.success, true);
      fs.unlinkSync(recordFiles[0]);
      fs.writeFileSync(path.join(dir, 'src/legit.mjs'), 'export const l = 1;\n', 'utf8');
      gitOk(dir, 'add', '-A');
      gitOk(dir, 'commit', '-qm', 'attack: delete historical record');
      assert.equal(checkSpecDrift({ baseBranch: 'develop', repoRoot: dir }).passed, false, 'Deleting an audit record file must fail drift');
      // Even if attacker bypasses gate by writing fake passing lastGate + issuing real receipt, verifyGateReceipt catches deleted record!
      const delHead = gitOk(dir, 'rev-parse', 'HEAD');
      const sessStorePath = path.join(dir, '.agent/.sealit-session.json');
      const sessStore = JSON.parse(fs.readFileSync(sessStorePath, 'utf8'));
      const delSessId = sessStore.activeSessionId;
      const { computeContentTreeSha } = await import('../../.agent/scripts/lib/git.mjs');
      const { computeAlignmentHashes } = await import('../../.agent/scripts/lib/drift.mjs');
      const { issueGateReceipt } = await import('../../.agent/scripts/lib/receipt.mjs');
      sessStore.sessions[delSessId].peerReview = { verdict: 'approve', reviewer: '@lead', headSha: delHead, recordedAt: new Date().toISOString() };
      sessStore.sessions[delSessId].lastGate = { passed: true, headSha: delHead, treeSha: computeContentTreeSha(delHead, dir), mode: 'code', ...computeAlignmentHashes({ sha: delHead, repoRoot: dir }), modules: [], measuredAt: new Date().toISOString() };
      fs.writeFileSync(sessStorePath, JSON.stringify(sessStore, null, 2));
      assert.equal(issueGateReceipt({ repoRoot: dir }).success, true);
      gitOk(dir, 'add', 'docs/audit/records');
      gitOk(dir, 'commit', '-qm', 'attack: seal over deleted historical record');
      const delVer = verifyGateReceipt({ headSha: gitOk(dir, 'rev-parse', 'HEAD'), branch: 'feat/tamper-delete', baseBranch: 'develop', repoRoot: dir });
      assert.equal(delVer.valid, false);
      assert.match(delVer.reason, /historical records from base commit were truncated or rewritten/i);

      // Case 2: Modify historical record file (with recomputed recordHash!) + seal a new receipt -> verifyGateReceipt rejects rewrite!
      gitOk(dir, 'checkout', '-q', 'develop');
      const targetRecPath = walkJson(recDir)[0];
      const begunMod = await runCLI(['begin', '--branch', 'feat/tamper-edit', '--base', 'develop', '--checkout', '--title', 'tamper edit'], null, dir, { isTTY: false });
      assert.equal(begunMod.success, true);
      const parsedRec = JSON.parse(fs.readFileSync(targetRecPath, 'utf8'));
      parsedRec.metadata = { ...parsedRec.metadata, reviewer: '@rewritten' };
      parsedRec.recordHash = calculateStandaloneRecordHash(parsedRec);
      fs.writeFileSync(targetRecPath, JSON.stringify(parsedRec, null, 2) + '\n', 'utf8');
      gitOk(dir, 'add', '-A');
      gitOk(dir, 'commit', '-qm', 'attack: edit historical record with valid hash');
      const modHead = gitOk(dir, 'rev-parse', 'HEAD');
      const modStore = JSON.parse(fs.readFileSync(sessStorePath, 'utf8'));
      const modSessId = modStore.activeSessionId;
      modStore.sessions[modSessId].peerReview = { verdict: 'approve', reviewer: '@lead', headSha: modHead, recordedAt: new Date().toISOString() };
      modStore.sessions[modSessId].lastGate = { passed: true, headSha: modHead, treeSha: computeContentTreeSha(modHead, dir), mode: 'code', ...computeAlignmentHashes({ sha: modHead, repoRoot: dir }), modules: [], measuredAt: new Date().toISOString() };
      fs.writeFileSync(sessStorePath, JSON.stringify(modStore, null, 2));
      assert.equal(issueGateReceipt({ repoRoot: dir }).success, true);
      gitOk(dir, 'add', 'docs/audit/records');
      gitOk(dir, 'commit', '-qm', 'attack: seal over edited historical record');
      const modVer = verifyGateReceipt({ headSha: gitOk(dir, 'rev-parse', 'HEAD'), branch: 'feat/tamper-edit', baseBranch: 'develop', repoRoot: dir });
      assert.equal(modVer.valid, false);
      assert.match(modVer.reason, /historical records from base commit were truncated or rewritten/i);

      // (c) BLK-4: checkpointAuditChain on a per-record repo is a safe no-op and never corrupts verifyAuditChain
      gitOk(dir, 'checkout', '-q', 'develop');
      const cpNoop = checkpointAuditChain({ keep: 1, write: true, repoRoot: dir });
      assert.equal(cpNoop.success, true);
      assert.equal(cpNoop.written, false);
      assert.equal(fs.existsSync(path.join(dir, 'docs/AUDIT_CHAIN.jsonl')), false);
      assert.equal(verifyAuditChain(dir).valid, true);
    });
  });

  it('O1 Migration & O4 Base-Tip Collision: audit migrate freezes AUDIT_CHAIN.jsonl cleanly, and base-tip ADR ID collisions are caught before branch update', async () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    await withoutReceiptEnv(async () => {
      process.env.SEALIT_RECEIPT_KEY = 'mig-test-key';
      try {
        fs.mkdirSync(path.join(dir, '.git/nohooks'), { recursive: true });
        gitOk(dir, 'config', 'core.hooksPath', '.git/nohooks');
        gitOk(dir, 'config', 'commit.gpgsign', 'false');
        fs.mkdirSync(path.join(dir, '.agent'), { recursive: true });
        fs.writeFileSync(
          path.join(dir, '.agent/sealit-config.json'),
          JSON.stringify({
            version: '0.1.0',
            archlens: { enabled: false, policyPath: '.archlens/policy.json' },
            modules: [{ name: 'root', path: '.', commands: {}, thresholds: { diffCoverage: null, mutationScore: null } }],
            exemptions: []
          }, null, 2) + '\n',
          'utf8'
        );
        appendAuditRecord({ event: 'BOOTSTRAP', metadata: { leg: 1 }, repoRoot: dir });
        gitOk(dir, 'add', '-A');
        gitOk(dir, 'commit', '-qm', 'chore: legacy base');

        // Migrate legacy AUDIT_CHAIN.jsonl to per-record files
        const mig = await runCLI(['audit', 'migrate', '--write', '--force'], null, dir, { isTTY: false });
        assert.equal(mig.success, true, mig.error);
        // BLK-4: checkpoint --write on a migrated frozen repo must NOT unfreeze AUDIT_CHAIN.jsonl
        const cpFrozen = checkpointAuditChain({ keep: 0, write: true, repoRoot: dir });
        assert.equal(cpFrozen.success, true);
        assert.equal(cpFrozen.written, false);
        gitOk(dir, 'add', '-A');
        gitOk(dir, 'commit', '-qm', 'chore(audit): freeze legacy chain and migrate to records');
        assert.equal(verifyAuditChain(dir).valid, true);

        // Migrating an empty tracked AUDIT_CHAIN.jsonl must NOT delete the file and trigger SPEC_DELETED
        const emptyChainRepo = createTempGitRepo();
        cleanups.push(emptyChainRepo.cleanup);
        fs.mkdirSync(path.join(emptyChainRepo.dir, 'docs'), { recursive: true });
        fs.writeFileSync(path.join(emptyChainRepo.dir, 'docs/AUDIT_CHAIN.jsonl'), '', 'utf8');
        gitOk(emptyChainRepo.dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
        gitOk(emptyChainRepo.dir, 'commit', '-qm', 'chore: empty tracked ledger');
        gitOk(emptyChainRepo.dir, 'checkout', '-q', '-b', 'chore/mig-empty', 'develop');
        const migEmpty = await runCLI(['audit', 'migrate', '--write', '--force'], null, emptyChainRepo.dir, { isTTY: false });
        assert.equal(migEmpty.success, true);
        assert.equal(checkSpecDrift({ baseBranch: 'develop', repoRoot: emptyChainRepo.dir }).passed, true, 'Migrating empty AUDIT_CHAIN.jsonl must not trigger SPEC_DELETED');

        // Two branches force explicit duplicate ADR ID 'ADR-077' from the same merge-base
        const baseBeforeC = gitOk(dir, 'rev-parse', 'develop');
        gitOk(dir, 'checkout', '-q', '-b', 'feat/adr-c', baseBeforeC);
        fs.mkdirSync(path.join(dir, 'docs/specs'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'docs/specs/c.md'), '# C\n', 'utf8');
        createADR({ id: 'ADR-077', title: 'C explicit', scope: 'product', files: ['docs/specs/c.md'], repoRoot: dir });
        decideADR({ adrId: 'ADR-077', status: 'approve', reviewer: '@lead', repoRoot: dir });
        gitOk(dir, 'add', '-A');
        gitOk(dir, 'commit', '-qm', 'docs: C ADR-077');

        // Merge C into develop FIRST, then branch D at baseBeforeC creates ADR-077 in uncommitted working tree (HEAD === mergeBase, B5)!
        gitOk(dir, 'checkout', '-q', 'develop');
        gitOk(dir, 'merge', '--no-ff', '-m', 'Merge C', 'feat/adr-c');

        gitOk(dir, 'checkout', '-q', '-b', 'feat/adr-d', baseBeforeC);
        fs.mkdirSync(path.join(dir, 'docs/specs'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'docs/specs/d.md'), '# D\n', 'utf8');
        createADR({ id: 'ADR-077', title: 'D explicit', scope: 'product', files: ['docs/specs/d.md'], repoRoot: dir });
        decideADR({ adrId: 'ADR-077', status: 'approve', reviewer: '@lead', repoRoot: dir });

        // B5: Even BEFORE committing on D (when HEAD === baseBeforeC === mergeBase), worktree checkSpecDrift MUST catch ADR_ID_COLLISION against develop tip!
        const uncommittedDriftD = checkSpecDrift({ baseBranch: 'develop', repoRoot: dir });
        assert.equal(uncommittedDriftD.passed, false, 'Uncommitted worktree drift at HEAD === mergeBase must still detect base-tip ADR_ID_COLLISION');
        assert.ok(uncommittedDriftD.triggers.some((t) => t.type === 'ADR_ID_COLLISION'));

        gitOk(dir, 'add', '-A');
        gitOk(dir, 'commit', '-qm', 'docs: D ADR-077');

        // Switch to D WITHOUT updating from develop -> committed checkSpecDrift also catches ADR_ID_COLLISION against develop tip!
        const driftD = checkSpecDrift({ baseBranch: 'develop', repoRoot: dir });
        assert.equal(driftD.passed, false);
        assert.ok(driftD.triggers.some((t) => t.type === 'ADR_ID_COLLISION'), `Expected ADR_ID_COLLISION against base tip, got: ${JSON.stringify(driftD)}`);
      } finally {
        delete process.env.SEALIT_RECEIPT_KEY;
      }
    });
  });

  it('v0.4.0 18-cell Regression Matrix: {merge, squash, rebase} x {fresh, stale, migrated} x {JSONL, per-record} all verify on main while evil rebase fails closed', async () => {
    for (const storeKind of ['JSONL', 'per-record']) {
      for (const ageKind of ['fresh', 'stale', 'migrated']) {
        for (const mergeKind of ['merge', 'squash', 'rebase']) {
          const label = `${mergeKind} x ${ageKind} x ${storeKind}`;
          const { dir, cleanup } = createTempGitRepo({ withDevelop: false });
          cleanups.push(cleanup);

          await withoutReceiptEnv(async () => {
            process.env.SEALIT_RECEIPT_KEY = `matrix-key-${storeKind}`;
            try {
              fs.mkdirSync(path.join(dir, '.git/nohooks'), { recursive: true });
              gitOk(dir, 'config', 'core.hooksPath', '.git/nohooks');
              gitOk(dir, 'config', 'commit.gpgsign', 'false');

              fs.mkdirSync(path.join(dir, '.agent'), { recursive: true });
              fs.writeFileSync(
                path.join(dir, '.agent/sealit-config.json'),
                JSON.stringify(
                  {
                    version: '0.1.0',
                    level: 3,
                    branching: 'trunk',
                    archlens: { enabled: false, policyPath: '.archlens/policy.json' },
                    modules: [{ name: 'root', path: '.', commands: {}, thresholds: { diffCoverage: null, mutationScore: null } }],
                    exemptions: []
                  },
                  null,
                  2
                ) + '\n',
                'utf8'
              );
              if (storeKind === 'JSONL') {
                appendAuditRecord({ event: 'BOOTSTRAP', metadata: { store: 'jsonl' }, repoRoot: dir });
                appendAuditRecord({ event: 'SEED_2', metadata: { store: 'jsonl-2' }, repoRoot: dir });
                setMergeDriver(dir, true);
              } else {
                fs.mkdirSync(path.join(dir, 'docs/audit/records'), { recursive: true });
                fs.writeFileSync(path.join(dir, 'docs/audit/records/.gitkeep'), '', 'utf8');
                if (ageKind === 'migrated') {
                  // Start as legacy JSONL so `migrated x per-record` exercises `audit migrate --write` EPOCH_CHECKPOINT!
                  fs.rmSync(path.join(dir, 'docs/audit/records'), { recursive: true, force: true });
                  appendAuditRecord({ event: 'BOOTSTRAP', metadata: { preMigrate: 1 }, repoRoot: dir });
                  appendAuditRecord({ event: 'PRE_MIG_2', metadata: { preMigrate: 2 }, repoRoot: dir });
                }
              }
              gitOk(dir, 'add', '-A');
              gitOk(dir, 'commit', '-qm', 'chore: matrix baseline');
              const m0 = gitOk(dir, 'rev-parse', 'main');

              // Build a multi-commit feature branch (2 commits editing the SAME file!) from m0
              const begun = await runCLI(['begin', '--branch', 'feat/target', '--base', 'main', '--checkout', '--title', label], null, dir, { isTTY: false });
              assert.equal(begun.success, true, `${label}: ${begun.error}`);
              fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
              fs.writeFileSync(path.join(dir, 'src/feature.mjs'), 'export const step = 1;\n', 'utf8');
              gitOk(dir, 'add', 'src/feature.mjs');
              gitOk(dir, 'commit', '-qm', 'feat: step 1');
              fs.writeFileSync(path.join(dir, 'src/feature.mjs'), 'export const step = 2;\n', 'utf8');
              if (ageKind === 'migrated') {
                if (storeKind === 'per-record') {
                  const mig = await runCLI(['audit', 'migrate', '--write', '--force'], null, dir, { isTTY: false });
                  assert.equal(mig.success, true, `${label}: ${mig.error}`);
                } else {
                  const cp = checkpointAuditChain({ keep: 0, write: true, repoRoot: dir });
                  assert.equal(cp.success, true, `${label}: ${cp.error}`);
                }
              }
              gitOk(dir, 'add', '-A');
              gitOk(dir, 'commit', '-qm', 'feat: step 2');
              const gated = await runCLI(['gate', '--no-cache'], null, dir, { isTTY: false });
              assert.equal(gated.success, true, `${label}: ${JSON.stringify(gated.gate)}`);
              const sealed = await runCLI(['review', 'record', '--verdict', 'approve', '--reviewer', '@lead', '--commit'], null, dir, { isTTY: false });
              assert.equal(sealed.success, true, `${label}: ${sealed.error}`);

              if (ageKind === 'stale') {
                // Advance main concurrently via another sealed branch
                gitOk(dir, 'checkout', '-q', 'main');
                assert.equal(gitOk(dir, 'rev-parse', 'HEAD'), m0);
                await runCLI(['begin', '--branch', 'feat/other', '--base', 'main', '--checkout', '--title', 'concurrent'], null, dir, { isTTY: false });
                fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
                fs.writeFileSync(path.join(dir, 'src/concurrent.mjs'), 'export const other = true;\n', 'utf8');
                gitOk(dir, 'add', 'src/concurrent.mjs');
                gitOk(dir, 'commit', '-qm', 'feat: concurrent');
                assert.equal((await runCLI(['gate', '--no-cache'], null, dir, { isTTY: false })).success, true);
                assert.equal((await runCLI(['review', 'record', '--verdict', 'approve', '--reviewer', '@lead', '--commit'], null, dir, { isTTY: false })).success, true);
                gitOk(dir, 'checkout', '-q', 'main');
                gitOk(dir, 'merge', '--no-ff', '-qm', 'Merge feat/other', 'feat/other');
                assert.notEqual(gitOk(dir, 'rev-parse', 'main'), m0);
              }

              // Integrate feat/target into main via mergeKind WITHOUT re-gating!
              gitOk(dir, 'checkout', '-q', 'main');
              if (mergeKind === 'merge') {
                gitOk(dir, 'merge', '--no-ff', '-qm', `Merge (${label})`, 'feat/target');
              } else if (mergeKind === 'squash') {
                gitOk(dir, 'merge', '--squash', 'feat/target');
                gitOk(dir, 'commit', '-qm', `Squash (${label})`);
              } else {
                // Simulate GitHub "Rebase and merge": rebase feat/target commits onto main with fresh committer date & fast-forward main
                gitOk(dir, 'checkout', '-q', 'feat/target');
                if (ageKind === 'stale') {
                  gitOk(dir, 'rebase', 'main');
                } else {
                  gitOk(dir, 'rebase', '--force-rebase', 'main');
                }
                gitOk(dir, 'checkout', '-q', 'main');
                gitOk(dir, 'merge', '--ff-only', 'feat/target');
              }

              const mainTip = gitOk(dir, 'rev-parse', 'main');
              const ver = verifyGateReceipt({ headSha: mainTip, repoRoot: dir });
              assert.equal(ver.valid, true, `Matrix cell [${label}] failed verification: ${ver.reason}`);

              if (storeKind === 'per-record' && ageKind === 'stale' && mergeKind === 'rebase') {
                // Evil tamper check: injecting an unapproved file into the rebased tip on main MUST fail closed!
                gitOk(dir, 'reset', '-q', '--hard', 'HEAD~1');
                fs.writeFileSync(path.join(dir, 'src/evil.mjs'), 'export const pwn = true;\n', 'utf8');
                gitOk(dir, 'add', 'src/evil.mjs');
                gitOk(dir, 'commit', '--amend', '-qm', 'feat: step 2 + evil');
                gitOk(dir, 'cherry-pick', mainTip);
                const evilVer = verifyGateReceipt({ headSha: gitOk(dir, 'rev-parse', 'main'), repoRoot: dir });
                assert.equal(evilVer.valid, false, 'Evil modified rebase commit must fail receipt verification');

                // SPEC-BLK-03: 2-commit multi-file rebase (Commit 1 touches a.mjs, Commit 2 touches b.mjs) where Commit 1 (hop=0!) injects evil2.mjs MUST ALSO fail closed!
                gitOk(dir, 'reset', '-q', '--hard', m0);
                await runCLI(['begin', '--branch', 'feat/multi-file', '--base', 'main', '--checkout', '--title', 'multi'], null, dir, { isTTY: false });
                fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
                fs.writeFileSync(path.join(dir, 'src/a.mjs'), 'export const a = 1;\n', 'utf8');
                gitOk(dir, 'add', 'src/a.mjs');
                gitOk(dir, 'commit', '-qm', 'feat: commit 1 a.mjs');
                fs.writeFileSync(path.join(dir, 'src/b.mjs'), 'export const b = 2;\n', 'utf8');
                gitOk(dir, 'add', 'src/b.mjs');
                gitOk(dir, 'commit', '-qm', 'feat: commit 2 b.mjs');
                assert.equal((await runCLI(['gate', '--no-cache'], null, dir, { isTTY: false })).success, true);
                const mfSealed = await runCLI(['review', 'record', '--verdict', 'approve', '--reviewer', '@lead', '--commit'], null, dir, { isTTY: false });
                assert.equal(mfSealed.success, true);
                const mfRecTip = gitOk(dir, 'rev-parse', 'HEAD');
                const mfC2 = gitOk(dir, 'rev-parse', 'HEAD~1');
                const mfC1 = gitOk(dir, 'rev-parse', 'HEAD~2');

                // Evil rebase onto main: tamper Commit 1 to inject src/evil2.mjs, then cherry-pick Commit 2 and the receipt commit!
                gitOk(dir, 'checkout', '-q', 'main');
                gitOk(dir, 'cherry-pick', mfC1);
                fs.writeFileSync(path.join(dir, 'src/evil2.mjs'), 'export const pwn2 = true;\n', 'utf8');
                gitOk(dir, 'add', 'src/evil2.mjs');
                gitOk(dir, 'commit', '--amend', '-qm', 'feat: commit 1 + evil2');
                gitOk(dir, 'cherry-pick', mfC2);
                gitOk(dir, 'cherry-pick', mfRecTip);
                assert.equal(verifyGateReceipt({ headSha: gitOk(dir, 'rev-parse', 'main'), repoRoot: dir }).valid, false, 'Evil injection in Commit 1 of multi-file rebase must fail verification');
              }
            } finally {
              delete process.env.SEALIT_RECEIPT_KEY;
            }
          });
        }
      }
    }
  });

  it('v0.4.0 (SPEC-BLK-03b): rejects evil Commit-1 injection on a stale 2-file branch rebased onto a single-parent squashed main commit', async () => {
    const { dir, cleanup } = createTempGitRepo({ withDevelop: false });
    cleanups.push(cleanup);

    await withoutReceiptEnv(async () => {
      process.env.SEALIT_RECEIPT_KEY = 'blk03b-key';
      try {
        fs.mkdirSync(path.join(dir, '.git/nohooks'), { recursive: true });
        gitOk(dir, 'config', 'core.hooksPath', '.git/nohooks');
        gitOk(dir, 'config', 'commit.gpgsign', 'false');
        fs.mkdirSync(path.join(dir, '.agent'), { recursive: true });
        fs.mkdirSync(path.join(dir, 'docs/audit/records'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'docs/audit/records/.gitkeep'), '', 'utf8');
        fs.writeFileSync(
          path.join(dir, '.agent/sealit-config.json'),
          JSON.stringify({
            version: '0.1.0', level: 3, branching: 'trunk',
            archlens: { enabled: false, policyPath: '.archlens/policy.json' },
            modules: [{ name: 'root', path: '.', commands: {}, thresholds: { diffCoverage: null, mutationScore: null } }],
            exemptions: []
          }, null, 2) + '\n',
          'utf8'
        );
        gitOk(dir, 'add', '-A');
        gitOk(dir, 'commit', '-qm', 'chore: m0');
        const m0 = gitOk(dir, 'rev-parse', 'main');

        // 1. Cut 2-file branch feat/multi at m0 (Commit 1: a.mjs, Commit 2: b.mjs) and seal it
        await runCLI(['begin', '--branch', 'feat/multi', '--base', 'main', '--checkout', '--title', 'multi'], null, dir, { isTTY: false });
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src/a.mjs'), 'export const a = 1;\n', 'utf8');
        gitOk(dir, 'add', 'src/a.mjs');
        gitOk(dir, 'commit', '-qm', 'feat: commit 1 a.mjs');
        fs.writeFileSync(path.join(dir, 'src/b.mjs'), 'export const b = 2;\n', 'utf8');
        gitOk(dir, 'add', 'src/b.mjs');
        gitOk(dir, 'commit', '-qm', 'feat: commit 2 b.mjs');
        assert.equal((await runCLI(['gate', '--no-cache'], null, dir, { isTTY: false })).success, true);
        assert.equal((await runCLI(['review', 'record', '--verdict', 'approve', '--reviewer', '@lead', '--commit'], null, dir, { isTTY: false })).success, true);
        const recTip = gitOk(dir, 'rev-parse', 'HEAD');
        const c2 = gitOk(dir, 'rev-parse', 'HEAD~1');
        const c1 = gitOk(dir, 'rev-parse', 'HEAD~2');

        // 2. Advance main from m0 -> m1 via a single-parent SQUASH carrying a committed foreign receipt R_other
        gitOk(dir, 'checkout', '-q', 'main');
        assert.equal(gitOk(dir, 'rev-parse', 'HEAD'), m0);
        await runCLI(['begin', '--branch', 'feat/other-sq', '--base', 'main', '--checkout', '--title', 'other'], null, dir, { isTTY: false });
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src/other.mjs'), 'export const o = 1;\n', 'utf8');
        gitOk(dir, 'add', 'src/other.mjs');
        gitOk(dir, 'commit', '-qm', 'feat: other');
        assert.equal((await runCLI(['gate', '--no-cache'], null, dir, { isTTY: false })).success, true);
        assert.equal((await runCLI(['review', 'record', '--verdict', 'approve', '--reviewer', '@lead', '--commit'], null, dir, { isTTY: false })).success, true);
        gitOk(dir, 'checkout', '-q', 'main');
        gitOk(dir, 'merge', '--squash', 'feat/other-sq');
        gitOk(dir, 'commit', '-qm', 'Squash feat/other-sq onto main');
        const m1 = gitOk(dir, 'rev-parse', 'main');
        assert.equal(verifyGateReceipt({ headSha: m1, repoRoot: dir }).valid, true);

        // 3. Clean rebase of feat/multi onto squashed m1 verifies cleanly
        gitOk(dir, 'checkout', '-q', '-b', 'feat/clean-rb', m1);
        gitOk(dir, 'cherry-pick', c1);
        gitOk(dir, 'cherry-pick', c2);
        gitOk(dir, 'cherry-pick', recTip);
        gitOk(dir, 'checkout', '-q', 'main');
        gitOk(dir, 'merge', '--ff-only', 'feat/clean-rb');
        assert.equal(verifyGateReceipt({ headSha: gitOk(dir, 'rev-parse', 'main'), repoRoot: dir }).valid, true);

        // 4. Evil rebase onto squashed m1: tamper Commit 1 (hop=0!) to inject src/evil2.mjs -> MUST fail closed!
        gitOk(dir, 'reset', '-q', '--hard', m1);
        gitOk(dir, 'cherry-pick', c1);
        fs.writeFileSync(path.join(dir, 'src/evil2.mjs'), 'export const pwn = true;\n', 'utf8');
        gitOk(dir, 'add', 'src/evil2.mjs');
        gitOk(dir, 'commit', '--amend', '-qm', 'feat: commit 1 + evil2');
        gitOk(dir, 'cherry-pick', c2);
        gitOk(dir, 'cherry-pick', recTip);
        assert.equal(
          verifyGateReceipt({ headSha: gitOk(dir, 'rev-parse', 'main'), repoRoot: dir }).valid,
          false,
          'Evil Commit-1 injection on top of single-parent squashed main commit must fail closed'
        );
      } finally {
        delete process.env.SEALIT_RECEIPT_KEY;
      }
    });
  });
});
