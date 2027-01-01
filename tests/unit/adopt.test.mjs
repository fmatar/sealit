import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { createTempGitRepo, git, withoutReceiptEnv } from '../helpers/test-harness.mjs';
import { importForkPullRequest, uninstallFramework, upgradeFramework } from '../../.agent/scripts/lib/adopt.mjs';
import { listADRs, checkSpecDrift, decideADR } from '../../.agent/scripts/lib/drift.mjs';
import { installFramework, runDoctor } from '../../.agent/scripts/lib/install.mjs';
import { runCLI, formatCLIResult } from '../../.agent/scripts/sealit-engine.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const cleanups = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()();
});

function gitOk(dir, ...args) {
  const res = git(dir, ...args);
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}${res.stdout}`);
  return res.stdout.trim();
}

describe('Ring 2: lib/adopt.mjs — Fork PR Import (O7), Upgrade (U1), and Starter ADR Seeding (U2)', () => {
  it('O7: sealit fork-pr imports GitHub refs/pull/<n>/head and GitLab refs/merge-requests/<n>/head into a governed branch/session and rejects unsafe arguments', async () => {
    const { dir, cleanup } = createTempGitRepo();
    const bareRemote = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-fork-remote-'));
    cleanups.push(cleanup, () => fs.rmSync(bareRemote, { recursive: true, force: true }));

    await withoutReceiptEnv(async () => {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fork-demo', version: '1.0.0', type: 'module' }, null, 2) + '\n', 'utf8');
      await installFramework({ targetDir: dir, sourceRoot: REPO_ROOT, agents: ['claude'], hmac: true, yes: true });
      const cfgPath = path.join(dir, '.agent/sealit-config.json');
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      cfg.archlens.enabled = false;
      cfg.modules[0].commands = { lint: null, build: null, test: null, coverage: null, coverageFile: null, mutation: null };
      cfg.modules[0].thresholds = { diffCoverage: null, mutationScore: null };
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
      gitOk(dir, 'add', '-A');
      gitOk(dir, 'commit', '-qm', 'chore: onboard sealit', '--no-verify');

      // Setup bare remote with simulated GitHub PR #42 and GitLab MR !7 refs
      gitOk(bareRemote, 'init', '--bare', '-q');
      gitOk(dir, 'remote', 'add', 'origin', bareRemote);
      gitOk(dir, 'push', '-q', 'origin', 'develop', '--no-verify');

      // Simulate external contributor fork commit pushed to refs/pull/42/head and refs/merge-requests/7/head on origin
      const baseSha = gitOk(dir, 'rev-parse', 'develop');
      gitOk(dir, 'checkout', '-q', '-b', 'tmp-contributor', baseSha);
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src/contrib.mjs'), 'export const answer = 42;\n', 'utf8');
      gitOk(dir, 'add', 'src/contrib.mjs');
      gitOk(dir, 'commit', '-qm', 'feat: external fork contribution', '--no-verify');
      gitOk(dir, 'push', '-q', 'origin', 'HEAD:refs/pull/42/head', '--no-verify');
      gitOk(dir, 'push', '-q', 'origin', 'HEAD:refs/merge-requests/7/head', '--no-verify');
      gitOk(dir, 'checkout', '-q', 'develop');
      gitOk(dir, 'branch', '-D', 'tmp-contributor');

      // Input validation: rejects bad PR numbers, option injection, protected target branch, and dirty worktree
      assert.equal(importForkPullRequest({ prNumber: '0', repoRoot: dir }).success, false);
      assert.equal(importForkPullRequest({ prNumber: '--upload-pack=evil', repoRoot: dir }).success, false);
      assert.equal(importForkPullRequest({ prNumber: '42', remote: '--upload-pack=evil', repoRoot: dir }).success, false);
      assert.equal(importForkPullRequest({ prNumber: '42', branch: 'develop', repoRoot: dir }).success, false);
      assert.equal(importForkPullRequest({ prNumber: '42', provider: 'bitbucket', repoRoot: dir }).success, false);

      fs.writeFileSync(path.join(dir, 'dirty.txt'), 'uncommitted\n', 'utf8');
      assert.equal(importForkPullRequest({ prNumber: '42', repoRoot: dir }).success, false);
      fs.unlinkSync(path.join(dir, 'dirty.txt'));

      // CLI import of GitHub PR #42 -> gates -> seals -> verifies cleanly!
      const imported = await runCLI(['fork-pr', '#42'], null, dir, { isTTY: false });
      assert.equal(imported.success, true, imported.error);
      assert.equal(imported.forkPr.branch, 'fork/pr-42');
      assert.equal(gitOk(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'fork/pr-42');
      assert.match(formatCLIResult('fork-pr', imported), /fork\/pr-42/);
      assert.equal(fs.existsSync(path.join(dir, 'src/contrib.mjs')), true);

      const gated = await runCLI(['gate', '--no-cache'], null, dir, { isTTY: false });
      assert.equal(gated.success, true, JSON.stringify(gated.gate));
      const sealed = await runCLI(['review', 'record', '--verdict', 'approve', '--reviewer', '@maintainer', '--commit'], null, dir, { isTTY: false });
      assert.equal(sealed.success, true, sealed.error);
      const verified = await runCLI(['verify'], null, dir, { isTTY: false });
      assert.equal(verified.success, true, verified.error);

      // GitLab MR !7 import without checkout (--no-checkout) keeps HEAD on develop while creating local branch + session
      gitOk(dir, 'checkout', '-q', 'develop');
      const glImport = await runCLI(['fork-pr', '!7', '--provider', 'gitlab', '--branch', 'fork/mr-7', '--no-checkout'], null, dir, { isTTY: false });
      assert.equal(glImport.success, true, glImport.error);
      assert.equal(glImport.forkPr.branch, 'fork/mr-7');
      assert.equal(glImport.forkPr.provider, 'gitlab');
      assert.equal(glImport.forkPr.remoteRef, 'refs/merge-requests/7/head');
      assert.equal(gitOk(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'develop');

      // Additional fail-closed validation paths on importForkPullRequest
      assert.equal(importForkPullRequest({ prNumber: '9999', repoRoot: dir }).success, false, 'Missing remote PR ref must fail closed');
      assert.equal(importForkPullRequest({ prNumber: '7', branch: 'HEAD', repoRoot: dir }).success, false);
      assert.equal(importForkPullRequest({ prNumber: '7', branch: '-bad', repoRoot: dir }).success, false);
      assert.equal(importForkPullRequest({ prNumber: '7', branch: 'bad..branch', repoRoot: dir }).success, false);

      // MIN-4: disambiguates branch checkout with trailing '--' so a colliding file path ('fork/pr-88') can never silently fall back to file pathspec checkout
      fs.mkdirSync(path.join(dir, 'fork'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'fork/pr-88'), 'colliding path on disk\n', 'utf8');
      gitOk(dir, 'add', 'fork/pr-88');
      gitOk(dir, 'commit', '-qm', 'chore: file matching fork/pr-88 path', '--no-verify');
      gitOk(dir, 'push', '-q', 'origin', 'HEAD:refs/pull/88/head', '--no-verify');

      // Simulate concurrent ref removal between fetch and checkout while file 'fork/pr-88' exists on disk
      const refTxHook = path.join(dir, '.git/hooks/reference-transaction');
      fs.writeFileSync(refTxHook, '#!/bin/sh\nif [ "$1" = "committed" ]; then rm -f .git/refs/heads/fork/pr-88; fi\n', { mode: 0o755 });
      try {
        const raced = importForkPullRequest({ prNumber: '88', checkout: true, repoRoot: dir });
        assert.equal(raced.success, false, 'Must fail closed rather than checking out colliding file pathspec fork/pr-88');
        assert.match(raced.error, /Failed to check out 'fork\/pr-88'/);
      } finally {
        fs.rmSync(refTxHook, { force: true });
      }

      const disambig = importForkPullRequest({ prNumber: '88', checkout: true, repoRoot: dir });
      assert.equal(disambig.success, true, disambig.error);
      assert.equal(gitOk(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'fork/pr-88');
    });
  });

  it('U1: sealit upgrade refreshes vendored kernel & legacy workflow without clobbering sealit-config.json and pre-fills a pending architectural ADR', async () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    await withoutReceiptEnv(async () => {
      // Uninitialized repo fails closed on upgrade
      const beforeInit = await upgradeFramework({ targetDir: dir, sourceRoot: REPO_ROOT });
      assert.equal(beforeInit.success, false);
      assert.match(beforeInit.error, /sealit init/i);

      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'consumer-app', version: '1.0.0', type: 'module' }, null, 2) + '\n', 'utf8');
      await installFramework({ targetDir: dir, sourceRoot: REPO_ROOT, agents: ['cursor'], hmac: true, yes: true });

      // Customize thresholds in sealit-config.json and commit baseline onto develop
      const cfgPath = path.join(dir, '.agent/sealit-config.json');
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      cfg.modules[0].commands.test = 'node -e "process.exit(0)"';
      cfg.modules[0].commands.coverage = 'node -e "process.exit(0)"';
      cfg.modules[0].commands.coverageFile = 'coverage/lcov.info';
      cfg.modules[0].thresholds.diffCoverage = 93;
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');

      // Simulate outdated vendored engine & legacy tag-pinned workflow on develop
      const vendoredIo = path.join(dir, '.agent/scripts/lib/io.mjs');
      fs.writeFileSync(vendoredIo, `${fs.readFileSync(vendoredIo, 'utf8')}\n// outdated consumer copy\n`, 'utf8');
      const wfPath = path.join(dir, '.github/workflows/sealit-quality-gate.yml');
      fs.writeFileSync(
        wfPath,
        fs.readFileSync(wfPath, 'utf8').replace(/uses: actions\/checkout@[^\n]+/, 'uses: actions/checkout@v7'),
        'utf8'
      );
      gitOk(dir, 'add', '-A');
      gitOk(dir, 'commit', '-qm', 'chore: consumer baseline with outdated engine', '--no-verify');

      // Start governed upgrade branch and run `sealit upgrade`
      const begun = await runCLI(['begin', '--title', 'upgrade sealit', '--type', 'chore', '--checkout'], null, dir, { isTTY: false });
      assert.equal(begun.success, true, begun.error);

      const upRes = await runCLI(['upgrade'], null, dir, { isTTY: false });
      assert.equal(upRes.success, true, upRes.error);
      assert.equal(upRes.upgrade.upgraded, true);
      assert.ok(upRes.upgrade.adr?.id, 'Expected sealit upgrade to pre-fill a pending architectural ADR');
      assert.equal(upRes.upgrade.adr.status, 'pending_approval');
      assert.equal(upRes.upgrade.adr.scope, 'architectural');

      // Preserved custom diffCoverage: 93 and did not litter CLAUDE.md into Cursor-only repo
      const afterCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      assert.equal(afterCfg.modules[0].thresholds.diffCoverage, 93);
      assert.equal(fs.existsSync(path.join(dir, 'CLAUDE.md')), false);
      assert.doesNotMatch(fs.readFileSync(vendoredIo, 'utf8'), /outdated consumer copy/);
      assert.match(fs.readFileSync(wfPath, 'utf8'), /uses: actions\/checkout@[0-9a-f]{40} # v7/);

      // Re-running upgrade while pending upgrade ADR already exists reuses existing pending ADR (no duplicate ADR)
      const upAgain = await runCLI(['upgrade'], null, dir, { isTTY: false });
      assert.equal(upAgain.success, true);
      assert.equal(upAgain.upgrade.adr?.id, upRes.upgrade.adr.id);

      // Approving the pre-filled ADR clears all spec/policy drift!
      assert.equal(checkSpecDrift({ baseBranch: 'develop', repoRoot: dir }).passed, false, 'Pending ADR must await human approval');
      const approved = decideADR({ adrId: upRes.upgrade.adr.id, status: 'approve', reviewer: '@lead', reason: 'Reviewed engine upgrade', repoRoot: dir });
      assert.equal(approved.success, true, approved.error);
      const driftAfter = checkSpecDrift({ baseBranch: 'develop', repoRoot: dir });
      assert.equal(driftAfter.passed, true, JSON.stringify(driftAfter));

      // Detecting codex, copilot, and --force gitlab upgrade with --no-adr
      fs.mkdirSync(path.join(dir, '.codex/skills/sealit'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.codex/skills/sealit/SKILL.md'), '# stub\n', 'utf8');
      fs.writeFileSync(path.join(dir, '.github/copilot-instructions.md'), '# stub\n', 'utf8');
      fs.writeFileSync(path.join(dir, '.gitlab-ci.yml'), '# old gitlab\n', 'utf8');
      const upForce = await runCLI(['upgrade', '--force', '--no-adr'], null, dir, { isTTY: false });
      assert.equal(upForce.success, true);
      assert.ok(upForce.upgrade.agents.includes('codex') && upForce.upgrade.agents.includes('copilot'));
      assert.equal(upForce.upgrade.adr, null);
      assert.match(fs.readFileSync(path.join(dir, '.gitlab-ci.yml'), 'utf8'), /sealit-verify:/);
    });
  });

  it('U2: fresh init on a 4-ring repo seeds and cryptographically signs ADR-001 so adoption needs zero manual ADR ceremony', async () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    await withoutReceiptEnv(async () => {
      fs.mkdirSync(path.join(dir, 'src/domain'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src/domain/entity.mjs'), 'export const entity = 1;\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'four-ring-app', version: '1.0.0', type: 'module' }, null, 2) + '\n', 'utf8');
      gitOk(dir, 'add', '-A');
      gitOk(dir, 'commit', '-qm', 'chore: initial 4-ring app');

      const initRes = await installFramework({ targetDir: dir, sourceRoot: REPO_ROOT, agents: ['claude'], hmac: true, yes: true });
      assert.equal(initRes.success, true);
      assert.equal(initRes.seededAdr, 'ADR-001');
      const adrs = listADRs(dir);
      const adr1 = adrs.find((a) => a.id === 'ADR-001');
      assert.ok(adr1, 'Expected ADR-001 to be seeded');
      assert.equal(adr1.status, 'accepted');
      assert.ok(adr1.decisionSig, 'Expected ADR-001 to be cryptographically signed');

      // Cut adoption PR branch, commit init files without touching ADR commands, and confirm drift passes!
      const begun = await runCLI(['begin', '--title', 'adopt sealit', '--type', 'chore', '--checkout'], null, dir, { isTTY: false });
      assert.equal(begun.success, true);
      const drift = checkSpecDrift({ baseBranch: 'develop', repoRoot: dir });
      assert.equal(drift.passed, true, `Seeded ADR-001 must govern 4-ring policy on first adoption: ${JSON.stringify(drift)}`);

      // B3: Default SSHSIG mode (homeDir has .ssh/id_ed25519 + .pub, NO --hmac, NO pre-set user.signingkey or SEALIT_SIGNING_KEY) ALSO seeds & SSHSIG-signs ADR-001!
      const sshRepo = createTempGitRepo();
      const sshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-u2-ssh-'));
      cleanups.push(sshRepo.cleanup, () => fs.rmSync(sshHome, { recursive: true, force: true }));
      fs.mkdirSync(path.join(sshHome, '.ssh'), { recursive: true });
      execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', path.join(sshHome, '.ssh/id_ed25519'), '-q']);
      const emptyGitCfg = path.join(sshHome, 'empty-gitconfig');
      fs.writeFileSync(emptyGitCfg, '[user]\n\tname = Dev\n\temail = dev@example.com\n', 'utf8');
      fs.mkdirSync(path.join(sshRepo.dir, 'src/domain'), { recursive: true });
      fs.writeFileSync(path.join(sshRepo.dir, 'src/domain/order.mjs'), 'export const order = 1;\n', 'utf8');
      fs.writeFileSync(path.join(sshRepo.dir, 'package.json'), JSON.stringify({ name: 'ssh-4ring', version: '1.0.0', type: 'module' }, null, 2) + '\n', 'utf8');
      gitOk(sshRepo.dir, 'add', '-A');
      gitOk(sshRepo.dir, 'commit', '-qm', 'chore: initial ssh 4-ring app');

      const prevSign = process.env.SEALIT_SIGNING_KEY;
      const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
      const prevNoSys = process.env.GIT_CONFIG_NOSYSTEM;
      delete process.env.SEALIT_SIGNING_KEY;
      process.env.GIT_CONFIG_GLOBAL = emptyGitCfg;
      process.env.GIT_CONFIG_NOSYSTEM = '1';
      try {
        const sshInit = await installFramework({ targetDir: sshRepo.dir, sourceRoot: REPO_ROOT, agents: ['claude'], homeDir: sshHome, yes: true });
        assert.equal(sshInit.success, true);
        assert.equal(sshInit.allowedSignersCreated, true);
        assert.equal(sshInit.seededAdr, 'ADR-001', 'Default SSHSIG init must seed & sign ADR-001 using discovered SSH key');
        const sshAdr1 = listADRs(sshRepo.dir).find((a) => a.id === 'ADR-001');
        assert.equal(sshAdr1?.status, 'accepted');
        assert.equal(sshAdr1?.decisionAlg, 'SSHSIG');
        const sshBegun = await runCLI(['begin', '--title', 'adopt ssh', '--type', 'chore', '--checkout'], null, sshRepo.dir, { isTTY: false });
        assert.equal(sshBegun.success, true);
        assert.equal(checkSpecDrift({ baseBranch: 'develop', repoRoot: sshRepo.dir }).passed, true);
      } finally {
        if (prevSign === undefined) delete process.env.SEALIT_SIGNING_KEY;
        else process.env.SEALIT_SIGNING_KEY = prevSign;
        if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
        else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
        if (prevNoSys === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
        else process.env.GIT_CONFIG_NOSYSTEM = prevNoSys;
      }
    });
  });

  it('v0.4.0: installs, steps up (upgrade --level), diagnoses (doctor), and cleanly uninstalls Levels 0..3; Level 1 never blocks commits and wires Claude Stop/PreToolUse hooks', async () => {
    await withoutReceiptEnv(async () => {
      // 1. Interactive `init` explains all 4 levels in one sentence and defaults to Level 1 (agent)
      const inter = createTempGitRepo({ withDevelop: false });
      cleanups.push(inter.cleanup);
      const input = new PassThrough();
      const output = new PassThrough();
      let promptText = '';
      output.on('data', (d) => { promptText += d.toString('utf8'); });
      const pInit = installFramework({
        targetDir: inter.dir,
        sourceRoot: REPO_ROOT,
        promptLevel: true,
        yes: false,
        input,
        output
      });
      input.write('\nclaude,cursor\n');
      input.end();
      const interRes = await pInit;
      assert.equal(interRes.success, true);
      assert.equal(interRes.level, 1);
      assert.match(promptText, /0 \(check\)/);
      assert.match(promptText, /1 \(agent\)/);
      assert.match(promptText, /2 \(drift\)/);
      assert.match(promptText, /3 \(proof\)/);

      // 2. CLI `sealit init --yes` on fresh repo defaults to Level 1 (agent), wires Claude Stop + PreToolUse hooks & Cursor rule, and NEVER blocks commits on main
      const l1 = createTempGitRepo({ withDevelop: false });
      cleanups.push(l1.cleanup);
      const cliL1 = await runCLI(['init', '--yes', '--agents=claude,cursor'], null, l1.dir, { isTTY: false });
      assert.equal(cliL1.success, true);
      assert.equal(cliL1.init.level, 1);
      const cfg1 = JSON.parse(fs.readFileSync(path.join(l1.dir, '.agent/sealit-config.json'), 'utf8'));
      assert.equal(cfg1.level, 1);
      assert.equal(fs.existsSync(path.join(l1.dir, '.git/hooks/pre-commit')), false, 'Level 1 must not install commit-blocking git hooks');
      const claudeSettings = JSON.parse(fs.readFileSync(path.join(l1.dir, '.claude/settings.json'), 'utf8'));
      assert.match(JSON.stringify(claudeSettings.hooks?.Stop || []), /check --fail-on survived --format text/);
      assert.match(JSON.stringify(claudeSettings.hooks?.PreToolUse || []), /guard pre-tool/);
      assert.match(fs.readFileSync(path.join(l1.dir, '.cursor/rules/sealit.mdc'), 'utf8'), /check --fail-on survived/);

      // PreToolUse hook blocks agent edits to .env / signing keys while allowing normal source edits
      const blockedEnv = await runCLI(['guard', 'pre-tool'], null, l1.dir, {
        readStdinFn: () => JSON.stringify({ tool_name: 'Write', tool_input: { file_path: '.env' } })
      });
      assert.equal(blockedEnv.success, false);
      const allowedSrc = await runCLI(['guard', 'pre-tool'], null, l1.dir, {
        readStdinFn: () => JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 'src/app.mjs' } })
      });
      assert.equal(allowedSrc.success, true);

      // Direct commit on main succeeds without a session at Level 1, and guard pre-commit allows it
      assert.equal((await runCLI(['guard', 'pre-commit'], null, l1.dir)).success, true);
      fs.writeFileSync(path.join(l1.dir, 'hello.mjs'), 'export const h = 1;\n', 'utf8');
      gitOk(l1.dir, 'add', '-A');
      gitOk(l1.dir, 'commit', '-qm', 'feat: commit freely on main at level 1');
      assert.equal((await runCLI(['doctor'], null, l1.dir)).success, true);

      // 3. Each level (0, 1, 2, 3) installs and uninstalls cleanly, and upgrade --level drafts ADR only for Level 2+
      for (const lvl of ['check', 'agent', 'drift', 'proof']) {
        const r = createTempGitRepo({ withDevelop: false });
        cleanups.push(r.cleanup);
        fs.mkdirSync(path.join(r.dir, '.git/hooks'), { recursive: true });
        fs.writeFileSync(path.join(r.dir, '.git/hooks/pre-commit'), '#!/usr/bin/env bash\necho "user hook"\n', { mode: 0o755 });
        fs.writeFileSync(path.join(r.dir, 'AGENTS.md'), '# Team Notes\nKeep this.\n', 'utf8');

        const inst = await runCLI(['init', '--yes', '--level', lvl, '--agents=claude,cursor', ...(lvl === 'drift' || lvl === 'proof' ? ['--hmac'] : [])], null, r.dir);
        assert.equal(inst.success, true, `install ${lvl} failed: ${inst.error || JSON.stringify(inst)}`);
        if (lvl === 'check') {
          assert.equal(fs.existsSync(path.join(r.dir, '.github/workflows/sealit-check.yml')), true);
          assert.equal(fs.existsSync(path.join(r.dir, '.agent/sealit-config.json')), false);
        }
        assert.equal((await runCLI(['doctor'], null, r.dir)).success, true, `doctor at level ${lvl} failed`);

        const uninst = await runCLI(['init', '--uninstall'], null, r.dir);
        assert.equal(uninst.success, true);
        assert.equal(fs.existsSync(path.join(r.dir, '.agent')), false);
        assert.equal(fs.existsSync(path.join(r.dir, '.github/workflows/sealit-check.yml')), false);
        assert.equal(fs.existsSync(path.join(r.dir, '.github/workflows/sealit-quality-gate.yml')), false);
        assert.equal(fs.existsSync(path.join(r.dir, '.cursor/rules/sealit.mdc')), false);
        assert.match(fs.readFileSync(path.join(r.dir, 'AGENTS.md'), 'utf8'), /Keep this\./);
        assert.doesNotMatch(fs.readFileSync(path.join(r.dir, 'AGENTS.md'), 'utf8'), /SEALIT-RULES:START/);
        assert.match(fs.readFileSync(path.join(r.dir, '.git/hooks/pre-commit'), 'utf8'), /echo "user hook"/);
        assert.doesNotMatch(fs.readFileSync(path.join(r.dir, '.git/hooks/pre-commit'), 'utf8'), /SEALIT-HOOK:START/);
      }

      // Step-up ladder: Level 0 -> Level 1 (no ADR) -> Level 2 (drafts ADR) -> Level 3 (drafts ADR)
      const stepRepo = createTempGitRepo({ withDevelop: false });
      cleanups.push(stepRepo.cleanup);
      await runCLI(['init', '--yes', '--level', 'check'], null, stepRepo.dir);
      gitOk(stepRepo.dir, 'add', '-A');
      gitOk(stepRepo.dir, 'commit', '-qm', 'chore: adopt level 0');

      const up1 = await upgradeFramework({ targetDir: stepRepo.dir, sourceRoot: REPO_ROOT, level: 'agent', agents: ['claude'], yes: true });
      assert.equal(up1.success, true);
      assert.equal(up1.level, 1);
      assert.equal(up1.adr, null, 'Upgrading to Level 1 must not draft an ADR');
      gitOk(stepRepo.dir, 'add', '-A');
      gitOk(stepRepo.dir, 'commit', '-qm', 'chore: upgrade to level 1');

      const up2 = await upgradeFramework({ targetDir: stepRepo.dir, sourceRoot: REPO_ROOT, level: 'drift', agents: ['claude'], hmac: true, yes: true });
      assert.equal(up2.success, true);
      assert.equal(up2.level, 2);
      assert.ok(up2.adr, 'Upgrading to Level 2 must draft an ADR');
      assert.equal(fs.existsSync(path.join(stepRepo.dir, '.git/hooks/pre-commit')), false, 'Level 2 must not block commits with pre-commit');
      assert.equal(fs.existsSync(path.join(stepRepo.dir, '.git/hooks/pre-push')), true, 'Level 2 installs pre-push drift guard');

      // SPEC-BLK-06 & BLK-06b: upgrade --level proof seeds receipts.storage='notes', doctor --fix on Level 0 stays Level 0, and uninstall refuses symlinked .claude/skills outside repo
      const up3 = await upgradeFramework({ targetDir: stepRepo.dir, sourceRoot: REPO_ROOT, level: 'proof', agents: ['claude'], hmac: true, yes: true });
      assert.equal(up3.success, true);
      assert.equal(up3.level, 3);
      const up3Cfg = JSON.parse(fs.readFileSync(path.join(stepRepo.dir, '.agent/sealit-config.json'), 'utf8'));
      assert.equal(up3Cfg.receipts?.storage, 'notes');

      const l0FixRepo = createTempGitRepo({ withDevelop: false });
      cleanups.push(l0FixRepo.cleanup);
      await runCLI(['init', '--yes', '--level', 'check'], null, l0FixRepo.dir);
      const docFixL0 = runDoctor({ repoRoot: l0FixRepo.dir, fix: true });
      assert.equal(docFixL0.passed, true);
      assert.equal(docFixL0.level, 0);
      assert.equal(fs.existsSync(path.join(l0FixRepo.dir, '.agent/sealit-config.json')), false, 'doctor --fix on Level 0 must not scaffold partial Level 3 config');

      const extSkillsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-ext-skills-'));
      cleanups.push(() => fs.rmSync(extSkillsDir, { recursive: true, force: true }));
      fs.mkdirSync(path.join(extSkillsDir, 'sealit'), { recursive: true });
      fs.writeFileSync(path.join(extSkillsDir, 'sealit/SKILL.md'), 'external\n', 'utf8');
      const symUnRepo = createTempGitRepo({ withDevelop: false });
      cleanups.push(symUnRepo.cleanup);
      fs.mkdirSync(path.join(symUnRepo.dir, '.claude'), { recursive: true });
      fs.symlinkSync(extSkillsDir, path.join(symUnRepo.dir, '.claude/skills'));
      uninstallFramework({ targetDir: symUnRepo.dir });
      assert.equal(fs.existsSync(path.join(extSkillsDir, 'sealit/SKILL.md')), true, 'uninstallFramework must never delete through symlinked .claude/skills outside repo');

      // Edge cases on upgradeFramework & uninstallFramework preservation
      const uninitRepo = createTempGitRepo({ withDevelop: false });
      cleanups.push(uninitRepo.cleanup);
      const failUninit = await upgradeFramework({ targetDir: uninitRepo.dir, sourceRoot: REPO_ROOT, yes: true });
      assert.equal(failUninit.success, false);
      assert.match(failUninit.error, /not initialized/i);

      const failBadLvl = await upgradeFramework({ targetDir: stepRepo.dir, sourceRoot: REPO_ROOT, level: 'bogus', yes: true });
      assert.equal(failBadLvl.success, false);
      assert.match(failBadLvl.error, /Invalid --level/);

      // uninstallFramework preserves custom user rules in CLAUDE.md, custom hooks/permissions in .claude/settings.json, and non-empty .archlens/policy.json
      fs.writeFileSync(path.join(stepRepo.dir, 'CLAUDE.md'), '# Team Header\n\n<!-- SEALIT-RULES:START -->\nmanaged\n<!-- SEALIT-RULES:END -->\n', 'utf8');
      fs.writeFileSync(
        path.join(stepRepo.dir, '.claude/settings.json'),
        JSON.stringify({
          permissions: { allow: ['Bash(npm test)', 'Bash(node .agent/scripts/sealit-engine.mjs status)'], deny: ['Read(.env)', 'Read(secrets.txt)'] },
          hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo keep' }] }, { hooks: [{ type: 'command', command: 'node .agent/scripts/sealit-engine.mjs check' }] }] }
        }, null, 2),
        'utf8'
      );
      fs.writeFileSync(
        path.join(stepRepo.dir, '.archlens/policy.json'),
        JSON.stringify({ title: 'custom', levels: [['src/domain/**']] }, null, 2),
        'utf8'
      );
      const presUn = uninstallFramework({ targetDir: stepRepo.dir });
      assert.equal(presUn.success, true);
      assert.equal(fs.readFileSync(path.join(stepRepo.dir, 'CLAUDE.md'), 'utf8').trim(), '# Team Header');
      const keptClaude = JSON.parse(fs.readFileSync(path.join(stepRepo.dir, '.claude/settings.json'), 'utf8'));
      assert.deepEqual(keptClaude.permissions.allow, ['Bash(npm test)']);
      assert.deepEqual(keptClaude.permissions.deny, ['Read(secrets.txt)']);
      assert.equal(keptClaude.hooks.Stop.length, 1);
      assert.equal(fs.existsSync(path.join(stepRepo.dir, '.archlens/policy.json')), true, 'Custom non-empty .archlens/policy.json must be preserved');
    });
  });
});
