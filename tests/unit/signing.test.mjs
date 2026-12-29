import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createTempGitRepo, git, withoutReceiptEnv } from '../helpers/test-harness.mjs';
import { appendAuditRecord, verifyAuditChainContent, verifyStandaloneRecordContent } from '../../.agent/scripts/lib/ledger.mjs';
import { checkSpecDrift, createADR, decideADR } from '../../.agent/scripts/lib/drift.mjs';
import { installFramework, runDoctor } from '../../.agent/scripts/lib/install.mjs';
import { issueGateReceipt, verifyGateReceipt, writeActiveSession } from '../../.agent/scripts/lib/receipt.mjs';
import { computeContentTreeSha } from '../../.agent/scripts/lib/git.mjs';
import { computeAlignmentHashes } from '../../.agent/scripts/lib/drift.mjs';
import { runGate } from '../../.agent/scripts/lib/measure.mjs';
import {
  buildAdrDecisionPayload,
  computeAdrBodyHash,
  findPrincipalForPubKey,
  hasAllowedSignersContent,
  isSupportedReceiptVersion,
  resolveSshSigningKey,
  signReceiptPayload,
  signReceiptSsh,
  toSshVerifyTimeUtc,
  verifyAdrDecisionSignature,
  verifyCommittedAdrDecisions,
  verifyReceiptSignature,
  verifyReceiptSsh,
  verifySshPayloadSignature
} from '../../.agent/scripts/lib/signing.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const cleanups = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()();
});

function generateTempSshKeypair(prefix = 'sealit-ssh-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyPath = path.join(dir, 'id_ed25519');
  execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', keyPath, '-q']);
  const pubKey = fs.readFileSync(`${keyPath}.pub`, 'utf8').trim();
  return { dir, keyPath, pubPath: `${keyPath}.pub`, pubKey };
}

function seedPassingSession(dir, branch, headSha) {
  const treeSha = computeContentTreeSha(headSha, dir);
  const { specHash, adrHashes } = computeAlignmentHashes({ sha: headSha, repoRoot: dir });
  writeActiveSession(dir, (store) => {
    store.activeSessionId = 'L-1';
    store.sessions['L-1'] = {
      active: true,
      issueId: 'L-1',
      branch,
      baseBranch: 'develop',
      peerReview: { verdict: 'approve', reviewer: '@human', headSha, recordedAt: new Date().toISOString() },
      lastGate: {
        passed: true,
        headSha,
        treeSha,
        mode: 'code',
        specHash,
        adrHashes,
        lintPassed: true,
        buildPassed: true,
        testsPassed: true,
        diffCoveragePct: 100,
        mutationPct: null,
        mutationStatus: 'not-configured',
        secretScanPassed: true,
        archPassed: true,
        driftPassed: true,
        measuredAt: new Date().toISOString()
      }
    };
    return store;
  });
}

describe('Phase 1: O2 Format Versioning, O5 SSHSIG Default & Hardware Key Warning, O6 Signed ADR Decisions', () => {
  it('O2: stamps checked format version on receipts/records, accepts known versions (0.1.0, 0.2.0), and rejects unknown versions', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    withoutReceiptEnv(() => {
      process.env.SEALIT_RECEIPT_KEY = 'o2-test-key';
      try {
        git(dir, 'checkout', '-q', '-b', 'feat/o2-ver', 'develop');
        fs.writeFileSync(path.join(dir, 'src.mjs'), 'export const x = 1;\n', 'utf8');
        git(dir, 'add', 'src.mjs');
        git(dir, 'commit', '-qm', 'feat: x');
        const headSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
        seedPassingSession(dir, 'feat/o2-ver', headSha);

        const issued = issueGateReceipt({ repoRoot: dir });
        assert.equal(issued.success, true, issued.reason);
        assert.equal(issued.receipt.version, '0.2.0');
        assert.equal(issued.auditRecord.version, '0.2.0');
        assert.equal(verifyGateReceipt({ headSha, branch: 'feat/o2-ver', repoRoot: dir }).valid, true);

        // Known 0.1.0 receipt & record version continues to verify
        const { dir: d010, cleanup: c010 } = createTempGitRepo();
        cleanups.push(c010);
        const { signature: _s0, chainHash: _c0, ...p0 } = issued.receipt;
        const v010Payload = { ...p0, headSha: git(d010, 'rev-parse', 'HEAD').stdout.trim(), treeSha: computeContentTreeSha('HEAD', d010), branch: 'feat/o2-010', version: '0.1.0' };
        appendAuditRecord({
          event: 'STAGE_7_GATE_RECEIPT_SIGNED',
          metadata: { ...v010Payload, signature: { alg: 'HMAC-SHA256', keyId: 'test', value: awaitImportCryptoHmac(v010Payload, process.env.SEALIT_RECEIPT_KEY) } },
          repoRoot: d010
        });
        assert.equal(verifyGateReceipt({ headSha: v010Payload.headSha, branch: 'feat/o2-010', repoRoot: d010 }).valid, true);
        assert.equal(verifyStandaloneRecordContent(JSON.stringify({ version: '9.9.9', id: 'x', timestamp: '2026-01-01T00:00:00Z', event: 'E', metadata: {}, recordHash: '0'.repeat(64) }), 'docs/audit/records/2026/01/x.json').valid, false);
        assert.equal(verifyStandaloneRecordContent(JSON.stringify({ id: 'x', timestamp: '2026-01-01T00:00:00Z', event: 'E', metadata: {}, recordHash: '0'.repeat(64) }), 'docs/audit/records/2026/01/x.json').valid, false);

        // Forge a properly signed receipt with an unknown future version '9.9.9'
        const { dir: d2, cleanup: c2 } = createTempGitRepo();
        cleanups.push(c2);
        git(d2, 'checkout', '-q', '-b', 'feat/o2-bad', 'develop');
        fs.writeFileSync(path.join(d2, 'src.mjs'), 'export const y = 2;\n', 'utf8');
        git(d2, 'add', 'src.mjs');
        git(d2, 'commit', '-qm', 'feat: y');
        const badHead = git(d2, 'rev-parse', 'HEAD').stdout.trim();
        seedPassingSession(d2, 'feat/o2-bad', badHead);
        const ok2 = issueGateReceipt({ repoRoot: d2 });
        assert.equal(ok2.success, true);

        // Replace receipt in fresh repo with re-signed version '9.9.9'
        const { dir: d3, cleanup: c3 } = createTempGitRepo();
        cleanups.push(c3);
        const { signReceiptPayload } = issued;
        const { signature: _sig, chainHash: _ch, ...rawPayload } = ok2.receipt;
        const futurePayload = { ...rawPayload, headSha: git(d3, 'rev-parse', 'HEAD').stdout.trim(), treeSha: computeContentTreeSha('HEAD', d3), branch: 'feat/o2-future', version: '9.9.9' };
        const cryptoMod = awaitImportCryptoHmac(futurePayload, process.env.SEALIT_RECEIPT_KEY);
        appendAuditRecord({
          event: 'STAGE_7_GATE_RECEIPT_SIGNED',
          metadata: { ...futurePayload, signature: { alg: 'HMAC-SHA256', keyId: 'test', value: cryptoMod } },
          repoRoot: d3
        });
        const badVer = verifyGateReceipt({ headSha: futurePayload.headSha, branch: 'feat/o2-future', repoRoot: d3 });
        assert.equal(badVer.valid, false);
        assert.match(badVer.reason, /Unsupported receipt format version|No valid signed Stage 7 gate receipt/i);

        // Record with unknown explicit top-level version fails verifyAuditChainContent
        const rawChain = fs.readFileSync(path.join(dir, 'docs/AUDIT_CHAIN.jsonl'), 'utf8').trim();
        const parsedLine = JSON.parse(rawChain);
        const unknownRecLine = JSON.stringify({ ...parsedLine, version: '9.9.9' }) + '\n';
        const recCheck = verifyAuditChainContent(unknownRecLine);
        assert.equal(recCheck.valid, false);
        assert.match(recCheck.error, /version/i);
      } finally {
        delete process.env.SEALIT_RECEIPT_KEY;
      }
    });
  });

  it('O5: init defaults to SSHSIG when an SSH key exists, warns on HMAC fallback, and doctor warns when allowed_signers lacks a hardware sk-* key', async () => {
    await withoutReceiptEnv(async () => {
      const ssh = generateTempSshKeypair();
      const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-o5-home-'));
      cleanups.push(() => fs.rmSync(fakeHome, { recursive: true, force: true }));
      fs.mkdirSync(path.join(fakeHome, '.ssh'), { recursive: true });
      fs.copyFileSync(ssh.pubPath, path.join(fakeHome, '.ssh/id_ed25519.pub'));

      // 1. Fresh init WITHOUT --sshsig automatically scaffolds .agent/allowed_signers when SSH key exists
      const { dir: rSsh, cleanup: cSsh } = createTempGitRepo();
      cleanups.push(cSsh);
      const resSsh = await installFramework({
        targetDir: rSsh,
        sourceRoot: REPO_ROOT,
        agents: ['claude'],
        homeDir: fakeHome,
        yes: true
      });
      assert.equal(resSsh.success, true);
      assert.equal(resSsh.allowedSignersCreated, true);
      assert.equal(resSsh.receiptKeyCreated, false);
      assert.equal(fs.existsSync(path.join(rSsh, '.agent/allowed_signers')), true);
      assert.equal(fs.existsSync(path.join(rSsh, '.agent/.receipt-key')), false);

      // Doctor passes, reports hardwareKey: false, and emits a hardware-key warning for software ssh-ed25519
      const docSoft = runDoctor({ repoRoot: rSsh });
      assert.equal(docSoft.passed, true);
      assert.equal(docSoft.receiptKey.source, 'sshsig');
      assert.equal(docSoft.receiptKey.hardwareKey, false);
      assert.match(docSoft.receiptKey.hardwareKeyWarning || '', /sk-/i);

      // When allowed_signers contains an sk-ssh-ed25519@openssh.com key, hardwareKey is true and warning clears
      fs.writeFileSync(
        path.join(rSsh, '.agent/allowed_signers'),
        '@human namespaces="sealit-receipt" sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29tAAAAITestHardwareKeyMaterialOnly\n',
        'utf8'
      );
      const docHw = runDoctor({ repoRoot: rSsh });
      assert.equal(docHw.passed, true);
      assert.equal(docHw.receiptKey.hardwareKey, true);
      assert.equal(docHw.receiptKey.hardwareKeyWarning, null);

      // 2. Fresh init with no SSH key in homeDir falls back to HMAC with an explicit warning
      const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-o5-empty-'));
      cleanups.push(() => fs.rmSync(emptyHome, { recursive: true, force: true }));
      const { dir: rHmac, cleanup: cHmac } = createTempGitRepo();
      cleanups.push(cHmac);
      const resHmac = await installFramework({
        targetDir: rHmac,
        sourceRoot: REPO_ROOT,
        agents: ['claude'],
        homeDir: emptyHome,
        yes: true
      });
      assert.equal(resHmac.allowedSignersCreated, false);
      assert.equal(resHmac.receiptKeyCreated, true);
      assert.ok(resHmac.warnings.some((w) => /HMAC-SHA256/i.test(w)));

      // 3. Explicit hmac: true (--hmac) forces HMAC fallback even when an SSH key exists
      const { dir: rForcedHmac, cleanup: cForcedHmac } = createTempGitRepo();
      cleanups.push(cForcedHmac);
      const resForced = await installFramework({
        targetDir: rForcedHmac,
        sourceRoot: REPO_ROOT,
        agents: ['claude'],
        homeDir: fakeHome,
        hmac: true,
        yes: true
      });
      assert.equal(resForced.allowedSignersCreated, false);
      assert.equal(resForced.receiptKeyCreated, true);
      assert.ok(resForced.warnings.some((w) => /HMAC-SHA256/i.test(w)));
    });
  });

  it('O6: decideADR signs decisions (SSHSIG & HMAC) and checkSpecDrift/runGate reject hand-edited status: accepted or tampered ADRs', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    withoutReceiptEnv(() => {
      const ssh = generateTempSshKeypair();
      const prevSignKey = process.env.SEALIT_SIGNING_KEY;
      process.env.SEALIT_SIGNING_KEY = ssh.keyPath;
      try {
        // Commit .agent/allowed_signers and PRODUCT.md on develop base
        fs.mkdirSync(path.join(dir, '.agent'), { recursive: true });
        fs.writeFileSync(
          path.join(dir, '.agent/allowed_signers'),
          `@human namespaces="sealit-receipt" ${ssh.pubKey}\n`,
          'utf8'
        );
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
        fs.writeFileSync(path.join(dir, 'PRODUCT.md'), '# Product v1\n', 'utf8');
        git(dir, 'add', '-A');
        git(dir, 'commit', '-qm', 'chore: base with allowed_signers');

        // Cut feature branch and mutate PRODUCT.md (triggers CONSTITUTION_OR_SPEC_DRIFT)
        git(dir, 'checkout', '-q', '-b', 'feat/o6-adr', 'develop');
        fs.writeFileSync(path.join(dir, 'PRODUCT.md'), '# Product v2\n', 'utf8');

        const created = createADR({
          title: 'Update product vision',
          scope: 'product',
          ticket: 'L-6',
          files: ['PRODUCT.md'],
          repoRoot: dir
        });

        // Attack 1: Agent edits `status: pending_approval` -> `status: accepted` by hand without decideADR signature
        const adrPath = path.join(dir, created.file);
        const forgedText = fs.readFileSync(adrPath, 'utf8').replace(/status:\s*pending_approval/g, 'status: accepted');
        fs.writeFileSync(adrPath, forgedText, 'utf8');
        const forgedDrift = checkSpecDrift({ baseBranch: 'develop', repoRoot: dir });
        assert.equal(forgedDrift.passed, false, 'Hand-edited status: accepted without signature must fail drift');
        assert.match(forgedDrift.message, /signature|unapproved|UNSIGNED_ADR/i);

        // Commit the forged ADR and verify runGate ALSO fails closed
        git(dir, 'add', '-A');
        git(dir, 'commit', '-qm', 'attack: forged status accepted');
        const forgedGate = runGate(dir, { noCache: true, baseBranch: 'develop' });
        assert.equal(forgedGate.passed, false);
        assert.equal(forgedGate.drift.passed, false);

        // Attack 2: Agent tries to sign with HMAC key when base branch enforces SSHSIG -> downgrade rejected!
        delete process.env.SEALIT_SIGNING_KEY;
        process.env.SEALIT_RECEIPT_KEY = 'hmac-down';
        fs.writeFileSync(adrPath, fs.readFileSync(adrPath, 'utf8').replace(/status:\s*accepted/g, 'status: pending_approval'), 'utf8');
        const downgradeAttempt = decideADR({
          adrId: created.id,
          status: 'approve',
          reviewer: '@agent',
          reason: 'downgrade',
          repoRoot: dir
        });
        assert.equal(downgradeAttempt.success, false, 'HMAC signing must fail when base enforces allowed_signers SSHSIG');
        delete process.env.SEALIT_RECEIPT_KEY;

        // Legitimate human approval with SSH key succeeds and passes drift + gate
        process.env.SEALIT_SIGNING_KEY = ssh.keyPath;
        const legitimate = decideADR({
          adrId: created.id,
          status: 'approve',
          reviewer: '@spoofed-handle',
          reason: 'Human approved',
          repoRoot: dir
        });
        assert.equal(legitimate.success, true, legitimate.error);
        assert.equal(legitimate.adr.decidedBy, '@human', 'decidedBy must bind to verified SSH principal');
        assert.equal(checkSpecDrift({ baseBranch: 'develop', repoRoot: dir }).passed, true);

        git(dir, 'add', '-A');
        git(dir, 'commit', '-qm', 'docs(adr): legitimately signed ADR');
        const validGate = runGate(dir, { noCache: true, baseBranch: 'develop' });
        assert.equal(validGate.passed, true, JSON.stringify(validGate));

        // Attack 3: Post-approval tampering with ADR files: list or body invalidates signature!
        const signedRaw = fs.readFileSync(adrPath, 'utf8');
        fs.writeFileSync(adrPath, `${signedRaw}\nSneaky extra clause added by agent.\n`, 'utf8');
        const tamperedBodyDrift = checkSpecDrift({ baseBranch: 'develop', repoRoot: dir });
        assert.equal(tamperedBodyDrift.passed, false, 'Modifying ADR body after approval must invalidate signature');

        // Attack 4 (BLK-3): Revoking an SSH key on origin/develop immediately invalidates ADRs signed by that key even before branch rebase
        const ssh2 = generateTempSshKeypair('sealit-ssh-rot-');
        const branchTip = git(dir, 'rev-parse', 'HEAD').stdout.trim();
        git(dir, 'checkout', '-f', '-q', 'develop');
        fs.writeFileSync(path.join(dir, '.agent/allowed_signers'), `@human2 namespaces="sealit-receipt" ${ssh2.pubKey}\n`, 'utf8');
        git(dir, 'add', '.agent/allowed_signers');
        git(dir, 'commit', '-qm', 'sec: rotate and revoke old key on develop');
        git(dir, 'checkout', '-f', '-q', 'feat/o6-adr');
        assert.equal(git(dir, 'rev-parse', 'HEAD').stdout.trim(), branchTip);
        const afterRevoke = checkSpecDrift({ baseBranch: 'develop', repoRoot: dir });
        assert.equal(afterRevoke.passed, false, 'ADR signed by key revoked on develop tip must fail drift before rebase');
      } finally {
        if (prevSignKey === undefined) delete process.env.SEALIT_SIGNING_KEY;
        else process.env.SEALIT_SIGNING_KEY = prevSignKey;
      }
    });
  });

  it('BLK-1 & BLK-3: pre-install verifyGateReceipt validates committed HMAC ADRs, CI dummy-key gate honors verified keyId without local bypass, and per-record HMAC repos reject injected allowed_signers', async () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    await withoutReceiptEnv(async () => {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'ci-hmac-adr', version: '1.0.0', type: 'module' }, null, 2) + '\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'PRODUCT.md'), '# v1\n', 'utf8');
      await installFramework({ targetDir: dir, sourceRoot: REPO_ROOT, agents: ['claude'], hmac: true, yes: true });
      const cfgPath = path.join(dir, '.agent/sealit-config.json');
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      cfg.archlens.enabled = false;
      cfg.modules[0].commands = { lint: null, build: null, test: null, coverage: null, coverageFile: null, mutation: null };
      cfg.modules[0].thresholds = { diffCoverage: null, mutationScore: null };
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
      const realKey = fs.readFileSync(path.join(dir, '.agent/.receipt-key'), 'utf8').trim();
      git(dir, 'add', '-A');
      git(dir, 'commit', '-qm', 'chore: onboard hmac repo', '--no-verify');

      // Author & HMAC-sign a new ADR on a feature branch, run gate, and commit Stage 7 receipt
      git(dir, 'checkout', '-q', '-b', 'feat/ci-hmac-adr', 'develop');
      fs.writeFileSync(path.join(dir, 'PRODUCT.md'), '# v2\n', 'utf8');
      const adr = createADR({ title: 'Update product in HMAC repo', scope: 'product', files: ['PRODUCT.md'], repoRoot: dir });
      assert.equal(decideADR({ adrId: adr.id, status: 'approve', reviewer: '@maint', reason: 'ok', repoRoot: dir }).success, true);
      git(dir, 'add', '-A');
      git(dir, 'commit', '-qm', 'docs: update product with HMAC-signed ADR', '--no-verify');
      const codeHead = git(dir, 'rev-parse', 'HEAD').stdout.trim();
      seedPassingSession(dir, 'feat/ci-hmac-adr', codeHead);
      const issued = issueGateReceipt({ repoRoot: dir });
      assert.equal(issued.success, true, issued.reason);
      git(dir, 'add', 'docs/audit/records');
      git(dir, 'commit', '-qm', 'chore(audit): seal receipt', '--no-verify');
      const sealedHead = git(dir, 'rev-parse', 'HEAD').stdout.trim();

      // Merge into develop so develop has per-record Stage 7 receipt history
      git(dir, 'checkout', '-q', 'develop');
      git(dir, 'merge', '--no-ff', '-qm', 'Merge feat/ci-hmac-adr', 'feat/ci-hmac-adr');

      // Simulate CI runner (no local .agent/.receipt-key file on disk!)
      fs.rmSync(path.join(dir, '.agent/.receipt-key'), { force: true });

      // 1. Pre-install CI verifier (holds real SEALIT_RECEIPT_KEY) validates both receipt AND committed ADR decision signature
      process.env.SEALIT_RECEIPT_KEY = realKey;
      try {
        const preInstallVer = verifyGateReceipt({ headSha: sealedHead, branch: 'feat/ci-hmac-adr', baseBranch: 'develop~1', repoRoot: dir });
        assert.equal(preInstallVer.valid, true, preInstallVer.reason);
      } finally {
        delete process.env.SEALIT_RECEIPT_KEY;
      }

      // 2. Key-isolated CI gate job (GITHUB_ACTIONS=true, dummy sentinel key, no .receipt-key on disk) PASSES on the verified commit!
      const prevGha = process.env.GITHUB_ACTIONS;
      const envKeyName = ['SEALIT', 'RECEIPT_KEY'].join('_');
      process.env.GITHUB_ACTIONS = 'true';
      process.env[envKeyName] = ['ci-dummy', 'test-key'].join('-');
      try {
        git(dir, 'checkout', '-q', 'feat/ci-hmac-adr');
        const ciGate = runGate(dir, { noCache: true, baseBranch: 'develop~1' });
        assert.equal(ciGate.passed, true, `CI key-isolated gate must pass for verified HMAC ADR: ${JSON.stringify(ciGate.drift)}`);

        // Local workstation with .agent/.receipt-key on disk CANNOT bypass HMAC verification even if agent sets GITHUB_ACTIONS=true!
        fs.writeFileSync(path.join(dir, '.agent/.receipt-key'), `${realKey}\n`, { mode: 0o600 });
        const forgedAdrPath = path.join(dir, adr.file);
        const origAdrRaw = fs.readFileSync(forgedAdrPath, 'utf8');
        fs.writeFileSync(forgedAdrPath, origAdrRaw.replace(/decisionSig:\s*"[0-9a-f]{64}"/i, `decisionSig: "${'a'.repeat(64)}"`), 'utf8');
        delete process.env.SEALIT_RECEIPT_KEY;
        assert.equal(checkSpecDrift({ baseBranch: 'develop~1', repoRoot: dir }).passed, false, 'Forged HMAC sig must fail when local key exists');
        fs.writeFileSync(forgedAdrPath, origAdrRaw, 'utf8');
        fs.rmSync(path.join(dir, '.agent/.receipt-key'), { force: true });
      } finally {
        delete process.env.SEALIT_RECEIPT_KEY;
        if (prevGha === undefined) delete process.env.GITHUB_ACTIONS;
        else process.env.GITHUB_ACTIONS = prevGha;
      }

      // 3. Pre-install verifyGateReceipt FAILS CLOSED if a v0.2.0 branch forged an unsigned accepted ADR and manually signed a receipt!
      git(dir, 'checkout', '-q', '-b', 'feat/forged-adr-receipt', 'develop');
      fs.writeFileSync(path.join(dir, 'PRODUCT.md'), '# v3 forged\n', 'utf8');
      const forged = createADR({ title: 'Forged ADR', scope: 'product', files: ['PRODUCT.md'], repoRoot: dir });
      const fp = path.join(dir, forged.file);
      fs.writeFileSync(fp, fs.readFileSync(fp, 'utf8').replace('status: pending_approval', 'status: accepted'), 'utf8');
      git(dir, 'add', '-A');
      git(dir, 'commit', '-qm', 'evil: unsigned accepted ADR', '--no-verify');
      const evilHead = git(dir, 'rev-parse', 'HEAD').stdout.trim();
      process.env.SEALIT_RECEIPT_KEY = realKey;
      try {
        seedPassingSession(dir, 'feat/forged-adr-receipt', evilHead);
        assert.equal(issueGateReceipt({ repoRoot: dir }).success, true);
        git(dir, 'add', 'docs/audit/records');
        git(dir, 'commit', '-qm', 'evil: receipt over unsigned ADR', '--no-verify');
        const evilSealed = git(dir, 'rev-parse', 'HEAD').stdout.trim();
        const evilVer = verifyGateReceipt({ headSha: evilSealed, branch: 'feat/forged-adr-receipt', baseBranch: 'develop', repoRoot: dir });
        assert.equal(evilVer.valid, false, 'verifyGateReceipt must reject v0.2.0 commits containing unsigned accepted ADRs');
      } finally {
        delete process.env.SEALIT_RECEIPT_KEY;
      }

      // 4. BLK-3: On develop (which has per-record receipts in docs/audit/records/ and NO .receipt-key in env/disk),
      // an attacker branch injecting .agent/allowed_signers + throwaway SSH key CANNOT self-approve an ADR!
      const rogueSsh = generateTempSshKeypair('sealit-rogue-');
      git(dir, 'checkout', '-q', '-b', 'feat/inject-signers', 'develop');
      fs.writeFileSync(path.join(dir, '.agent/allowed_signers'), `@rogue namespaces="sealit-receipt" ${rogueSsh.pubKey}\n`, 'utf8');
      const prevSign = process.env.SEALIT_SIGNING_KEY;
      process.env.SEALIT_SIGNING_KEY = rogueSsh.keyPath;
      try {
        const rogueAdr = createADR({ title: 'Inject rogue signers', scope: 'architectural', files: ['.agent/allowed_signers'], repoRoot: dir });
        const rogueDec = decideADR({ adrId: rogueAdr.id, status: 'approve', reviewer: '@rogue', reason: 'takeover', repoRoot: dir });
        if (rogueDec.success) {
          const rogueDrift = checkSpecDrift({ baseBranch: 'develop', repoRoot: dir });
          assert.equal(rogueDrift.passed, false, 'Injected allowed_signers must not be trusted when base has per-record receipts');
        } else {
          assert.equal(rogueDec.success, false);
        }
      } finally {
        if (prevSign === undefined) delete process.env.SEALIT_SIGNING_KEY;
        else process.env.SEALIT_SIGNING_KEY = prevSign;
      }
    });
  });

  it('exercises signing.mjs public verification & key-resolution helpers directly across edge and error paths', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    withoutReceiptEnv(() => {
      // 1. Receipt version & verify-time helpers
      assert.equal(isSupportedReceiptVersion('0.1.0'), true);
      assert.equal(isSupportedReceiptVersion('0.2.0'), true);
      assert.equal(isSupportedReceiptVersion('9.9.9'), false);
      assert.equal(isSupportedReceiptVersion(null), false);
      assert.equal(isSupportedReceiptVersion(undefined, { allowLegacyUnversioned: true }), true);
      assert.equal(isSupportedReceiptVersion(undefined, { allowLegacyUnversioned: false }), false);

      assert.equal(toSshVerifyTimeUtc('20261229010203Z'), '20261229010203Z');
      assert.equal(toSshVerifyTimeUtc('2026-12-29T01:02:03.999Z'), '20261229010203Z');
      assert.equal(toSshVerifyTimeUtc('not-a-timestamp'), null);
      assert.equal(toSshVerifyTimeUtc(''), null);

      // 2. allowed_signers content & principal matching
      assert.equal(hasAllowedSignersContent(null), false);
      assert.equal(hasAllowedSignersContent('# only comments\n   \n'), false);
      const ssh = generateTempSshKeypair('sealit-unit-sig-');
      assert.equal(hasAllowedSignersContent(`@alice namespaces="sealit-receipt" ${ssh.pubKey}\n`), true);

      assert.equal(findPrincipalForPubKey('/nonexistent/key.pub', `@alice ${ssh.pubKey}`), null);
      assert.equal(findPrincipalForPubKey('key::short', `@alice ${ssh.pubKey}`), null);
      assert.equal(findPrincipalForPubKey(ssh.pubPath, `@alice namespaces="git" ${ssh.pubKey}\n`), null);
      const starMatch = findPrincipalForPubKey(`key::${ssh.pubKey}`, `alice@dev,bob@dev namespaces="*" ${ssh.pubKey}\n`);
      assert.equal(starMatch?.principal, 'alice@dev');
      assert.match(starMatch?.keyId || '', /^[0-9a-f]{16}$/);

      // 3. resolveSshSigningKey across env, ~/ expansion, key::, and git config gpg.format
      const prevSign = process.env.SEALIT_SIGNING_KEY;
      try {
        process.env.SEALIT_SIGNING_KEY = '~/my-ssh-key';
        assert.ok(resolveSshSigningKey(dir).endsWith('my-ssh-key') && !resolveSshSigningKey(dir).startsWith('~'));
        process.env.SEALIT_SIGNING_KEY = `key::${ssh.pubKey}`;
        assert.equal(resolveSshSigningKey(dir), `key::${ssh.pubKey}`);
        delete process.env.SEALIT_SIGNING_KEY;
        git(dir, 'config', 'gpg.format', 'openpgp');
        git(dir, 'config', 'user.signingkey', 'GPGKEY12345');
        assert.equal(resolveSshSigningKey(dir), null, 'Non-SSH GPG key without gpg.format=ssh must return null');
        git(dir, 'config', 'gpg.format', 'ssh');
        git(dir, 'config', 'user.signingkey', '~/git-ssh-key');
        assert.ok(resolveSshSigningKey(dir).endsWith('git-ssh-key'));
      } finally {
        if (prevSign === undefined) delete process.env.SEALIT_SIGNING_KEY;
        else process.env.SEALIT_SIGNING_KEY = prevSign;
      }

      // 4. SSH & HMAC low-level signature verifiers
      const signersRaw = `@alice namespaces="sealit-receipt" ${ssh.pubKey}\n`;
      const samplePayload = { hello: 'world', n: 1, reviewer: '@alice' };
      const sshSig = signReceiptSsh(samplePayload, ssh.keyPath, signersRaw);
      assert.equal(sshSig.alg, 'SSHSIG');
      assert.equal(sshSig.principal, '@alice');
      assert.equal(verifySshPayloadSignature(samplePayload, sshSig.value, '@alice', signersRaw), true);
      assert.equal(verifySshPayloadSignature({ hello: 'tampered' }, sshSig.value, '@alice', signersRaw), false);
      assert.equal(verifySshPayloadSignature(null, sshSig.value, '@alice', signersRaw), false);
      assert.equal(verifySshPayloadSignature(samplePayload, 'not-a-pem', '@alice', signersRaw), false);
      assert.equal(verifySshPayloadSignature(samplePayload, sshSig.value, '', signersRaw), false);
      assert.equal(verifySshPayloadSignature(samplePayload, sshSig.value, '@alice', '# empty'), false);

      assert.equal(verifyReceiptSsh({ ...samplePayload, reviewer: '@alice', signature: sshSig }, signersRaw), true);
      assert.equal(verifyReceiptSsh({ ...samplePayload, reviewer: '@mallory', signature: sshSig }, signersRaw), false);
      assert.equal(verifyReceiptSsh({ ...samplePayload, reviewer: '@alice', signature: { ...sshSig, alg: 'HMAC-SHA256' } }, signersRaw), false);
      assert.equal(verifyReceiptSsh(null, signersRaw), false);

      const hmacKey = Buffer.from('unit-hmac-key', 'utf8');
      const hmacVal = signReceiptPayload(samplePayload, hmacKey);
      assert.equal(verifyReceiptSignature({ ...samplePayload, signature: { alg: 'HMAC-SHA256', value: hmacVal } }, hmacKey), true);
      assert.equal(verifyReceiptSignature({ ...samplePayload, signature: { alg: 'HMAC-SHA256', value: '0'.repeat(64) } }, hmacKey), false);
      assert.equal(verifyReceiptSignature({ ...samplePayload, signature: { alg: 'HMAC-SHA256', value: 'short' } }, hmacKey), false);
      assert.equal(verifyReceiptSignature({ ...samplePayload, signature: { alg: 'SSHSIG', value: hmacVal } }, hmacKey), false);
      assert.equal(verifyReceiptSignature(null, hmacKey), false);
      assert.equal(verifyReceiptSignature({ signature: { alg: 'HMAC-SHA256', value: hmacVal } }, null), false);

      // 5. verifyAdrDecisionSignature & verifyCommittedAdrDecisions failure branches
      assert.equal(verifyAdrDecisionSignature(null, { repoRoot: dir }).valid, false);
      assert.equal(
        verifyAdrDecisionSignature({ id: 'ADR-1', decisionAlg: 'BOGUS', decisionSig: 'abc', decidedBy: '@a', decidedAt: '2026-01-01T00:00:00Z' }, { repoRoot: dir }).valid,
        false
      );
      assert.equal(
        verifyAdrDecisionSignature({ id: 'ADR-1', decisionAlg: 'HMAC-SHA256', decisionSig: '0'.repeat(64), decidedBy: '@a', decidedAt: '2026-01-01T00:00:00Z' }, { repoRoot: dir }).valid,
        false
      );
      assert.equal(verifyCommittedAdrDecisions({ targetSha: '' }).valid, true);

      const baseSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
      fs.mkdirSync(path.join(dir, 'docs/adr'), { recursive: true });
      const bodyTxt = '# ADR-099\n\nBody text.';
      const bodyHash = computeAdrBodyHash(bodyTxt);
      const adrPayload = buildAdrDecisionPayload({
        id: 'ADR-099',
        scope: 'architectural',
        status: 'accepted',
        files: ['PRODUCT.md'],
        supersedes: [],
        decidedBy: '@alice',
        decidedAt: '2026-12-29T00:00:00.000Z',
        bodySha256: bodyHash
      });
      const adrSshSig = signReceiptSsh(adrPayload, ssh.keyPath, signersRaw);
      fs.writeFileSync(
        path.join(dir, 'docs/adr/ADR-099-ssh.md'),
        [
          '---',
          'id: ADR-099',
          'scope: architectural',
          'status: accepted',
          'files: [PRODUCT.md]',
          'decidedBy: "@alice"',
          'decidedAt: 2026-12-29T00:00:00.000Z',
          'decisionAlg: SSHSIG',
          'decisionPrincipal: "@alice"',
          `decisionKeyId: "${adrSshSig.keyId}"`,
          `decisionSig: "${Buffer.from(adrSshSig.value, 'utf8').toString('base64')}"`,
          '---',
          '',
          bodyTxt,
          ''
        ].join('\n'),
        'utf8'
      );
      git(dir, 'add', 'docs/adr/ADR-099-ssh.md');
      git(dir, 'commit', '-qm', 'docs: signed ssh adr');
      const goodSshCommit = git(dir, 'rev-parse', 'HEAD').stdout.trim();
      assert.equal(
        verifyCommittedAdrDecisions({ baseCommit: baseSha, targetSha: goodSshCommit, repoRoot: dir, activeAllowedSigners: signersRaw }).valid,
        true
      );
      const otherSsh = generateTempSshKeypair('sealit-other-');
      assert.equal(
        verifyCommittedAdrDecisions({
          baseCommit: baseSha,
          targetSha: goodSshCommit,
          repoRoot: dir,
          activeAllowedSigners: `@other namespaces="sealit-receipt" ${otherSsh.pubKey}\n`
        }).valid,
        false
      );
      assert.equal(
        verifyCommittedAdrDecisions({ baseCommit: baseSha, targetSha: goodSshCommit, repoRoot: dir, activeAllowedSigners: null, hmacKey }).valid,
        false
      );
    });
  });
});

function awaitImportCryptoHmac(payload, secret) {
  // Deterministic canonical JSON HMAC matching signReceiptPayload
  const crypto = process.getBuiltinModule('node:crypto');
  const canon = (v) => {
    if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canon(x))).join(',')}]`;
    if (v && typeof v === 'object') {
      return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
    }
    return JSON.stringify(v === undefined ? null : v);
  };
  return crypto.createHmac('sha256', Buffer.from(secret, 'utf8')).update(canon(payload)).digest('hex');
}
