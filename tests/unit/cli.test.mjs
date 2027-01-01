import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTempGitRepo, git, withoutReceiptEnv } from '../helpers/test-harness.mjs';
import { runCLI, runCliEntrypoint, formatCLIResult, cliExitCode, readPackageVersion } from '../../.agent/scripts/sealit-engine.mjs';

const cleanups = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()();
});

describe('Ring 3: sealit-engine.mjs CLI registry', () => {
  it('supports position-independent global flags, =-containing flag values, zero-arg help, and exitCode:2 on unknown commands/flags', async () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    const zeroArg = await runCLI([], null, dir, { isTTY: false });
    assert.equal(zeroArg.success, true);
    assert.equal(zeroArg.command, 'help');
    assert.equal(cliExitCode(zeroArg), 0);

    const leadJson = await runCLI(['--json', 'status'], null, dir);
    const trailJson = await runCLI(['status', '--json'], null, dir);
    assert.equal(leadJson.success, true);
    assert.equal(trailJson.success, true);
    assert.equal(leadJson.status.branch, trailJson.status.branch);

    const begun = await runCLI(['begin', '--issue=99', '--title=fix: a=b=c', '--checkout'], null, dir);
    assert.equal(begun.success, true);
    assert.equal(begun.begin.session.title, 'fix: a=b=c');

    const badCmd = await runCLI(['banana'], null, dir);
    assert.equal(badCmd.success, false);
    assert.equal(cliExitCode(badCmd), 2);

    const badFlag = await runCLI(['gate', '--unknown-flag'], null, dir);
    assert.equal(badFlag.success, false);
    assert.equal(cliExitCode(badFlag), 2);

    assert.equal(cliExitCode(await runCLI(['session', 'banana'], null, dir)), 2);
    assert.equal(cliExitCode(await runCLI(['audit', 'banana'], null, dir)), 2);
  });

  it('drives complete begin -> drift -> adr -> test -> coverage -> exemption -> gate (--strict compat) -> review -> verify -> end flow', async () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    await withoutReceiptEnv(async () => {
      fs.mkdirSync(path.join(dir, '.agent'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'tests/app.test.mjs'),
        "import assert from 'node:assert/strict';\nimport fs from 'node:fs';\nimport { val } from '../app.mjs';\nassert.equal(val, 7);\nfs.mkdirSync('coverage', { recursive: true });\nfs.writeFileSync('coverage/lcov.info', 'SF:app.mjs\\nDA:1,1\\nLF:1\\nLH:1\\nend_of_record\\n', 'utf8');\n",
        'utf8'
      );
      fs.writeFileSync(path.join(dir, 'app.mjs'), 'export const val = 7;\n', 'utf8');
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
                test: `${process.execPath} tests/app.test.mjs`,
                coverage: `${process.execPath} tests/app.test.mjs`,
                coverageFile: 'coverage/lcov.info'
              },
              thresholds: { diffCoverage: 85, mutationScore: null }
            }
          ]
        }),
        'utf8'
      );
      git(dir, 'add', '.agent/sealit-config.json', 'app.mjs', 'tests/app.test.mjs');
      git(dir, 'commit', '-q', '-m', 'chore: base setup');
      git(dir, 'branch', '-f', 'main', 'HEAD');

      // 1. Begin session via stage begin alias
      const s = await runCLI(['stage', 'begin', '--issue', '101', '--title', 'Kernel Flow', '--checkout'], null, dir);
      assert.equal(s.success, true);

      // 2. Introduce PRODUCT.md drift -> drift fails -> create & approve ADR -> drift passes
      fs.writeFileSync(path.join(dir, 'PRODUCT.md'), '# Product Constitution\n', 'utf8');
      const driftFail = await runCLI(['drift', 'check'], null, dir);
      assert.equal(driftFail.success, false);

      const adrCreated = await runCLI(['adr', 'create', '--title', 'Init Product', '--scope', 'product', '--ticket', '101'], null, dir);
      assert.equal(adrCreated.success, true);
      const adrApproved = await runCLI(
        ['adr', 'decide', '--id', adrCreated.adr.id, '--status', 'approve', '--reviewer', '@lead', '--reason', 'Aligned'],
        null,
        dir
      );
      assert.equal(adrApproved.success, true);

      git(dir, 'add', 'PRODUCT.md', adrCreated.adr.file, 'docs/AUDIT_CHAIN.jsonl');
      git(dir, 'commit', '-q', '-m', 'docs: add PRODUCT.md and ADR-001');

      const driftPass = await runCLI(['drift'], null, dir);
      assert.equal(driftPass.success, true);

      // 3. Test, coverage, exemption, and gate with deprecated --strict --allow-offline flags
      const testRes = await runCLI(['test'], null, dir);
      assert.equal(testRes.success, true);

      const covRes = await runCLI(['coverage', '--no-cache'], null, dir);
      assert.equal(covRes.success, true);

      const exAdd = await runCLI(['exemption', 'add', '--mutant', 'ConditionalExpression@1:14#a1b2c3d4', '--file', 'app.mjs', '--reason', 'Equivalent guard'], null, dir);
      assert.equal(exAdd.success, true);
      git(dir, 'add', '.agent/sealit-config.json');
      git(dir, 'commit', '-q', '-m', 'chore: record exemption');

      const exList = await runCLI(['exemption', 'list'], null, dir);
      assert.equal(exList.exemptions.length, 1);

      const cliProgress = [];
      const gateRes = await runCLI(['gate', '--strict', '--allow-offline', '--no-cache'], null, dir, { onProgress: (m) => cliProgress.push(m) });
      assert.equal(gateRes.success, true);
      assert.ok(cliProgress.some((m) => /coverage/i.test(m)));
      assert.ok(gateRes.warnings.length >= 1);
      const gateFmt = formatCLIResult('gate', gateRes);
      assert.match(gateFmt, /Gate PASSED/i);
      assert.match(gateFmt, /pendingExemptions \(1, inactive until merged\): app\.mjs::ConditionalExpression@1:14#a1b2c3d4/);
      const failedFmt = formatCLIResult('gate', {
        gate: {
          passed: false,
          mode: 'code',
          headSha: 'abcdef123456',
          drift: { passed: false, message: 'Unapproved PRODUCT.md change' },
          secrets: {
            passed: false,
            secretViolations: [{ file: 'src/leak.mjs', pattern: 'AWS Access Key ID' }],
            auditError: 'npm audit reported 2 high/critical vulnerability(s).'
          },
          modules: [{ module: 'root', passed: false, failedStep: 'mutation', error: 'Mutation score 42.9% is below threshold 52%.' }]
        }
      });
      assert.match(failedFmt, /Gate FAILED \[mode=code, head=abcdef12\]/);
      assert.match(failedFmt, /drift: Unapproved PRODUCT\.md change/);
      assert.match(failedFmt, /src\/leak\.mjs \(AWS Access Key ID\)/);
      assert.match(failedFmt, /npm audit reported 2 high\/critical/);
      assert.match(failedFmt, /root \(mutation\): Mutation score 42\.9% is below threshold 52%\./);

      // 4. Review plan + record approve -> signs receipt -> verify passes -> end closes session
      const planRes = await runCLI(['review', 'plan'], null, dir);
      assert.equal(planRes.success, true);

      const recRes = await runCLI(
        ['review', 'record', '--verdict', 'approve', '--reviewer', '@sealit-gate', '--peer-review', 'LGTM'],
        null,
        dir
      );
      assert.equal(recRes.success, true);
      assert.ok(recRes.review.receipt?.receiptId);

      git(dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
      git(dir, 'commit', '-q', '-m', 'chore: record gate receipt');

      const verRes = await runCLI(['verify'], null, dir);
      assert.equal(verRes.success, true);

      const guardVerAlias = await runCLI(['guard', 'verify'], null, dir);
      assert.equal(guardVerAlias.success, true);

      const hooksRes = await runCLI(['hooks', 'install'], null, dir);
      assert.equal(hooksRes.success, true);
      const wfRes = await runCLI(['ci-workflow', 'install', '--force'], null, dir);
      assert.equal(wfRes.success, true);

      // Human formatters produce clear, non-empty output across commands
      const docFmt = formatCLIResult('doctor', await runCLI(['doctor'], null, dir));
      assert.match(docFmt, /Sealit Doctor:/);
      assert.match(docFmt, /Gitignore\s*:\s*Missing \d+:/);
      assert.match(formatCLIResult('status', await runCLI(['status'], null, dir)), /Branch:.*\(advisory: includes uncommitted changes\)/);
      assert.match(formatCLIResult('drift', driftPass), new RegExp(`Spec drift verified.*${adrCreated.adr.id}.*\\(advisory: includes uncommitted changes\\)`, 'i'));
      assert.match(formatCLIResult('adr', await runCLI(['adr', 'list'], null, dir)), /ADRs/);
      assert.match(formatCLIResult('coverage', covRes), /root:.*\(advisory: includes uncommitted changes\)/);
      assert.equal((await runCLI(['guard', 'pre-push'], null, dir, { isTTY: false, readStdinFn: () => { throw new Error('EIO'); } })).success, false);
      assert.match(formatCLIResult('verify', verRes), /Verified merge receipt/);
      assert.match(formatCLIResult('begin', s), /Session started/);

      const ended = await runCLI(['end'], null, dir);
      assert.equal(ended.success, true);
      assert.match(formatCLIResult('end', ended), /closed/);
    });
  });

  it('covers --version, --help, init, config check, guard subcommands, mutation/receipt CLI routes, protect, and formatCLIResult branches', async () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    await withoutReceiptEnv(async () => {
      const expectedPkgVer = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
      const ver = await runCLI(['--version'], null, dir);
      assert.equal(ver.success, true);
      assert.equal(ver.version, expectedPkgVer);
      assert.equal(ver.version, '0.4.0');
      assert.match(formatCLIResult('version', ver), /^\d+\.\d+\.\d+/);

      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'sealit', version: '9.8.7' }), 'utf8');
      assert.equal(readPackageVersion(path.join(dir, '.agent/scripts')), '9.8.7');
      fs.mkdirSync(path.join(dir, 'global-home'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'global-home/package.json'), JSON.stringify({ name: '@fmatar/sealit', version: '8.7.6' }), 'utf8');
      assert.equal(readPackageVersion(path.join(dir, 'global-home/scripts')), '8.7.6');
      fs.mkdirSync(path.join(dir, 'legacy-home'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'legacy-home/package.json'), JSON.stringify({ name: '@fmatar/agentic-sdlc', version: '7.6.5' }), 'utf8');
      assert.equal(readPackageVersion(path.join(dir, 'legacy-home/scripts')), '7.6.5');
      assert.equal(readPackageVersion(path.join(dir, 'no-pkg/scripts')), expectedPkgVer);
      fs.mkdirSync(path.join(dir, 'consumer'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'consumer/package.json'), JSON.stringify({ name: 'consumer-app', version: '4.5.6' }), 'utf8');
      assert.equal(readPackageVersion(path.join(dir, 'consumer/.agent/scripts')), expectedPkgVer);
      fs.mkdirSync(path.join(dir, 'empty-ver'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'empty-ver/package.json'), JSON.stringify({ name: 'sealit', version: '' }), 'utf8');
      assert.equal(readPackageVersion(path.join(dir, 'empty-ver/.agent/scripts')), expectedPkgVer);

      const hlp = await runCLI(['--help'], null, dir);
      assert.ok(formatCLIResult('help', hlp).includes(`v${expectedPkgVer}`));
      assert.match(formatCLIResult('help', hlp), /Usage:/);

      assert.equal(cliExitCode(await runCLI(['begin', '--issue'], null, dir)), 2);
      assert.equal(cliExitCode(await runCLI(['config', 'banana'], null, dir)), 2);
      assert.equal(cliExitCode(await runCLI(['stage', 'banana'], null, dir)), 2);
      assert.equal(cliExitCode(await runCLI(['adr', 'banana'], null, dir)), 2);
      assert.equal(cliExitCode(await runCLI(['exemption', 'banana'], null, dir)), 2);
      assert.equal(cliExitCode(await runCLI(['review', 'banana'], null, dir)), 2);
      assert.equal(cliExitCode(await runCLI(['guard', 'banana'], null, dir)), 2);
      assert.equal(cliExitCode(await runCLI(['hooks', 'banana'], null, dir)), 2);

      // Local init (--hmac explicit fallback) provisions config, policy, hooks, and skills; commit baseline on develop so feature branch is pure docs-only
      assert.equal(cliExitCode(await runCLI(['init', '--hmac', '--sshsig'], null, dir)), 2);
      const initRes = await runCLI(['init', '--yes', '--hmac', '--agents=claude,cursor', '--with-hooks'], null, dir);
      assert.equal(initRes.success, true);
      assert.match(formatCLIResult('init', initRes), /Initialized.*\.agent\/\.receipt-key/);
      assert.equal((await runCLI(['config', 'check'], null, dir)).success, true);
      assert.match(formatCLIResult('doctor', await runCLI(['doctor'], null, dir)), /Gitignore\s*:\s*Up to date/);
      fs.appendFileSync(path.join(dir, '.gitignore'), '.claude/\n.cursor/\n', 'utf8');
      git(dir, 'add', '-A');
      git(dir, 'commit', '--no-verify', '-q', '-m', 'chore: baseline init');

      // Begin session, run guard pre-commit / pre-push / post-merge, mutation (skipped), docs-only receipt via guard receipt
      await runCLI(['begin', '--issue', '202', '--title', 'Guard CLI', '--checkout'], null, dir);
      const gCommit = await runCLI(['guard', 'pre-commit'], null, dir);
      assert.equal(gCommit.success, true);
      assert.match(formatCLIResult('guard', gCommit), /ALLOWED/);
      assert.equal((await runCLI(['guard', 'pre-push'], null, dir)).success, true);
      assert.equal((await runCLI(['guard', 'pre-merge'], null, dir)).success, true);
      assert.equal((await runCLI(['guard', 'post-merge'], null, dir)).success, true);

      // Docs-only change -> gate -> receipt --docs-only -> stage complete
      fs.writeFileSync(path.join(dir, 'README.md'), '# Updated via CLI\n', 'utf8');
      git(dir, 'add', 'README.md');
      git(dir, 'commit', '-q', '-m', 'docs: update readme');

      const mutRes = await runCLI(['mutation'], null, dir);
      assert.equal(mutRes.success, true);
      assert.match(formatCLIResult('mutation', mutRes), /root:.*\(advisory: includes uncommitted changes\)/);
      assert.match(formatCLIResult('test', { tests: { mode: 'affected' }, success: true }), /advisory: includes uncommitted changes/);
      assert.equal(formatCLIResult('test', { tests: { mode: 'full' }, success: true }), 'OK');
      assert.match(formatCLIResult('coverage', { coverage: [{ module: 'root', formatted: '50.0%', passed: false, reason: 'low cov' }] }), /low cov/);
      assert.match(formatCLIResult('mutation', { mutation: [{ module: 'root', formatted: '40.0%', passed: false, reason: 'low mut' }] }), /low mut/);

      const docGate = await runCLI(['gate', '--no-cache'], null, dir);
      assert.equal(docGate.success, true);
      const docRec = await runCLI(['guard', 'receipt', '--docs-only'], null, dir);
      assert.equal(docRec.success, true);
      assert.match(formatCLIResult('receipt', docRec), /Issued merge receipt/);

      assert.match(formatCLIResult('any', { error: 'boom' }), /Error: boom/);
      assert.match(
        formatCLIResult('gate', {
          gate: { passed: false, mode: 'code', reason: 'Invalid configuration', arch: { passed: false, violations: [{ type: 'LAYER_VIOLATION' }] } }
        }),
        /Invalid configuration[\s\S]*layer violation/
      );
      assert.match(formatCLIResult('adr', { adrs: [] }), /none/);
      assert.equal((await runCLI(['adr', 'create'], null, dir)).success, false);
      assert.equal((await runCLI(['audit', 'verify'], null, dir)).success, true);

      const prBodyRes = await runCLI(['pr-body'], null, dir);
      assert.equal(prBodyRes.success, true);
      assert.match(formatCLIResult('pr-body', prBodyRes), /## Merge Danger/);
      assert.equal(formatCLIResult('pr-body', {}), '');
      assert.equal(cliExitCode(await runCLI(['pr-body', '--bad-flag'], null, dir)), 2);
      assert.equal(cliExitCode(await runCLI(['review', 'pr-body', '--bad-flag'], null, dir)), 2);
      assert.equal((await runCLI(['review', 'pr-body'], null, dir)).success, true);

      assert.equal((await runCLI(['stage', 'complete'], null, dir)).success, true);

      const baseSub = await runCLI(['begin', '--issue', '203', '--title', 'Sub Slice', '--base', 'develop', '--checkout'], null, dir);
      assert.equal(baseSub.success, true);
      assert.equal(baseSub.begin.session.baseBranch, 'develop');

      // Integration branch with unapproved PRODUCT.md on base: child session with --base <integ> sees clean drift vs <integ>, while explicit --base develop overrides
      fs.writeFileSync(path.join(dir, 'PRODUCT.md'), '# Epic Spec on Integration\n', 'utf8');
      git(dir, 'add', 'PRODUCT.md');
      git(dir, 'commit', '--no-verify', '-q', '-m', 'docs: integration base spec');
      const integBranch = baseSub.begin.branch;
      const childSub = await runCLI(['begin', '--issue', '204', '--title', 'Child Slice', '--base', integBranch, '--checkout'], null, dir);
      assert.equal(childSub.success, true);
      const childDrift = await runCLI(['drift'], null, dir);
      assert.equal(childDrift.success, true, 'sdlc drift must diff against session.baseBranch rather than develop');
      assert.equal((await runCLI(['drift', '--base', 'develop'], null, dir)).success, false);
      assert.equal((await runCLI(['pr-body'], null, dir)).prBody.baseBranch, integBranch);
      assert.equal((await runCLI(['pr-body', '--base', 'develop'], null, dir)).prBody.baseBranch, 'develop');
      assert.equal((await runCLI(['review', 'pr-body', '--base', 'develop'], null, dir)).prBody.baseBranch, 'develop');
      assert.match(
        formatCLIResult('init', { command: 'init', init: { agents: ['claude'], receiptKeyCreated: true } }),
        /\.agent\/\.receipt-key/
      );
    });
  });

  it('runCliEntrypoint routes stdout/stderr, --json mode, warnings, and thrown errors cleanly in-process', async () => {
    const capture = async (argv, runnerOverride) => {
      let out = '';
      let err = '';
      let code = null;
      await runCliEntrypoint({
        argv,
        stdout: { write: (s) => { out += s; } },
        stderr: { write: (s) => { err += s; } },
        exit: (c) => { code = c; },
        runner: runnerOverride
      });
      return { out, err, code };
    };

    const verRes = await capture(['--version']);
    assert.equal(verRes.code, 0);
    assert.equal(verRes.out.trim(), '0.4.0');
    assert.equal(verRes.err, '');

    const jsonRes = await capture(['config', 'check', '--json'], async (_argv, _cfg, _root, opts) => {
      opts.onProgress?.('[gate] suppressed in json');
      return { success: true, command: 'config', warnings: ['ignored in json'] };
    });
    assert.equal(jsonRes.code, 0);
    assert.equal(JSON.parse(jsonRes.out).success, true);
    assert.equal(jsonRes.err, '');

    const badCmd = await capture(['unknown-subcmd']);
    assert.equal(badCmd.code, 2);
    assert.equal(badCmd.out, '');
    assert.match(badCmd.err, /Unknown command/);

    const warnRes = await capture(['status'], async (_argv, _cfg, _root, opts) => {
      opts.onProgress?.('[gate] step');
      return { success: true, command: 'config', warnings: ['minor note'] };
    });
    assert.equal(warnRes.code, 0);
    assert.match(warnRes.err, /\[gate\] step/);
    assert.match(warnRes.err, /Warning: minor note/);
    assert.equal(warnRes.out, 'OK\n');

    const thrownTxt = await capture(['status'], async () => { throw new Error('boom-txt'); });
    assert.equal(thrownTxt.code, 1);
    assert.equal(thrownTxt.err, 'Error: boom-txt\n');

    const thrownJson = await capture(['status', '--json'], async () => { throw new Error('boom-json'); });
    assert.equal(thrownJson.code, 1);
    assert.deepEqual(JSON.parse(thrownJson.out), { success: false, error: 'boom-json' });
  });

  it('supports v0.0.2 CLI flags: adr create --files, gate --force-mutation, and receipt --docs-only --commit', async () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    await withoutReceiptEnv(async () => {
      fs.mkdirSync(path.join(dir, '.agent'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, '.agent/sealit-config.json'),
        JSON.stringify({ version: '0.1.0', archlens: { enabled: false }, modules: [{ name: 'root', path: '.', commands: {}, thresholds: { diffCoverage: null, mutationScore: null } }] }),
        'utf8'
      );
      git(dir, 'add', '.agent/sealit-config.json');
      git(dir, 'commit', '-q', '-m', 'chore: config');
      git(dir, 'branch', '-f', 'main', 'HEAD');

      const begun = await runCLI(['begin', '--issue', '81', '--title', 'cli v002', '--checkout'], null, dir);
      assert.equal(begun.success, true);

      const adr = await runCLI(['adr', 'create', '--title', 'Explicit Files', '--scope', 'product', '--files', 'PRODUCT.md,docs/specs/*'], null, dir);
      assert.equal(adr.success, true);
      assert.deepEqual(adr.adr.files, ['PRODUCT.md', 'docs/specs/*']);
      git(dir, 'checkout', '--', '.');
      fs.rmSync(path.join(dir, adr.adr.file), { force: true });
      fs.rmSync(path.join(dir, 'docs/AUDIT_CHAIN.jsonl'), { force: true });

      fs.writeFileSync(path.join(dir, 'README.md'), '# Docs only\n', 'utf8');
      git(dir, 'add', 'README.md');
      git(dir, 'commit', '-q', '-m', 'docs: readme');

      const gate = await runCLI(['gate', '--no-cache', '--force-mutation'], null, dir);
      assert.equal(gate.success, true);

      const rec = await runCLI(['receipt', '--docs-only', '--commit'], null, dir);
      assert.equal(rec.success, true, rec.error || '');
      assert.equal(rec.receipt.committed, true);
      assert.equal(rec.receipt.verified, true);
      assert.ok(rec.receipt.prBody?.markdown);
      assert.match(formatCLIResult('receipt', rec), /Sealed and verified merge receipt/);

      // Formatters for v0.0.3 doctor SSHSIG, chainedHooks, and audit reindex
      const docSshText = formatCLIResult('doctor', {
        command: 'doctor',
        doctor: {
          passed: true, nodeVersion: 'v22.0.0', nodeOk: true, gitVersion: '2.45.0', gitOk: true,
          config: { valid: true }, policyOk: true, gitignore: { upToDate: true },
          hooks: { upToDate: true, chainedHooks: ['pre-commit'] },
          workflow: { exists: true, legacyNeedsUpgrade: false },
          receiptKey: { source: 'sshsig', usable: true, signersCount: 1, sshKeyConfigured: true },
          skills: { passed: true, skillsCount: 6 },
          auditChain: { valid: true, recordsCount: 1, gateReceiptsCount: 1 }
        }
      });
      assert.match(docSshText, /1 chained/);
      assert.match(docSshText, /sshsig \(\.agent\/allowed_signers, 1 signer\(s\), signing key configured\)/);

      const docSshUnconf = formatCLIResult('doctor', {
        command: 'doctor',
        doctor: {
          passed: true, nodeVersion: 'v22.0.0', nodeOk: true, gitVersion: '2.45.0', gitOk: true,
          config: { valid: true }, policyOk: true, gitignore: { upToDate: true },
          hooks: { upToDate: true, chainedHooks: [] },
          workflow: { exists: true, legacyNeedsUpgrade: false },
          receiptKey: { source: 'sshsig', usable: true, signersCount: 2, sshKeyConfigured: false },
          skills: { passed: true, skillsCount: 6 },
          auditChain: { valid: true, recordsCount: 1, gateReceiptsCount: 1 }
        }
      });
      assert.match(docSshUnconf, /set SEALIT_SIGNING_KEY or git user\.signingkey/);
      assert.equal(formatCLIResult('audit', { command: 'audit', success: true, audit: { message: 'Reindexed cleanly.' } }), 'Reindexed cleanly.');

      // v0.0.5: extractGlobalFlags value preservation, audit verify --sha, config check extra-flag validation, --approvals integer validation, and formatCLIResult diagnostics
      assert.equal((await runCLI(['config', 'check', '--bogus'], null, dir)).exitCode, 2);
      assert.equal((await runCLI(['protect', '--approvals', 'abc'], null, dir)).exitCode, 2);
      assert.equal((await runCLI(['exemption', 'add', '--id', 'bad'], null, dir)).exitCode, 2);
      // Bug 19: dead flags rejected/warned and unvalidated subcommands reject unknown flags with exit 2
      assert.equal((await runCLI(['end', '--pr', '123'], null, dir)).exitCode, 2);
      for (const badCmd of [
        ['adr', 'list', '--bogus'],
        ['exemption', 'list', '--bogus'],
        ['guard', 'pre-commit', '--bogus'],
        ['guard', 'pre-push', '--bogus'],
        ['guard', 'post-merge', '--bogus'],
        ['hooks', 'install', '--bogus']
      ]) {
        assert.equal((await runCLI(badCmd, null, dir)).exitCode, 2, `Expected exit 2 for ${badCmd.join(' ')}`);
      }
      const beginLocalWarn = await runCLI(['begin', '--local', '--title', 'warn check'], null, dir);
      assert.ok(beginLocalWarn.warnings.some((w) => w.includes('--local')), JSON.stringify(beginLocalWarn.warnings));
      const auditSha = await runCLI(['audit', 'verify', '--sha', 'deadbeef'], null, dir);
      assert.equal(auditSha.success, false);
      assert.match(auditSha.error || '', /Cannot resolve commit|No valid/i);
      // Track 3A / 3B CLI input validation + dry-run/write checkpoint & gitlab ci-workflow
      assert.equal((await runCLI(['audit', 'checkpoint', '--keep', ''], null, dir)).exitCode, 2);
      assert.equal((await runCLI(['audit', 'checkpoint', '--keep', 'abc'], null, dir)).exitCode, 2);
      const cpDry = await runCLI(['audit', 'checkpoint', '--keep', '0'], null, dir);
      assert.equal(cpDry.success, true);
      assert.equal(cpDry.audit.written, false);
      const glCli = await runCLI(['ci-workflow', '--provider', 'gitlab', '--force'], null, dir);
      assert.equal(glCli.success, true);
      assert.equal(fs.existsSync(path.join(dir, '.gitlab-ci.yml')), true);
      const badAuditSub = await runCLI(['audit', 'bogus'], null, dir);
      assert.equal(badAuditSub.exitCode, 2);
      assert.match(badAuditSub.error || '', /checkpoint/);
      assert.equal((await runCLI(['ci-workflow', '--provider', 'bogus'], null, dir)).exitCode, 2);

      assert.match(formatCLIResult('config', { command: 'config', success: false, config: { valid: false, errors: ['bad field'], warnings: ['warn1'] } }), /bad field/);
      assert.match(formatCLIResult('skill-audit', { command: 'skill-audit', success: false, skillAudit: { passed: false, skillsCount: 6, findings: [{ skill: 'sealit', rule: 'L1', message: 'too long' }] } }), /too long/);
      assert.match(formatCLIResult('exemption', { command: 'exemption', success: true, exemptions: [{ id: 'EX-1', file: 'src/a.mjs', reason: 'equiv' }] }), /EX-1/);
      assert.match(formatCLIResult('exemption', { command: 'exemption', success: true, exemption: { id: 'EX-2', file: 'src/b.mjs' } }), /EX-2/);
      assert.match(formatCLIResult('protect', { command: 'protect', success: true, protect: { success: true, protectedBranches: [{ branch: 'develop' }], errors: [] } }), /develop/);
      assert.match(formatCLIResult('review', { command: 'review', success: true, reviewPlan: { mode: 'code', changedLines: 5, modifiedFiles: ['a.mjs'], reviewers: [{ role: 'Spec Fidelity', axis: 'spec', focus: 'spec' }] } }), /Spec Fidelity/);
      assert.match(formatCLIResult('end', { command: 'end', success: true, end: { closed: true, branch: 'feat/x', worktreePreservedReason: 'unmerged commits' } }), /unmerged commits/);

      // v0.3.0: sealit check CLI routing, flag validation, and stdout report streaming on fail verdicts
      for (const badCheck of [
        ['check', '--format', 'xml'],
        ['check', '--mutation', 'maybe'],
        ['check', '--budget', '0'],
        ['check', '--budget', 'abc'],
        ['check', '--max-mutants', '0'],
        ['check', '--max-mutants', '-3'],
        ['check', '--fail-on', 'bogus'],
        ['check', '--base', '--evil-flag'],
        ['check', 'extra-positional']
      ]) {
        const badRes = await runCLI(badCheck, null, dir);
        assert.equal(badRes.exitCode, 2, `Expected exit 2 for ${badCheck.join(' ')}`);
      }

      const zRepo = createTempGitRepo({ withDevelop: false, initialBranch: 'main' });
      cleanups.push(zRepo.cleanup);
      fs.writeFileSync(path.join(zRepo.dir, 'package.json'), JSON.stringify({ name: 'cli-check-js', type: 'module' }) + '\n', 'utf8');
      git(zRepo.dir, 'add', 'package.json');
      git(zRepo.dir, 'commit', '-qm', 'chore: init');
      git(zRepo.dir, 'checkout', '-q', '-b', 'feat/fake');
      fs.writeFileSync(path.join(zRepo.dir, 'math.mjs'), 'export function add(a, b) {\n  return a + b;\n}\n', 'utf8');
      fs.writeFileSync(path.join(zRepo.dir, 'math.test.mjs'), 'import { test } from "node:test";\nimport { add } from "./math.mjs";\ntest("fake", () => { add(2, 3); });\n', 'utf8');
      git(zRepo.dir, 'add', 'math.mjs', 'math.test.mjs');
      git(zRepo.dir, 'commit', '-qm', 'feat: fake add test');

      const savedCwd = process.cwd();
      process.chdir(zRepo.dir);
      try {
        let outBuf = '';
        let errBuf = '';
        let exitCode = null;
        await runCliEntrypoint({
          argv: ['check', '--format', 'markdown', '--fail-on', 'survived'],
          stdout: { write: (s) => { outBuf += s; } },
          stderr: { write: (s) => { errBuf += s; } },
          exit: (c) => { exitCode = c; }
        });
        assert.equal(exitCode, 1);
        assert.match(outBuf, /survived on changed lines/);
        assert.equal(errBuf, '');

        let jsonOut = '';
        let jsonCode = null;
        await runCliEntrypoint({
          argv: ['check', '--format', 'json', '--fail-on', 'none'],
          stdout: { write: (s) => { jsonOut += s; } },
          stderr: { write: () => {} },
          exit: (c) => { jsonCode = c; }
        });
        assert.equal(jsonCode, 0);
        const parsedCheck = JSON.parse(jsonOut);
        assert.equal(parsedCheck.verdict, 'fail');
        assert.ok(parsedCheck.mutation.survived.length >= 1);
      } finally {
        process.chdir(savedCwd);
      }
    });
  });
});
