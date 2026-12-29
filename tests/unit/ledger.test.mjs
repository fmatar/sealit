import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTempGitRepo, git, withoutReceiptEnv } from '../helpers/test-harness.mjs';
import {
  AUDIT_LEDGER_FILE,
  AUDIT_RECORDS_DIR,
  appendAuditRecord,
  calculateStandaloneRecordHash,
  checkpointAuditChain,
  hasArchivedReceiptSig,
  isSupportedRecordVersion,
  mergeAuditChainFiles,
  migrateAuditChainToRecords,
  readCommitAuditState,
  reindexAuditChain,
  usesPerRecordAuditStore,
  verifyAuditChain,
  verifyAuditChainContent,
  verifyCheckpointContinuity,
  verifyStandaloneRecordContent
} from '../../.agent/scripts/lib/ledger.mjs';
import { signReceiptPayload, verifyReceiptSignature } from '../../.agent/scripts/lib/receipt.mjs';
import { runCLI } from '../../.agent/scripts/sealit-engine.mjs';

const cleanups = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()();
});

function makeSignedReceipt(issueId, headSha, key) {
  const payload = {
    receiptId: `GATE-RECEIPT-${issueId}-${headSha.slice(0, 8)}`,
    version: '0.1.0',
    issueId,
    branch: `feat/${issueId}`,
    headSha,
    treeSha: 'a'.repeat(64),
    mode: 'code',
    peerReviewApproved: true,
    reviewer: '@fmatar',
    driftPassed: true,
    archPassed: true,
    issuedAt: new Date().toISOString()
  };
  return {
    ...payload,
    signature: {
      alg: 'HMAC-SHA256',
      keyId: '0123456789abcdef',
      value: signReceiptPayload(payload, key)
    }
  };
}

describe('Ring 1: lib/ledger.mjs — Concurrent-PR Audit Reindex & 3-Way Git Merge Driver', () => {
  it('reindexAuditChain cleanly re-links branch-local records onto an updated base chain while preserving receipt signatures', async () => {
    await withoutReceiptEnv(async () => {
      const { dir, cleanup } = createTempGitRepo();
      cleanups.push(cleanup);
      const key = Buffer.from('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', 'utf8');

      // Base commit on develop with record 0
      appendAuditRecord({ event: 'ADR_APPROVED', metadata: { id: 'ADR-001' }, repoRoot: dir });
      git(dir, 'add', AUDIT_LEDGER_FILE);
      git(dir, 'commit', '-q', '-m', 'chore: base ledger');

      // Branch B forks from develop
      git(dir, 'checkout', '-q', '-b', 'feat/branch-b', 'develop');
      const recB = makeSignedReceipt('L-2', '2'.repeat(40), key);
      appendAuditRecord({ event: 'STAGE_7_GATE_RECEIPT_SIGNED', metadata: recB, repoRoot: dir });
      git(dir, 'add', AUDIT_LEDGER_FILE);
      git(dir, 'commit', '-q', '-m', 'chore: seal branch B');

      // Meanwhile Branch A merges into develop, advancing develop's ledger
      git(dir, 'checkout', '-q', 'develop');
      const recA = makeSignedReceipt('L-1', '1'.repeat(40), key);
      appendAuditRecord({ event: 'STAGE_7_GATE_RECEIPT_SIGNED', metadata: recA, repoRoot: dir });
      git(dir, 'add', AUDIT_LEDGER_FILE);
      git(dir, 'commit', '-q', '-m', 'chore: merge branch A into develop');

      // Switch back to Branch B: its index 1 conflicts with develop's index 1
      git(dir, 'checkout', '-q', 'feat/branch-b');

      // Dry-run reports change without modifying file
      const dry = reindexAuditChain({ baseBranch: 'develop', repoRoot: dir, write: false });
      assert.equal(dry.success, true);
      assert.equal(dry.changed, true);
      assert.equal(dry.written, false);
      assert.equal(dry.recordsCount, 3);
      assert.equal(dry.appendedCount, 1);
      assert.equal(verifyAuditChain(dir).recordsCount, 2);

      // Apply via CLI `audit reindex --write`
      const cliRes = await runCLI(['audit', 'reindex', '--base', 'develop', '--write', '--json'], null, dir);
      assert.equal(cliRes.success, true);
      assert.equal(cliRes.audit.written, true);
      assert.equal(cliRes.audit.recordsCount, 3);

      // Resulting chain is valid, extends develop, and preserves BOTH cryptographic signatures!
      const chain = verifyAuditChain(dir);
      assert.equal(chain.valid, true);
      assert.equal(chain.recordsCount, 3);
      assert.equal(chain.gateReceiptsCount, 2);
      assert.equal(verifyReceiptSignature(chain.records[1].metadata, key), true);
      assert.equal(verifyReceiptSignature(chain.records[2].metadata, key), true);

      // Second run is a clean idempotent no-op
      const again = reindexAuditChain({ baseBranch: 'develop', repoRoot: dir, write: true });
      assert.equal(again.success, true);
      assert.equal(again.changed, false);
    });
  });

  it('reindexAuditChain fails closed on missing base branch or corrupted local ledger', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    const missingBase = reindexAuditChain({ baseBranch: 'nonexistent-branch', repoRoot: dir });
    assert.equal(missingBase.success, false);
    assert.match(missingBase.error, /Cannot resolve base branch/);

    fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(dir, AUDIT_LEDGER_FILE), '{"index":0,"previousHash":"bad","currentHash":"bad"}\n', 'utf8');
    const corrupt = reindexAuditChain({ baseBranch: 'develop', repoRoot: dir });
    assert.equal(corrupt.success, false);
    assert.match(corrupt.error, /Local audit ledger is corrupted/);
  });

  it('mergeAuditChainFiles cleanly merges diverged ledgers, handles fast-forward, and fails closed on corruption or truncation', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-merge-drv-'));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const key = Buffer.from('abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789', 'utf8');

    const { dir: baseRepo, cleanup: cleanBase } = createTempGitRepo();
    cleanups.push(cleanBase);
    appendAuditRecord({ event: 'ADR_CREATED', metadata: { id: 'ADR-001' }, repoRoot: baseRepo });
    const baseText = fs.readFileSync(path.join(baseRepo, AUDIT_LEDGER_FILE), 'utf8');

    const baseFile = path.join(tmp, 'base.jsonl');
    const oursFile = path.join(tmp, 'ours.jsonl');
    const theirsFile = path.join(tmp, 'theirs.jsonl');
    fs.writeFileSync(baseFile, baseText, 'utf8');

    // Create diverged ours & theirs from base
    const { dir: oursRepo, cleanup: cleanOurs } = createTempGitRepo();
    cleanups.push(cleanOurs);
    fs.mkdirSync(path.join(oursRepo, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(oursRepo, AUDIT_LEDGER_FILE), baseText, 'utf8');
    appendAuditRecord({ event: 'STAGE_7_GATE_RECEIPT_SIGNED', metadata: makeSignedReceipt('L-10', 'a'.repeat(40), key), repoRoot: oursRepo });
    fs.writeFileSync(oursFile, fs.readFileSync(path.join(oursRepo, AUDIT_LEDGER_FILE), 'utf8'), 'utf8');

    const { dir: theirsRepo, cleanup: cleanTheirs } = createTempGitRepo();
    cleanups.push(cleanTheirs);
    fs.mkdirSync(path.join(theirsRepo, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(theirsRepo, AUDIT_LEDGER_FILE), baseText, 'utf8');
    appendAuditRecord({ event: 'STAGE_7_GATE_RECEIPT_SIGNED', metadata: makeSignedReceipt('L-11', 'b'.repeat(40), key), repoRoot: theirsRepo });
    fs.writeFileSync(theirsFile, fs.readFileSync(path.join(theirsRepo, AUDIT_LEDGER_FILE), 'utf8'), 'utf8');

    // Run via CLI `audit merge-driver <base> <ours> <theirs>`
    const cliMerged = await runCLI(['audit', 'merge-driver', baseFile, oursFile, theirsFile, '--json'], null, baseRepo);
    assert.equal(cliMerged.success, true);
    assert.equal(cliMerged.audit.recordsCount, 3);
    assert.equal(cliMerged.audit.appendedCount, 1);

    const mergedChain = verifyAuditChainContent(fs.readFileSync(oursFile, 'utf8'));
    assert.equal(mergedChain.valid, true);
    assert.equal(mergedChain.recordsCount, 3);
    assert.equal(verifyReceiptSignature(mergedChain.records[1].metadata, key), true);
    assert.equal(verifyReceiptSignature(mergedChain.records[2].metadata, key), true);

    // Strict fast-forward: ours == base, theirs has 2 records -> preserves theirs verbatim
    fs.writeFileSync(oursFile, baseText, 'utf8');
    const ff = mergeAuditChainFiles({ basePath: baseFile, oursPath: oursFile, theirsPath: theirsFile });
    assert.equal(ff.success, true);
    assert.equal(fs.readFileSync(oursFile, 'utf8'), fs.readFileSync(theirsFile, 'utf8'));

    // Fail closed on missing args
    assert.equal(mergeAuditChainFiles({}).success, false);
    const badCli = await runCLI(['audit', 'merge-driver', baseFile, oursFile, '--json'], null, baseRepo);
    assert.equal(badCli.success, false);
    assert.equal(badCli.exitCode, 2);

    // Fail closed on truncated ancestor history
    const emptyOurs = path.join(tmp, 'empty.jsonl');
    fs.writeFileSync(emptyOurs, '', 'utf8');
    const trunc = mergeAuditChainFiles({ basePath: baseFile, oursPath: emptyOurs, theirsPath: theirsFile });
    assert.equal(trunc.success, false);
    assert.match(trunc.error, /truncated or rewrote ancestor history/);

    // Fail closed on corrupted input
    const badFile = path.join(tmp, 'bad.jsonl');
    fs.writeFileSync(badFile, '{not-json\n', 'utf8');
    assert.equal(mergeAuditChainFiles({ basePath: baseFile, oursPath: oursFile, theirsPath: badFile }).success, false);

    // Fail closed on theirs truncating ancestor history & missing input paths
    assert.equal(mergeAuditChainFiles({ basePath: baseFile, oursPath: oursFile, theirsPath: emptyOurs }).success, false);
    assert.equal(mergeAuditChainFiles({ basePath: path.join(tmp, 'missing.jsonl'), oursPath: oursFile, theirsPath: theirsFile }).success, false);
  });

  it('reindexAuditChain fails closed when local ledger truncates merge-base history or docs/AUDIT_CHAIN.jsonl is a symlink', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    appendAuditRecord({ event: 'ADR_APPROVED', metadata: { id: 'ADR-001' }, repoRoot: dir });
    git(dir, 'add', AUDIT_LEDGER_FILE);
    git(dir, 'commit', '-q', '-m', 'chore: ancestor ledger');

    git(dir, 'checkout', '-q', '-b', 'feat/tamper', 'develop');
    // Truncate local ledger and forge a fresh self-consistent chain from GENESIS
    fs.writeFileSync(path.join(dir, AUDIT_LEDGER_FILE), '', 'utf8');
    appendAuditRecord({ event: 'ADR_APPROVED', metadata: { id: 'ADR-FAKE' }, repoRoot: dir });
    const tampered = reindexAuditChain({ baseBranch: 'develop', repoRoot: dir, write: false });
    assert.equal(tampered.success, false);
    assert.match(tampered.error, /truncated or rewrote merge-base history/);

    // Symlink at docs/AUDIT_CHAIN.jsonl is refused
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-ledger-ext-'));
    cleanups.push(() => fs.rmSync(outside, { recursive: true, force: true }));
    const extTarget = path.join(outside, 'victim.jsonl');
    fs.writeFileSync(extTarget, '', 'utf8');
    fs.unlinkSync(path.join(dir, AUDIT_LEDGER_FILE));
    fs.symlinkSync(extTarget, path.join(dir, AUDIT_LEDGER_FILE));
    assert.throws(() => appendAuditRecord({ event: 'ADR_CREATED', metadata: { id: 'ADR-9' }, repoRoot: dir }), /Refusing symlink/);
    assert.throws(() => reindexAuditChain({ baseBranch: 'develop', repoRoot: dir, write: true }), /Refusing symlink/);
    // verifyAuditChain also refuses symlinked ledger and verifyAuditChainContent rejects non-object JSON lines
    const symCheck = verifyAuditChain(dir);
    assert.equal(symCheck.valid, false);
    assert.match(symCheck.error, /Refusing symlink/);
    for (const badLine of ['null', '[]', '"str"', '123']) {
      const badRes = verifyAuditChainContent(`${badLine}\n`);
      assert.equal(badRes.valid, false);
      assert.match(badRes.error, /expected JSON object/i);
    }
  });

  it('v0.0.6: mergeAuditChainFiles preserves protected branch prefix when back-merging develop into a feature branch and reindexAuditChain recovers reordered ledgers', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-merge-v006-'));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const baseRepo = createTempGitRepo();
    cleanups.push(baseRepo.cleanup);
    appendAuditRecord({ event: 'ADR_CREATED', metadata: { id: 'ADR-001' }, repoRoot: baseRepo.dir });
    const baseText = fs.readFileSync(path.join(baseRepo.dir, AUDIT_LEDGER_FILE), 'utf8');

    const oursRepo = createTempGitRepo();
    cleanups.push(oursRepo.cleanup);
    fs.mkdirSync(path.join(oursRepo.dir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(oursRepo.dir, AUDIT_LEDGER_FILE), baseText, 'utf8');
    appendAuditRecord({ event: 'ADR_CREATED', metadata: { id: 'ADR-FEAT' }, repoRoot: oursRepo.dir });

    const theirsRepo = createTempGitRepo();
    cleanups.push(theirsRepo.cleanup);
    fs.mkdirSync(path.join(theirsRepo.dir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(theirsRepo.dir, AUDIT_LEDGER_FILE), baseText, 'utf8');
    appendAuditRecord({ event: 'ADR_CREATED', metadata: { id: 'ADR-DEV' }, repoRoot: theirsRepo.dir });

    const baseFile = path.join(tmp, 'base.jsonl');
    const oursFile = path.join(tmp, 'ours.jsonl');
    const theirsFile = path.join(tmp, 'theirs.jsonl');
    fs.writeFileSync(baseFile, baseText, 'utf8');
    fs.writeFileSync(oursFile, fs.readFileSync(path.join(oursRepo.dir, AUDIT_LEDGER_FILE), 'utf8'), 'utf8');
    fs.writeFileSync(theirsFile, fs.readFileSync(path.join(theirsRepo.dir, AUDIT_LEDGER_FILE), 'utf8'), 'utf8');

    // Simulating `git merge origin/develop` into feature branch: theirs (develop) prefix is preserved strictly!
    const prevReflog = process.env.GIT_REFLOG_ACTION;
    process.env.GIT_REFLOG_ACTION = 'merge origin/develop';
    try {
      const merged = mergeAuditChainFiles({ basePath: baseFile, oursPath: oursFile, theirsPath: theirsFile });
      assert.equal(merged.success, true, merged.error);
      const chain = verifyAuditChainContent(fs.readFileSync(oursFile, 'utf8'));
      assert.equal(chain.valid, true);
      assert.equal(chain.records[1].metadata.id, 'ADR-DEV');
      assert.equal(chain.records[2].metadata.id, 'ADR-FEAT');
    } finally {
      if (prevReflog === undefined) delete process.env.GIT_REFLOG_ACTION;
      else process.env.GIT_REFLOG_ACTION = prevReflog;
    }
  });

  it('Track 3B: checkpointAuditChain archives older records into verifiable EPOCH_CHECKPOINT and fails closed on tampered archives', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    for (let i = 1; i <= 5; i++) {
      appendAuditRecord({ event: 'ADR_APPROVED', metadata: { id: `ADR-00${i}` }, repoRoot: dir });
    }
    const baseChain = { present: true, ...verifyAuditChain(dir) };
    assert.equal(baseChain.recordsCount, 5);

    // Invalid --keep fails cleanly; keep >= count is a no-op
    assert.equal(checkpointAuditChain({ keep: -1, repoRoot: dir }).success, false);
    const noop = checkpointAuditChain({ keep: 10, repoRoot: dir });
    assert.equal(noop.success, true);
    assert.equal(noop.needed, false);

    // Dry-run reports plan without modifying disk
    const dry = checkpointAuditChain({ keep: 2, write: false, repoRoot: dir });
    assert.equal(dry.success, true);
    assert.equal(dry.needed, true);
    assert.equal(dry.written, false);
    assert.equal(dry.archivedRecordsCount, 3);
    assert.equal(fs.existsSync(path.join(dir, dry.archivedFile)), false);

    // Write archives first 3 records and retains last 2 linked from EPOCH_CHECKPOINT record 0
    const cp = checkpointAuditChain({ keep: 2, write: true, repoRoot: dir });
    assert.equal(cp.success, true, cp.error);
    assert.equal(cp.written, true);
    assert.equal(cp.recordsCount, 3);
    assert.equal(fs.existsSync(path.join(dir, cp.archivedFile)), true);

    const activeChain = { present: true, ...verifyAuditChain(dir) };
    assert.equal(activeChain.valid, true);
    assert.equal(activeChain.records[0].event, 'EPOCH_CHECKPOINT');
    assert.equal(activeChain.records[1].metadata.id, 'ADR-004');
    assert.equal(activeChain.records[2].metadata.id, 'ADR-005');
    assert.equal(verifyCheckpointContinuity(activeChain, baseChain, { repoRoot: dir }), true);

    // Rejects invalid path traversal, symlinked archive, mismatched archivedGateReceiptsCount, and mismatched retained timestamp
    const badPathChain = { ...activeChain, records: [{ ...activeChain.records[0], metadata: { ...activeChain.records[0].metadata, archivedFile: '../escape.jsonl' } }, ...activeChain.records.slice(1)] };
    assert.equal(verifyCheckpointContinuity(badPathChain, baseChain, { repoRoot: dir }), false);
    const badCountChain = { ...activeChain, records: [{ ...activeChain.records[0], metadata: { ...activeChain.records[0].metadata, archivedGateReceiptsCount: 99 } }, ...activeChain.records.slice(1)] };
    assert.equal(verifyCheckpointContinuity(badCountChain, baseChain, { repoRoot: dir }), false);
    const badTsBase = { ...baseChain, records: baseChain.records.map((r, i) => (i === 3 ? { ...r, timestamp: '1999-01-01T00:00:00.000Z' } : r)) };
    assert.equal(verifyCheckpointContinuity(activeChain, badTsBase, { repoRoot: dir }), false);
    assert.equal(hasArchivedReceiptSig(activeChain, 'deadbeef', { repoRoot: dir }), false);

    // Tampering with the archived file breaks SHA-256 continuity and fails closed on archived signature check
    fs.appendFileSync(path.join(dir, cp.archivedFile), '\n', 'utf8');
    assert.equal(verifyCheckpointContinuity(activeChain, baseChain, { repoRoot: dir }), false);
    assert.equal(hasArchivedReceiptSig(activeChain, 'deadbeef', { repoRoot: dir }), true);

    // Symlinked archive on disk is refused
    const outsideArch = path.join(os.tmpdir(), `sealit-sym-arch-${Date.now()}.jsonl`);
    cleanups.push(() => fs.rmSync(outsideArch, { force: true }));
    fs.writeFileSync(outsideArch, 'x', 'utf8');
    fs.unlinkSync(path.join(dir, cp.archivedFile));
    fs.symlinkSync(outsideArch, path.join(dir, cp.archivedFile));
    assert.equal(verifyCheckpointContinuity(activeChain, baseChain, { repoRoot: dir }), false);
  });

  it('checkpointAuditChain holds lock across read+write and chained checkpoints preserve continuity against original and intermediate bases', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    for (let i = 1; i <= 6; i++) {
      appendAuditRecord({ event: 'ADR_APPROVED', metadata: { id: `ADR-00${i}` }, repoRoot: dir });
    }
    const origBase = { present: true, ...verifyAuditChain(dir) };

    const cp1 = checkpointAuditChain({ keep: 3, write: true, repoRoot: dir });
    assert.equal(cp1.success, true, cp1.error);
    const midBase = { present: true, ...verifyAuditChain(dir) };

    const cp2 = checkpointAuditChain({ keep: 2, write: true, repoRoot: dir });
    assert.equal(cp2.success, true, cp2.error);
    const active2 = { present: true, ...verifyAuditChain(dir) };

    assert.equal(verifyCheckpointContinuity(active2, origBase, { repoRoot: dir }), true);
    assert.equal(verifyCheckpointContinuity(active2, midBase, { repoRoot: dir }), true);

    // Chained checkpoint fails closed when maxDepth is exceeded
    assert.equal(verifyCheckpointContinuity(active2, origBase, { repoRoot: dir, maxDepth: 1 }), false);

    // Lock contention blocks checkpointAuditChain --write before reading/rewriting ledger
    const lockPath = path.join(dir, '.agent/.audit-chain.lock');
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'held', createdAt: Date.now() }), 'utf8');
    try {
      assert.throws(() => checkpointAuditChain({ keep: 1, write: true, repoRoot: dir }), (e) => e.code === 'FILE_LOCK_TIMEOUT');
    } finally {
      fs.unlinkSync(lockPath);
    }
  });

  it('O1 & O2: validates standalone record versions/hashes, frozen JSONL guards, disk & commit audit state errors, usesPerRecordAuditStore, and migrateAuditChainToRecords', () => {
    // 1. Version checks
    assert.equal(isSupportedRecordVersion('0.1.0'), true);
    assert.equal(isSupportedRecordVersion('0.2.0'), true);
    assert.equal(isSupportedRecordVersion('9.9.9'), false);
    assert.equal(isSupportedRecordVersion(123), false);
    assert.equal(isSupportedRecordVersion(undefined, { allowLegacyUnversioned: false }), false);
    assert.equal(isSupportedRecordVersion(undefined, { allowLegacyUnversioned: true }), true);

    // 2. Standalone record verification edge cases
    assert.match(verifyStandaloneRecordContent('{bad', 'r.json').error, /Malformed JSON/);
    for (const nonObj of ['null', '[]', '"str"', '42']) {
      assert.match(verifyStandaloneRecordContent(nonObj, 'r.json').error, /expected JSON object/);
    }
    assert.match(
      verifyStandaloneRecordContent(JSON.stringify({ version: '9.9.9', id: 'a', timestamp: '2026-01-01T00:00:00Z', event: 'E', metadata: {} }), 'r.json').error,
      /Unsupported audit record format version/
    );
    for (const missingField of [
      { version: '0.2.0', id: '  ', timestamp: '2026-01-01T00:00:00Z', event: 'E', metadata: {} },
      { version: '0.2.0', id: 'id1', timestamp: '', event: 'E', metadata: {} },
      { version: '0.2.0', id: 'id1', timestamp: '2026-01-01T00:00:00Z', event: ' ', metadata: {} }
    ]) {
      assert.match(verifyStandaloneRecordContent(JSON.stringify(missingField), 'r.json').error, /missing required id, timestamp, or event/);
    }
    for (const badMeta of [null, [], 'str']) {
      assert.match(
        verifyStandaloneRecordContent(JSON.stringify({ version: '0.2.0', id: 'id1', timestamp: '2026-01-01T00:00:00Z', event: 'E', metadata: badMeta }), 'r.json').error,
        /invalid metadata object/
      );
    }
    const baseRec = { version: '0.2.0', id: '20261229-evt-abcd1234', timestamp: '2026-12-29T00:00:00.000Z', event: 'STAGE_7_GATE_RECEIPT_SIGNED', metadata: { ok: true } };
    const goodHash = calculateStandaloneRecordHash(baseRec);
    assert.match(
      verifyStandaloneRecordContent(JSON.stringify({ ...baseRec, recordHash: '0'.repeat(64) }), 'docs/audit/records/2026/12/a.json').error,
      /SHA-256 tampering detected/
    );
    const okRec = verifyStandaloneRecordContent(JSON.stringify({ ...baseRec, recordHash: goodHash }), 'docs/audit/records/2026/12/a.json');
    assert.equal(okRec.valid, true);
    assert.equal(okRec.record._fromRecordsDir, true);
    assert.equal(okRec.record._relFile, 'docs/audit/records/2026/12/a.json');
    assert.equal(okRec.record.currentHash, goodHash);

    // 3. usesPerRecordAuditStore, frozen JSONL guard, disk/commit errors, and migrateAuditChainToRecords
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);
    assert.equal(usesPerRecordAuditStore(dir), false);
    assert.deepEqual(readCommitAuditState('', dir).records, []);
    assert.equal(readCommitAuditState('', dir).present, false);

    // Seed pre-v0.2.0 ledger.mjs on develop so non-forced migrate refuses cleanly
    fs.mkdirSync(path.join(dir, '.agent/scripts/lib'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.agent/scripts/lib/ledger.mjs'), 'export const LEGACY = true;\n', 'utf8');
    appendAuditRecord({ event: 'STAGE_7_GATE_RECEIPT_SIGNED', metadata: { r: 1 }, repoRoot: dir });
    assert.equal(usesPerRecordAuditStore(dir), false);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'chore: pre-v0.2.0 base');
    git(dir, 'checkout', '-q', '-b', 'feat/mig-test', 'develop');

    const refused = migrateAuditChainToRecords({ write: false, force: false, repoRoot: dir });
    assert.equal(refused.success, false);
    assert.match(refused.error, /pre-v0\.2\.0 verifier/);

    // Dry-run with force succeeds without modifying disk
    const dryMig = migrateAuditChainToRecords({ write: false, force: true, repoRoot: dir });
    assert.equal(dryMig.success, true);
    assert.equal(dryMig.written, false);
    assert.equal(dryMig.archivedRecordsCount, 1);
    assert.match(dryMig.message, /Dry-run/);
    assert.equal(usesPerRecordAuditStore(dir), false);

    // Write migration freezes AUDIT_CHAIN.jsonl and enables per-record storage
    const appliedMig = migrateAuditChainToRecords({ write: true, force: true, repoRoot: dir });
    assert.equal(appliedMig.success, true);
    assert.equal(appliedMig.written, true);
    assert.equal(appliedMig.alreadyFrozen, false);
    assert.ok(appliedMig.archivedFile);
    assert.equal(usesPerRecordAuditStore(dir), true);

    // Idempotent second migration sees alreadyFrozen: true
    const secondMig = migrateAuditChainToRecords({ write: true, force: true, repoRoot: dir });
    assert.equal(secondMig.success, true);
    assert.equal(secondMig.alreadyFrozen, true);

    // Appending onto a frozen JSONL chain directly fails verifyAuditChainContent!
    const frozenRaw = fs.readFileSync(path.join(dir, AUDIT_LEDGER_FILE), 'utf8').trim();
    const frozenRec0 = JSON.parse(frozenRaw);
    const extraHash = JSON.parse(fs.readFileSync(path.join(dir, appliedMig.archivedFile), 'utf8').trim());
    // Construct valid hash link at index 1 after frozen EPOCH_CHECKPOINT -> must be rejected as frozen!
    const { createHash } = process.getBuiltinModule('node:crypto');
    const idx1Ts = '2026-12-29T01:00:00.000Z';
    const idx1Hash = createHash('sha256').update(JSON.stringify({ index: 1, timestamp: idx1Ts, event: 'SNEAK', metadata: {}, previousHash: frozenRec0.currentHash })).digest('hex');
    const sneakyFrozen = `${frozenRaw}\n${JSON.stringify({ index: 1, timestamp: idx1Ts, event: 'SNEAK', metadata: {}, previousHash: frozenRec0.currentHash, currentHash: idx1Hash })}\n`;
    const frozenCheck = verifyAuditChainContent(sneakyFrozen);
    assert.equal(frozenCheck.valid, false);
    assert.match(frozenCheck.error, /Frozen audit ledger/);
    assert.ok(extraHash);

    // appendAuditRecord now writes per-file records into docs/audit/records/YYYY/MM/
    const r1 = appendAuditRecord({ event: 'STAGE_7_GATE_RECEIPT_SIGNED', metadata: { seq: 1 }, repoRoot: dir });
    const r2 = appendAuditRecord({ event: 'ADR_APPROVED', metadata: { seq: 2 }, repoRoot: dir });
    assert.equal(r1.storage, 'records');
    assert.match(r1.relAuditPath, /^docs\/audit\/records\/\d{4}\/\d{2}\/.+\.json$/);
    assert.ok(r2.relAuditPath);

    const diskVerified = verifyAuditChain(dir);
    assert.equal(diskVerified.valid, true);
    assert.equal(diskVerified.recordsCount, 3); // 1 frozen checkpoint + 2 per-file records
    assert.equal(diskVerified.gateReceiptsCount, 1);

    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'chore: migrated records');
    const migratedSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
    const commitState = readCommitAuditState(migratedSha, dir);
    assert.equal(commitState.present, true);
    assert.equal(commitState.valid, true);
    assert.equal(commitState.recordsCount, 3);
    assert.equal(commitState.gateReceiptsCount, 1);
    assert.equal(commitState.recordFilesSet.has(r1.relAuditPath), true);

    // Invalid filename inside docs/audit/records fails both disk verifyAuditChain and commit readCommitAuditState
    const strayPath = path.join(dir, AUDIT_RECORDS_DIR, 'bad-file.txt');
    fs.writeFileSync(strayPath, 'oops\n', 'utf8');
    const badDisk = verifyAuditChain(dir);
    assert.equal(badDisk.valid, false);
    assert.match(badDisk.error, /Invalid file path/);
    git(dir, 'add', strayPath);
    git(dir, 'commit', '-qm', 'bad: stray file in records dir');
    const badSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
    const badCommitState = readCommitAuditState(badSha, dir);
    assert.equal(badCommitState.valid, false);
    assert.match(badCommitState.error, /Invalid file path/);
    fs.unlinkSync(strayPath);

    // MIN-3: top-level docs/audit/records/.gitkeep is allowed on disk, whereas nested .gitkeep fails verifyAuditChain (matching readCommitAuditState)
    const topGitkeep = path.join(dir, AUDIT_RECORDS_DIR, '.gitkeep');
    fs.writeFileSync(topGitkeep, '', 'utf8');
    assert.equal(verifyAuditChain(dir).valid, true);
    const nestedGitkeep = path.join(dir, AUDIT_RECORDS_DIR, '2026', '.gitkeep');
    fs.mkdirSync(path.dirname(nestedGitkeep), { recursive: true });
    fs.writeFileSync(nestedGitkeep, '', 'utf8');
    const badNestedGitkeep = verifyAuditChain(dir);
    assert.equal(badNestedGitkeep.valid, false);
    assert.match(badNestedGitkeep.error, /Invalid file path 'docs\/audit\/records\/2026\/\.gitkeep'/);
    fs.unlinkSync(nestedGitkeep);

    // Symlink inside docs/audit/records fails disk verifyAuditChain
    const extTmp = path.join(os.tmpdir(), `sealit-rec-sym-${Date.now()}.json`);
    cleanups.push(() => fs.rmSync(extTmp, { force: true }));
    fs.writeFileSync(extTmp, '{}', 'utf8');
    const symInside = path.join(dir, AUDIT_RECORDS_DIR, '2026', '12', 'sym.json');
    fs.mkdirSync(path.dirname(symInside), { recursive: true });
    fs.symlinkSync(extTmp, symInside);
    assert.equal(verifyAuditChain(dir).valid, false);
    fs.unlinkSync(symInside);
  });
});
