import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createTempGitRepo, git, withoutReceiptEnv } from '../helpers/test-harness.mjs';
import { appendAuditRecord, verifyAuditChainContent } from '../../.agent/scripts/lib/ledger.mjs';
import { checkSpecDrift, createADR, decideADR } from '../../.agent/scripts/lib/drift.mjs';
import { installFramework, runDoctor } from '../../.agent/scripts/lib/install.mjs';
import { issueGateReceipt, verifyGateReceipt, writeActiveSession } from '../../.agent/scripts/lib/receipt.mjs';
import { computeContentTreeSha } from '../../.agent/scripts/lib/git.mjs';
import { computeAlignmentHashes } from '../../.agent/scripts/lib/drift.mjs';
import { runGate } from '../../.agent/scripts/lib/measure.mjs';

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
      process.env.SEALIT_RECEIPT_KEY = 'o2-version-test-secret-0123456789abcdef';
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
        assert.equal(verifyGateReceipt({ headSha, branch: 'feat/o2-ver', repoRoot: dir }).valid, true);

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
        process.env.SEALIT_RECEIPT_KEY = 'attacker-hmac-downgrade-key';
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
      } finally {
        if (prevSignKey === undefined) delete process.env.SEALIT_SIGNING_KEY;
        else process.env.SEALIT_SIGNING_KEY = prevSignKey;
      }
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
