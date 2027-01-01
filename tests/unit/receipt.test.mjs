import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createTempGitRepo, git, withoutReceiptEnv } from '../helpers/test-harness.mjs';
import { computeContentTreeSha } from '../../.agent/scripts/lib/git.mjs';
import { computeAlignmentHashes } from '../../.agent/scripts/lib/drift.mjs';
import { verifyMergeGuard } from '../../.agent/scripts/lib/guard.mjs';
import {
  RECEIPT_KEY_FILE,
  calculateRecordHash,
  checkpointAuditChain,
  signReceiptPayload,
  signReceiptSsh,
  verifyReceiptSsh,
  verifyReceiptSignature,
  verifyAuditChainContent,
  readSessionStore,
  loadReceiptKey,
  inspectReceiptKeyStatus,
  appendAuditRecord,
  verifyAuditChain,
  readActiveSession,
  writeActiveSession,
  computeTreeHash,
  readGateCache,
  writeGateCache,
  issueGateReceipt,
  verifyGateReceipt,
  verifyStagedMergeAuditChain
} from '../../.agent/scripts/lib/receipt.mjs';

const cleanups = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()();
});

function seedPassingSession(dir, branch, headSha, mode = 'code') {
  const treeSha = computeContentTreeSha(headSha, dir);
  const { specHash, adrHashes } = computeAlignmentHashes(dir);
  writeActiveSession(dir, (store) => {
    store.activeSessionId = '42';
    store.sessions['42'] = {
      issueId: '42',
      branch,
      baseBranch: 'develop',
      startedAt: '2026-11-16T00:00:00.000Z',
      peerReview:
        mode === 'code'
          ? { verdict: 'approve', reviewer: '@reviewer', headSha, recordedAt: '2026-11-16T00:01:00.000Z' }
          : null,
      lastGate: {
        passed: true,
        headSha,
        treeSha,
        mode,
        specHash,
        adrHashes,
        lintPassed: true,
        buildPassed: true,
        testsPassed: true,
        diffCoveragePct: mode === 'code' ? 94.5 : null,
        mutationPct: mode === 'code' ? 66.0 : null,
        mutationStatus: mode === 'code' ? 'measured' : 'docs-only',
        secretScanPassed: true,
        archPassed: true,
        driftPassed: true,
        measuredAt: '2026-11-16T00:01:00.000Z'
      }
    };
    return store;
  });
}

describe('Ring 1: lib/receipt.mjs', () => {
  it('trims SEALIT_RECEIPT_KEY (and legacy SDLC_RECEIPT_KEY fallback) identically across process.env, .env, and .agent/.receipt-key', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    withoutReceiptEnv(() => {
      fs.mkdirSync(path.join(dir, '.agent'), { recursive: true });
      fs.writeFileSync(path.join(dir, RECEIPT_KEY_FILE), 'my-secret-key\n', { mode: 0o600 });
      const fromFile = loadReceiptKey(dir);

      fs.writeFileSync(path.join(dir, '.env'), 'SEALIT_RECEIPT_KEY=my-secret-key\r\n', 'utf8');
      const fromDotEnv = loadReceiptKey(dir);

      fs.writeFileSync(path.join(dir, '.env'), 'SDLC_RECEIPT_KEY=my-secret-key\r\n', 'utf8');
      const fromLegacyDotEnv = loadReceiptKey(dir);

      process.env.SEALIT_RECEIPT_KEY = '  my-secret-key\r\n';
      const fromEnv = loadReceiptKey(dir);
      delete process.env.SEALIT_RECEIPT_KEY;

      process.env.SDLC_RECEIPT_KEY = '  my-secret-key\r\n';
      const fromLegacyEnv = loadReceiptKey(dir);
      delete process.env.SDLC_RECEIPT_KEY;

      assert.deepEqual(fromFile, Buffer.from('my-secret-key', 'utf8'));
      assert.deepEqual(fromDotEnv, fromFile);
      assert.deepEqual(fromLegacyDotEnv, fromFile);
      assert.deepEqual(fromEnv, fromFile);
      assert.deepEqual(fromLegacyEnv, fromFile);

      fs.unlinkSync(path.join(dir, '.env'));
      const status = inspectReceiptKeyStatus(dir);
      assert.equal(status.source, 'file');
      assert.equal(status.usable, true);
      assert.equal(status.committed, false);
    });
  });

  it('fails closed with RECEIPT_KEY_UNUSABLE when key is committed or when git is missing (never TypeError)', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    withoutReceiptEnv(() => {
      git(dir, 'checkout', '-q', '-b', 'feat/key-test', 'develop');
      fs.writeFileSync(path.join(dir, 'src.mjs'), 'export const a = 1;\n', 'utf8');
      git(dir, 'add', 'src.mjs');
      git(dir, 'commit', '-q', '-m', 'feat: add src');
      const sha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
      seedPassingSession(dir, 'feat/key-test', sha, 'code');

      const okReceipt = issueGateReceipt({ repoRoot: dir });
      assert.equal(okReceipt.success, true);

      // Force-add the generated receipt key into git index
      assert.equal(git(dir, 'add', '-f', RECEIPT_KEY_FILE).status, 0);
      assert.throws(() => loadReceiptKey(dir, { create: true }), (err) => err?.code === 'RECEIPT_KEY_UNUSABLE');

      // issueGateReceipt and verifyGateReceipt return clean failure objects, never TypeError
      git(dir, 'commit', '-q', '-m', 'bad: commit key and audit chain');
      const shaAfterCommit = git(dir, 'rev-parse', 'HEAD').stdout.trim();
      seedPassingSession(dir, 'feat/key-test', shaAfterCommit, 'code');

      const refusedSign = issueGateReceipt({ repoRoot: dir });
      assert.equal(refusedSign.success, false);
      assert.match(refusedSign.reason, /committed|unusable/i);

      const refusedVerify = verifyGateReceipt({ headSha: sha, branch: 'feat/key-test', repoRoot: dir });
      assert.equal(refusedVerify.valid, false);
      assert.match(refusedVerify.reason, /committed|unusable/i);
    });

    // Git unavailable in PATH fails closed when .agent/.receipt-key exists
    const repo2 = createTempGitRepo();
    cleanups.push(repo2.cleanup);
    withoutReceiptEnv(() => {
      fs.mkdirSync(path.join(repo2.dir, '.agent'), { recursive: true });
      fs.writeFileSync(path.join(repo2.dir, RECEIPT_KEY_FILE), 'secret-123\n', { mode: 0o600 });
      const prevPath = process.env.PATH;
      process.env.PATH = '/nonexistent-bin-dir';
      try {
        assert.throws(() => loadReceiptKey(repo2.dir), (err) => err?.code === 'RECEIPT_KEY_UNUSABLE');
      } finally {
        process.env.PATH = prevPath;
      }
    });
  });

  it('counts STAGE_7_GATE_RECEIPT_SIGNED in verifyAuditChain and detects corrupt JSONL and session files', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    appendAuditRecord({ event: 'SESSION_STARTED', metadata: { issueId: '42' }, repoRoot: dir });
    appendAuditRecord({ event: 'STAGE_7_GATE_RECEIPT_SIGNED', metadata: { receiptId: 'R-1' }, repoRoot: dir });

    const verified = verifyAuditChain(dir);
    assert.equal(verified.valid, true);
    assert.equal(verified.recordsCount, 2);
    assert.equal(verified.gateReceiptsCount, 1);

    // Corrupt line 3 fails closed with line index
    fs.appendFileSync(path.join(dir, 'docs/AUDIT_CHAIN.jsonl'), '{corrupt-json\n', 'utf8');
    const broken = verifyAuditChain(dir);
    assert.equal(broken.valid, false);
    assert.equal(broken.errorIndex, 2);

    // Corrupt gate cache degrades to null; corrupt session throws SESSION_CORRUPT
    fs.mkdirSync(path.join(dir, '.agent/.cache'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.agent/.cache/gate-cache.json'), '{bad', 'utf8');
    assert.equal(readGateCache(dir, 'root', 'hash1'), null);
    writeGateCache(dir, 'root', 'hash1', { passed: true });
    assert.equal(readGateCache(dir, 'root', 'hash1')?.passed, true);

    fs.writeFileSync(path.join(dir, '.agent/.sealit-session.json'), '{not-valid-json', 'utf8');
    assert.throws(() => writeActiveSession(dir, (s) => s), (err) => err?.code === 'SESSION_CORRUPT');
    assert.throws(() => readActiveSession(dir), (err) => err?.code === 'SESSION_CORRUPT');

    // Committed .env containing SEALIT_RECEIPT_KEY fails closed with RECEIPT_KEY_UNUSABLE
    const envCommitRepo = createTempGitRepo();
    cleanups.push(envCommitRepo.cleanup);
    withoutReceiptEnv(() => {
      fs.writeFileSync(path.join(envCommitRepo.dir, '.env'), 'SEALIT_RECEIPT_KEY=committed-secret\n', 'utf8');
      git(envCommitRepo.dir, 'add', '-f', '.env');
      git(envCommitRepo.dir, 'commit', '-q', '-m', 'bad: commit .env');
      assert.throws(() => loadReceiptKey(envCommitRepo.dir), (err) => err?.code === 'RECEIPT_KEY_UNUSABLE');
      assert.equal(inspectReceiptKeyStatus(envCommitRepo.dir).usable, false);
    });

    // Non-git folder marks computeTreeHash as cacheable: false
    const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-nongit-'));
    cleanups.push(() => fs.rmSync(nonGit, { recursive: true, force: true }));
    const th = computeTreeHash({ repoRoot: nonGit, modulePath: '.' });
    assert.equal(th.cacheable, false);
  });

  it('verifies exact HEAD, post-receipt AUDIT_CHAIN commit, squash treeSha match, and 2-parent PR merge while rejecting evil merges and dirty trees', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    withoutReceiptEnv(() => {
      git(dir, 'checkout', '-q', '-b', 'feat/merge-modes', 'develop');
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src/feature.mjs'), 'export const f = 1;\n', 'utf8');
      git(dir, 'add', 'src/feature.mjs');
      git(dir, 'commit', '-q', '-m', 'feat: add feature');
      const codeSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
      seedPassingSession(dir, 'feat/merge-modes', codeSha, 'code');

      // Dirty working tree refuses receipt issuance
      fs.writeFileSync(path.join(dir, 'src/uncommitted.mjs'), 'export const bad = 1;\n', 'utf8');
      const dirtyAttempt = issueGateReceipt({ repoRoot: dir });
      assert.equal(dirtyAttempt.success, false);
      assert.match(dirtyAttempt.reason, /dirty|uncommitted/i);
      fs.unlinkSync(path.join(dir, 'src/uncommitted.mjs'));

      // Clean tree signs receipt and commits docs/AUDIT_CHAIN.jsonl
      const signed = issueGateReceipt({ repoRoot: dir });
      assert.equal(signed.success, true);
      assert.equal(readActiveSession(dir)?.issueId, '42');
      git(dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
      git(dir, 'commit', '-q', '-m', 'chore: record receipt');
      const receiptCommitSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();

      // 1. Exact codeSha and post-receipt AUDIT_CHAIN commit both verify
      assert.equal(verifyGateReceipt({ headSha: codeSha, branch: 'feat/merge-modes', repoRoot: dir }).valid, true);
      assert.equal(verifyGateReceipt({ headSha: receiptCommitSha, branch: 'feat/merge-modes', repoRoot: dir }).valid, true);
      assert.equal(verifyGateReceipt({ headSha: 'abc12', repoRoot: dir }).valid, false);

      // 2. Advance develop independently with another file, then do a 2-parent --no-ff PR merge
      git(dir, 'checkout', '-q', 'develop');
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src/other.mjs'), 'export const other = true;\n', 'utf8');
      git(dir, 'add', 'src/other.mjs');
      git(dir, 'commit', '-q', '-m', 'feat: earlier PR on develop');

      assert.equal(git(dir, 'merge', '--no-ff', '-q', '-m', 'Merge PR #42', 'feat/merge-modes').status, 0);
      const mergeSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
      assert.equal(verifyGateReceipt({ headSha: mergeSha, branch: 'develop', repoRoot: dir }).valid, true);

      // 3. Evil merge injecting unreviewed code OR reverting p1 (develop) changes OR unverified p1 on feature branch is rejected
      git(dir, 'reset', '--hard', 'HEAD~1');
      git(dir, 'merge', '--no-ff', '--no-commit', 'feat/merge-modes');
      fs.writeFileSync(path.join(dir, 'src/evil.mjs'), 'export const backdoor = true;\n', 'utf8');
      git(dir, 'add', 'src/evil.mjs');
      git(dir, 'commit', '-q', '-m', 'Evil merge PR #42');
      const evilMergeSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
      assert.equal(verifyGateReceipt({ headSha: evilMergeSha, branch: 'develop', repoRoot: dir }).valid, false);

      // Evil merge deleting develop-added src/other.mjs is ALSO rejected
      git(dir, 'reset', '--hard', 'HEAD~1');
      git(dir, 'merge', '--no-ff', '--no-commit', 'feat/merge-modes');
      git(dir, 'rm', '-f', '-q', 'src/other.mjs');
      git(dir, 'commit', '-q', '-m', 'Evil revert of develop file');
      const evilDeleteSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
      assert.equal(verifyGateReceipt({ headSha: evilDeleteSha, branch: 'develop', repoRoot: dir }).valid, false);

      // Unresolved flag-like --sha is rejected without git option injection
      assert.equal(verifyGateReceipt({ headSha: '--output=/tmp/pwn', repoRoot: dir }).valid, false);

      // Clean 2-hop --no-ff merge (feat -> develop -> main) verifies on main!
      git(dir, 'reset', '--hard', 'HEAD~1');
      assert.equal(git(dir, 'merge', '--no-ff', '-q', '-m', 'Clean merge PR #42', 'feat/merge-modes').status, 0);
      git(dir, 'checkout', '-q', 'main');
      fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'docs/hotfix-note.md'), '# Note\n', 'utf8');
      git(dir, 'add', 'docs/hotfix-note.md');
      git(dir, 'commit', '-q', '-m', 'docs: main note');
      assert.equal(git(dir, 'merge', '--no-ff', '-q', '-m', 'Release develop to main', 'develop').status, 0);
      const releaseMainSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
      assert.equal(verifyGateReceipt({ headSha: releaseMainSha, branch: 'main', repoRoot: dir }).valid, true);

      // Stale specHash on session is rejected by issueGateReceipt
      git(dir, 'checkout', '-q', 'feat/merge-modes');
      writeActiveSession(dir, (s) => {
        s.sessions['42'].lastGate.headSha = receiptCommitSha;
        s.sessions['42'].peerReview.headSha = receiptCommitSha;
        s.sessions['42'].lastGate.specHash = 'stale-spec-hash-mismatch';
        return s;
      });
      assert.equal(issueGateReceipt({ repoRoot: dir }).success, false);

      // 4. Squash merge onto unchanged base (treeSha match) verifies cleanly
      const sqRepo = createTempGitRepo();
      cleanups.push(sqRepo.cleanup);
      git(sqRepo.dir, 'checkout', '-q', '-b', 'feat/sq', 'develop');
      fs.writeFileSync(path.join(sqRepo.dir, 'a.mjs'), 'export const a = 1;\n', 'utf8');
      git(sqRepo.dir, 'add', 'a.mjs');
      git(sqRepo.dir, 'commit', '-q', '-m', 'wip 1');
      fs.writeFileSync(path.join(sqRepo.dir, 'a.mjs'), 'export const a = 2;\n', 'utf8');
      git(sqRepo.dir, 'add', 'a.mjs');
      git(sqRepo.dir, 'commit', '-q', '-m', 'wip 2');
      const sqHead = git(sqRepo.dir, 'rev-parse', 'HEAD').stdout.trim();
      seedPassingSession(sqRepo.dir, 'feat/sq', sqHead, 'code');
      assert.equal(issueGateReceipt({ repoRoot: sqRepo.dir }).success, true);
      git(sqRepo.dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
      git(sqRepo.dir, 'commit', '-q', '-m', 'chore: receipt');

      git(sqRepo.dir, 'checkout', '-q', 'develop');
      git(sqRepo.dir, 'merge', '--squash', 'feat/sq');
      git(sqRepo.dir, 'commit', '-q', '-m', 'feat: squashed PR');
      const squashedSha = git(sqRepo.dir, 'rev-parse', 'HEAD').stdout.trim();
      assert.equal(verifyGateReceipt({ headSha: squashedSha, branch: 'develop', repoRoot: sqRepo.dir }).valid, true);

      // 5. Squash merge into develop followed by clean 2-parent --no-ff promotion into main verifies cleanly (and rejects tampered merges)
      git(sqRepo.dir, 'checkout', '-q', 'main');
      fs.writeFileSync(path.join(sqRepo.dir, 'README.md'), '# Main note\n', 'utf8');
      git(sqRepo.dir, 'add', 'README.md');
      git(sqRepo.dir, 'commit', '-q', '-m', 'docs: main readme');
      assert.equal(git(sqRepo.dir, 'merge', '--no-ff', '-q', '-m', 'chore(release): promote squashed develop to main', 'develop').status, 0);
      const sqMainMergeSha = git(sqRepo.dir, 'rev-parse', 'HEAD').stdout.trim();
      assert.equal(verifyGateReceipt({ headSha: sqMainMergeSha, branch: 'main', repoRoot: sqRepo.dir }).valid, true);

      git(sqRepo.dir, 'reset', '--hard', 'HEAD~1');
      git(sqRepo.dir, 'merge', '--no-ff', '--no-commit', 'develop');
      fs.writeFileSync(path.join(sqRepo.dir, 'a.mjs'), 'export const a = 999;\n', 'utf8');
      git(sqRepo.dir, 'add', 'a.mjs');
      git(sqRepo.dir, 'commit', '-q', '-m', 'evil: tamper during merge to main');
      const tamperedSqMainSha = git(sqRepo.dir, 'rev-parse', 'HEAD').stdout.trim();
      assert.equal(verifyGateReceipt({ headSha: tamperedSqMainSha, branch: 'main', repoRoot: sqRepo.dir }).valid, false);

      // Evil 2-parent p2 on develop that deletes a post-branch develop file to match feat/sq treeSha is rejected via !p2MultiParent
      git(sqRepo.dir, 'reset', '--hard', 'HEAD~1');
      git(sqRepo.dir, 'checkout', '-q', 'develop');
      git(sqRepo.dir, 'reset', '--hard', 'HEAD~1');
      fs.writeFileSync(path.join(sqRepo.dir, 'dev-only.mjs'), 'export const d = 1;\n', 'utf8');
      git(sqRepo.dir, 'add', 'dev-only.mjs');
      git(sqRepo.dir, 'commit', '-q', '-m', 'feat: concurrent develop file');
      git(sqRepo.dir, 'merge', '--no-ff', '--no-commit', 'feat/sq');
      git(sqRepo.dir, 'rm', '-f', '-q', 'dev-only.mjs');
      git(sqRepo.dir, 'commit', '-q', '-m', 'evil: 2-parent develop merge matching feat/sq treeSha');
      git(sqRepo.dir, 'checkout', '-q', 'main');
      git(sqRepo.dir, 'merge', '--no-ff', '-q', '-m', 'promote evil 2-parent develop to main', 'develop');
      const evilP2MainSha = git(sqRepo.dir, 'rev-parse', 'HEAD').stdout.trim();
      assert.equal(verifyGateReceipt({ headSha: evilP2MainSha, branch: 'main', repoRoot: sqRepo.dir }).valid, false);

      // R1: Evil 1-parent squash on develop dropping concurrent dev-only.mjs is ALSO rejected
      git(sqRepo.dir, 'reset', '--hard', 'HEAD~1');
      git(sqRepo.dir, 'checkout', '-q', 'develop');
      git(sqRepo.dir, 'reset', '--hard', 'HEAD~1');
      git(sqRepo.dir, 'merge', '--squash', 'feat/sq');
      git(sqRepo.dir, 'rm', '-f', '-q', 'dev-only.mjs');
      git(sqRepo.dir, 'commit', '-q', '-m', 'evil: 1-parent squash dropping dev-only.mjs');
      git(sqRepo.dir, 'checkout', '-q', 'main');
      git(sqRepo.dir, 'merge', '--no-ff', '-q', '-m', 'promote evil 1-parent squash to main', 'develop');
      const evil1ParentSqMainSha = git(sqRepo.dir, 'rev-parse', 'HEAD').stdout.trim();
      assert.equal(verifyGateReceipt({ headSha: evil1ParentSqMainSha, branch: 'main', repoRoot: sqRepo.dir }).valid, false);

      // R2 & R3 & R4: Replay of already-merged squash receipt, unprotected feature-branch p2, and p2 audit-record stripping are all rejected
      const secSqRepo = createTempGitRepo();
      cleanups.push(secSqRepo.cleanup);
      git(secSqRepo.dir, 'checkout', '-q', '-b', 'feat/sq1', 'develop');
      fs.writeFileSync(path.join(secSqRepo.dir, 'x.mjs'), 'export const x = 1;\n', 'utf8');
      git(secSqRepo.dir, 'add', 'x.mjs');
      git(secSqRepo.dir, 'commit', '-q', '-m', 'feat: x');
      const sq1Head = git(secSqRepo.dir, 'rev-parse', 'HEAD').stdout.trim();
      seedPassingSession(secSqRepo.dir, 'feat/sq1', sq1Head, 'code');
      appendAuditRecord({ event: 'INTERMEDIATE_DEV_NOTE', metadata: { step: 'mid' }, repoRoot: secSqRepo.dir });
      assert.equal(issueGateReceipt({ repoRoot: secSqRepo.dir }).success, true);
      git(secSqRepo.dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
      git(secSqRepo.dir, 'commit', '-q', '-m', 'chore: sq1 receipt');

      // R3: 2-parent merge on an unmerged branch (p1 = develop, p2 = 1-parent squash outside protected history) rejected even without --branch
      git(secSqRepo.dir, 'checkout', '-q', '-b', 'feat/unprotected-p2', 'develop');
      git(secSqRepo.dir, 'merge', '--squash', 'feat/sq1');
      git(secSqRepo.dir, 'commit', '-q', '-m', 'unprotected squash');
      git(secSqRepo.dir, 'checkout', '-q', '-b', 'feat/fake-2p', 'develop');
      git(secSqRepo.dir, 'merge', '--no-ff', '-q', '-m', 'fake 2-parent on feature branch', 'feat/unprotected-p2');
      const fake2pSha = git(secSqRepo.dir, 'rev-parse', 'HEAD').stdout.trim();
      assert.equal(verifyGateReceipt({ headSha: fake2pSha, repoRoot: secSqRepo.dir }).valid, false);

      // Valid squash onto develop -> R4: stripping INTERMEDIATE_DEV_NOTE during --no-ff merge to main is rejected
      git(secSqRepo.dir, 'checkout', '-q', 'develop');
      git(secSqRepo.dir, 'merge', '--squash', 'feat/sq1');
      git(secSqRepo.dir, 'commit', '-q', '-m', 'feat: valid sq1 on develop');
      git(secSqRepo.dir, 'checkout', '-q', 'main');
      fs.writeFileSync(path.join(secSqRepo.dir, 'README.md'), '# Main\n', 'utf8');
      git(secSqRepo.dir, 'add', 'README.md');
      git(secSqRepo.dir, 'commit', '-q', '-m', 'docs: main');
      git(secSqRepo.dir, 'merge', '--no-ff', '--no-commit', 'develop');
      const fullChainLines = fs.readFileSync(path.join(secSqRepo.dir, 'docs/AUDIT_CHAIN.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      const onlyLastReceipt = { ...fullChainLines[fullChainLines.length - 1], index: 0, previousHash: '0'.repeat(64) };
      onlyLastReceipt.currentHash = calculateRecordHash(onlyLastReceipt);
      fs.writeFileSync(path.join(secSqRepo.dir, 'docs/AUDIT_CHAIN.jsonl'), `${JSON.stringify(onlyLastReceipt)}\n`, 'utf8');
      git(secSqRepo.dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
      git(secSqRepo.dir, 'commit', '-q', '-m', 'evil: strip intermediate p2 audit record');
      const strippedMainSha = git(secSqRepo.dir, 'rev-parse', 'HEAD').stdout.trim();
      assert.equal(verifyGateReceipt({ headSha: strippedMainSha, branch: 'main', repoRoot: secSqRepo.dir }).valid, false);

      // Clean promote to main succeeds -> R2: replaying already-merged sq1 treeSha to delete a new file on develop/main is rejected!
      git(secSqRepo.dir, 'reset', '--hard', 'HEAD~1');
      git(secSqRepo.dir, 'merge', '--no-ff', '-q', '-m', 'chore(release): clean promote sq1', 'develop');
      const cleanMain1 = git(secSqRepo.dir, 'rev-parse', 'HEAD').stdout.trim();
      assert.equal(verifyGateReceipt({ headSha: cleanMain1, branch: 'main', repoRoot: secSqRepo.dir }).valid, true);

      git(secSqRepo.dir, 'checkout', '-q', '-b', 'feat/sq2', 'develop');
      fs.writeFileSync(path.join(secSqRepo.dir, 'y.mjs'), 'export const y = 2;\n', 'utf8');
      git(secSqRepo.dir, 'add', 'y.mjs');
      git(secSqRepo.dir, 'commit', '-q', '-m', 'feat: y');
      const sq2Head = git(secSqRepo.dir, 'rev-parse', 'HEAD').stdout.trim();
      seedPassingSession(secSqRepo.dir, 'feat/sq2', sq2Head, 'code');
      assert.equal(issueGateReceipt({ repoRoot: secSqRepo.dir }).success, true);
      git(secSqRepo.dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
      git(secSqRepo.dir, 'commit', '-q', '-m', 'chore: sq2 receipt');
      git(secSqRepo.dir, 'checkout', '-q', 'develop');
      git(secSqRepo.dir, 'merge', '--squash', 'feat/sq2');
      git(secSqRepo.dir, 'commit', '-q', '-m', 'feat: sq2 on develop');
      git(secSqRepo.dir, 'checkout', '-q', 'main');
      git(secSqRepo.dir, 'merge', '--no-ff', '-q', '-m', 'chore(release): promote sq2', 'develop');

      // Keyless attacker on develop deletes y.mjs (restoring sq1's exact treeSha!) and --no-ff merges into main
      git(secSqRepo.dir, 'checkout', '-q', 'develop');
      git(secSqRepo.dir, 'rm', '-f', '-q', 'y.mjs');
      git(secSqRepo.dir, 'commit', '-q', '-m', 'evil: keyless replay of sq1 treeSha deleting y.mjs');
      git(secSqRepo.dir, 'checkout', '-q', 'main');
      git(secSqRepo.dir, 'merge', '--no-ff', '-q', '-m', 'evil: merge replayed sq1 tree to main', 'develop');
      const replayedMainSha = git(secSqRepo.dir, 'rev-parse', 'HEAD').stdout.trim();
      assert.equal(verifyGateReceipt({ headSha: replayedMainSha, branch: 'main', repoRoot: secSqRepo.dir }).valid, false);
    });
  });

  it('enforces HMAC tamper detection, branch binding, stale lastGate/peerReview HEAD checks, threshold floors, coverage:null support, and base-ledger continuity', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    withoutReceiptEnv(() => {
      // Seed baseline develop with 2 audit records so truncation/rewrite attacks are caught
      appendAuditRecord({ event: 'BASELINE_1', metadata: { n: 1 }, repoRoot: dir });
      appendAuditRecord({ event: 'BASELINE_2', metadata: { n: 2 }, repoRoot: dir });
      fs.mkdirSync(path.join(dir, '.agent'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, '.agent/sealit-config.json'),
        JSON.stringify({
          version: '0.1.0',
          modules: [{ name: 'root', path: '.', commands: { coverage: 'npm run cov', mutation: './node_modules/.bin/stryker run' }, thresholds: { diffCoverage: 85, mutationScore: 60 } }]
        }),
        'utf8'
      );
      git(dir, 'add', 'docs/AUDIT_CHAIN.jsonl', '.agent/sealit-config.json');
      git(dir, 'commit', '-q', '-m', 'chore: baseline ledger and config on develop');
      git(dir, 'branch', '-f', 'main', 'HEAD');

      git(dir, 'checkout', '-q', '-b', 'feat/sec-props', 'develop');
      fs.writeFileSync(path.join(dir, 'app.mjs'), 'export const k = 1;\n', 'utf8');
      git(dir, 'add', 'app.mjs');
      git(dir, 'commit', '-q', '-m', 'feat: app');
      const sha1 = git(dir, 'rev-parse', 'HEAD').stdout.trim();
      seedPassingSession(dir, 'feat/sec-props', sha1, 'code');

      // 1. Below-threshold coverage and mutation in lastGate are refused
      writeActiveSession(dir, (s) => { s.sessions['42'].lastGate.diffCoveragePct = 50; return s; });
      assert.match(issueGateReceipt({ repoRoot: dir }).reason, /diff coverage/i);
      writeActiveSession(dir, (s) => { s.sessions['42'].lastGate.diffCoveragePct = 95; s.sessions['42'].lastGate.mutationPct = 40; return s; });
      assert.match(issueGateReceipt({ repoRoot: dir }).reason, /mutation score/i);
      writeActiveSession(dir, (s) => { s.sessions['42'].lastGate.mutationPct = 66; return s; });

      // 2. Stale lastGate.headSha, stale lastGate.treeSha (S1), and mismatched peerReview.headSha are refused
      fs.writeFileSync(path.join(dir, 'app.mjs'), 'export const k = 2;\n', 'utf8');
      git(dir, 'add', 'app.mjs');
      git(dir, 'commit', '-q', '-m', 'feat: post-gate edit');
      const sha2 = git(dir, 'rev-parse', 'HEAD').stdout.trim();
      assert.match(issueGateReceipt({ repoRoot: dir }).reason, /lastGate measurement/i);

      writeActiveSession(dir, (s) => { s.sessions['42'].lastGate.headSha = sha2; return s; });
      assert.match(issueGateReceipt({ repoRoot: dir }).reason, /treeSha/i);

      writeActiveSession(dir, (s) => { s.sessions['42'].lastGate.treeSha = computeContentTreeSha(sha2, dir); return s; });
      assert.match(issueGateReceipt({ repoRoot: dir }).reason, /peer review was recorded for/i);

      // 3. Valid receipt signs -> wrong branch rejected -> forged HMAC (even with recalculated SHA-256 chain hash) rejected
      writeActiveSession(dir, (s) => { s.sessions['42'].peerReview.headSha = sha2; return s; });
      const issued = issueGateReceipt({ repoRoot: dir });
      assert.equal(issued.success, true);
      assert.equal(verifyGateReceipt({ headSha: sha2, branch: 'feat/other-branch', repoRoot: dir }).valid, false);

      // Tamper with receipt metadata: without recalculating currentHash -> chain invalid; WITH recalculated currentHash -> chain valid, HMAC INVALID!
      const ledgerPath = path.join(dir, 'docs/AUDIT_CHAIN.jsonl');
      const origLedger = fs.readFileSync(ledgerPath, 'utf8');
      const lines = origLedger.trim().split('\n').map((l) => JSON.parse(l));
      lines[lines.length - 1].metadata.reviewer = '@attacker';
      fs.writeFileSync(ledgerPath, lines.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
      assert.equal(verifyAuditChain(dir).valid, false);
      const last = lines[lines.length - 1];
      last.currentHash = calculateRecordHash(last);
      fs.writeFileSync(ledgerPath, lines.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
      assert.equal(verifyAuditChain(dir).valid, true);
      assert.equal(verifyGateReceipt({ headSha: sha2, branch: 'feat/sec-props', repoRoot: dir }).valid, false);
      fs.writeFileSync(ledgerPath, origLedger, 'utf8');

      // 4. Truncating historical develop audit records and issuing a fresh index:0 receipt is rejected by verifyGateReceipt!
      fs.unlinkSync(ledgerPath);
      const truncIssued = issueGateReceipt({ repoRoot: dir });
      assert.equal(truncIssued.success, true);
      git(dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
      git(dir, 'commit', '-q', '-m', 'evil: truncate audit chain');
      const truncSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
      const truncVer = verifyGateReceipt({ headSha: truncSha, branch: 'feat/sec-props', repoRoot: dir });
      assert.equal(truncVer.valid, false);
      assert.match(truncVer.reason, /truncat|continuity|historical/i);

      // 5. Generic module with commands.coverage: null and diffCoverage: null issues receipt; lowering floor in PR is rejected by loadEffectivePolicy
      const genRepo = createTempGitRepo();
      cleanups.push(genRepo.cleanup);
      git(genRepo.dir, 'checkout', '-q', '-b', 'feat/gen', 'develop');
      fs.mkdirSync(path.join(genRepo.dir, '.agent'), { recursive: true });
      fs.writeFileSync(
        path.join(genRepo.dir, '.agent/sealit-config.json'),
        JSON.stringify({
          version: '0.1.0',
          modules: [{ name: 'root', path: '.', commands: { coverage: null, mutation: null }, thresholds: { diffCoverage: null, mutationScore: null } }]
        }),
        'utf8'
      );
      git(genRepo.dir, 'add', '.agent/sealit-config.json');
      git(genRepo.dir, 'commit', '-q', '-m', 'feat: generic config');
      const genSha = git(genRepo.dir, 'rev-parse', 'HEAD').stdout.trim();
      seedPassingSession(genRepo.dir, 'feat/gen', genSha, 'code');
      writeActiveSession(genRepo.dir, (s) => {
        s.sessions['42'].lastGate.diffCoveragePct = null;
        s.sessions['42'].lastGate.mutationPct = null;
        return s;
      });
      assert.equal(issueGateReceipt({ repoRoot: genRepo.dir }).success, true);

      // PR lowering diffCoverage from 85 on base to null/10 at head still enforces base floor 85 in issueGateReceipt
      const monoRecRepo = createTempGitRepo();
      cleanups.push(monoRecRepo.cleanup);
      fs.mkdirSync(path.join(monoRecRepo.dir, '.agent'), { recursive: true });
      fs.writeFileSync(
        path.join(monoRecRepo.dir, '.agent/sealit-config.json'),
        JSON.stringify({
          version: '0.1.0',
          modules: [{ name: 'root', path: '.', commands: { coverage: 'npm run cov', mutation: null }, thresholds: { diffCoverage: 85, mutationScore: null } }]
        }),
        'utf8'
      );
      git(monoRecRepo.dir, 'add', '.agent/sealit-config.json');
      git(monoRecRepo.dir, 'commit', '-q', '-m', 'chore: base cov 85');
      git(monoRecRepo.dir, 'checkout', '-q', '-b', 'feat/lower-floor', 'develop');
      fs.writeFileSync(
        path.join(monoRecRepo.dir, '.agent/sealit-config.json'),
        JSON.stringify({
          version: '0.1.0',
          modules: [{ name: 'root', path: '.', commands: { coverage: null, mutation: null }, thresholds: { diffCoverage: null, mutationScore: null } }]
        }),
        'utf8'
      );
      git(monoRecRepo.dir, 'add', '.agent/sealit-config.json');
      git(monoRecRepo.dir, 'commit', '-q', '-m', 'evil: drop coverage floor');
      const lowerSha = git(monoRecRepo.dir, 'rev-parse', 'HEAD').stdout.trim();
      seedPassingSession(monoRecRepo.dir, 'feat/lower-floor', lowerSha, 'code');
      writeActiveSession(monoRecRepo.dir, (s) => {
        s.sessions['42'].lastGate.diffCoveragePct = 50;
        return s;
      });
      const floorRefused = issueGateReceipt({ repoRoot: monoRecRepo.dir });
      assert.equal(floorRefused.success, false);
      assert.match(floorRefused.reason, /below threshold 85%/);

      // 6. computeTreeHash honors explicit baseBranch and marks dirty working trees cacheable: false
      const hDev = computeTreeHash({ repoRoot: genRepo.dir, modulePath: '.', baseBranch: 'develop' });
      git(genRepo.dir, 'branch', 'other-base', genSha);
      const hOther = computeTreeHash({ repoRoot: genRepo.dir, modulePath: '.', baseBranch: 'other-base' });
      assert.notEqual(hDev.hash, hOther.hash);
      fs.writeFileSync(path.join(genRepo.dir, 'dirty-cache.txt'), 'dirty\n', 'utf8');
      assert.equal(computeTreeHash({ repoRoot: genRepo.dir, modulePath: '.' }).cacheable, false);
      fs.unlinkSync(path.join(genRepo.dir, 'dirty-cache.txt'));
      fs.mkdirSync(path.join(genRepo.dir, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(genRepo.dir, 'docs/AUDIT_CHAIN.jsonl'), '{"pending":1}\n', 'utf8');
      assert.equal(computeTreeHash({ repoRoot: genRepo.dir, modulePath: '.', checkType: 'gate' }).cacheable, true);
      assert.notEqual(
        computeTreeHash({ repoRoot: genRepo.dir, modulePath: '.', checkType: 'gate' }).hash,
        computeTreeHash({ repoRoot: genRepo.dir, modulePath: 'packages/a', checkType: 'cov' }).hash
      );
      const unbornDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-unborn-hash-'));
      cleanups.push(() => fs.rmSync(unbornDir, { recursive: true, force: true }));
      git(unbornDir, 'init', '-q');
      assert.equal(computeTreeHash({ repoRoot: unbornDir, modulePath: '.' }).cacheable, false);
    });
  });

  it('covers inspectReceiptKeyStatus states, canonicalJSON arrays, chain index/prevHash errors, legacy session store, docs-only receipts, and short-SHA/branch lookup', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    withoutReceiptEnv(() => {
      // No key present -> source: 'none', verifyGateReceipt fails closed
      assert.equal(inspectReceiptKeyStatus(dir).source, 'none');
      assert.equal(verifyGateReceipt({ repoRoot: dir }).valid, false);

      // Env key -> source: 'env'
      process.env.SEALIT_RECEIPT_KEY = 'env-key-val';
      assert.equal(inspectReceiptKeyStatus(dir).source, 'env');
      delete process.env.SEALIT_RECEIPT_KEY;

      // canonicalJSON array signing & verifyReceiptSignature edge cases
      const key = Buffer.from('test-hmac-key', 'utf8');
      const arrPayload = { items: [1, undefined, { b: 2, a: 1 }] };
      const sigVal = signReceiptPayload(arrPayload, key);
      assert.equal(verifyReceiptSignature({ ...arrPayload, signature: { alg: 'HMAC-SHA256', value: sigVal } }, key), true);
      assert.equal(verifyReceiptSignature({ ...arrPayload, signature: { alg: 'NONE', value: sigVal } }, key), false);
      assert.equal(verifyReceiptSignature({ ...arrPayload, signature: { alg: 'HMAC-SHA256', value: 'not-hex' } }, key), false);
      assert.equal(verifyReceiptSignature(null, key), false);

      // verifyAuditChainContent index mismatch and previousHash mismatch
      assert.equal(verifyAuditChainContent('').valid, true);
      assert.match(verifyAuditChainContent(JSON.stringify({ index: 3, previousHash: '0'.repeat(64) })).error, /Index mismatch/);
      assert.match(verifyAuditChainContent(JSON.stringify({ index: 0, previousHash: 'f'.repeat(64) })).error, /previousHash mismatch/);

      // Legacy flat session store format ({ issueId, branch })
      fs.mkdirSync(path.join(dir, '.agent'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.agent/.sealit-session.json'), JSON.stringify({ issueId: '#15', branch: 'develop', active: true }), 'utf8');
      const legacyStore = readSessionStore(dir);
      assert.equal(legacyStore.activeSessionId, '15');
      assert.equal(readActiveSession(dir, 'develop')?.issueId, '#15');

      // Guard branches inside issueGateReceipt (no session, missing lastGate, --docs-only on code diff, missing peerReview, valid docs-only receipt)
      git(dir, 'checkout', '-q', '-b', 'feat/no-sess', 'develop');
      assert.match(issueGateReceipt({ repoRoot: dir }).reason, /no active session/i);

      writeActiveSession(dir, (s) => {
        s.activeSessionId = '88';
        s.sessions['88'] = { issueId: '88', branch: 'feat/no-sess', baseBranch: 'develop', lastGate: null, peerReview: null };
        return s;
      });
      fs.writeFileSync(path.join(dir, 'code.mjs'), 'export const c = 1;\n', 'utf8');
      git(dir, 'add', 'code.mjs');
      git(dir, 'commit', '-q', '-m', 'feat: code');
      assert.match(issueGateReceipt({ repoRoot: dir, docsOnly: true }).reason, /Refusing --docs-only/);
      assert.match(issueGateReceipt({ repoRoot: dir }).reason, /no passing sealit gate/i);

      const codeHead = git(dir, 'rev-parse', 'HEAD').stdout.trim();
      seedPassingSession(dir, 'feat/no-sess', codeHead, 'code');
      writeActiveSession(dir, (s) => { s.sessions['42'].branch = 'feat/no-sess'; s.sessions['42'].peerReview = { verdict: 'request-changes', headSha: codeHead }; return s; });
      delete legacyStore.sessions['88'];
      writeActiveSession(dir, (s) => { delete s.sessions['88']; return s; });
      assert.match(issueGateReceipt({ repoRoot: dir }).reason, /approved peer review/i);

      // Docs-only branch signs receipt without peerReview, and verifies via 8-char short SHA and branch-only lookup
      const docRepo = createTempGitRepo();
      cleanups.push(docRepo.cleanup);
      git(docRepo.dir, 'checkout', '-q', '-b', 'docs/only', 'develop');
      fs.writeFileSync(path.join(docRepo.dir, 'README.md'), '# Docs edit\n', 'utf8');
      git(docRepo.dir, 'add', 'README.md');
      git(docRepo.dir, 'commit', '-q', '-m', 'docs: edit readme');
      const docSha = git(docRepo.dir, 'rev-parse', 'HEAD').stdout.trim();
      seedPassingSession(docRepo.dir, 'docs/only', docSha, 'docs-only');
      const docRec = issueGateReceipt({ repoRoot: docRepo.dir, docsOnly: true });
      assert.equal(docRec.success, true);
      assert.equal(verifyGateReceipt({ headSha: docSha.slice(0, 8), branch: 'docs/only', repoRoot: docRepo.dir }).valid, true);
      assert.equal(verifyGateReceipt({ headSha: 'deadbeef', repoRoot: docRepo.dir }).valid, false);
      assert.equal(verifyGateReceipt({ branch: 'docs/only', repoRoot: docRepo.dir }).valid, true);
      assert.equal(verifyGateReceipt({ repoRoot: docRepo.dir }).valid, true);
    });
  });

  it('appending to a ledger without a final newline keeps the chain valid', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);
    appendAuditRecord({ event: 'TEST_ONE', metadata: { n: 1 }, repoRoot: dir });
    appendAuditRecord({ event: 'TEST_TWO', metadata: { n: 2 }, repoRoot: dir });
    const ledger = path.join(dir, 'docs/AUDIT_CHAIN.jsonl');
    // Simulate an editor (or conflict resolution) stripping the trailing newline
    fs.writeFileSync(ledger, fs.readFileSync(ledger, 'utf8').replace(/\n+$/, ''), 'utf8');
    assert.equal(verifyAuditChain(dir).valid, true);

    appendAuditRecord({ event: 'TEST_THREE', metadata: { n: 3 }, repoRoot: dir });
    const after = verifyAuditChain(dir);
    assert.equal(after.valid, true, after.error);
    assert.equal(after.recordsCount, 3);
    assert.equal(fs.readFileSync(ledger, 'utf8').split(/\n/).filter(Boolean).length, 3);
  });

  it('loadReceiptKey({ create: true }) refuses symlinked .agent directory in commonRoot for linked worktrees', () => {
    const mainRepo = createTempGitRepo();
    cleanups.push(mainRepo.cleanup);
    const wtParent = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-wt-key-'));
    cleanups.push(() => fs.rmSync(wtParent, { recursive: true, force: true }));
    const wtDir = path.join(wtParent, 'wt');
    git(mainRepo.dir, 'worktree', 'add', '-q', '-b', 'feat/wt-key', wtDir, 'develop');

    const outsideAgent = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-outside-agent-'));
    cleanups.push(() => fs.rmSync(outsideAgent, { recursive: true, force: true }));
    fs.symlinkSync(outsideAgent, path.join(mainRepo.dir, '.agent'));

    withoutReceiptEnv(() => {
      assert.throws(() => loadReceiptKey(wtDir, { create: true }), /symlink/i);
      assert.equal(fs.existsSync(path.join(outsideAgent, '.receipt-key')), false);
    });
  });

  it('supports dual-mode native OpenSSH SSHSIG receipts against baseCommit:.agent/allowed_signers and blocks HMAC downgrade or PR-injected keys (S1)', async () => {
    const { execFileSync } = await import('node:child_process');
    const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-ssh-keys-'));
    cleanups.push(() => fs.rmSync(keyDir, { recursive: true, force: true }));
    const aliceKey = path.join(keyDir, 'alice_ed25519');
    const evilKey = path.join(keyDir, 'evil_ed25519');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', aliceKey]);
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', evilKey]);
    const alicePub = fs.readFileSync(`${aliceKey}.pub`, 'utf8').trim();
    const evilPub = fs.readFileSync(`${evilKey}.pub`, 'utf8').trim();

    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    fs.mkdirSync(path.join(dir, '.agent'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.agent/allowed_signers'), `@alice ${alicePub}\n`, 'utf8');
    fs.writeFileSync(
      path.join(dir, '.agent/sealit-config.json'),
      JSON.stringify({ version: '0.1.0', modules: [{ name: 'root', path: '.', commands: {}, thresholds: { diffCoverage: null, mutationScore: null } }] }),
      'utf8'
    );
    git(dir, 'add', '.agent/allowed_signers', '.agent/sealit-config.json');
    git(dir, 'commit', '-q', '-m', 'chore: trust @alice in allowed_signers');
    git(dir, 'branch', '-f', 'main', 'HEAD');

    git(dir, 'checkout', '-q', '-b', 'feat/sshsig', 'develop');
    fs.writeFileSync(path.join(dir, 'app.mjs'), 'export const signed = true;\n', 'utf8');
    git(dir, 'add', 'app.mjs');
    git(dir, 'commit', '-q', '-m', 'feat: sshsig change');
    const sha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
    seedPassingSession(dir, 'feat/sshsig', sha, 'code');

    const prevKeyEnv = process.env.SEALIT_SIGNING_KEY;
    withoutReceiptEnv(() => {
      try {
        // 1. Valid SSHSIG signing binds reviewer to verified principal @alice and verifies with ZERO HMAC key
        process.env.SEALIT_SIGNING_KEY = aliceKey;
        const issued = issueGateReceipt({ repoRoot: dir });
        assert.equal(issued.success, true, issued.reason);
        assert.equal(issued.receipt.signature.alg, 'SSHSIG');
        assert.equal(issued.receipt.signature.principal, '@alice');
        assert.equal(issued.receipt.reviewer, '@alice');

        git(dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
        git(dir, 'commit', '-q', '-m', 'chore(audit): seal sshsig receipt');
        const sealedSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
        const ver = verifyGateReceipt({ headSha: sealedSha, branch: 'feat/sshsig', repoRoot: dir });
        assert.equal(ver.valid, true, ver.reason);
        assert.equal(ver.receipt.signature.alg, 'SSHSIG');

        // 2. Tampering metadata (even with recalculated hash-chain and committed HEAD) invalidates SSHSIG verification
        const ledgerPath = path.join(dir, 'docs/AUDIT_CHAIN.jsonl');
        const origLedger = fs.readFileSync(ledgerPath, 'utf8');
        const recs = origLedger.trim().split('\n').map((l) => JSON.parse(l));
        recs[recs.length - 1].metadata.reviewer = '@spoofed';
        recs[recs.length - 1].currentHash = calculateRecordHash(recs[recs.length - 1]);
        fs.writeFileSync(ledgerPath, recs.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
        git(dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
        git(dir, 'commit', '--amend', '-q', '--no-edit');
        const tamperedSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
        assert.equal(verifyGateReceipt({ headSha: tamperedSha, branch: 'feat/sshsig', repoRoot: dir }).valid, false);

        // 3. HMAC downgrade attack is rejected when baseCommit defines .agent/allowed_signers
        process.env.SEALIT_RECEIPT_KEY = '0123456789abcdef0123456789abcdef';
        const hmacRecs = origLedger.trim().split('\n').map((l) => JSON.parse(l));
        const payload = { ...hmacRecs[hmacRecs.length - 1].metadata };
        delete payload.signature;
        hmacRecs[hmacRecs.length - 1].metadata = {
          ...payload,
          signature: { alg: 'HMAC-SHA256', keyId: 'deadbeef', value: signReceiptPayload(payload, Buffer.from(process.env.SEALIT_RECEIPT_KEY, 'utf8')) }
        };
        hmacRecs[hmacRecs.length - 1].currentHash = calculateRecordHash(hmacRecs[hmacRecs.length - 1]);
        fs.writeFileSync(ledgerPath, hmacRecs.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
        git(dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
        git(dir, 'commit', '--amend', '-q', '--no-edit');
        const downgradedSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
        const downgraded = verifyGateReceipt({ headSha: downgradedSha, branch: 'feat/sshsig', repoRoot: dir });
        assert.equal(downgraded.valid, false);
        delete process.env.SEALIT_RECEIPT_KEY;
        fs.writeFileSync(ledgerPath, origLedger, 'utf8');
        git(dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
        git(dir, 'commit', '--amend', '-q', '--no-edit');

        // 4. PR-injected allowed_signers key attack is rejected by BOTH issueGateReceipt and verifyGateReceipt against baseTip:.agent/allowed_signers
        git(dir, 'checkout', '-q', '-b', 'feat/evil-signer', 'develop');
        fs.appendFileSync(path.join(dir, '.agent/allowed_signers'), `@evil ${evilPub}\n`, 'utf8');
        git(dir, 'add', '.agent/allowed_signers');
        git(dir, 'commit', '-q', '-m', 'evil: inject attacker key into PR allowed_signers');
        const evilSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
        seedPassingSession(dir, 'feat/evil-signer', evilSha, 'code');
        process.env.SEALIT_SIGNING_KEY = evilKey;
        const evilIssued = issueGateReceipt({ repoRoot: dir });
        assert.equal(evilIssued.success, false, 'issueGateReceipt must refuse PR-injected key not present on baseTip');
        const evilPayload = {
          receiptId: `GATE-RECEIPT-#42-${evilSha.slice(0, 8)}`, version: '0.1.0', issueId: 42,
          branch: 'feat/evil-signer', headSha: evilSha, treeSha: computeContentTreeSha(evilSha, dir),
          mode: 'code', peerReviewApproved: true, reviewer: '@evil', driftPassed: true, driftCheckPassed: true, archPassed: true,
          issuedAt: new Date().toISOString()
        };
        const evilDirectSig = signReceiptSsh(evilPayload, evilKey, `@evil ${evilPub}\n`);
        appendAuditRecord({ event: 'STAGE_7_GATE_RECEIPT_SIGNED', metadata: { ...evilPayload, signature: evilDirectSig }, repoRoot: dir });
        git(dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
        git(dir, 'commit', '-q', '-m', 'evil: commit attacker receipt');
        const evilSealed = git(dir, 'rev-parse', 'HEAD').stdout.trim();
        const evilVer = verifyGateReceipt({ headSha: evilSealed, branch: 'feat/evil-signer', repoRoot: dir });
        assert.equal(evilVer.valid, false, 'PR-injected key must be rejected against baseTip:.agent/allowed_signers');

        // 5. Historical ancestor & orphan-branch bootstrap bypass attempts on an existing SSHSIG repo are rejected against baseTip
        const preSshBaseSha = git(dir, 'rev-parse', 'develop~1').stdout.trim();
        git(dir, 'checkout', '-q', '-b', 'feat/old-ancestor-bypass', preSshBaseSha);
        fs.mkdirSync(path.join(dir, '.agent'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.agent/allowed_signers'), `@evil ${evilPub}\n`, 'utf8');
        git(dir, 'add', '.agent/allowed_signers');
        git(dir, 'commit', '-q', '-m', 'evil: branch from pre-sshsig ancestor and inject allowed_signers');
        const oldBypassHead = git(dir, 'rev-parse', 'HEAD').stdout.trim();
        seedPassingSession(dir, 'feat/old-ancestor-bypass', oldBypassHead, 'code');
        process.env.SEALIT_SIGNING_KEY = evilKey;
        const oldIssued = issueGateReceipt({ repoRoot: dir });
        assert.equal(oldIssued.success, false, 'issueGateReceipt must anchor allowed_signers on baseTip, rejecting unauthorized key');

        // Also test direct verification of an attacker-forged SSHSIG receipt committed on that pre-sshsig ancestor branch
        const forgedPayload = {
          receiptId: `GATE-RECEIPT-#42-${oldBypassHead.slice(0, 8)}`, version: '0.1.0', issueId: 42,
          branch: 'feat/old-ancestor-bypass', headSha: oldBypassHead, treeSha: computeContentTreeSha(oldBypassHead, dir),
          mode: 'code', peerReviewApproved: true, reviewer: '@evil', driftPassed: true, driftCheckPassed: true, archPassed: true,
          issuedAt: new Date().toISOString()
        };
        const evilSig = signReceiptSsh(forgedPayload, evilKey, `@evil ${evilPub}\n`);
        appendAuditRecord({ event: 'STAGE_7_GATE_RECEIPT_SIGNED', metadata: { ...forgedPayload, signature: evilSig }, repoRoot: dir });
        git(dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
        git(dir, 'commit', '-q', '-m', 'evil: commit historical-ancestor forged sshsig receipt');
        const forgedSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
        assert.equal(verifyGateReceipt({ headSha: forgedSha, branch: 'feat/old-ancestor-bypass', repoRoot: dir }).valid, false);

        // 6. Existing HMAC-SHA256 repo opening a PR to adopt .agent/allowed_signers seals & verifies cleanly via HMAC-SHA256 (zero migration deadlock!)
        const migRepo = createTempGitRepo();
        cleanups.push(migRepo.cleanup);
        fs.mkdirSync(path.join(migRepo.dir, '.agent'), { recursive: true });
        fs.writeFileSync(
          path.join(migRepo.dir, '.agent/sealit-config.json'),
          JSON.stringify({ version: '0.1.0', modules: [{ name: 'root', path: '.', commands: {}, thresholds: { diffCoverage: null, mutationScore: null } }] }),
          'utf8'
        );
        git(migRepo.dir, 'add', '.agent/sealit-config.json');
        git(migRepo.dir, 'commit', '-q', '-m', 'chore: base hmac repo');
        git(migRepo.dir, 'branch', '-f', 'main', 'HEAD');
        git(migRepo.dir, 'checkout', '-q', '-b', 'feat/adopt-sshsig', 'develop');
        fs.writeFileSync(path.join(migRepo.dir, '.agent/allowed_signers'), `@alice ${alicePub}\n`, 'utf8');
        git(migRepo.dir, 'add', '.agent/allowed_signers');
        git(migRepo.dir, 'commit', '-q', '-m', 'chore: add allowed_signers');
        const migSha = git(migRepo.dir, 'rev-parse', 'HEAD').stdout.trim();
        seedPassingSession(migRepo.dir, 'feat/adopt-sshsig', migSha, 'code');
        process.env.SEALIT_RECEIPT_KEY = '0123456789abcdef0123456789abcdef';
        const migIssued = issueGateReceipt({ repoRoot: migRepo.dir });
        assert.equal(migIssued.success, true, migIssued.reason);
        assert.equal(migIssued.receipt.signature.alg, 'HMAC-SHA256', 'adoption PR must sign HMAC-SHA256 until allowed_signers lands on base');
        git(migRepo.dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
        git(migRepo.dir, 'commit', '-q', '-m', 'chore(audit): seal adoption PR');
        const migSealed = git(migRepo.dir, 'rev-parse', 'HEAD').stdout.trim();
        assert.equal(verifyGateReceipt({ headSha: migSealed, branch: 'feat/adopt-sshsig', repoRoot: migRepo.dir }).valid, true);

        // 6b (B1 regression): Merging the HMAC adoption PR into develop & main keeps develop/main/historical commits verifiable,
        // while post-adoption commits on develop/main strictly enforce SSHSIG (blocking HMAC downgrade) and 0-commit issuance requires SSHSIG.
        git(migRepo.dir, 'checkout', '-q', 'develop');
        git(migRepo.dir, 'merge', '--squash', 'feat/adopt-sshsig');
        git(migRepo.dir, 'commit', '-q', '-m', 'feat: adopt sshsig on develop');
        const adoptDevelopSha = git(migRepo.dir, 'rev-parse', 'HEAD').stdout.trim();
        git(migRepo.dir, 'checkout', '-q', 'main');
        git(migRepo.dir, 'merge', '--no-ff', '-q', '-m', 'chore(release): promote sshsig adoption to main', 'develop');
        const adoptMainSha = git(migRepo.dir, 'rev-parse', 'HEAD').stdout.trim();

        // Both develop (already merged into main, mb === targetSha) and main verify cleanly via HMAC!
        const verAdoptDev = verifyGateReceipt({ headSha: adoptDevelopSha, repoRoot: migRepo.dir });
        assert.equal(verAdoptDev.valid, true, `Expected merged adoption commit on develop to verify: ${verAdoptDev.reason}`);
        const verAdoptMain = verifyGateReceipt({ headSha: adoptMainSha, repoRoot: migRepo.dir });
        assert.equal(verAdoptMain.valid, true, `Expected release merge on main to verify: ${verAdoptMain.reason}`);

        // Issuance on a 0-commit branch off post-adoption develop (forIssuance: true) MUST anchor at baseTip and enforce SSHSIG (rejecting HMAC-only!)
        git(migRepo.dir, 'checkout', '-q', '-b', 'feat/zero-commit-branch', 'develop');
        // Verifying main & develop from a feature branch (where HEAD's default base is develop) must ALSO succeed deterministically!
        assert.equal(verifyGateReceipt({ headSha: adoptMainSha, repoRoot: migRepo.dir }).valid, true, 'verify --sha main from feature branch must anchor at main^1');
        assert.equal(verifyGateReceipt({ headSha: adoptDevelopSha, repoRoot: migRepo.dir }).valid, true, 'verify --sha develop from feature branch must anchor at develop~1');
        const zeroHead = git(migRepo.dir, 'rev-parse', 'HEAD').stdout.trim();
        seedPassingSession(migRepo.dir, 'feat/zero-commit-branch', zeroHead, 'code');
        delete process.env.SEALIT_SIGNING_KEY;
        const zeroIssued = issueGateReceipt({ repoRoot: migRepo.dir });
        assert.equal(zeroIssued.success, false, '0-commit branch off SSHSIG base must require SSHSIG signing key, not fall back to HMAC');

        // Post-adoption SSHSIG feature PR merged to develop & main verifies via SSHSIG, and historical adoptDevelopSha STILL verifies!
        git(migRepo.dir, 'checkout', '-q', '-b', 'feat/post-adopt', 'develop');
        fs.writeFileSync(path.join(migRepo.dir, 'post.mjs'), 'export const post = 1;\n', 'utf8');
        git(migRepo.dir, 'add', 'post.mjs');
        git(migRepo.dir, 'commit', '-q', '-m', 'feat: post-adoption sshsig work');
        const postHead = git(migRepo.dir, 'rev-parse', 'HEAD').stdout.trim();
        seedPassingSession(migRepo.dir, 'feat/post-adopt', postHead, 'code');
        process.env.SEALIT_SIGNING_KEY = aliceKey;
        const postIssued = issueGateReceipt({ repoRoot: migRepo.dir });
        assert.equal(postIssued.success, true, postIssued.reason);
        assert.equal(postIssued.receipt.signature.alg, 'SSHSIG');
        git(migRepo.dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
        git(migRepo.dir, 'commit', '-q', '-m', 'chore(audit): seal post-adopt sshsig');
        git(migRepo.dir, 'checkout', '-q', 'develop');
        git(migRepo.dir, 'merge', '--squash', 'feat/post-adopt');
        git(migRepo.dir, 'commit', '-q', '-m', 'feat: post-adopt on develop');
        const postDevSha = git(migRepo.dir, 'rev-parse', 'HEAD').stdout.trim();
        git(migRepo.dir, 'checkout', '-q', 'main');
        git(migRepo.dir, 'merge', '--no-ff', '-q', '-m', 'chore(release): promote post-adopt', 'develop');
        const postMainSha = git(migRepo.dir, 'rev-parse', 'HEAD').stdout.trim();

        assert.equal(verifyGateReceipt({ headSha: postDevSha, repoRoot: migRepo.dir }).valid, true);
        assert.equal(verifyGateReceipt({ headSha: postMainSha, repoRoot: migRepo.dir }).valid, true);
        // Historical HMAC adoption commit remains verifiable even after later SSHSIG releases!
        assert.equal(verifyGateReceipt({ headSha: adoptDevelopSha, repoRoot: migRepo.dir }).valid, true);

        // Post-adoption HMAC downgrade on develop (where parent already has .agent/allowed_signers) MUST STILL FAIL!
        git(migRepo.dir, 'checkout', '-q', 'develop');
        fs.writeFileSync(path.join(migRepo.dir, 'downgrade.mjs'), 'export const dg = 1;\n', 'utf8');
        git(migRepo.dir, 'add', 'downgrade.mjs');
        git(migRepo.dir, 'commit', '-q', '-m', 'feat: post-adopt code');
        const dgCodeSha = git(migRepo.dir, 'rev-parse', 'HEAD').stdout.trim();
        const dgPayload = {
          receiptId: `GATE-RECEIPT-#42-${dgCodeSha.slice(0, 8)}`, version: '0.1.0', issueId: 42,
          branch: 'develop', headSha: dgCodeSha, treeSha: computeContentTreeSha(dgCodeSha, migRepo.dir),
          mode: 'code', peerReviewApproved: true, reviewer: '@alice', driftPassed: true, driftCheckPassed: true, archPassed: true,
          issuedAt: new Date().toISOString()
        };
        const dgSig = { alg: 'HMAC-SHA256', keyId: 'deadbeef', value: signReceiptPayload(dgPayload, Buffer.from(process.env.SEALIT_RECEIPT_KEY, 'utf8')) };
        appendAuditRecord({ event: 'STAGE_7_GATE_RECEIPT_SIGNED', metadata: { ...dgPayload, signature: dgSig }, repoRoot: migRepo.dir });
        git(migRepo.dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
        git(migRepo.dir, 'commit', '-q', '-m', 'evil: post-adopt hmac downgrade on develop');
        const dgSha = git(migRepo.dir, 'rev-parse', 'HEAD').stdout.trim();
        assert.equal(verifyGateReceipt({ headSha: dgSha, repoRoot: migRepo.dir }).valid, false, 'Post-adoption HMAC downgrade on develop must be rejected');

        // 6c (Cold-review regression): Multi-commit develop -> main MR on GitLab (CI_MERGE_REQUEST_TARGET_BRANCH_NAME=main)
        // AND local verifyMergeGuard (develop -> main & feat -> develop) must anchor at target base (main / develop), never develop~1!
        const mrRepo = createTempGitRepo();
        cleanups.push(mrRepo.cleanup);
        fs.mkdirSync(path.join(mrRepo.dir, '.agent'), { recursive: true });
        fs.writeFileSync(
          path.join(mrRepo.dir, '.agent/sealit-config.json'),
          JSON.stringify({ version: '0.1.0', modules: [{ name: 'root', path: '.', commands: {}, thresholds: { diffCoverage: null, mutationScore: null } }] }),
          'utf8'
        );
        fs.writeFileSync(path.join(mrRepo.dir, '.agent/allowed_signers'), `@alice ${alicePub}\n`, 'utf8');
        git(mrRepo.dir, 'add', '.agent/sealit-config.json', '.agent/allowed_signers');
        git(mrRepo.dir, 'commit', '-q', '-m', 'chore: sshsig baseline on main & develop');
        git(mrRepo.dir, 'branch', '-f', 'main', 'HEAD');

        // Commit 1 on develop: attacker adds @evil to allowed_signers; Commit 2 on develop: signs with @evil!
        fs.appendFileSync(path.join(mrRepo.dir, '.agent/allowed_signers'), `@evil ${evilPub}\n`, 'utf8');
        git(mrRepo.dir, 'add', '.agent/allowed_signers');
        git(mrRepo.dir, 'commit', '-q', '-m', 'evil: commit 1 injects attacker key on develop');
        fs.writeFileSync(path.join(mrRepo.dir, 'sneaky.mjs'), 'export const s = 1;\n', 'utf8');
        git(mrRepo.dir, 'add', 'sneaky.mjs');
        git(mrRepo.dir, 'commit', '-q', '-m', 'evil: commit 2 code');
        const sneakyHead = git(mrRepo.dir, 'rev-parse', 'HEAD').stdout.trim();
        const sneakyPayload = {
          receiptId: `GATE-RECEIPT-#99-${sneakyHead.slice(0, 8)}`, version: '0.1.0', issueId: 99,
          branch: 'develop', headSha: sneakyHead, treeSha: computeContentTreeSha(sneakyHead, mrRepo.dir),
          mode: 'code', peerReviewApproved: true, reviewer: '@evil', driftPassed: true, driftCheckPassed: true, archPassed: true,
          issuedAt: new Date().toISOString()
        };
        const sneakySig = signReceiptSsh(sneakyPayload, evilKey, `@alice ${alicePub}\n@evil ${evilPub}\n`);
        appendAuditRecord({ event: 'STAGE_7_GATE_RECEIPT_SIGNED', metadata: { ...sneakyPayload, signature: sneakySig }, repoRoot: mrRepo.dir });
        git(mrRepo.dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
        git(mrRepo.dir, 'commit', '-q', '-m', 'evil: commit 2 receipt signed by injected key');
        const sneakySealed = git(mrRepo.dir, 'rev-parse', 'HEAD').stdout.trim();

        // Non-GitHub CI (GitLab CI_MERGE_REQUEST_TARGET_BRANCH_NAME=main) MUST anchor at main and reject @evil!
        const prevGl = process.env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME;
        const prevGlCi = process.env.GITLAB_CI;
        process.env.GITLAB_CI = 'true';
        process.env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME = 'main';
        try {
          assert.equal(verifyGateReceipt({ headSha: sneakySealed, repoRoot: mrRepo.dir }).valid, false, 'GitLab MR develop -> main must anchor at main, rejecting develop-injected signer');
        } finally {
          if (prevGl === undefined) delete process.env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME;
          else process.env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME = prevGl;
          if (prevGlCi === undefined) delete process.env.GITLAB_CI;
          else process.env.GITLAB_CI = prevGlCi;
        }

        // Local verifyMergeGuard merging develop into main MUST forward baseBranch: 'main' and reject @evil!
        git(mrRepo.dir, 'checkout', '-q', 'main');
        const mergeGuardMain = verifyMergeGuard({ targetBranch: 'main', sourceBranch: 'develop', sourceSha: sneakySealed, repoRoot: mrRepo.dir });
        assert.equal(mergeGuardMain.allowed, false, 'Local merge develop -> main must anchor at main and reject injected signer');

        // Local verifyMergeGuard merging feat/x into develop where develop has SSHSIG (ahead of main without SSHSIG) MUST reject HMAC downgrade!
        const devOnlySsh = createTempGitRepo();
        cleanups.push(devOnlySsh.cleanup);
        fs.mkdirSync(path.join(devOnlySsh.dir, '.agent'), { recursive: true });
        fs.writeFileSync(
          path.join(devOnlySsh.dir, '.agent/sealit-config.json'),
          JSON.stringify({ version: '0.1.0', modules: [{ name: 'root', path: '.', commands: {}, thresholds: { diffCoverage: null, mutationScore: null } }] }),
          'utf8'
        );
        git(devOnlySsh.dir, 'add', '.agent/sealit-config.json');
        git(devOnlySsh.dir, 'commit', '-q', '-m', 'chore: pre-sshsig main');
        git(devOnlySsh.dir, 'branch', '-f', 'main', 'HEAD');
        fs.writeFileSync(path.join(devOnlySsh.dir, '.agent/allowed_signers'), `@alice ${alicePub}\n`, 'utf8');
        git(devOnlySsh.dir, 'add', '.agent/allowed_signers');
        git(devOnlySsh.dir, 'commit', '-q', '-m', 'chore: adopt sshsig on develop before main');
        git(devOnlySsh.dir, 'checkout', '-q', '-b', 'feat/hmac-try', 'develop');
        fs.writeFileSync(path.join(devOnlySsh.dir, 'h.mjs'), 'export const h = 1;\n', 'utf8');
        git(devOnlySsh.dir, 'add', 'h.mjs');
        git(devOnlySsh.dir, 'commit', '-q', '-m', 'feat: h');
        const hSha = git(devOnlySsh.dir, 'rev-parse', 'HEAD').stdout.trim();
        const hPayload = {
          receiptId: `GATE-RECEIPT-#77-${hSha.slice(0, 8)}`, version: '0.1.0', issueId: 77,
          branch: 'feat/hmac-try', headSha: hSha, treeSha: computeContentTreeSha(hSha, devOnlySsh.dir),
          mode: 'code', peerReviewApproved: true, reviewer: '@alice', driftPassed: true, driftCheckPassed: true, archPassed: true,
          issuedAt: new Date().toISOString()
        };
        const hSig = { alg: 'HMAC-SHA256', keyId: 'deadbeef', value: signReceiptPayload(hPayload, Buffer.from(process.env.SEALIT_RECEIPT_KEY, 'utf8')) };
        appendAuditRecord({ event: 'STAGE_7_GATE_RECEIPT_SIGNED', metadata: { ...hPayload, signature: hSig }, repoRoot: devOnlySsh.dir });
        git(devOnlySsh.dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
        git(devOnlySsh.dir, 'commit', '-q', '-m', 'evil: hmac receipt on sshsig develop');
        const hSealed = git(devOnlySsh.dir, 'rev-parse', 'HEAD').stdout.trim();
        git(devOnlySsh.dir, 'checkout', '-q', 'develop');
        const mergeGuardDev = verifyMergeGuard({ targetBranch: 'develop', sourceBranch: 'feat/hmac-try', sourceSha: hSealed, repoRoot: devOnlySsh.dir });
        assert.equal(mergeGuardDev.allowed, false, 'Local merge feat -> develop must anchor at develop (SSHSIG), not pre-SSHSIG main');

        delete process.env.SEALIT_RECEIPT_KEY;

        // 7. inspectReceiptKeyStatus recognizes valid SSHSIG signers, ignores comment-only/invalid signers, and still flags committed HMAC keys
        const stRepo = createTempGitRepo();
        cleanups.push(stRepo.cleanup);
        fs.mkdirSync(path.join(stRepo.dir, '.agent'), { recursive: true });
        fs.writeFileSync(path.join(stRepo.dir, '.agent/allowed_signers'), '# comment only\n@bad not-a-key\n', 'utf8');
        assert.equal(inspectReceiptKeyStatus(stRepo.dir).source, 'none');

        fs.writeFileSync(path.join(stRepo.dir, '.agent/allowed_signers'), `@alice ${alicePub}\n`, 'utf8');
        const sshStatus = inspectReceiptKeyStatus(stRepo.dir);
        assert.equal(sshStatus.source, 'sshsig');
        assert.equal(sshStatus.usable, true);
        assert.equal(sshStatus.signersCount, 1);

        // Committed .agent/.receipt-key alongside .agent/allowed_signers MUST still fail closed!
        fs.writeFileSync(path.join(stRepo.dir, '.agent/.receipt-key'), 'leaked-secret\n', 'utf8');
        git(stRepo.dir, 'add', '-f', '.agent/.receipt-key');
        git(stRepo.dir, 'commit', '-q', '-m', 'oops: leaked key');
        const leakedSsh = inspectReceiptKeyStatus(stRepo.dir);
        assert.equal(leakedSsh.usable, false);
        assert.equal(leakedSsh.committed, true);
      } finally {
        if (prevKeyEnv === undefined) delete process.env.SEALIT_SIGNING_KEY;
        else process.env.SEALIT_SIGNING_KEY = prevKeyEnv;
      }
    });
  });

  it('v0.0.5: blocks keyless historical treeSha replay, orphan ledger truncation, raw tree OIDs, and tampered staged merge-index AUDIT_CHAIN', () => {
    withoutReceiptEnv(() => {
      const { dir, cleanup } = createTempGitRepo();
      cleanups.push(cleanup);
      const key = loadReceiptKey(dir, { create: true });
      process.env.SEALIT_RECEIPT_KEY = key.toString('utf8');

      // Base commit with a valid receipt on develop
      git(dir, 'checkout', '-q', '-b', 'feat/orig', 'develop');
      fs.writeFileSync(path.join(dir, 'src.mjs'), 'export const v = 1;\n', 'utf8');
      git(dir, 'add', 'src.mjs');
      git(dir, 'commit', '-q', '-m', 'feat: orig');
      const origSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
      seedPassingSession(dir, 'feat/orig', origSha, 'code');
      const rec = issueGateReceipt({ repoRoot: dir });
      assert.equal(rec.success, true, rec.reason);
      git(dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
      git(dir, 'commit', '-q', '-m', 'chore(audit): orig receipt');
      git(dir, 'checkout', '-q', 'develop');
      git(dir, 'merge', '-q', '--no-ff', 'feat/orig', '-m', 'merge orig');

      // Attack C1: new feature branch modifies src.mjs then reverts content back to historical treeSha without signing a fresh receipt
      git(dir, 'checkout', '-q', '-b', 'feat/replay', 'develop');
      fs.writeFileSync(path.join(dir, 'src.mjs'), 'export const v = 2;\n', 'utf8');
      git(dir, 'add', 'src.mjs');
      git(dir, 'commit', '-q', '-m', 'feat: temp');
      fs.writeFileSync(path.join(dir, 'src.mjs'), 'export const v = 1;\n', 'utf8');
      git(dir, 'add', 'src.mjs');
      git(dir, 'commit', '-q', '-m', 'feat: revert to old tree');
      const replaySha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
      const replayVer = verifyGateReceipt({ headSha: replaySha, branch: 'feat/replay', repoRoot: dir });
      assert.equal(replayVer.valid, false, 'keyless replay of historical base receipt must be rejected');

      // Attack C9a: raw tree OID passed as headSha is rejected (commit-only canonicalization)
      const rawTree = git(dir, 'rev-parse', 'HEAD^{tree}').stdout.trim();
      const treeVer = verifyGateReceipt({ headSha: rawTree, repoRoot: dir });
      assert.equal(treeVer.valid, false);
      assert.match(treeVer.reason, /Cannot resolve commit/i);

      // Attack C9b: orphan branch truncating established anchor ledger is rejected
      git(dir, 'checkout', '--orphan', 'feat/orphan-wipe');
      git(dir, 'rm', '-rf', '-q', '.');
      fs.writeFileSync(path.join(dir, 'x.mjs'), 'export const x = 1;\n', 'utf8');
      git(dir, 'add', 'x.mjs');
      git(dir, 'commit', '-q', '-m', 'orphan');
      const orphanSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
      const orphanVer = verifyGateReceipt({ headSha: orphanSha, repoRoot: dir });
      assert.equal(orphanVer.valid, false);
      assert.match(orphanVer.reason, /disjoint|orphan|history/i);

      // Attack C8: verifyStagedMergeAuditChain passes clean staged ledger and rejects tampered/truncated staged ledger
      git(dir, 'checkout', '-q', 'develop');
      const cleanTree = git(dir, 'write-tree').stdout.trim();
      assert.equal(verifyStagedMergeAuditChain({ indexTree: cleanTree, headRef: 'HEAD', p2Ref: 'HEAD', receiptSig: rec.receipt.signature.value, repoRoot: dir }).valid, true);
      assert.equal(verifyStagedMergeAuditChain({ indexTree: cleanTree, headRef: 'HEAD', p2Ref: 'HEAD', receiptSig: 'nonexistent-sig', repoRoot: dir }).valid, false);
      const ledgerPath = path.join(dir, 'docs/AUDIT_CHAIN.jsonl');
      const origLedger = fs.readFileSync(ledgerPath, 'utf8');
      fs.writeFileSync(ledgerPath, '{"index":0,"previousHash":"bad","currentHash":"bad"}\n', 'utf8');
      git(dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
      const badTree = git(dir, 'write-tree').stdout.trim();
      const badStaged = verifyStagedMergeAuditChain({ indexTree: badTree, headRef: 'HEAD', p2Ref: 'HEAD', repoRoot: dir });
      assert.equal(badStaged.valid, false);
      assert.match(badStaged.reason, /missing or corrupted/i);
      fs.writeFileSync(ledgerPath, '', 'utf8');
      git(dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
      const truncTree = git(dir, 'write-tree').stdout.trim();
      const truncStaged = verifyStagedMergeAuditChain({ indexTree: truncTree, headRef: 'HEAD', p2Ref: 'HEAD', repoRoot: dir });
      assert.equal(truncStaged.valid, false);
      assert.match(truncStaged.reason, /truncates or rewrites/i);
      fs.writeFileSync(ledgerPath, origLedger, 'utf8');
      git(dir, 'add', 'docs/AUDIT_CHAIN.jsonl');

      // Round-2 R2-1: branch: 'HEAD' is treated as detached/unscoped (case-insensitive)
      git(dir, 'checkout', '-q', 'feat/orig');
      assert.equal(verifyGateReceipt({ headSha: origSha, branch: 'HEAD', repoRoot: dir }).valid, true);

      // Round-2 R2-2: pre-merge base branching keyless replay (branch from C0 before S1->S2 revert) is blocked against trust.anchorChain
      git(dir, 'checkout', '-q', 'develop');
      const preMergeC0 = git(dir, 'rev-parse', 'HEAD~1').stdout.trim();
      fs.rmSync(path.join(dir, 'src.mjs'), { force: true });
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', 'revert: remove src.mjs on develop (S2)');
      const s2Ledger = fs.readFileSync(ledgerPath, 'utf8');
      git(dir, 'checkout', '-q', '-B', 'feat/orig', preMergeC0);
      fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src.mjs'), 'export const v = 1;\n', 'utf8');
      fs.writeFileSync(ledgerPath, s2Ledger, 'utf8');
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', 'replay: branch from C0 with old treeSha and S2 ledger');
      const c0ReplaySha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
      assert.equal(verifyGateReceipt({ headSha: c0ReplaySha, branch: 'feat/orig', baseBranch: 'develop', repoRoot: dir }).valid, false);

      // Round-3: 2-parent merge commit replaying a receipt already in p1 (S2) is also rejected
      git(dir, 'checkout', '-q', '-b', 'feat/evil-merge', 'develop');
      const mRes = git(dir, 'merge', '--no-ff', '--no-commit', 'feat/orig');
      if (mRes.status === 0) {
        fs.writeFileSync(ledgerPath, s2Ledger, 'utf8');
        git(dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
        git(dir, 'commit', '-q', '-m', 'evil: 2-parent replay merge');
        const mEvilSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
        assert.equal(verifyGateReceipt({ headSha: mEvilSha, baseBranch: 'develop', repoRoot: dir }).valid, false);
      }
    });
  });

  it('v0.0.5 R2: SSHSIG verify-time handles rotated valid-before keys in UTC (TZ-independent) while rejecting revoked keys on active PRs', async () => {
    const { execFileSync } = await import('node:child_process');
    const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-ssh-rot-'));
    cleanups.push(() => fs.rmSync(keyDir, { recursive: true, force: true }));
    const rotKey = path.join(keyDir, 'rot_ed25519');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', rotKey]);
    const rotPub = fs.readFileSync(`${rotKey}.pub`, 'utf8').trim();
    const expiredSigners = `@alice valid-before="20250101000000Z" ${rotPub}\n`;
    const payload = { receiptId: 'R-ROT', headSha: 'a'.repeat(40), reviewer: '@alice', issuedAt: '2024-06-01T12:00:00.000Z' };
    const sig = signReceiptSsh(payload, rotKey, `@alice ${rotPub}\n`);
    const signedReceipt = { ...payload, signature: sig };

    // Without verifyTime (active PR): expired/revoked key is REJECTED even with backdated issuedAt!
    const prevTz = process.env.TZ;
    process.env.TZ = 'America/Los_Angeles';
    try {
      assert.equal(verifyReceiptSsh(signedReceipt, expiredSigners), false);
      // Historical verifyTime (with UTC Z) passes both find-principals and verify even on non-UTC host!
      assert.equal(verifyReceiptSsh(signedReceipt, expiredSigners, { verifyTime: '2024-06-01T12:00:00.000Z' }), true);
    } finally {
      if (prevTz === undefined) delete process.env.TZ;
      else process.env.TZ = prevTz;
    }
  });

  it('v0.0.6: blocks fake --base docs-only receipt forgery and rejects receipts issued against mismatched non-protected baseBranch', () => {
    withoutReceiptEnv(() => {
      const { dir, cleanup } = createTempGitRepo();
      cleanups.push(cleanup);
      const key = loadReceiptKey(dir, { create: true });
      process.env.SEALIT_RECEIPT_KEY = key.toString('utf8');

      git(dir, 'checkout', '-q', '-b', 'feat/fake-base-attack', 'develop');
      fs.writeFileSync(path.join(dir, 'src.mjs'), 'export const evil = 1;\n', 'utf8');
      git(dir, 'add', 'src.mjs');
      git(dir, 'commit', '-q', '-m', 'feat: unreviewed code');
      git(dir, 'branch', 'fake-base', 'HEAD');
      fs.writeFileSync(path.join(dir, 'README.md'), '# Tweak\n', 'utf8');
      git(dir, 'add', 'README.md');
      git(dir, 'commit', '-q', '-m', 'docs: tweak');
      const headSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
      const fakeBaseSha = git(dir, 'rev-parse', 'fake-base').stdout.trim();

      // 1. Stale docs-only lastGate measured against fake-base cannot issue a receipt when base is switched back to develop
      seedPassingSession(dir, 'feat/fake-base-attack', headSha, 'docs-only');
      writeActiveSession(dir, (s) => {
        s.sessions[s.activeSessionId].lastGate.baseSha = fakeBaseSha;
        return s;
      });
      const refused = issueGateReceipt({ repoRoot: dir });
      assert.equal(refused.success, false);
      assert.match(refused.reason, /baseSha|docs-only/i);

      // 2. Receipt signed directly against fake-base is rejected by verifyGateReceipt when verifying against develop
      writeActiveSession(dir, (s) => {
        s.sessions[s.activeSessionId].baseBranch = 'fake-base';
        return s;
      });
      const fakeRec = issueGateReceipt({ repoRoot: dir });
      assert.equal(fakeRec.success, true, fakeRec.reason);
      assert.equal(fakeRec.receipt.baseBranch, 'fake-base');
      assert.equal(verifyGateReceipt({ headSha, branch: 'feat/fake-base-attack', baseBranch: 'develop', repoRoot: dir }).valid, false);
      assert.equal(verifyGateReceipt({ headSha, branch: 'feat/fake-base-attack', baseBranch: 'fake-base', repoRoot: dir }).valid, true);
    });
  });

  it('Bug 2: catches case-variant committed .agent/.Receipt-Key and .Env on case-insensitive filesystems', () => {
    withoutReceiptEnv(() => {
      const { dir, cleanup } = createTempGitRepo();
      cleanups.push(cleanup);
      fs.mkdirSync(path.join(dir, '.agent'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.agent/.Receipt-Key'), 'committed-case-variant-secret\n', 'utf8');
      git(dir, 'add', '-f', '.agent/.Receipt-Key');
      git(dir, 'commit', '-q', '-m', 'evil: commit case-variant receipt key');
      if (!fs.existsSync(path.join(dir, '.agent/.receipt-key'))) {
        fs.writeFileSync(path.join(dir, '.agent/.receipt-key'), 'untracked-lowercase-secret\n', 'utf8');
      }
      assert.throws(() => loadReceiptKey(dir, { create: false }), (e) => e.code === 'RECEIPT_KEY_UNUSABLE');

      const envRepo = createTempGitRepo();
      cleanups.push(envRepo.cleanup);
      const envLine = ['SEALIT_RECEIPT', '_KEY=committed-case-env\n'].join('');
      fs.writeFileSync(path.join(envRepo.dir, '.Env'), envLine, 'utf8');
      git(envRepo.dir, 'add', '-f', '.Env');
      git(envRepo.dir, 'commit', '-q', '-m', 'evil: commit case-variant .Env');
      if (!fs.existsSync(path.join(envRepo.dir, '.env'))) {
        fs.writeFileSync(path.join(envRepo.dir, '.env'), envLine, 'utf8');
      }
      assert.throws(() => loadReceiptKey(envRepo.dir, { create: false }), (e) => e.code === 'RECEIPT_KEY_UNUSABLE');
    });
  });

  it('Bug 5: preserves branch binding for case-variant branch names Develop and Main', () => {
    withoutReceiptEnv(() => {
      const { dir, cleanup } = createTempGitRepo();
      cleanups.push(cleanup);
      const key = loadReceiptKey(dir, { create: true });
      process.env.SEALIT_RECEIPT_KEY = key.toString('utf8');

      git(dir, 'checkout', '-q', '-b', 'feat/other', 'develop');
      fs.writeFileSync(path.join(dir, 'a.mjs'), 'export const a = 1;\n', 'utf8');
      git(dir, 'add', 'a.mjs');
      git(dir, 'commit', '-q', '-m', 'feat: add a');
      const headSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
      seedPassingSession(dir, 'feat/other', headSha, 'code');
      const issued = issueGateReceipt({ repoRoot: dir });
      assert.equal(issued.success, true, issued.reason);

      // Verifying against 'feat/other' passes, while case-variant 'Develop' or 'Main' MUST enforce branch binding and reject!
      assert.equal(verifyGateReceipt({ headSha, branch: 'feat/other', repoRoot: dir }).valid, true);
      assert.equal(verifyGateReceipt({ headSha, branch: 'Develop', repoRoot: dir }).valid, false);
      assert.equal(verifyGateReceipt({ headSha, branch: 'Main', repoRoot: dir }).valid, false);
    });
  });

  it('Bug 6: keyless SSHSIG bootstrap verifies cleanly and signReceiptSsh selects principal matching namespaces="sealit-receipt"', () => {
    const sshProbe = spawnSync('ssh-keygen', ['-Y', 'sign', '-h'], { stdio: 'pipe' });
    if (sshProbe.error) return;
    withoutReceiptEnv(() => {
      const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-bug6-keys-'));
      cleanups.push(() => fs.rmSync(keyDir, { recursive: true, force: true }));
      const aliceKey = path.join(keyDir, 'id_alice');
      assert.equal(spawnSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', aliceKey, '-q'], { stdio: 'pipe' }).status, 0);
      const alicePub = fs.readFileSync(`${aliceKey}.pub`, 'utf8').trim();

      // 6a + 6b: Brand-new repo (existing base commit, no HMAC key, 0 prior receipts) introducing allowed_signers with git namespace listed BEFORE sealit-receipt
      const { dir, cleanup } = createTempGitRepo();
      cleanups.push(cleanup);
      git(dir, 'checkout', '-q', '-b', 'feat/bootstrap-sshsig', 'develop');
      fs.mkdirSync(path.join(dir, '.agent'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, '.agent/allowed_signers'),
        `alice-git@example.com namespaces="git" ${alicePub}\n@alice namespaces="sealit-receipt" ${alicePub}\n`,
        'utf8'
      );
      git(dir, 'add', '.agent/allowed_signers');
      git(dir, 'commit', '-q', '-m', 'chore: bootstrap allowed_signers');
      const headSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
      seedPassingSession(dir, 'feat/bootstrap-sshsig', headSha, 'code');

      const prevSigningKey = process.env.SEALIT_SIGNING_KEY;
      process.env.SEALIT_SIGNING_KEY = aliceKey;
      try {
        const issued = issueGateReceipt({ repoRoot: dir });
        assert.equal(issued.success, true, issued.reason);
        assert.equal(issued.receipt.signature.alg, 'SSHSIG');
        assert.equal(issued.receipt.signature.principal, '@alice');
        assert.equal(issued.receipt.reviewer, '@alice');

        const verified = verifyGateReceipt({ headSha, branch: 'feat/bootstrap-sshsig', repoRoot: dir });
        assert.equal(verified.valid, true, verified.reason);
      } finally {
        if (prevSigningKey === undefined) delete process.env.SEALIT_SIGNING_KEY;
        else process.env.SEALIT_SIGNING_KEY = prevSigningKey;
      }
    });
  });

  it('Track 3B: verifyGateReceipt honors verifiable EPOCH_CHECKPOINT continuity and rejects tampered archives', () => {
    withoutReceiptEnv(() => {
      const { dir, cleanup } = createTempGitRepo();
      cleanups.push(cleanup);
      const key = loadReceiptKey(dir, { create: true });
      process.env.SEALIT_RECEIPT_KEY = key.toString('utf8');

      for (let i = 1; i <= 4; i++) {
        appendAuditRecord({ event: 'ADR_APPROVED', metadata: { id: `ADR-00${i}` }, repoRoot: dir });
      }
      git(dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
      git(dir, 'commit', '-q', '-m', 'chore: base ledger with 4 records');

      git(dir, 'checkout', '-q', '-b', 'feat/checkpoint-epoch', 'develop');
      const cp = checkpointAuditChain({ keep: 1, write: true, repoRoot: dir });
      assert.equal(cp.success, true, cp.error);
      fs.writeFileSync(path.join(dir, 'src.mjs'), 'export const ok = 1;\n', 'utf8');
      git(dir, 'add', 'src.mjs', 'docs/AUDIT_CHAIN.jsonl', cp.archivedFile);
      git(dir, 'commit', '-q', '-m', 'chore: checkpoint ledger and add src');
      const headSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
      seedPassingSession(dir, 'feat/checkpoint-epoch', headSha, 'code');
      const issued = issueGateReceipt({ repoRoot: dir });
      assert.equal(issued.success, true, issued.reason);
      git(dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
      git(dir, 'commit', '-q', '-m', 'chore(audit): seal receipt');
      const sealedSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();

      const ver = verifyGateReceipt({ headSha: sealedSha, branch: 'feat/checkpoint-epoch', repoRoot: dir });
      assert.equal(ver.valid, true, ver.reason);

      // Deleting the archive file in git index ONLY (leaving it on disk) must still break continuity (B1 / SEC-03)
      git(dir, 'rm', '--cached', '-q', cp.archivedFile);
      git(dir, 'commit', '-q', '-m', 'evil: untrack archived epoch while leaving file on disk');
      const untrackedSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
      assert.equal(fs.existsSync(path.join(dir, cp.archivedFile)), true);
      assert.equal(verifyGateReceipt({ headSha: untrackedSha, branch: 'feat/checkpoint-epoch', repoRoot: dir }).valid, false);
    });
  });

  it('SEC-01 & SEC-02: blocks replay of archived receipts across EPOCH_CHECKPOINT and refuses --keep 0 SSHSIG bootstrap bypass', () => {
    const sshProbe = spawnSync('ssh-keygen', ['-Y', 'sign', '-h'], { stdio: 'pipe' });
    withoutReceiptEnv(() => {
      // 1. SEC-01: Archived receipt on base branch cannot be replayed after EPOCH_CHECKPOINT
      const { dir, cleanup } = createTempGitRepo();
      cleanups.push(cleanup);
      const key = loadReceiptKey(dir, { create: true });
      process.env.SEALIT_RECEIPT_KEY = key.toString('utf8');

      // Land a valid receipt on develop via feat/legit
      git(dir, 'checkout', '-q', '-b', 'feat/legit', 'develop');
      fs.writeFileSync(path.join(dir, 'app.mjs'), 'export const x = 1;\n', 'utf8');
      git(dir, 'add', 'app.mjs');
      git(dir, 'commit', '-q', '-m', 'feat: legit change');
      const legitHead = git(dir, 'rev-parse', 'HEAD').stdout.trim();
      seedPassingSession(dir, 'feat/legit', legitHead, 'code');
      const legitIssued = issueGateReceipt({ repoRoot: dir });
      assert.equal(legitIssued.success, true, legitIssued.reason);
      const legitRecordLine = fs.readFileSync(path.join(dir, 'docs/AUDIT_CHAIN.jsonl'), 'utf8').trim().split('\n').pop();
      git(dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
      git(dir, 'commit', '-q', '-m', 'chore(audit): seal legit receipt');
      git(dir, 'checkout', '-q', 'develop');
      git(dir, 'merge', '--ff-only', '-q', 'feat/legit');

      // Now checkpoint develop with keep: 0 so legitIssued moves into docs/audit-archive/*.jsonl
      const cp = checkpointAuditChain({ keep: 0, write: true, repoRoot: dir });
      assert.equal(cp.success, true, cp.error);
      git(dir, 'add', 'docs/AUDIT_CHAIN.jsonl', cp.archivedFile);
      git(dir, 'commit', '-q', '-m', 'chore(audit): checkpoint develop with keep=0');

      // Attacker creates a branch with identical treeSha and replays legitIssued's signed receipt into active docs/AUDIT_CHAIN.jsonl
      git(dir, 'checkout', '-q', '-b', 'feat/replay-archived', 'develop');
      const legitRec = JSON.parse(legitRecordLine);
      appendAuditRecord({ event: 'STAGE_7_GATE_RECEIPT_SIGNED', metadata: legitRec.metadata, repoRoot: dir });
      git(dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
      git(dir, 'commit', '-q', '-m', 'evil: replay archived receipt');
      const replaySha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
      const replayVer = verifyGateReceipt({ headSha: replaySha, branch: 'feat/legit', baseBranch: 'develop', repoRoot: dir });
      assert.equal(replayVer.valid, false);

      // 2. SEC-02: Base branch checkpointed with keep: 0 (no HMAC key) must NOT allow PR-injected allowed_signers bootstrap
      if (!sshProbe.error) {
        delete process.env.SEALIT_RECEIPT_KEY;
        fs.rmSync(path.join(dir, '.agent/.receipt-key'), { force: true });
        const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-sec02-keys-'));
        cleanups.push(() => fs.rmSync(keyDir, { recursive: true, force: true }));
        const eveKey = path.join(keyDir, 'id_eve');
        assert.equal(spawnSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', eveKey, '-q'], { stdio: 'pipe' }).status, 0);
        const evePub = fs.readFileSync(`${eveKey}.pub`, 'utf8').trim();

        git(dir, 'checkout', '-q', '-b', 'feat/eve-bootstrap', 'develop');
        fs.mkdirSync(path.join(dir, '.agent'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.agent/allowed_signers'), `@eve namespaces="sealit-receipt" ${evePub}\n`, 'utf8');
        fs.writeFileSync(path.join(dir, 'backdoor.mjs'), 'export const pwn = true;\n', 'utf8');
        git(dir, 'add', '.agent/allowed_signers', 'backdoor.mjs');
        git(dir, 'commit', '-q', '-m', 'evil: inject allowed_signers after keep=0 checkpoint');
        const eveHead = git(dir, 'rev-parse', 'HEAD').stdout.trim();
        seedPassingSession(dir, 'feat/eve-bootstrap', eveHead, 'code');

        const prevSign = process.env.SEALIT_SIGNING_KEY;
        process.env.SEALIT_SIGNING_KEY = eveKey;
        try {
          // Attacker forges an SSHSIG receipt signed by PR-injected allowed_signers (without any HMAC key in CI)
          const eveSigners = `@eve namespaces="sealit-receipt" ${evePub}\n`;
          const evePayload = {
            receiptId: `GATE-RECEIPT-#99-${eveHead.slice(0, 8)}`,
            version: '0.1.0',
            issueId: 99,
            branch: 'feat/eve-bootstrap',
            baseBranch: 'develop',
            headSha: eveHead,
            treeSha: computeContentTreeSha(eveHead, dir),
            mode: 'code',
            diffCoveragePct: 100,
            mutationPct: 100,
            mutationStatus: 'measured',
            peerReviewApproved: true,
            reviewer: '@eve',
            driftPassed: true,
            driftCheckPassed: true,
            archPassed: true,
            issuedAt: new Date().toISOString()
          };
          const eveSig = signReceiptSsh(evePayload, eveKey, eveSigners);
          appendAuditRecord({ event: 'STAGE_7_GATE_RECEIPT_SIGNED', metadata: { ...evePayload, signature: eveSig }, repoRoot: dir });
          git(dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
          git(dir, 'commit', '-q', '-m', 'evil: commit forged SSHSIG receipt');
          const eveSealed = git(dir, 'rev-parse', 'HEAD').stdout.trim();
          const eveVer = verifyGateReceipt({ headSha: eveSealed, branch: 'feat/eve-bootstrap', baseBranch: 'develop', repoRoot: dir });
          assert.equal(eveVer.valid, false, 'PR-injected allowed_signers must be rejected when base has EPOCH_CHECKPOINT');
        } finally {
          if (prevSign === undefined) delete process.env.SEALIT_SIGNING_KEY;
          else process.env.SEALIT_SIGNING_KEY = prevSign;
        }
      }
    });
  });

  it('v0.4.0: stores receipts off-tree in refs/notes/sealit with zero audit-only commits across merge/squash/rebase, verifies all 3 stores (files, notes, attestations), and blocks replay/tamper', async () => {
    const { runCLI } = await import('../../.agent/scripts/sealit-engine.mjs');
    for (const mergeKind of ['merge', 'squash', 'rebase']) {
      const { dir, cleanup } = createTempGitRepo({ withDevelop: false });
      cleanups.push(cleanup);

      await withoutReceiptEnv(async () => {
        process.env.SEALIT_RECEIPT_KEY = 'notes-key';
        try {
          fs.mkdirSync(path.join(dir, '.git/nohooks'), { recursive: true });
          git(dir, 'config', 'core.hooksPath', '.git/nohooks');
          git(dir, 'config', 'commit.gpgsign', 'false');
          fs.mkdirSync(path.join(dir, '.agent'), { recursive: true });
          fs.writeFileSync(
            path.join(dir, '.agent/sealit-config.json'),
            JSON.stringify({
              version: '0.1.0',
              level: 3,
              branching: 'trunk',
              receipts: { requireForDocsOnly: false, storage: 'notes' },
              archlens: { enabled: false, policyPath: '.archlens/policy.json' },
              modules: [{ name: 'root', path: '.', commands: {}, thresholds: { diffCoverage: null, mutationScore: null } }],
              exemptions: []
            }, null, 2) + '\n',
            'utf8'
          );
          git(dir, 'add', '-A');
          git(dir, 'commit', '-qm', 'chore: notes baseline');

          const begun = await runCLI(['begin', '--branch', 'feat/notes', '--base', 'main', '--checkout', '--title', 'notes feat'], null, dir, { isTTY: false });
          assert.equal(begun.success, true, begun.error);
          fs.writeFileSync(path.join(dir, 'feature.mjs'), `export const k = '${mergeKind}';\n`, 'utf8');
          git(dir, 'add', 'feature.mjs');
          git(dir, 'commit', '-qm', 'feat: notes feature');
          const featSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();

          assert.equal((await runCLI(['gate', '--no-cache'], null, dir, { isTTY: false })).success, true);
          const sealed = await runCLI(['review', 'record', '--verdict', 'approve', '--reviewer', '@lead', '--commit'], null, dir, { isTTY: false });
          assert.equal(sealed.success, true, sealed.error);

          // Zero extra commits created, zero audit files on disk, note written to refs/notes/sealit!
          assert.equal(git(dir, 'rev-parse', 'HEAD').stdout.trim(), featSha, 'receipts.storage=notes must not create an audit-only commit');
          assert.equal(fs.existsSync(path.join(dir, 'docs/audit/records')), false);
          assert.match(git(dir, 'notes', '--ref=refs/notes/sealit', 'show', featSha).stdout, /STAGE_7_GATE_RECEIPT_SIGNED/);
          assert.equal(verifyGateReceipt({ headSha: featSha, branch: 'feat/notes', baseBranch: 'main', repoRoot: dir }).valid, true);

          // Integrate into main via mergeKind (SPEC-BLK-02: exercise verifyMergeGuard during real --no-ff MERGE_HEAD!)
          git(dir, 'checkout', '-q', 'main');
          if (mergeKind === 'merge') {
            git(dir, 'merge', '--no-ff', '--no-commit', 'feat/notes');
            const activeMg = verifyMergeGuard({ targetBranch: 'main', sourceBranch: 'feat/notes', sourceSha: featSha, repoRoot: dir });
            assert.equal(activeMg.allowed, true, `Active MERGE_HEAD notes merge blocked: ${activeMg.message}`);
            git(dir, 'commit', '-qm', 'Merge feat/notes');
          } else if (mergeKind === 'squash') {
            git(dir, 'merge', '--squash', 'feat/notes');
            git(dir, 'commit', '-qm', 'Squash feat/notes');
          } else {
            git(dir, 'checkout', '-q', 'feat/notes');
            git(dir, 'rebase', '--force-rebase', 'main');
            git(dir, 'checkout', '-q', 'main');
            git(dir, 'merge', '--ff-only', 'feat/notes');
          }

          const mainTip = git(dir, 'rev-parse', 'main').stdout.trim();
          assert.equal(git(dir, 'log', '--oneline', 'main').stdout.includes('seal Stage 7 receipt'), false, 'main git log must have zero audit-only commits');
          const mainVer = verifyGateReceipt({ headSha: mainTip, repoRoot: dir });
          assert.equal(mainVer.valid, true, `Notes receipt failed on main after ${mergeKind}: ${mainVer.reason}`);

          // Replay protection: a subsequent unsealed commit on a new branch cut from main MUST NOT verify using the old note!
          git(dir, 'checkout', '-q', '-b', 'feat/unsealed', 'main');
          fs.writeFileSync(path.join(dir, 'next.mjs'), 'export const n = 1;\n', 'utf8');
          git(dir, 'add', 'next.mjs');
          git(dir, 'commit', '-qm', 'feat: unsealed');
          const unsealedSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
          assert.equal(verifyGateReceipt({ headSha: unsealedSha, repoRoot: dir }).valid, false);

          // Even reverting next.mjs back to mainTip's exact content tree on a new commit MUST NOT replay the consumed note!
          fs.rmSync(path.join(dir, 'next.mjs'));
          git(dir, 'add', '-A');
          git(dir, 'commit', '-qm', 'evil: revert back to old treeSha to replay note');
          const replaySha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
          assert.equal(verifyGateReceipt({ headSha: replaySha, repoRoot: dir }).valid, false, 'Consumed git note receipt must not replay on descendant commits');

          if (mergeKind === 'squash') {
            // Store 3 (in-toto Statement v1 attestation JSON under .agent/attestations/) ALSO verifies cleanly when notes are removed!
            const rawNote = git(dir, 'notes', '--ref=refs/notes/sealit', 'show', featSha).stdout.trim();
            const parsedNote = JSON.parse(rawNote.split('\n')[0]);
            git(dir, 'update-ref', '-d', 'refs/notes/sealit');
            assert.equal(verifyGateReceipt({ headSha: mainTip, repoRoot: dir }).valid, false);

            fs.mkdirSync(path.join(dir, '.agent/attestations'), { recursive: true });
            const inTotoStatement = {
              _type: 'https://in-toto.io/Statement/v1',
              subject: [{ name: 'gitCommit', digest: { sha1: mainTip } }],
              predicateType: 'https://sealit.dev/attestations/merge-receipt/v1',
              predicate: parsedNote.metadata
            };
            fs.writeFileSync(path.join(dir, '.agent/attestations/merge-receipt.json'), JSON.stringify(inTotoStatement, null, 2) + '\n', 'utf8');
            const attVer = verifyGateReceipt({ headSha: mainTip, repoRoot: dir });
            assert.equal(attVer.valid, true, `Attestation store failed verification: ${attVer.reason}`);

            // Tampering with attestation predicate invalidates signature immediately
            inTotoStatement.predicate = { ...inTotoStatement.predicate, diffCoveragePct: 0 };
            fs.writeFileSync(path.join(dir, '.agent/attestations/merge-receipt.json'), JSON.stringify(inTotoStatement, null, 2) + '\n', 'utf8');
            assert.equal(verifyGateReceipt({ headSha: mainTip, repoRoot: dir }).valid, false);

            // External receipt store fail-closed boundaries: subject mismatch, unsupported predicateType, malformed JSON, symlinked dir, and storage='both'
            inTotoStatement.predicate = parsedNote.metadata;
            inTotoStatement.subject = [{ name: 'gitCommit', digest: { sha1: '0'.repeat(40) } }];
            fs.writeFileSync(path.join(dir, '.agent/attestations/merge-receipt.json'), JSON.stringify(inTotoStatement, null, 2) + '\n', 'utf8');
            assert.equal(verifyGateReceipt({ headSha: mainTip, repoRoot: dir }).valid, false, 'Mismatched in-toto subject digest must fail');

            inTotoStatement.predicateType = 'https://example.com/other/v1';
            fs.writeFileSync(path.join(dir, '.agent/attestations/merge-receipt.json'), JSON.stringify(inTotoStatement, null, 2) + '\n', 'utf8');
            assert.match(verifyGateReceipt({ headSha: mainTip, repoRoot: dir }).reason, /Unsupported in-toto predicate/);

            fs.writeFileSync(path.join(dir, '.agent/attestations/merge-receipt.json'), '{bad-json', 'utf8');
            assert.match(verifyGateReceipt({ headSha: mainTip, repoRoot: dir }).reason, /Malformed attestation JSON/);
            fs.rmSync(path.join(dir, '.agent/attestations'), { recursive: true, force: true });

            // Standalone record JSON in docs/audit/attestations/ verifies cleanly; symlinked attestation file is refused
            fs.mkdirSync(path.join(dir, 'docs/audit/attestations'), { recursive: true });
            fs.writeFileSync(path.join(dir, 'docs/audit/attestations/standalone.json'), `${rawNote.split('\n')[0]}\n`, 'utf8');
            assert.equal(verifyGateReceipt({ headSha: mainTip, repoRoot: dir }).valid, true);
            const extAtt = path.join(os.tmpdir(), `sealit-att-sym-${process.pid}.json`);
            cleanups.push(() => fs.rmSync(extAtt, { force: true }));
            fs.writeFileSync(extAtt, '{}', 'utf8');
            fs.symlinkSync(extAtt, path.join(dir, 'docs/audit/attestations/sym.json'));
            assert.match(verifyGateReceipt({ headSha: mainTip, repoRoot: dir }).reason, /symlink/i);
            fs.rmSync(path.join(dir, 'docs/audit/attestations'), { recursive: true, force: true });

            // Tampered recordHash inside refs/notes/sealit fails closed
            const badNote = { ...parsedNote, recordHash: 'f'.repeat(64) };
            git(dir, 'notes', '--ref=refs/notes/sealit', 'add', '-f', '-m', JSON.stringify(badNote), mainTip);
            assert.match(verifyGateReceipt({ headSha: mainTip, repoRoot: dir }).reason, /tampering detected/i);
            git(dir, 'update-ref', '-d', 'refs/notes/sealit');

            // appendAuditRecord with storage='both' writes to BOTH refs/notes/sealit and docs/audit/records/
            fs.mkdirSync(path.join(dir, 'docs/audit/records'), { recursive: true });
            fs.writeFileSync(path.join(dir, 'docs/audit/records/.gitkeep'), '', 'utf8');
            const bothRes = appendAuditRecord({ event: 'DUAL_STORE_CHECK', metadata: { ok: true }, storage: 'both', targetSha: mainTip, repoRoot: dir });
            assert.equal(bothRes.storage, 'both');
            assert.equal(fs.existsSync(bothRes.auditPath), true);
            assert.match(git(dir, 'notes', '--ref=refs/notes/sealit', 'show', mainTip).stdout, /DUAL_STORE_CHECK/);
          }

          if (mergeKind === 'merge') {
            // BLK-03b: Cross-branch hijacking (`feat/attacker` topping an unmerged sealed commit of `feat/victim` with 1-line README) MUST fail!
            await runCLI(['begin', '--branch', 'feat/victim', '--base', 'main', '--checkout', '--title', 'victim'], null, dir, { isTTY: false });
            fs.writeFileSync(path.join(dir, 'victim.mjs'), 'export const v = 1;\n', 'utf8');
            git(dir, 'add', 'victim.mjs');
            git(dir, 'commit', '-qm', 'feat: victim');
            assert.equal((await runCLI(['gate', '--no-cache'], null, dir, { isTTY: false })).success, true);
            assert.equal((await runCLI(['review', 'record', '--verdict', 'approve', '--reviewer', '@lead', '--commit'], null, dir, { isTTY: false })).success, true);
            git(dir, 'checkout', '-q', '-b', 'feat/attacker', 'feat/victim');
            fs.writeFileSync(path.join(dir, 'README.md'), '# hijacked\n', 'utf8');
            git(dir, 'add', 'README.md');
            git(dir, 'commit', '-qm', 'docs: hijack');
            const hijackSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
            assert.equal((await runCLI(['guard', 'verify', '--sha', hijackSha, '--branch', 'feat/attacker'], null, dir, { isTTY: false })).success, false);

            // SPEC-BLK-06(3): issueGateReceipt refuses Level < 3 without creating .agent/.receipt-key
            const lvl1Repo = createTempGitRepo({ withDevelop: false });
            cleanups.push(lvl1Repo.cleanup);
            const savedKey = process.env.SEALIT_RECEIPT_KEY;
            delete process.env.SEALIT_RECEIPT_KEY;
            try {
              fs.mkdirSync(path.join(lvl1Repo.dir, '.agent'), { recursive: true });
              fs.writeFileSync(path.join(lvl1Repo.dir, '.agent/sealit-config.json'), JSON.stringify({ version: '0.1.0', level: 1, modules: [{ name: 'root', path: '.', commands: {}, thresholds: {} }] }), 'utf8');
              git(lvl1Repo.dir, 'add', '-A');
              git(lvl1Repo.dir, 'commit', '-qm', 'chore: lvl1');
              await runCLI(['begin', '--branch', 'feat/l1', '--base', 'main', '--checkout', '--title', 'l1'], null, lvl1Repo.dir, { isTTY: false });
              fs.writeFileSync(path.join(lvl1Repo.dir, 'x.js'), 'export const x = 1;\n', 'utf8');
              git(lvl1Repo.dir, 'add', 'x.js');
              git(lvl1Repo.dir, 'commit', '-qm', 'feat: x');
              assert.equal((await runCLI(['gate', '--no-cache'], null, lvl1Repo.dir, { isTTY: false })).success, true);
              const l1Rec = issueGateReceipt({ repoRoot: lvl1Repo.dir });
              assert.equal(l1Rec.success, false);
              assert.match(l1Rec.reason, /Level 3/i);
              assert.equal(fs.existsSync(path.join(lvl1Repo.dir, '.agent/.receipt-key')), false);
            } finally {
              process.env.SEALIT_RECEIPT_KEY = savedKey;
            }

            // BLK-04a/b/c: Gitflow develop -> main --no-ff merge on top of notes-squashed develop verifies AND blocks post-release replay + stale-overwrite!
            const gfNotes = createTempGitRepo({ withDevelop: true });
            cleanups.push(gfNotes.cleanup);
            fs.mkdirSync(path.join(gfNotes.dir, '.git/nohooks'), { recursive: true });
            git(gfNotes.dir, 'config', 'core.hooksPath', '.git/nohooks');
            fs.mkdirSync(path.join(gfNotes.dir, '.agent'), { recursive: true });
            fs.writeFileSync(
              path.join(gfNotes.dir, '.agent/sealit-config.json'),
              JSON.stringify({
                version: '0.1.0', level: 3, branching: 'gitflow', receipts: { storage: 'notes' },
                archlens: { enabled: false, policyPath: '.archlens/policy.json' },
                modules: [{ name: 'root', path: '.', commands: {}, thresholds: { diffCoverage: null, mutationScore: null } }],
                exemptions: []
              }, null, 2) + '\n',
              'utf8'
            );
            git(gfNotes.dir, 'add', '-A');
            git(gfNotes.dir, 'commit', '-qm', 'chore: gf notes baseline');
            git(gfNotes.dir, 'branch', '-f', 'main', 'develop');
            const b0 = git(gfNotes.dir, 'rev-parse', 'develop').stdout.trim();

            // Cut stale branch feat/stale-clobber at b0 touching shared.mjs
            await runCLI(['begin', '--branch', 'feat/stale-clobber', '--base', 'develop', '--checkout', '--title', 'clobber'], null, gfNotes.dir, { isTTY: false });
            fs.writeFileSync(path.join(gfNotes.dir, 'shared.mjs'), 'export const v = "clobber";\n', 'utf8');
            git(gfNotes.dir, 'add', 'shared.mjs');
            git(gfNotes.dir, 'commit', '-qm', 'feat: stale clobber');
            assert.equal((await runCLI(['gate', '--no-cache'], null, gfNotes.dir, { isTTY: false })).success, true);
            assert.equal((await runCLI(['review', 'record', '--verdict', 'approve', '--reviewer', '@lead', '--commit'], null, gfNotes.dir, { isTTY: false })).success, true);

            // Cut feat/g1 at b0 touching shared.mjs, squash-merge into develop, then --no-ff merge develop -> main!
            git(gfNotes.dir, 'checkout', '-q', 'develop');
            await runCLI(['begin', '--branch', 'feat/g1', '--base', 'develop', '--checkout', '--title', 'g1'], null, gfNotes.dir, { isTTY: false });
            fs.writeFileSync(path.join(gfNotes.dir, 'shared.mjs'), 'export const v = "g1";\n', 'utf8');
            git(gfNotes.dir, 'add', 'shared.mjs');
            git(gfNotes.dir, 'commit', '-qm', 'feat: g1');
            assert.equal((await runCLI(['gate', '--no-cache'], null, gfNotes.dir, { isTTY: false })).success, true);
            assert.equal((await runCLI(['review', 'record', '--verdict', 'approve', '--reviewer', '@lead', '--commit'], null, gfNotes.dir, { isTTY: false })).success, true);

            git(gfNotes.dir, 'checkout', '-q', 'develop');
            git(gfNotes.dir, 'merge', '--squash', 'feat/g1');
            git(gfNotes.dir, 'commit', '-qm', 'Squash feat/g1');
            assert.equal(verifyGateReceipt({ headSha: git(gfNotes.dir, 'rev-parse', 'develop').stdout.trim(), repoRoot: gfNotes.dir }).valid, true);

            // BLK-04b: Single-parent commit on top of develop overwriting shared.mjs using feat/stale-clobber's b0 note receipt MUST fail!
            git(gfNotes.dir, 'checkout', '-q', '-b', 'tmp/clobber-dev', 'develop');
            fs.writeFileSync(path.join(gfNotes.dir, 'shared.mjs'), 'export const v = "clobber";\n', 'utf8');
            git(gfNotes.dir, 'add', 'shared.mjs');
            git(gfNotes.dir, 'commit', '-qm', 'evil: overwrite g1 using b0 stale note');
            const clobberSha = git(gfNotes.dir, 'rev-parse', 'HEAD').stdout.trim();
            git(gfNotes.dir, 'branch', '-f', 'develop', clobberSha);
            assert.equal(verifyGateReceipt({ headSha: clobberSha, repoRoot: gfNotes.dir }).valid, false, 'Stale note receipt must not step over and clobber notes-sealed base commit');
            git(gfNotes.dir, 'branch', '-f', 'develop', `${clobberSha}~1`);

            // BLK-04c: --no-ff release merge develop -> main on top of notes-squashed develop MUST verify!
            git(gfNotes.dir, 'checkout', '-q', 'main');
            git(gfNotes.dir, 'merge', '--no-ff', '-qm', 'Release develop to main', 'develop');
            const gfMainTip = git(gfNotes.dir, 'rev-parse', 'main').stdout.trim();
            const gfRelVer = verifyGateReceipt({ headSha: gfMainTip, repoRoot: gfNotes.dir });
            assert.equal(gfRelVer.valid, true, `Gitflow release merge of notes-squashed develop failed: ${gfRelVer.reason}`);

            // BLK-04a: Replaying feat/g1's note receipt on a new commit after main^2 merge MUST fail!
            git(gfNotes.dir, 'checkout', '-q', '-b', 'feat/g1', 'main');
            fs.writeFileSync(path.join(gfNotes.dir, 'tmp.mjs'), '1\n', 'utf8');
            git(gfNotes.dir, 'add', 'tmp.mjs');
            git(gfNotes.dir, 'commit', '-qm', 'tmp');
            fs.rmSync(path.join(gfNotes.dir, 'tmp.mjs'));
            git(gfNotes.dir, 'add', '-A');
            git(gfNotes.dir, 'commit', '-qm', 'evil: replay g1 note after main^2 merge');
            assert.equal(verifyGateReceipt({ headSha: git(gfNotes.dir, 'rev-parse', 'HEAD').stdout.trim(), repoRoot: gfNotes.dir }).valid, false);
          }
        } finally {
          delete process.env.SEALIT_RECEIPT_KEY;
        }
      });
    }
  });
});
