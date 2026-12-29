import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTempGitRepo, git, withoutReceiptEnv } from '../helpers/test-harness.mjs';
import { appendAuditRecord, verifyAuditChain } from '../../.agent/scripts/lib/ledger.mjs';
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
      gitOk(dir, 'add', '-A');
      gitOk(dir, 'commit', '-qm', 'chore: adopt sealit v0.2.0');
      gitOk(dir, 'branch', '-f', 'main', 'develop');
      const initialDevelop = gitOk(dir, 'rev-parse', 'develop');
      assert.equal(fs.existsSync(path.join(dir, 'docs/AUDIT_CHAIN.jsonl')), false, 'Fresh init must not create legacy AUDIT_CHAIN.jsonl');

      // 3. Cut 5 parallel branches from the SAME initial develop commit (2 of them also author & sign ADRs!)
      const branches = ['feat/p1', 'feat/p2', 'feat/p3', 'feat/p4', 'feat/p5'];
      for (let i = 0; i < branches.length; i++) {
        const br = branches[i];
        gitOk(dir, 'checkout', '-q', 'develop');
        assert.equal(gitOk(dir, 'rev-parse', 'HEAD'), initialDevelop);
        const begun = await runCLI(['begin', '--branch', br, '--base', 'develop', '--checkout', '--title', `slice ${i + 1}`], null, dir, { isTTY: false });
        assert.equal(begun.success, true, begun.error);
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src', `mod-${i + 1}.mjs`), `export const v${i + 1} = ${i + 1};\n`, 'utf8');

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
            gitOk(dir, 'branch', '-D', step.branch);
            gitOk(dir, 'gc', '--prune=now', '-q');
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

      // 6. Tamper test (O1): editing or deleting an existing audit record file fails verification!
      gitOk(dir, 'checkout', '-q', '-b', 'feat/tamper-record', 'develop');
      const recDir = path.join(dir, 'docs/audit/records');
      const walkJson = (d) =>
        fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walkJson(path.join(d, e.name)) : e.name.endsWith('.json') ? [path.join(d, e.name)] : []));
      const recordFiles = walkJson(recDir);
      assert.ok(recordFiles.length >= 5, `Expected >=5 per-file records, found ${recordFiles.length}`);
      fs.unlinkSync(recordFiles[0]);
      gitOk(dir, 'add', '-A');
      gitOk(dir, 'commit', '-qm', 'attack: delete historical record file');
      const delDrift = checkSpecDrift({ baseBranch: 'develop', repoRoot: dir });
      assert.equal(delDrift.passed, false, 'Deleting an audit record file must fail drift');
      const delVer = verifyGateReceipt({ headSha: gitOk(dir, 'rev-parse', 'HEAD'), branch: 'feat/tamper-record', baseBranch: 'develop', repoRoot: dir });
      assert.equal(delVer.valid, false, 'Deleting an existing audit record must fail verifyGateReceipt');
    });
  });

  it('O1 Migration & O4 Base-Tip Collision: audit migrate freezes AUDIT_CHAIN.jsonl cleanly, and base-tip ADR ID collisions are caught before branch update', async () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    await withoutReceiptEnv(async () => {
      process.env.SEALIT_RECEIPT_KEY = 'migrate-and-collision-secret-0123456789';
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
        gitOk(dir, 'add', '-A');
        gitOk(dir, 'commit', '-qm', 'chore(audit): freeze legacy chain and migrate to records');
        assert.equal(verifyAuditChain(dir).valid, true);

        // Two branches force explicit duplicate ADR ID 'ADR-077' from the same merge-base
        const baseBeforeC = gitOk(dir, 'rev-parse', 'develop');
        gitOk(dir, 'checkout', '-q', '-b', 'feat/adr-c', baseBeforeC);
        fs.mkdirSync(path.join(dir, 'docs/specs'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'docs/specs/c.md'), '# C\n', 'utf8');
        createADR({ id: 'ADR-077', title: 'C explicit', scope: 'product', files: ['docs/specs/c.md'], repoRoot: dir });
        decideADR({ adrId: 'ADR-077', status: 'approve', reviewer: '@lead', repoRoot: dir });
        gitOk(dir, 'add', '-A');
        gitOk(dir, 'commit', '-qm', 'docs: C ADR-077');

        gitOk(dir, 'checkout', '-q', '-b', 'feat/adr-d', baseBeforeC);
        fs.mkdirSync(path.join(dir, 'docs/specs'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'docs/specs/d.md'), '# D\n', 'utf8');
        createADR({ id: 'ADR-077', title: 'D explicit', scope: 'product', files: ['docs/specs/d.md'], repoRoot: dir });
        decideADR({ adrId: 'ADR-077', status: 'approve', reviewer: '@lead', repoRoot: dir });
        gitOk(dir, 'add', '-A');
        gitOk(dir, 'commit', '-qm', 'docs: D ADR-077');

        // Merge C into develop
        gitOk(dir, 'checkout', '-q', 'develop');
        gitOk(dir, 'merge', '--no-ff', '-m', 'Merge C', 'feat/adr-c');

        // Switch to D WITHOUT updating from develop -> checkSpecDrift catches ADR_ID_COLLISION against develop tip!
        gitOk(dir, 'checkout', '-q', 'feat/adr-d');
        const driftD = checkSpecDrift({ baseBranch: 'develop', repoRoot: dir });
        assert.equal(driftD.passed, false);
        assert.ok(driftD.triggers.some((t) => t.type === 'ADR_ID_COLLISION'), `Expected ADR_ID_COLLISION against base tip, got: ${JSON.stringify(driftD)}`);
      } finally {
        delete process.env.SEALIT_RECEIPT_KEY;
      }
    });
  });
});
