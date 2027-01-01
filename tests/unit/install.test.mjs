import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { createTempGitRepo, git, withoutReceiptEnv } from '../helpers/test-harness.mjs';
import { hasDirtyNonGovernanceFiles } from '../../.agent/scripts/lib/git.mjs';
import { checkArchRings } from '../../.agent/scripts/lib/drift.mjs';
import { beginSession } from '../../.agent/scripts/lib/guard.mjs';
import {
  CANONICAL_SKILLS,
  RETIRED_SKILLS,
  SUPPORTED_AGENTS,
  SEALIT_GITIGNORE_ENTRIES,
  CLAUDE_SEALIT_ALLOW_RULES,
  CLAUDE_SEALIT_DENY_RULES,
  buildRulesBlock,
  buildQualityGateWorkflow,
  upsertGitignore,
  auditSkills,
  installCIWorkflow,
  scaffoldArchlensPolicy,
  runDoctor,
  installFramework
} from '../../.agent/scripts/lib/install.mjs';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ENGINE_CMD = 'node .agent/scripts/sealit-engine.mjs';

// Claude Code Bash rule semantics: "Bash(X *)" matches X or X followed by a space; "Bash(X)" matches X exactly.
function claudeRuleAllows(rule, command) {
  const m = /^Bash\((.*)\)$/.exec(rule);
  if (!m) return false;
  const body = m[1];
  if (body.endsWith(' *')) {
    const prefix = body.slice(0, -2);
    return command === prefix || command.startsWith(`${prefix} `);
  }
  if (body.endsWith('*')) return command.startsWith(body.slice(0, -1));
  return command === body;
}

const cleanups = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()();
});

function createSourceBundleFixture() {
  const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-src-bundle-'));
  fs.mkdirSync(path.join(srcDir, '.agent/scripts/lib'), { recursive: true });
  fs.mkdirSync(path.join(srcDir, '.agent/schemas'), { recursive: true });
  fs.writeFileSync(path.join(srcDir, '.agent/scripts/sealit-engine.mjs'), '#!/usr/bin/env node\nexport const ok = true;\n', 'utf8');
  fs.writeFileSync(path.join(srcDir, '.agent/scripts/lib/git.mjs'), 'export const g = 1;\n', 'utf8');
  fs.writeFileSync(path.join(srcDir, '.agent/schemas/sealit-config.schema.json'), '{"type":"object"}\n', 'utf8');

  for (const id of CANONICAL_SKILLS) {
    const sDir = path.join(srcDir, '.agent/skills', id);
    fs.mkdirSync(sDir, { recursive: true });
    fs.writeFileSync(
      path.join(sDir, 'SKILL.md'),
      `---\nname: ${id}\ndescription: "Use when testing ${id} skill behavior. Not for unrelated tasks."\n---\n\n# ${id}\n\nRun \`node .agent/scripts/sealit-engine.mjs status\` or call \`invoke_subagent\`.\n`,
      'utf8'
    );
  }
  return {
    srcDir,
    cleanup: () => fs.rmSync(srcDir, { recursive: true, force: true })
  };
}

describe('Ring 2: lib/install.mjs', () => {
  it('exposes the 6 canonical skills and 5 supported agent targets and audits skill hygiene', () => {
    assert.deepEqual(CANONICAL_SKILLS, ['sealit', 'sealit-spec', 'sealit-adr', 'sealit-tdd', 'sealit-gate', 'sealit-flow']);
    assert.deepEqual(SUPPORTED_AGENTS, ['antigravity', 'claude', 'cursor', 'codex', 'copilot']);
    assert.equal(RETIRED_SKILLS.includes('sdlc'), true);
    assert.equal(RETIRED_SKILLS.includes('sdlc-wiki'), true);

    const { srcDir, cleanup } = createSourceBundleFixture();
    cleanups.push(cleanup);

    const okAudit = auditSkills(srcDir);
    assert.equal(okAudit.passed, true);
    assert.equal(okAudit.skillsCount, 6);

    // Unpinned third-party npx and cross-skill path trigger findings
    fs.writeFileSync(
      path.join(srcDir, '.agent/skills/sealit/SKILL.md'),
      '---\nname: sealit\ndescription: "Missing trigger phrase"\n---\nRun `npx some-unpinned-tool` and see [other](../sealit-gate/SKILL.md).\n',
      'utf8'
    );
    const badAudit = auditSkills(srcDir);
    assert.equal(badAudit.passed, false);
    assert.ok(badAudit.findings.some((f) => f.rule === 'FM2'));
    assert.ok(badAudit.findings.some((f) => f.rule === 'RP1'));
    assert.ok(badAudit.findings.some((f) => f.rule === 'AS3'));

    // Canonical @sealit/cli / @fmatar/sealit / github:fmatar/sealit specifiers produce zero RP1 findings while unowned unscoped npx sealit triggers RP1
    fs.writeFileSync(
      path.join(srcDir, '.agent/skills/sealit/SKILL.md'),
      '---\nname: sealit\ndescription: "Use when routing /sealit commands."\n---\nRun `npx --yes @sealit/cli init` and `npx @fmatar/sealit init` and `npx --yes github:fmatar/sealit init` and `npx @scope/pkg@1.2.3` and `npx github:fmatar/sealit#v0.0.1`.\n',
      'utf8'
    );
    assert.equal(auditSkills(srcDir).findings.some((f) => f.rule === 'RP1'), false);
    fs.writeFileSync(
      path.join(srcDir, '.agent/skills/sealit/SKILL.md'),
      '---\nname: sealit\ndescription: "Use when routing /sealit commands."\n---\nRun `npx --yes sealit init`.\n',
      'utf8'
    );
    assert.equal(auditSkills(srcDir).findings.some((f) => f.rule === 'RP1'), true);
  });

  it('runDoctor reports receipt key status and doctor --fix / init migrate legacy sdlc-config.json, workflows, rules, and Claude allowlists while preserving custom thresholds', async () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);
    const src = createSourceBundleFixture();
    cleanups.push(src.cleanup);

    await withoutReceiptEnv(async () => {
      // Copy canonical skills into dir so auditSkills passes
      fs.cpSync(path.join(src.srcDir, '.agent/skills'), path.join(dir, '.agent/skills'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.agent/.receipt-key'), 'secret-key-hex\n', { mode: 0o600 });

      // Write custom threshold (diffCoverage: 93) in clean v0.1.0 legacy .agent/sdlc-config.json (0 deprecated keys!) and legacy sdlc-quality-gate.yml
      fs.writeFileSync(
        path.join(dir, '.agent/sdlc-config.json'),
        JSON.stringify({
          version: '0.1.0',
          ci: { runsOn: "${{ vars.SDLC_RUNS_ON || 'ubuntu-latest' }}", checkName: 'Gate' },
          archlens: { enabled: true, policyPath: '.archlens/policy.json' },
          modules: [{ name: 'custom', path: '.', commands: { test: 'node --test "tests/**/*.test.mjs"', coverage: 'npm run test:coverage' }, thresholds: { diffCoverage: 93, mutationScore: null } }]
        }),
        'utf8'
      );
      fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Rules\n\n<!-- AGENTIC-SDLC-RULES:START -->\nOld\n<!-- AGENTIC-SDLC-RULES:END -->\n', 'utf8');
      fs.mkdirSync(path.join(dir, '.agent/skills/sdlc'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.agent/skills/sdlc/SKILL.md'), 'old', 'utf8');
      fs.mkdirSync(path.join(dir, '.github/workflows'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, '.github/workflows/sdlc-quality-gate.yml'),
        'name: Legacy\njobs:\n  q:\n    steps:\n      - run: node .agent/scripts/sdlc-engine.mjs gate --strict --no-cache\n      - run: node .agent/scripts/sdlc-engine.mjs guard verify --sha "$PR_HEAD_SHA"\n',
        'utf8'
      );

      const diagBefore = runDoctor({ repoRoot: dir, fix: false });
      assert.equal(diagBefore.passed, false);
      assert.equal(diagBefore.config.legacyNeedsMigration, true);
      assert.equal(diagBefore.receiptKey.source, 'file');
      assert.equal(diagBefore.receiptKey.usable, true);
      assert.ok(diagBefore.receiptKey.ciSecretHint.includes('gh secret set SEALIT_RECEIPT_KEY'));
      assert.equal(diagBefore.hooks.upToDate, false);
      assert.equal(diagBefore.workflow.legacyNeedsUpgrade, true);

      const healed = runDoctor({ repoRoot: dir, fix: true });
      assert.equal(healed.passed, true);
      assert.equal(healed.config.legacyNeedsMigration, false);
      assert.equal(healed.hooks.upToDate, true);
      assert.equal(fs.existsSync(path.join(dir, '.agent/skills/sdlc')), false);
      assert.match(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8'), /SEALIT-RULES:START/);

      // Legacy config migrated to .agent/sealit-config.json with custom threshold 93 preserved, runsOn upgraded, and legacy file removed!
      assert.equal(fs.existsSync(path.join(dir, '.agent/sdlc-config.json')), false);
      const preservedCfg = JSON.parse(fs.readFileSync(path.join(dir, '.agent/sealit-config.json'), 'utf8'));
      assert.equal(preservedCfg.modules[0].name, 'custom');
      assert.equal(preservedCfg.modules[0].thresholds.diffCoverage, 93);
      assert.equal(preservedCfg.ci.runsOn, "${{ vars.SEALIT_RUNS_ON || vars.SDLC_RUNS_ON || 'ubuntu-latest' }}");

      // If .agent/sealit-config.json is renamed back to .agent/sdlc-config.json while all other checks are green, read-only runDoctor STILL fails!
      fs.renameSync(path.join(dir, '.agent/sealit-config.json'), path.join(dir, '.agent/sdlc-config.json'));
      const onlyLegacyCfgDoc = runDoctor({ repoRoot: dir, fix: false });
      assert.equal(onlyLegacyCfgDoc.config.legacyNeedsMigration, true);
      assert.equal(onlyLegacyCfgDoc.passed, false);
      assert.equal(runDoctor({ repoRoot: dir, fix: true }).passed, true);

      // Legacy workflow upgraded to sealit-quality-gate.yml and sdlc-quality-gate.yml unlinked
      assert.equal(fs.existsSync(path.join(dir, '.github/workflows/sdlc-quality-gate.yml')), false);
      const wf = fs.readFileSync(path.join(dir, '.github/workflows/sealit-quality-gate.yml'), 'utf8');
      assert.doesNotMatch(wf, /runner\.environment == 'github-hosted'/, 'consumer workflow omits fmatar/sealit self-hosted guard (L4)');
      assert.match(wf, /TRUSTED_GATE_DIR=/, 'consumer workflow freshly extracts origin/$BASE_REF engine after npm ci (S2)');
      assert.match(wf, /node "\$GATE_BIN" skill-audit/, 'consumer workflow runs skill-audit via trusted base engine (S2)');
      assert.match(wf, /if \[ -n "\$GATE_BIN" \]; then/, 'deleting .agent/scripts/sealit-engine.mjs in PR cannot bypass consumer gate');
      assert.match(wf, /allowed_signers/, 'workflow supports SSHSIG allowed_signers verification (S1)');
      assert.doesNotMatch(wf, /- name: Verify Env-Isolated Test Suite/, 'single-pass env-isolated CI removes duplicate test step');
      assert.equal((wf.match(/SEALIT_RECEIPT_KEY: ci-dummy-test-key/g) || []).length, 1);
      assert.match(wf, /vars\.SEALIT_RUNS_ON \|\| vars\.SDLC_RUNS_ON/);
      assert.match(wf, /guard verify --sha "\$PR_HEAD_SHA" --branch "\$GITHUB_HEAD_REF"/);
      assert.match(wf, /guard verify --sha "\$PR_HEAD_SHA"$/m);
      assert.match(wf, /SEALIT_RECEIPT_KEY: ci-dummy-test-key/);
      assert.match(wf, /git archive "origin\/\$BASE_REF"/);
      const ownerWf = buildQualityGateWorkflow({ repoRoot: REPO_ROOT });
      assert.match(ownerWf, /runner\.environment == 'github-hosted'/, 'owner repo keeps self-hosted guard');
      assert.doesNotMatch(ownerWf, /TRUSTED_GATE_DIR=/, 'owner repo dogfoods PR HEAD in Step 9');

      // Non-force installFramework on a v0.3.0 adopter repo migrates .agent/sdlc-config.json, granular Claude allow rules, and prunes legacy engine/schema files!
      const adopter = createTempGitRepo();
      cleanups.push(adopter.cleanup);
      fs.mkdirSync(path.join(adopter.dir, '.agent/scripts'), { recursive: true });
      fs.mkdirSync(path.join(adopter.dir, '.agent/schemas'), { recursive: true });
      fs.mkdirSync(path.join(adopter.dir, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(adopter.dir, '.agent/scripts/sdlc-engine.mjs'), '// legacy\n', 'utf8');
      fs.writeFileSync(path.join(adopter.dir, '.agent/schemas/sdlc-config.schema.json'), '{}', 'utf8');
      fs.writeFileSync(
        path.join(adopter.dir, '.agent/sdlc-config.json'),
        JSON.stringify({
          version: '0.1.0',
          ci: { runsOn: "${{ vars.SDLC_RUNS_ON || 'ubuntu-latest' }}", checkName: 'Gate' },
          modules: [{ name: 'app', path: '.', commands: { coverage: 'npm run cov' }, thresholds: { diffCoverage: 93, mutationScore: null } }]
        }),
        'utf8'
      );
      fs.writeFileSync(
        path.join(adopter.dir, '.claude/settings.json'),
        JSON.stringify({ permissions: { allow: ['Bash(npm test)', 'Bash(node .agent/scripts/sdlc-engine.mjs status)', 'Bash(node .agent/scripts/sdlc-engine.mjs gate *)'] } }, null, 2),
        'utf8'
      );
      git(adopter.dir, 'add', '.agent/sdlc-config.json');
      git(adopter.dir, 'commit', '-qm', 'chore: v0.3.0 adopter');
      const migRes = await installFramework({ targetDir: adopter.dir, sourceRoot: src.srcDir, agents: ['claude'], yes: true });
      assert.equal(migRes.success, true);
      assert.equal(migRes.receiptKeyCreated, false);
      assert.equal(fs.existsSync(path.join(adopter.dir, '.agent/sdlc-config.json')), false);
      assert.equal(fs.existsSync(path.join(adopter.dir, '.agent/scripts/sdlc-engine.mjs')), false);
      assert.equal(fs.existsSync(path.join(adopter.dir, '.agent/schemas/sdlc-config.schema.json')), false);
      const migCfg = JSON.parse(fs.readFileSync(path.join(adopter.dir, '.agent/sealit-config.json'), 'utf8'));
      assert.equal(migCfg.modules[0].thresholds.diffCoverage, 93);
      assert.equal(migCfg.ci.runsOn, "${{ vars.SEALIT_RUNS_ON || vars.SDLC_RUNS_ON || 'ubuntu-latest' }}");
      const migClaude = JSON.parse(fs.readFileSync(path.join(adopter.dir, '.claude/settings.json'), 'utf8'));
      assert.ok(migClaude.permissions.allow.includes('Bash(npm test)'));
      assert.equal(migClaude.permissions.allow.some((r) => r.includes('sdlc-engine.mjs')), false);
      for (const rule of CLAUDE_SEALIT_ALLOW_RULES) assert.ok(migClaude.permissions.allow.includes(rule));

      // 0-byte .agent/.receipt-key fails runDoctor instead of reporting HEALTHY
      fs.writeFileSync(path.join(dir, '.agent/.receipt-key'), '', { mode: 0o600 });
      const emptyKeyDoc = runDoctor({ repoRoot: dir, fix: false });
      assert.equal(emptyKeyDoc.passed, false);
      assert.match(emptyKeyDoc.receiptKey.error || '', /empty/i);
    });
  });

  it('installFramework honors POSIX homeDir in --global mode, unlinks symlinks safely, preserves malformed .claude/settings.json, and prunes retired sdlc-* skills only', async () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);
    const src = createSourceBundleFixture();
    cleanups.push(src.cleanup);
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-fake-home-'));
    cleanups.push(() => fs.rmSync(fakeHome, { recursive: true, force: true }));

    // 1. Pre-plant a symlink at .claude/skills/sealit/SKILL.md pointing to an outside victim file
    const victimFile = path.join(fakeHome, 'victim.txt');
    fs.writeFileSync(victimFile, 'DO_NOT_OVERWRITE', 'utf8');
    fs.mkdirSync(path.join(dir, '.claude/skills/sealit'), { recursive: true });
    fs.symlinkSync(victimFile, path.join(dir, '.claude/skills/sealit/SKILL.md'));

    // 2. Pre-plant retired sdlc & sdlc-wiki skills, legacy .cursor/rules/agentic-sdlc.mdc, AND a user-owned custom-skill
    fs.mkdirSync(path.join(dir, '.claude/skills/sdlc'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.claude/skills/sdlc/SKILL.md'), 'old-sdlc', 'utf8');
    fs.mkdirSync(path.join(dir, '.claude/skills/sdlc-wiki'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.claude/skills/sdlc-wiki/SKILL.md'), 'old', 'utf8');
    fs.mkdirSync(path.join(dir, '.claude/skills/my-custom-skill'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.claude/skills/my-custom-skill/SKILL.md'), 'keep me', 'utf8');
    fs.mkdirSync(path.join(dir, '.cursor/rules'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.cursor/rules/agentic-sdlc.mdc'), 'legacy-mdc', 'utf8');

    // 3. Pre-plant malformed .claude/settings.json
    fs.writeFileSync(path.join(dir, '.claude/settings.json'), '{malformed-json', 'utf8');

    const localRes = await installFramework({
      targetDir: dir,
      sourceRoot: src.srcDir,
      agents: ['claude', 'cursor', 'codex', 'copilot'],
      yes: true
    });
    assert.equal(localRes.success, true);
    assert.equal(localRes.globalMode, false);
    assert.equal(fs.existsSync(path.join(dir, '.codex/skills/sealit/SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(dir, '.github/copilot-instructions.md')), true);
    // Victim file untouched because symlink was unlinked before write!
    assert.equal(fs.readFileSync(victimFile, 'utf8'), 'DO_NOT_OVERWRITE');
    assert.equal(fs.lstatSync(path.join(dir, '.claude/skills/sealit/SKILL.md')).isSymbolicLink(), false);
    // Retired sdlc & sdlc-wiki pruned; user my-custom-skill untouched!
    assert.equal(fs.existsSync(path.join(dir, '.claude/skills/sdlc')), false);
    assert.equal(fs.existsSync(path.join(dir, '.claude/skills/sdlc-wiki')), false);
    assert.equal(fs.readFileSync(path.join(dir, '.claude/skills/my-custom-skill/SKILL.md'), 'utf8'), 'keep me');
    // Malformed .claude/settings.json NOT overwritten with {} and flagged in warnings/errors!
    assert.equal(fs.readFileSync(path.join(dir, '.claude/settings.json'), 'utf8'), '{malformed-json');
    assert.ok(localRes.warnings.some((w) => /settings\.json/i.test(w)));
    // Cursor gets .cursor/skills/sealit* + single .cursor/rules/sealit.mdc (legacy agentic-sdlc.mdc removed, zero duplicate sealit-*.mdc files!)
    assert.equal(fs.existsSync(path.join(dir, '.cursor/skills/sealit-gate/SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(dir, '.cursor/rules/sealit.mdc')), true);
    assert.equal(fs.existsSync(path.join(dir, '.cursor/rules/agentic-sdlc.mdc')), false);
    assert.equal(fs.existsSync(path.join(dir, '.cursor/rules/sealit-gate.mdc')), false);

    // 4. Global install with custom homeDir uses custom homeDir path in global skill commands!
    const globalRes = await installFramework({
      targetDir: dir,
      sourceRoot: src.srcDir,
      agents: ['claude'],
      globalMode: true,
      homeDir: fakeHome,
      yes: true
    });
    assert.equal(globalRes.success, true);
    const globalSkill = fs.readFileSync(path.join(fakeHome, '.claude/skills/sealit/SKILL.md'), 'utf8');
    assert.equal(globalSkill.includes(path.join(fakeHome, '.sealit/scripts/sealit-engine.mjs')), true);
    assert.equal(fs.existsSync(path.join(fakeHome, '.claude/CLAUDE.md')), true);

    // 5. Parent-directory symlink (.cursor -> outsideDir) inside targetDir is refused/unlinked without writing into outsideDir!
    const symTargetRepo = createTempGitRepo();
    cleanups.push(symTargetRepo.cleanup);
    const outsideVictimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-parent-sym-'));
    cleanups.push(() => fs.rmSync(outsideVictimDir, { recursive: true, force: true }));
    fs.symlinkSync(outsideVictimDir, path.join(symTargetRepo.dir, '.cursor'));
    await assert.rejects(
      () => installFramework({ targetDir: symTargetRepo.dir, sourceRoot: src.srcDir, agents: ['cursor'], yes: true }),
      /symlink/i
    );
    assert.equal(fs.existsSync(path.join(outsideVictimDir, 'skills')), false);

    // 6. auditSkills catches missing dir, bad frontmatter, >160 lines, unpinned npx, and cross-skill relative links
    const badSkillRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-bad-skills-'));
    cleanups.push(() => fs.rmSync(badSkillRepo, { recursive: true, force: true }));
    assert.equal(auditSkills(badSkillRepo).passed, false);
    fs.mkdirSync(path.join(badSkillRepo, '.agent/skills/sealit'), { recursive: true });
    fs.writeFileSync(
      path.join(badSkillRepo, '.agent/skills/sealit/SKILL.md'),
      `---\nname: wrong\ndescription: "Bad desc"\n---\nRun npx cowsay hi and see ../sdlc-flow/SKILL.md\n${'line\n'.repeat(165)}`,
      'utf8'
    );
    const badAudit = auditSkills(badSkillRepo);
    assert.equal(badAudit.passed, false);
    assert.ok(badAudit.findings.some((f) => f.rule === 'FM1'));
    assert.ok(badAudit.findings.some((f) => f.rule === 'FM2'));
    assert.ok(badAudit.findings.some((f) => f.rule === 'LEN1'));
    assert.ok(badAudit.findings.some((f) => f.rule === 'RP1'));
    assert.ok(badAudit.findings.some((f) => f.rule === 'AS3'));
  });

  it('drives interactive onboarding wizard via injected input/output streams without a real TTY and upgrades legacy AGENTIC-SDLC-RULES markers', async () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);
    const src = createSourceBundleFixture();
    cleanups.push(src.cleanup);

    fs.writeFileSync(
      path.join(dir, 'AGENTS.md'),
      '# Custom Header\n\n<!-- AGENTIC-SDLC-RULES:START -->\nOld rules\n<!-- AGENTIC-SDLC-RULES:END -->\n',
      'utf8'
    );

    const input = new PassThrough();
    const output = new PassThrough();
    let capturedOut = '';
    output.on('data', (chunk) => {
      capturedOut += chunk.toString('utf8');
    });

    const installPromise = installFramework({
      targetDir: dir,
      sourceRoot: src.srcDir,
      yes: false,
      input,
      output
    });
    input.write('claude,antigravity\n');
    input.end();

    const res = await installPromise;
    assert.equal(res.success, true);
    assert.match(capturedOut, /Select AI agents/i);
    assert.equal(fs.existsSync(path.join(dir, '.claude/skills/sealit-flow/SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(dir, '.agent/skills/sealit-flow/SKILL.md')), true);

    // Second install updates marked rules block in-place (zero duplication), skips up-to-date workflow/policy unless --force, and keeps skill output byte-identical to canonical source
    await installFramework({ targetDir: dir, sourceRoot: src.srcDir, agents: ['all'], yes: true });
    const agentsMd = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
    assert.ok(agentsMd.startsWith('# Custom Header'));
    assert.equal((agentsMd.match(/SEALIT-RULES:START/g) || []).length, 1);
    assert.equal((agentsMd.match(/AGENTIC-SDLC-RULES:START/g) || []).length, 0);
    const canonicalSealit = fs.readFileSync(path.join(dir, '.agent/skills/sealit/SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
    assert.equal(fs.readFileSync(path.join(dir, '.claude/skills/sealit/SKILL.md'), 'utf8'), canonicalSealit);
    assert.equal(fs.readFileSync(path.join(dir, '.cursor/skills/sealit/SKILL.md'), 'utf8'), canonicalSealit);

    const wfSkip = installCIWorkflow({ repoRoot: dir, force: false });
    assert.equal(wfSkip.skipped, true);
    assert.equal(wfSkip.installed, false);
    const wfForce = installCIWorkflow({ repoRoot: dir, force: true });
    assert.equal(wfForce.upgraded, true);
    assert.equal(scaffoldArchlensPolicy(dir, { force: false }).created, false);
    assert.equal(scaffoldArchlensPolicy(dir, { force: true }).created, true);
  });

  it('installFramework updates the real file behind in-repo CLAUDE.md <-> AGENTS.md symlinks and global homeDir symlinks while replacing external symlinks with warning', async () => {
    const src = createSourceBundleFixture();
    cleanups.push(src.cleanup);

    // 1. In-repo CLAUDE.md -> AGENTS.md
    const r1 = createTempGitRepo();
    cleanups.push(r1.cleanup);
    fs.writeFileSync(path.join(r1.dir, 'AGENTS.md'), '# My rules\nAlways use tabs.\n', 'utf8');
    fs.symlinkSync('AGENTS.md', path.join(r1.dir, 'CLAUDE.md'));
    const res1 = await installFramework({ targetDir: r1.dir, sourceRoot: src.srcDir, agents: ['claude'], yes: true });
    assert.equal(res1.success, true);
    assert.equal(fs.lstatSync(path.join(r1.dir, 'CLAUDE.md')).isSymbolicLink(), true);
    const agentsText1 = fs.readFileSync(path.join(r1.dir, 'AGENTS.md'), 'utf8');
    assert.match(agentsText1, /Always use tabs\./);
    assert.equal((agentsText1.match(/SEALIT-RULES:START/g) || []).length, 1);

    // 2. Reverse: AGENTS.md -> CLAUDE.md
    const r2 = createTempGitRepo();
    cleanups.push(r2.cleanup);
    fs.writeFileSync(path.join(r2.dir, 'CLAUDE.md'), '# My claude rules\nAlways use spaces.\n', 'utf8');
    fs.symlinkSync('CLAUDE.md', path.join(r2.dir, 'AGENTS.md'));
    const res2 = await installFramework({ targetDir: r2.dir, sourceRoot: src.srcDir, agents: ['claude'], yes: true });
    assert.equal(res2.success, true);
    assert.equal(fs.lstatSync(path.join(r2.dir, 'AGENTS.md')).isSymbolicLink(), true);
    const claudeText2 = fs.readFileSync(path.join(r2.dir, 'CLAUDE.md'), 'utf8');
    assert.match(claudeText2, /Always use spaces\./);
    assert.equal((claudeText2.match(/SEALIT-RULES:START/g) || []).length, 1);

    // 3. Global mode: homeDir/.claude/CLAUDE.md -> homeDir/dotfiles/CLAUDE.md
    const r3 = createTempGitRepo();
    cleanups.push(r3.cleanup);
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-sym-home-'));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(homeDir, 'dotfiles'), { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(homeDir, 'dotfiles/CLAUDE.md'), '# Dotfile rules\nKeep me.\n', 'utf8');
    fs.symlinkSync(path.join(homeDir, 'dotfiles/CLAUDE.md'), path.join(homeDir, '.claude/CLAUDE.md'));
    const res3 = await installFramework({ targetDir: r3.dir, sourceRoot: src.srcDir, agents: ['claude'], globalMode: true, homeDir, yes: true });
    assert.equal(res3.success, true);
    assert.equal(fs.lstatSync(path.join(homeDir, '.claude/CLAUDE.md')).isSymbolicLink(), true);
    const dotText = fs.readFileSync(path.join(homeDir, 'dotfiles/CLAUDE.md'), 'utf8');
    assert.match(dotText, /# Dotfile rules/);
    assert.equal((dotText.match(/SEALIT-RULES:START/g) || []).length, 1);

    // 4. Out-of-repo CLAUDE.md symlink is replaced with a regular file and warns
    const r4 = createTempGitRepo();
    cleanups.push(r4.cleanup);
    const outsideVictim = path.join(homeDir, 'outside-claude.md');
    fs.writeFileSync(outsideVictim, 'OUTSIDE_UNTOUCHED', 'utf8');
    fs.symlinkSync(outsideVictim, path.join(r4.dir, 'CLAUDE.md'));
    const res4 = await installFramework({ targetDir: r4.dir, sourceRoot: src.srcDir, agents: ['claude'], yes: true });
    assert.equal(res4.success, true);
    assert.equal(fs.lstatSync(path.join(r4.dir, 'CLAUDE.md')).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(outsideVictim, 'utf8'), 'OUTSIDE_UNTOUCHED');
    assert.ok(res4.warnings.some((w) => /Replaced symlink/.test(w)));
  });

  it('installFramework and runDoctor provision and audit managed .gitignore entries idempotently without dirtying fresh repos', async () => {
    const src = createSourceBundleFixture();
    cleanups.push(src.cleanup);

    // 1. CRLF preservation & idempotency
    const r1 = createTempGitRepo();
    cleanups.push(r1.cleanup);
    git(r1.dir, 'rm', '-q', '.gitignore');
    git(r1.dir, 'commit', '-qm', 'chore: remove harness gitignore');
    fs.writeFileSync(path.join(r1.dir, '.gitignore'), 'dist/\r\n', 'utf8');
    await installFramework({ targetDir: r1.dir, sourceRoot: src.srcDir, agents: ['claude'], yes: true });
    await installFramework({ targetDir: r1.dir, sourceRoot: src.srcDir, agents: ['claude'], yes: true });
    const raw1 = fs.readFileSync(path.join(r1.dir, '.gitignore'), 'utf8');
    assert.match(raw1, /\r\n/);
    const lines1 = raw1.split(/\r?\n/).map((l) => l.trim());
    assert.ok(lines1.includes('dist/'));
    for (const entry of SEALIT_GITIGNORE_ENTRIES) {
      assert.equal(lines1.filter((l) => l === entry).length, 1, `Expected single entry ${entry}`);
    }
    assert.equal(git(r1.dir, 'check-ignore', '-q', '.agent/.receipt-key').status, 0);

    // 2. Fresh repo without .gitignore stays clean after init -> begin -> commit code
    const r2 = createTempGitRepo();
    cleanups.push(r2.cleanup);
    git(r2.dir, 'rm', '-q', '.gitignore');
    git(r2.dir, 'commit', '-qm', 'chore: fresh repo without gitignore');
    await installFramework({ targetDir: r2.dir, sourceRoot: src.srcDir, agents: ['claude'], yes: true });
    git(r2.dir, 'add', '-A');
    git(r2.dir, 'commit', '--no-verify', '-qm', 'chore: initial sealit scaffold');
    const sess = beginSession({ checkout: true, title: 'clean tree', repoRoot: r2.dir });
    assert.equal(sess.success, true);
    fs.mkdirSync(path.join(r2.dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(r2.dir, 'src/a.js'), 'export const a = 1;\n', 'utf8');
    git(r2.dir, 'add', 'src/a.js');
    git(r2.dir, 'commit', '-qm', 'feat: add a');
    assert.equal(hasDirtyNonGovernanceFiles(r2.dir), false);

    // 3. In-repo .gitignore symlink -> config/gitignore writes through the link
    const r3 = createTempGitRepo();
    cleanups.push(r3.cleanup);
    git(r3.dir, 'rm', '-q', '.gitignore');
    git(r3.dir, 'commit', '-qm', 'chore: rm gitignore');
    fs.mkdirSync(path.join(r3.dir, 'config'), { recursive: true });
    fs.writeFileSync(path.join(r3.dir, 'config/gitignore'), 'custom/\n', 'utf8');
    fs.symlinkSync('config/gitignore', path.join(r3.dir, '.gitignore'));
    const igSymRes = upsertGitignore(r3.dir);
    assert.equal(igSymRes.updated, true);
    assert.equal(fs.lstatSync(path.join(r3.dir, '.gitignore')).isSymbolicLink(), true);
    const linkedIg = fs.readFileSync(path.join(r3.dir, 'config/gitignore'), 'utf8');
    assert.match(linkedIg, /^custom\/$/m);
    assert.match(linkedIg, /^\.agent\/\.receipt-key$/m);

    // 4. runDoctor flags missing critical gitignore entries and --fix repairs them
    withoutReceiptEnv(() => {
      fs.writeFileSync(path.join(r1.dir, '.agent/.receipt-key'), 'deadbeef\n', { mode: 0o600 });
      fs.writeFileSync(path.join(r1.dir, '.gitignore'), 'dist/\n', 'utf8');
      const docBad = runDoctor({ repoRoot: r1.dir, fix: false });
      assert.equal(docBad.passed, false);
      assert.equal(docBad.gitignore.upToDate, false);
      assert.ok(docBad.gitignore.missing.includes('.agent/.receipt-key'));
      const docFixed = runDoctor({ repoRoot: r1.dir, fix: true });
      assert.equal(docFixed.passed, true);
      assert.equal(docFixed.gitignore.upToDate, true);
    });
  });

  it('generated Claude allowlist never prefix-matches approve/sign/exempt commands and migrates legacy wildcards', async () => {
    const forbidden = [
      'adr decide --id ADR-001 --status approve --by @me',
      'review record --verdict approve',
      'receipt',
      'receipt --docs-only',
      'guard receipt --docs-only',
      'exemption add --mutant 3 --file a.mjs --reason equivalent',
      'protect main develop',
      'init --yes',
      'hooks install',
      'doctor --fix',
      'ci-workflow install --force'
    ];
    for (const sub of forbidden) {
      const cmd = `${ENGINE_CMD} ${sub}`;
      assert.equal(CLAUDE_SEALIT_ALLOW_RULES.some((r) => claudeRuleAllows(r, cmd)), false, `must prompt for: ${cmd}`);
    }
    for (const sub of ['status', 'doctor', 'drift', 'gate --no-cache', 'coverage', 'mutation --full', 'review plan', 'adr list', 'verify', 'guard verify --sha abc', 'begin --checkout --title x', 'end --issue 7']) {
      const cmd = `${ENGINE_CMD} ${sub}`;
      assert.equal(CLAUDE_SEALIT_ALLOW_RULES.some((r) => claudeRuleAllows(r, cmd)), true, `should auto-allow: ${cmd}`);
    }
    assert.equal(CLAUDE_SEALIT_ALLOW_RULES.includes(`Bash(${ENGINE_CMD} *)`), false);

    const src = createSourceBundleFixture();
    cleanups.push(src.cleanup);

    // Fresh repo: narrow allowlist + deny friction rules written
    const fresh = createTempGitRepo();
    cleanups.push(fresh.cleanup);
    await installFramework({ targetDir: fresh.dir, sourceRoot: src.srcDir, agents: ['claude'], yes: true });
    const freshSettings = JSON.parse(fs.readFileSync(path.join(fresh.dir, '.claude/settings.json'), 'utf8'));
    assert.deepEqual(freshSettings.permissions.allow, [...CLAUDE_SEALIT_ALLOW_RULES]);
    assert.deepEqual(freshSettings.permissions.deny, [...CLAUDE_SEALIT_DENY_RULES]);

    // Legacy wildcard (both sealit and sdlc-engine) is replaced; user entries and other keys preserved
    const legacy = createTempGitRepo();
    cleanups.push(legacy.cleanup);
    fs.mkdirSync(path.join(legacy.dir, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(legacy.dir, '.claude/settings.json'),
      JSON.stringify({ $schema: 'x', model: 'opus', permissions: { allow: ['Bash(npm test)', 'Bash(node .agent/scripts/sdlc-engine.mjs *)', `Bash(${ENGINE_CMD} *)`], deny: ['Bash(rm -rf *)'] } }, null, 2),
      'utf8'
    );
    await installFramework({ targetDir: legacy.dir, sourceRoot: src.srcDir, agents: ['claude'], yes: true });
    const migrated = JSON.parse(fs.readFileSync(path.join(legacy.dir, '.claude/settings.json'), 'utf8'));
    assert.equal(migrated.model, 'opus');
    assert.deepEqual(migrated.permissions.deny, ['Bash(rm -rf *)', ...CLAUDE_SEALIT_DENY_RULES]);
    assert.ok(migrated.permissions.allow.includes('Bash(npm test)'));
    assert.equal(migrated.permissions.allow.includes(`Bash(${ENGINE_CMD} *)`), false);
    assert.equal(migrated.permissions.allow.includes('Bash(node .agent/scripts/sdlc-engine.mjs *)'), false);
    for (const rule of CLAUDE_SEALIT_ALLOW_RULES) assert.ok(migrated.permissions.allow.includes(rule));

    // User-managed settings without the legacy wildcard are left byte-identical
    const custom = createTempGitRepo();
    cleanups.push(custom.cleanup);
    fs.mkdirSync(path.join(custom.dir, '.claude'), { recursive: true });
    const customRaw = JSON.stringify({ permissions: { allow: ['Bash(npm test)'] } });
    fs.writeFileSync(path.join(custom.dir, '.claude/settings.json'), customRaw, 'utf8');
    const customRes = await installFramework({ targetDir: custom.dir, sourceRoot: src.srcDir, agents: ['claude'], yes: true });
    assert.equal(fs.readFileSync(path.join(custom.dir, '.claude/settings.json'), 'utf8'), customRaw);
    // Bug 16: warning lists missing permissions.deny rules without advising destructive init --force
    const denyWarn = customRes.warnings.find((w) => w.includes('permissions.deny'));
    assert.ok(denyWarn, JSON.stringify(customRes.warnings));
    assert.equal(denyWarn.includes('--force'), false, denyWarn);
    assert.ok(denyWarn.includes('Read(.env)'), denyWarn);

    // Symlinked settings pointing OUTSIDE the root (home-manager / shared dotfiles) are never unlinked or rewritten
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-outside-settings-'));
    cleanups.push(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
    for (const [label, body] of [
      ['no-legacy', { model: 'opus', permissions: { allow: ['Bash(npm test)'] } }],
      ['legacy', { model: 'opus', permissions: { allow: [`Bash(${ENGINE_CMD} *)`] } }]
    ]) {
      const r = createTempGitRepo();
      cleanups.push(r.cleanup);
      const outsideFile = path.join(outsideDir, `${label}.json`);
      const outsideRaw = JSON.stringify(body);
      fs.writeFileSync(outsideFile, outsideRaw, 'utf8');
      fs.mkdirSync(path.join(r.dir, '.claude'), { recursive: true });
      fs.symlinkSync(outsideFile, path.join(r.dir, '.claude/settings.json'));
      const res = await installFramework({ targetDir: r.dir, sourceRoot: src.srcDir, agents: ['claude'], yes: true });
      assert.equal(fs.lstatSync(path.join(r.dir, '.claude/settings.json')).isSymbolicLink(), true, `${label}: symlink kept`);
      assert.equal(fs.readFileSync(outsideFile, 'utf8'), outsideRaw, `${label}: outside file untouched`);
      if (label === 'legacy') assert.ok(res.warnings.some((w) => /outside/.test(w) && /settings\.json/.test(w)), JSON.stringify(res.warnings));
    }

    // Symlinked settings INSIDE the root are migrated through the link
    const inRoot = createTempGitRepo();
    cleanups.push(inRoot.cleanup);
    fs.mkdirSync(path.join(inRoot.dir, 'config'), { recursive: true });
    fs.mkdirSync(path.join(inRoot.dir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(inRoot.dir, 'config/claude.json'), JSON.stringify({ permissions: { allow: [`Bash(${ENGINE_CMD} *)`] } }), 'utf8');
    fs.symlinkSync('../config/claude.json', path.join(inRoot.dir, '.claude/settings.json'));
    await installFramework({ targetDir: inRoot.dir, sourceRoot: src.srcDir, agents: ['claude'], yes: true });
    assert.equal(fs.lstatSync(path.join(inRoot.dir, '.claude/settings.json')).isSymbolicLink(), true);
    const linked = JSON.parse(fs.readFileSync(path.join(inRoot.dir, 'config/claude.json'), 'utf8'));
    assert.equal(linked.permissions.allow.includes(`Bash(${ENGINE_CMD} *)`), false);
    assert.ok(linked.permissions.allow.includes(`Bash(${ENGINE_CMD} status)`));
  });

  it('generated workflow verifies the receipt before installing or running PR code, drops persisted credentials, and doctor --fix upgrades the old order', () => {
    const wf = buildQualityGateWorkflow();
    const iVerify = wf.indexOf('- name: Verify Signed Stage 7 Gate Receipt');
    const iSetupNode = wf.indexOf('- name: Setup Node.js Runtime');
    assert.ok(iVerify > iSetupNode && iSetupNode > -1, 'verify needs node, so it runs after setup-node');
    assert.ok(iVerify < wf.indexOf('- name: Install Dependencies'), 'verify must run before npm ci/install');
    assert.ok(iVerify < wf.indexOf('npm test'), 'verify must run before PR tests');
    assert.ok(iVerify < wf.indexOf('"$GATE_BIN" gate'), 'verify must run before the PR engine gate');
    assert.match(wf, /uses: actions\/checkout@[0-9a-f]{40} # v7\n\s+with:\n\s+fetch-depth: 0\n\s+persist-credentials: false/);

    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);
    // Rebuild the v0.1.0 layout: verify step moved to the end, credentials persisted.
    const blockStart = wf.lastIndexOf('\n', iVerify) + 1;
    const nextStep = wf.indexOf('\n      - name:', iVerify);
    const verifyBlock = wf.slice(blockStart, nextStep === -1 ? wf.length : nextStep + 1);
    const oldOrder = `${wf.slice(0, blockStart)}${wf.slice(blockStart + verifyBlock.length)}`.replace('          persist-credentials: false\n', '').trimEnd() + `\n\n${verifyBlock.trimEnd()}\n`;
    assert.ok(oldOrder.indexOf('Verify Signed Stage 7') > oldOrder.indexOf('Install Dependencies'));
    fs.mkdirSync(path.join(dir, '.github/workflows'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.github/workflows/sealit-quality-gate.yml'), oldOrder, 'utf8');
    const res = installCIWorkflow({ repoRoot: dir, force: false, upgradeLegacy: true });
    assert.equal(res.upgraded, true);
    const upgraded = fs.readFileSync(path.join(dir, '.github/workflows/sealit-quality-gate.yml'), 'utf8');
    assert.ok(upgraded.indexOf('Verify Signed Stage 7') < upgraded.indexOf('Install Dependencies'));
    assert.equal(installCIWorkflow({ repoRoot: dir, force: false, upgradeLegacy: true }).skipped, true);
  });

  it('setup-node cache follows the lockfile present at generation time and doctor flags a mismatch', () => {
    const cacheOf = (yml) => (/^\s+cache: '(\w+)'$/m.exec(yml) || [])[1] || null;

    const py = createTempGitRepo();
    cleanups.push(py.cleanup);
    fs.writeFileSync(path.join(py.dir, 'pyproject.toml'), '[project]\nname = "x"\n', 'utf8');
    installCIWorkflow({ repoRoot: py.dir, force: true });
    const pyWf = fs.readFileSync(path.join(py.dir, '.github/workflows/sealit-quality-gate.yml'), 'utf8');
    assert.equal(cacheOf(pyWf), null, 'no lockfile => no cache key (setup-node would fail)');

    for (const [lock, expected] of [['package-lock.json', 'npm'], ['npm-shrinkwrap.json', 'npm'], ['yarn.lock', null], ['pnpm-lock.yaml', null]]) {
      const r = createTempGitRepo();
      cleanups.push(r.cleanup);
      fs.writeFileSync(path.join(r.dir, 'package.json'), '{"name":"x"}\n', 'utf8');
      fs.writeFileSync(path.join(r.dir, lock), '{}\n', 'utf8');
      installCIWorkflow({ repoRoot: r.dir, force: true });
      // The workflow only installs with npm; a pnpm/yarn cache needs extra tooling and yarn-berry would run repo JS before verify.
      assert.equal(cacheOf(fs.readFileSync(path.join(r.dir, '.github/workflows/sealit-quality-gate.yml'), 'utf8')), expected, lock);
    }

    // An npm repo whose user removed the cache line is NOT regenerated (missing cache is only an optimization)
    const npmRepo = createTempGitRepo();
    cleanups.push(npmRepo.cleanup);
    fs.writeFileSync(path.join(npmRepo.dir, 'package-lock.json'), '{}\n', 'utf8');
    fs.mkdirSync(path.join(npmRepo.dir, '.github/workflows'), { recursive: true });
    const customNoCache = `${buildQualityGateWorkflow({ repoRoot: null })}      - name: My custom step\n        run: echo custom\n`;
    fs.writeFileSync(path.join(npmRepo.dir, '.github/workflows/sealit-quality-gate.yml'), customNoCache, 'utf8');
    assert.equal(installCIWorkflow({ repoRoot: npmRepo.dir, force: false, upgradeLegacy: true }).skipped, true);
    assert.match(fs.readFileSync(path.join(npmRepo.dir, '.github/workflows/sealit-quality-gate.yml'), 'utf8'), /My custom step/);

    // Other actions' `cache:` keys and correctly configured pnpm setups are never treated as broken
    const pyCustom = createTempGitRepo();
    cleanups.push(pyCustom.cleanup);
    fs.mkdirSync(path.join(pyCustom.dir, '.github/workflows'), { recursive: true });
    const withPip = `${buildQualityGateWorkflow({ repoRoot: null })}      - uses: actions/setup-python@v5\n        with:\n          python-version: '3.12'\n          cache: 'pip'\n`;
    fs.writeFileSync(path.join(pyCustom.dir, '.github/workflows/sealit-quality-gate.yml'), withPip, 'utf8');
    assert.equal(installCIWorkflow({ repoRoot: pyCustom.dir, force: false, upgradeLegacy: true }).skipped, true);
    const pnpmCustom = createTempGitRepo();
    cleanups.push(pnpmCustom.cleanup);
    fs.writeFileSync(path.join(pnpmCustom.dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n', 'utf8');
    fs.mkdirSync(path.join(pnpmCustom.dir, '.github/workflows'), { recursive: true });
    const withPnpm = buildQualityGateWorkflow({ repoRoot: null }).replace("node-version: \"lts/*\"\n", "node-version: \"lts/*\"\n          cache: 'pnpm'\n");
    fs.writeFileSync(path.join(pnpmCustom.dir, '.github/workflows/sealit-quality-gate.yml'), withPnpm, 'utf8');
    assert.equal(installCIWorkflow({ repoRoot: pnpmCustom.dir, force: false, upgradeLegacy: true }).skipped, true);
    assert.match(buildQualityGateWorkflow({ repoRoot: pyCustom.dir }), /package-manager-cache: false/, 'no npm lockfile => disable setup-node auto caching');
    assert.doesNotMatch(buildQualityGateWorkflow({ repoRoot: npmRepo.dir }), /package-manager-cache/);

    // A workflow caching npm in a repo without a lockfile (quoted or unquoted) is reported and repaired by doctor --fix
    withoutReceiptEnv(() => {
      fs.writeFileSync(path.join(py.dir, '.github/workflows/sealit-quality-gate.yml'), buildQualityGateWorkflow({ repoRoot: null }).replace("node-version: \"lts/*\"\n", "node-version: \"lts/*\"\n          cache: npm\n"), 'utf8');
      assert.equal(runDoctor({ repoRoot: py.dir, fix: false }).workflow.legacyNeedsUpgrade, true);
      runDoctor({ repoRoot: py.dir, fix: true });
      assert.equal(cacheOf(fs.readFileSync(path.join(py.dir, '.github/workflows/sealit-quality-gate.yml'), 'utf8')), null);
      assert.equal(runDoctor({ repoRoot: py.dir, fix: false }).workflow.legacyNeedsUpgrade, false);
    });
  });

  it('init preserves an invalid or malformed existing config with a warning and --force backs it up before regenerating', async () => {
    const src = createSourceBundleFixture();
    cleanups.push(src.cleanup);
    for (const badRaw of ['{"version":"0.1.0","modules":"nope","thresholdsCustom":93}\n', '{not-json\n']) {
      const r = createTempGitRepo();
      cleanups.push(r.cleanup);
      fs.mkdirSync(path.join(r.dir, '.agent'), { recursive: true });
      fs.writeFileSync(path.join(r.dir, '.agent/sealit-config.json'), badRaw, 'utf8');
      const res = await installFramework({ targetDir: r.dir, sourceRoot: src.srcDir, agents: ['claude'], yes: true });
      assert.equal(fs.readFileSync(path.join(r.dir, '.agent/sealit-config.json'), 'utf8'), badRaw, 'invalid config must be left byte-identical');
      assert.ok(res.warnings.some((w) => /left untouched/.test(w) && /--force/.test(w)), JSON.stringify(res.warnings));
      assert.equal(fs.existsSync(path.join(r.dir, '.github/workflows/sealit-quality-gate.yml')), true, 'init still completes');

      const forced = await installFramework({ targetDir: r.dir, sourceRoot: src.srcDir, agents: ['claude'], yes: true, force: true });
      assert.equal(forced.success, true);
      assert.equal(fs.readFileSync(path.join(r.dir, '.agent/sealit-config.json.bak'), 'utf8'), badRaw);
      const regenerated = JSON.parse(fs.readFileSync(path.join(r.dir, '.agent/sealit-config.json'), 'utf8'));
      assert.ok(Array.isArray(regenerated.modules));
    }

    // A planted .bak symlink is never followed by --force
    const planted = createTempGitRepo();
    cleanups.push(planted.cleanup);
    const victimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-bak-victim-'));
    cleanups.push(() => fs.rmSync(victimDir, { recursive: true, force: true }));
    const victim = path.join(victimDir, 'bashrc');
    fs.writeFileSync(victim, 'VICTIM_UNTOUCHED', 'utf8');
    fs.mkdirSync(path.join(planted.dir, '.agent'), { recursive: true });
    fs.writeFileSync(path.join(planted.dir, '.agent/sealit-config.json'), '{"version":"0.1.0","modules":"nope"}\n', 'utf8');
    fs.symlinkSync(victim, path.join(planted.dir, '.agent/sealit-config.json.bak'));
    await installFramework({ targetDir: planted.dir, sourceRoot: src.srcDir, agents: ['claude'], yes: true, force: true });
    assert.equal(fs.readFileSync(victim, 'utf8'), 'VICTIM_UNTOUCHED');
    assert.equal(fs.lstatSync(path.join(planted.dir, '.agent/sealit-config.json.bak')).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(path.join(planted.dir, '.agent/sealit-config.json.bak'), 'utf8'), '{"version":"0.1.0","modules":"nope"}\n');

    // A symlinked config source is never copied into the repo as .bak (could exfiltrate e.g. credentials)
    const srcLinked = createTempGitRepo();
    cleanups.push(srcLinked.cleanup);
    const secretFile = path.join(victimDir, 'credentials');
    fs.writeFileSync(secretFile, 'TOP_SECRET', 'utf8');
    fs.mkdirSync(path.join(srcLinked.dir, '.agent'), { recursive: true });
    fs.symlinkSync(secretFile, path.join(srcLinked.dir, '.agent/sealit-config.json'));
    const linkedRes = await installFramework({ targetDir: srcLinked.dir, sourceRoot: src.srcDir, agents: ['claude'], yes: true, force: true });
    assert.equal(fs.existsSync(path.join(srcLinked.dir, '.agent/sealit-config.json.bak')), false);
    assert.equal(fs.readFileSync(secretFile, 'utf8'), 'TOP_SECRET');
    assert.equal(fs.lstatSync(path.join(srcLinked.dir, '.agent/sealit-config.json')).isSymbolicLink(), false);
    assert.ok(linkedRes.warnings.some((w) => /symlink/i.test(w) && /backup/i.test(w)), JSON.stringify(linkedRes.warnings));
    assert.ok(SEALIT_GITIGNORE_ENTRIES.includes('.agent/sealit-config.json.bak'));
  });

  it('doctor enforces git >= 2.38 runtime floor', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);
    withoutReceiptEnv(() => {
      runDoctor({ repoRoot: dir, fix: true });
      const oldGit = runDoctor({ repoRoot: dir, gitVersionRaw: 'git version 2.37.3' });
      assert.equal(oldGit.gitOk, false);
      assert.equal(oldGit.passed, false);
      assert.equal(oldGit.gitVersion, '2.37.3');

      const minGit = runDoctor({ repoRoot: dir, gitVersionRaw: 'git version 2.38.0 (Apple Git-143)' });
      assert.equal(minGit.gitOk, true);
      assert.equal(minGit.gitVersion, '2.38.0');
    });
  });

  it('merges allowlist into hook-only .claude/settings.json, gitignores .scratch/, and audits disable-model-invocation + openai.yaml + plugin.json parity', async () => {
    assert.ok(SEALIT_GITIGNORE_ENTRIES.includes('.scratch/'));
    assert.ok(CLAUDE_SEALIT_ALLOW_RULES.some((r) => claudeRuleAllows(r, `${ENGINE_CMD} pr-body`)));

    const src = createSourceBundleFixture();
    cleanups.push(src.cleanup);
    for (const id of CANONICAL_SKILLS) {
      fs.mkdirSync(path.join(src.srcDir, '.agent/skills', id, 'agents'), { recursive: true });
      const userOnly = id === 'sealit';
      if (userOnly) {
        fs.writeFileSync(
          path.join(src.srcDir, '.agent/skills/sealit/SKILL.md'),
          '---\nname: sealit\ndescription: "Direct 1:1 CLI command router for explicit /sealit invocations."\ndisable-model-invocation: true\n---\n\n# sealit\n',
          'utf8'
        );
      }
      fs.writeFileSync(
        path.join(src.srcDir, '.agent/skills', id, 'agents/openai.yaml'),
        `interface:\n  display_name: "${id}"\n  short_description: "Summary for ${id}"\n${userOnly ? 'policy:\n  allow_implicit_invocation: false\n' : ''}`,
        'utf8'
      );
    }
    fs.writeFileSync(path.join(src.srcDir, 'package.json'), JSON.stringify({ name: 'sealit', version: '0.0.1' }), 'utf8');
    fs.mkdirSync(path.join(src.srcDir, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(
      path.join(src.srcDir, '.claude-plugin/plugin.json'),
      JSON.stringify({ name: 'sealit', version: '0.0.1', skills: CANONICAL_SKILLS.map((s) => `./.agent/skills/${s}`) }),
      'utf8'
    );
    assert.equal(auditSkills(src.srcDir).passed, true, JSON.stringify(auditSkills(src.srcDir).findings));

    // Mismatched openai.yaml policy or drifted plugin.json version fails auditSkills
    fs.writeFileSync(
      path.join(src.srcDir, '.agent/skills/sealit/agents/openai.yaml'),
      'interface:\n  display_name: "sealit"\n  short_description: "Summary"\n',
      'utf8'
    );
    const mismatchAudit = auditSkills(src.srcDir);
    assert.equal(mismatchAudit.passed, false);
    assert.ok(mismatchAudit.findings.some((f) => f.rule === 'OAI1'));

    fs.writeFileSync(
      path.join(src.srcDir, '.agent/skills/sealit/agents/openai.yaml'),
      'interface:\n  display_name: "sealit"\n  short_description: "Summary"\npolicy:\n  allow_implicit_invocation: false\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(src.srcDir, '.claude-plugin/plugin.json'),
      JSON.stringify({ name: 'sealit', version: '9.9.9', skills: [] }),
      'utf8'
    );
    const badPluginAudit = auditSkills(src.srcDir);
    assert.equal(badPluginAudit.passed, false);
    assert.ok(badPluginAudit.findings.some((f) => f.rule === 'PLG1'));

    // Hook-only .claude/settings.json (e.g. PreToolUse git-guardrails) gets CLAUDE_SEALIT_ALLOW_RULES merged without losing hooks
    const hookRepo = createTempGitRepo();
    cleanups.push(hookRepo.cleanup);
    fs.mkdirSync(path.join(hookRepo.dir, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(hookRepo.dir, '.claude/settings.json'),
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'guard.sh' }] }] } }, null, 2),
      'utf8'
    );
    await installFramework({ targetDir: hookRepo.dir, sourceRoot: src.srcDir, agents: ['claude', 'codex'], yes: true });
    const mergedSettings = JSON.parse(fs.readFileSync(path.join(hookRepo.dir, '.claude/settings.json'), 'utf8'));
    assert.equal(mergedSettings.hooks.PreToolUse.length, 1);
    assert.deepEqual(mergedSettings.permissions.allow, [...CLAUDE_SEALIT_ALLOW_RULES]);
    assert.equal(fs.existsSync(path.join(hookRepo.dir, '.codex/skills/sealit/agents/openai.yaml')), true);

    // Non-object valid JSON (null or []) in .claude/settings.json warns and stays untouched instead of throwing TypeError
    for (const rawNonObj of ['null\n', '["not-an-object"]\n']) {
      const nonObjRepo = createTempGitRepo();
      cleanups.push(nonObjRepo.cleanup);
      fs.mkdirSync(path.join(nonObjRepo.dir, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(nonObjRepo.dir, '.claude/settings.json'), rawNonObj, 'utf8');
      const rNonObj = await installFramework({ targetDir: nonObjRepo.dir, sourceRoot: src.srcDir, agents: ['claude'], yes: true });
      assert.equal(rNonObj.success, true);
      assert.equal(fs.readFileSync(path.join(nonObjRepo.dir, '.claude/settings.json'), 'utf8'), rawNonObj);
      assert.ok(rNonObj.warnings.some((w) => /settings\.json/i.test(w)));
    }

    // Plugin-backed repo rejects string plugin.json skills and rejects sealit missing disable-model-invocation: true
    fs.writeFileSync(
      path.join(src.srcDir, '.claude-plugin/plugin.json'),
      JSON.stringify({ name: 'sealit', version: '0.0.1', skills: './.agent/skills' }),
      'utf8'
    );
    assert.ok(auditSkills(src.srcDir).findings.some((f) => f.rule === 'PLG1'));
    fs.writeFileSync(
      path.join(src.srcDir, '.claude-plugin/plugin.json'),
      JSON.stringify({ name: 'sealit', version: '0.0.1', skills: CANONICAL_SKILLS.map((s) => `./.agent/skills/${s}`) }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(src.srcDir, '.agent/skills/sealit/SKILL.md'),
      '---\nname: sealit\ndescription: "Use when routing /sealit."\n---\n# sealit\n',
      'utf8'
    );
    assert.ok(auditSkills(src.srcDir).findings.some((f) => f.rule === 'FM3'));
  });

  it('scaffolds a ring policy only when ring directories exist and gitignores coverage output', () => {
    assert.ok(SEALIT_GITIGNORE_ENTRIES.includes('coverage/') && SEALIT_GITIGNORE_ENTRIES.includes('reports/'));

    // Repo A: src/add.mjs only (no domain/application/adapters/entrypoints dirs)
    const a = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-pol-a-'));
    cleanups.push(() => fs.rmSync(a, { recursive: true, force: true }));
    fs.mkdirSync(path.join(a, 'src'), { recursive: true });
    fs.writeFileSync(path.join(a, 'src/add.mjs'), 'export const add = (x, y) => x + y;\n', 'utf8');
    scaffoldArchlensPolicy(a);
    const pa = JSON.parse(fs.readFileSync(path.join(a, '.archlens/policy.json'), 'utf8'));
    assert.deepEqual(pa.levels, []);
    assert.deepEqual(pa.order, []);
    assert.equal(pa.src, 'src');
    assert.ok(pa.omit.includes('.agent'));
    assert.equal(checkArchRings({ repoRoot: a }).passed, true);

    // Repo B: index.mjs at root, no src/, plus .agent/scripts/x.mjs
    const b = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-pol-b-'));
    cleanups.push(() => fs.rmSync(b, { recursive: true, force: true }));
    fs.mkdirSync(path.join(b, '.agent/scripts'), { recursive: true });
    fs.writeFileSync(path.join(b, 'index.mjs'), 'export const ok = 1;\n', 'utf8');
    fs.writeFileSync(path.join(b, '.agent/scripts/x.mjs'), 'export const x = 1;\n', 'utf8');
    scaffoldArchlensPolicy(b);
    const pb = JSON.parse(fs.readFileSync(path.join(b, '.archlens/policy.json'), 'utf8'));
    assert.equal(pb.src, '.');
    assert.deepEqual(pb.levels, []);
    assert.deepEqual(pb.order, []);
    assert.ok(pb.omit.includes('.agent'));
    const bRings = checkArchRings({ repoRoot: b });
    assert.equal(bRings.passed, true);
    assert.equal(bRings.filesChecked, 1);

    // Repo C: src/domain/x.mjs exists -> classic 4-ring scaffold
    const c = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-pol-c-'));
    cleanups.push(() => fs.rmSync(c, { recursive: true, force: true }));
    fs.mkdirSync(path.join(c, 'src/domain'), { recursive: true });
    fs.writeFileSync(path.join(c, 'src/domain/x.mjs'), 'export const d = 1;\n', 'utf8');
    scaffoldArchlensPolicy(c);
    const pc = JSON.parse(fs.readFileSync(path.join(c, '.archlens/policy.json'), 'utf8'));
    assert.deepEqual(pc.order, ['domain', 'application', 'adapters', 'entrypoints']);
    assert.equal(pc.levels.length, 4);
  });

  it('init creates a receipt key only on first adoption', async () => {
    const src = createSourceBundleFixture();
    cleanups.push(src.cleanup);

    await withoutReceiptEnv(async () => {
      const fresh = createTempGitRepo();
      cleanups.push(fresh.cleanup);
      const r1 = await installFramework({ targetDir: fresh.dir, sourceRoot: src.srcDir, agents: ['claude'], hmac: true, yes: true });
      assert.equal(r1.receiptKeyCreated, true);
      const key = path.join(fresh.dir, '.agent/.receipt-key');
      if (process.platform !== 'win32') assert.equal(fs.statSync(key).mode & 0o777, 0o600);
      assert.equal(git(fresh.dir, 'check-ignore', '-q', '.agent/.receipt-key').status, 0);
      const before = fs.readFileSync(key, 'utf8');
      assert.ok(before.trim().length >= 32);

      const r2 = await installFramework({ targetDir: fresh.dir, sourceRoot: src.srcDir, agents: ['claude'], hmac: true, yes: true });
      assert.equal(r2.receiptKeyCreated, false);
      assert.equal(fs.readFileSync(key, 'utf8'), before);

      // Teammate repo with committed .agent/sealit-config.json and no local key
      const team = createTempGitRepo();
      cleanups.push(team.cleanup);
      fs.mkdirSync(path.join(team.dir, '.agent'), { recursive: true });
      fs.writeFileSync(
        path.join(team.dir, '.agent/sealit-config.json'),
        JSON.stringify({ version: '0.1.0', modules: [{ name: 'root', path: '.', commands: {}, thresholds: { diffCoverage: null, mutationScore: null } }] }),
        'utf8'
      );
      git(team.dir, 'add', '.agent/sealit-config.json');
      git(team.dir, 'commit', '-qm', 'chore: existing config');
      const rTeam = await installFramework({ targetDir: team.dir, sourceRoot: src.srcDir, agents: ['claude'], yes: true });
      assert.equal(rTeam.receiptKeyCreated, false);
      assert.equal(fs.existsSync(path.join(team.dir, '.agent/.receipt-key')), false);
      assert.equal(runDoctor({ repoRoot: team.dir }).receiptKey.ciSecretHint, null);

      // Corrupt line 1 in docs/AUDIT_CHAIN.jsonl without .agent/sealit-config.json -> no key file created
      const corrupt = createTempGitRepo();
      cleanups.push(corrupt.cleanup);
      fs.mkdirSync(path.join(corrupt.dir, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(corrupt.dir, 'docs/AUDIT_CHAIN.jsonl'), '{corrupt-line-1\n', 'utf8');
      const rCorrupt = await installFramework({ targetDir: corrupt.dir, sourceRoot: src.srcDir, agents: ['claude'], yes: true });
      assert.equal(rCorrupt.receiptKeyCreated, false);
      assert.equal(fs.existsSync(path.join(corrupt.dir, '.agent/.receipt-key')), false);

      // Env key present during first adoption -> no key file created
      process.env.SEALIT_RECEIPT_KEY = 'env-provided-secret';
      try {
        const envRepo = createTempGitRepo();
        cleanups.push(envRepo.cleanup);
        const rEnv = await installFramework({ targetDir: envRepo.dir, sourceRoot: src.srcDir, agents: ['claude'], yes: true });
        assert.equal(rEnv.receiptKeyCreated, false);
        assert.equal(fs.existsSync(path.join(envRepo.dir, '.agent/.receipt-key')), false);
        assert.equal(runDoctor({ repoRoot: envRepo.dir }).receiptKey.ciSecretHint, null);
      } finally {
        delete process.env.SEALIT_RECEIPT_KEY;
      }
    });
  });

  it('init skips npx-managed skills, never writes through their symlinks, and targets loaded agent paths', async () => {
    const src = createSourceBundleFixture();
    cleanups.push(src.cleanup);

    // 1. npx skills layout: .agents/skills/sealit/SKILL.md ("NPX") + .claude/skills/sealit -> ../../.agents/skills/sealit
    const r1 = createTempGitRepo();
    cleanups.push(r1.cleanup);
    fs.mkdirSync(path.join(r1.dir, '.agents/skills/sealit'), { recursive: true });
    fs.mkdirSync(path.join(r1.dir, '.claude/skills'), { recursive: true });
    fs.writeFileSync(path.join(r1.dir, '.agents/skills/sealit/SKILL.md'), 'NPX', 'utf8');
    fs.symlinkSync('../../.agents/skills/sealit', path.join(r1.dir, '.claude/skills/sealit'));

    const res = await installFramework({ targetDir: r1.dir, sourceRoot: src.srcDir, agents: ['claude', 'copilot'], yes: true });
    assert.equal(res.success, true);
    assert.equal(fs.lstatSync(path.join(r1.dir, '.claude/skills/sealit')).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(path.join(r1.dir, '.agents/skills/sealit/SKILL.md'), 'utf8'), 'NPX');
    assert.ok(res.warnings.some((w) => /npx skills/.test(w) && /\bsealit\b/.test(w)));
    assert.ok(res.warnings.some((w) => /\.agent\/skills/.test(w) && /\.agents\/skills/.test(w)));
    assert.ok(fs.existsSync(path.join(r1.dir, '.claude/skills/sealit-gate/SKILL.md')));
    assert.ok(fs.existsSync(path.join(r1.dir, '.github/copilot-instructions.md')));

    // 2. Copilot-only local install provisions .claude/skills/sealit* alongside .github/copilot-instructions.md
    const copRepo = createTempGitRepo();
    cleanups.push(copRepo.cleanup);
    await installFramework({ targetDir: copRepo.dir, sourceRoot: src.srcDir, agents: ['copilot'], yes: true });
    assert.ok(fs.existsSync(path.join(copRepo.dir, '.claude/skills/sealit/SKILL.md')));
    assert.ok(fs.existsSync(path.join(copRepo.dir, '.github/copilot-instructions.md')));

    // 3. Outside directory symlink at .claude/skills/sealit when NOT npx-managed -> still refused
    const r2 = createTempGitRepo();
    cleanups.push(r2.cleanup);
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-outside-skill-dir-'));
    cleanups.push(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(r2.dir, '.claude/skills'), { recursive: true });
    fs.symlinkSync(outsideDir, path.join(r2.dir, '.claude/skills/sealit'));
    await assert.rejects(
      () => installFramework({ targetDir: r2.dir, sourceRoot: src.srcDir, agents: ['claude'], yes: true }),
      /symlink/i
    );
    assert.equal(fs.existsSync(path.join(outsideDir, 'SKILL.md')), false);

    // 4. Global Antigravity targets ~/.gemini/config/skills and prunes legacy ~/.gemini/antigravity/skills/{sealit*,sdlc*} while keeping user skills
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-agy-home-'));
    cleanups.push(() => fs.rmSync(fakeHome, { recursive: true, force: true }));
    fs.mkdirSync(path.join(fakeHome, '.gemini/antigravity/skills/sdlc'), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, '.gemini/antigravity/skills/sdlc/SKILL.md'), 'legacy', 'utf8');
    fs.mkdirSync(path.join(fakeHome, '.gemini/antigravity/skills/sealit'), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, '.gemini/antigravity/skills/sealit/SKILL.md'), 'legacy-sealit', 'utf8');
    fs.mkdirSync(path.join(fakeHome, '.gemini/antigravity/skills/design-system-builder'), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, '.gemini/antigravity/skills/design-system-builder/SKILL.md'), 'keep', 'utf8');

    const gRes = await installFramework({ targetDir: r1.dir, sourceRoot: src.srcDir, agents: ['antigravity'], globalMode: true, homeDir: fakeHome, yes: true });
    assert.equal(gRes.success, true);
    assert.ok(fs.existsSync(path.join(fakeHome, '.gemini/config/skills/sealit/SKILL.md')));
    assert.equal(fs.existsSync(path.join(fakeHome, '.gemini/antigravity/skills/sdlc')), false);
    assert.equal(fs.existsSync(path.join(fakeHome, '.gemini/antigravity/skills/sealit')), false);
    assert.ok(fs.existsSync(path.join(fakeHome, '.gemini/antigravity/skills/design-system-builder/SKILL.md')));

    // 5. Global mode skips ~/.agents/skills/<id>/SKILL.md (npx skills -g) and refuses outside symlinks under homeDir
    fs.mkdirSync(path.join(fakeHome, '.agents/skills/sealit'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.claude/skills'), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, '.agents/skills/sealit/SKILL.md'), 'GLOBAL_NPX', 'utf8');
    fs.symlinkSync('../../.agents/skills/sealit', path.join(fakeHome, '.claude/skills/sealit'));
    const gCoexist = await installFramework({ targetDir: r1.dir, sourceRoot: src.srcDir, agents: ['claude'], globalMode: true, homeDir: fakeHome, yes: true });
    assert.equal(gCoexist.success, true);
    assert.equal(fs.readFileSync(path.join(fakeHome, '.agents/skills/sealit/SKILL.md'), 'utf8'), 'GLOBAL_NPX');
    assert.ok(fs.existsSync(path.join(fakeHome, '.claude/skills/sealit-gate/SKILL.md')));

    const badHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-bad-home-'));
    cleanups.push(() => fs.rmSync(badHome, { recursive: true, force: true }));
    fs.mkdirSync(path.join(badHome, '.claude/skills'), { recursive: true });
    fs.symlinkSync(outsideDir, path.join(badHome, '.claude/skills/sealit'));
    await assert.rejects(
      () => installFramework({ targetDir: r1.dir, sourceRoot: src.srcDir, agents: ['claude'], globalMode: true, homeDir: badHome, yes: true }),
      /symlink/i
    );
    assert.equal(fs.existsSync(path.join(outsideDir, 'SKILL.md')), false);

    // 6. Planted external symlink at .agents -> outsideAgentsDir never acts as an npxManaged oracle
    const outsideAgents = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-outside-agents-'));
    cleanups.push(() => fs.rmSync(outsideAgents, { recursive: true, force: true }));
    fs.mkdirSync(path.join(outsideAgents, 'skills/sealit'), { recursive: true });
    fs.writeFileSync(path.join(outsideAgents, 'skills/sealit/SKILL.md'), 'OUTSIDE', 'utf8');
    const rOracle = createTempGitRepo();
    cleanups.push(rOracle.cleanup);
    fs.symlinkSync(outsideAgents, path.join(rOracle.dir, '.agents'));
    const oracleRes = await installFramework({ targetDir: rOracle.dir, sourceRoot: src.srcDir, agents: ['claude'], yes: true });
    assert.equal(oracleRes.success, true);
    assert.equal(oracleRes.warnings.some((w) => /npx skills/.test(w)), false);
    assert.ok(fs.existsSync(path.join(rOracle.dir, '.claude/skills/sealit/SKILL.md')));
  });

  it('v0.0.5: bundles skills & templates on --global install, warns on unknown agents/missing deny rules, scopes PLG1 to Sealit, and fails doctor on unsafe receipt-key permissions', async () => {
    await withoutReceiptEnv(async () => {
      const src = createSourceBundleFixture();
      const { dir, cleanup } = createTempGitRepo();
      cleanups.push(cleanup);

      // Global install copies skills/ and templates/ into $HOME/.sealit/
      const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-global-bundle-'));
      cleanups.push(() => fs.rmSync(fakeHome, { recursive: true, force: true }));
      const gRes = await installFramework({ targetDir: dir, sourceRoot: src.srcDir, agents: ['claude', 'unknown-agent'], globalMode: true, homeDir: fakeHome, yes: true });
      assert.equal(gRes.success, true);
      assert.ok(fs.existsSync(path.join(fakeHome, '.sealit/skills/sealit/SKILL.md')));
      assert.ok(gRes.warnings.some((w) => /unknown-agent/.test(w)));
      // Bug 15: --global writes global engine path into ~/.claude/CLAUDE.md (not repo-local .agent/scripts)
      const globalClaudeMd = fs.readFileSync(path.join(fakeHome, '.claude/CLAUDE.md'), 'utf8');
      assert.ok(globalClaudeMd.includes(path.join(fakeHome, '.sealit', 'scripts', 'sealit-engine.mjs')));
      assert.equal(globalClaudeMd.includes('.agent/scripts/sealit-engine.mjs'), false);

      // Local install (--hmac mode) includes .worktrees/ in .gitignore and .env in Claude deny rules
      const locRes = await installFramework({ targetDir: dir, sourceRoot: src.srcDir, agents: ['claude'], hmac: true, yes: true });
      assert.equal(locRes.success, true);
      assert.match(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), /\.worktrees\//);
      const settings = JSON.parse(fs.readFileSync(path.join(dir, '.claude/settings.json'), 'utf8'));
      assert.ok(settings.permissions.deny.includes('Read(.env)'));

      // PLG1 ignores unrelated third-party .claude-plugin/plugin.json
      fs.mkdirSync(path.join(dir, '.claude-plugin'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'other-plugin', version: '9.9.9', skills: [] }), 'utf8');
      const skillAudit = auditSkills(dir);
      assert.equal(skillAudit.findings.some((f) => f.rule === 'PLG1'), false);

      // runDoctor fails when .agent/.receipt-key has unsafe group/world permissions (0o644)
      if (process.platform !== 'win32') {
        fs.chmodSync(path.join(dir, '.agent/.receipt-key'), 0o644);
        const doc = runDoctor({ repoRoot: dir });
        assert.equal(doc.receiptKey.mode & 0o077, 0o044);
        assert.equal(doc.passed, false);
        fs.chmodSync(path.join(dir, '.agent/.receipt-key'), 0o600);
      }

      // Bug 17: doctor --fix refreshes .cursor/rules/sealit.mdc and doctor fails on invalid .archlens/policy.json
      fs.mkdirSync(path.join(dir, '.cursor/rules'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, '.cursor/rules/sealit.mdc'),
        '---\ndescription: "Sealit"\nalwaysApply: true\n---\n\n<!-- SEALIT-RULES:START -->\nOLD RULES\n<!-- SEALIT-RULES:END -->\n',
        'utf8'
      );
      runDoctor({ repoRoot: dir, fix: true });
      assert.match(fs.readFileSync(path.join(dir, '.cursor/rules/sealit.mdc'), 'utf8'), /Sealit Alignment \+ Proof Kernel Rules/);

      const savedPolicy = fs.readFileSync(path.join(dir, '.archlens/policy.json'), 'utf8');
      fs.writeFileSync(path.join(dir, '.archlens/policy.json'), '{broken json', 'utf8');
      const badPolDoc = runDoctor({ repoRoot: dir });
      assert.equal(badPolDoc.policyOk, false);
      assert.equal(badPolDoc.passed, false);
      fs.writeFileSync(path.join(dir, '.archlens/policy.json'), savedPolicy, 'utf8');

      // Track 2A: installFramework --sshsig scaffolds .agent/allowed_signers from SSH pubkey and skips .agent/.receipt-key
      // B4: Isolate GIT_CONFIG_GLOBAL and GIT_CONFIG_NOSYSTEM so host user.signingkey never leaks into tests
      const sshRepo = createTempGitRepo();
      cleanups.push(sshRepo.cleanup);
      const sshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-ssh-home-'));
      cleanups.push(() => fs.rmSync(sshHome, { recursive: true, force: true }));
      const emptyGitCfg = path.join(sshHome, 'empty-gitconfig');
      fs.writeFileSync(emptyGitCfg, '', 'utf8');
      fs.mkdirSync(path.join(sshHome, '.ssh'), { recursive: true });
      fs.writeFileSync(path.join(sshHome, '.ssh/id_ed25519.pub'), 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyMaterialForUnitTestOnly test@example.com\n', 'utf8');
      const prevSshEnv = process.env.SEALIT_SIGNING_KEY;
      const prevGitCfgGlobal = process.env.GIT_CONFIG_GLOBAL;
      const prevGitCfgNoSys = process.env.GIT_CONFIG_NOSYSTEM;
      delete process.env.SEALIT_SIGNING_KEY;
      process.env.GIT_CONFIG_GLOBAL = emptyGitCfg;
      process.env.GIT_CONFIG_NOSYSTEM = '1';
      try {
        const sshRes = await installFramework({ targetDir: sshRepo.dir, sourceRoot: src.srcDir, agents: ['claude'], homeDir: sshHome, sshsig: true, yes: true });
        assert.equal(sshRes.success, true);
        assert.equal(sshRes.allowedSignersCreated, true);
        assert.equal(sshRes.receiptKeyCreated, false);
        assert.equal(fs.existsSync(path.join(sshRepo.dir, '.agent/.receipt-key')), false);
        const signersTxt = fs.readFileSync(path.join(sshRepo.dir, '.agent/allowed_signers'), 'utf8');
        assert.match(signersTxt, /namespaces="sealit-receipt" ssh-ed25519 AAAAC3Nza/);

        // Second --sshsig run preserves existing non-comment allowed_signers verbatim without creating .receipt-key
        const sshSecond = await installFramework({ targetDir: sshRepo.dir, sourceRoot: src.srcDir, agents: ['claude'], homeDir: sshHome, sshsig: true, yes: true });
        assert.equal(sshSecond.allowedSignersCreated, false);
        assert.equal(sshSecond.receiptKeyCreated, false);
        assert.equal(fs.readFileSync(path.join(sshRepo.dir, '.agent/allowed_signers'), 'utf8'), signersTxt);
        // Hardware key warning emitted for software ssh-ed25519 key; cleared for sk-ssh-ed25519@openssh.com
        const softDoc = runDoctor({ repoRoot: sshRepo.dir });
        assert.equal(softDoc.receiptKey.hardwareKey, false);
        assert.match(softDoc.receiptKey.hardwareKeyWarning || '', /sk-/);
        assert.equal(fs.existsSync(path.join(sshRepo.dir, 'docs/audit/records/.gitkeep')), true);
        assert.ok(sshRes.warnings.some((w) => /Starter ADR-001 was not auto-signed/.test(w)));

        // Explicit --sshsig with empty homeDir emits explicit missing-key warning, while inline key::sk-ssh-ed25519... succeeds with hardwareKey:true
        const emptySshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-empty-ssh-'));
        cleanups.push(() => fs.rmSync(emptySshHome, { recursive: true, force: true }));
        const missRepo = createTempGitRepo();
        cleanups.push(missRepo.cleanup);
        const missRes = await installFramework({ targetDir: missRepo.dir, sourceRoot: src.srcDir, agents: ['claude'], homeDir: emptySshHome, sshsig: true, yes: true });
        assert.equal(missRes.allowedSignersCreated, false);
        assert.ok(missRes.warnings.some((w) => /--sshsig requested but no valid SSH public key found/.test(w)));

        const skRepo = createTempGitRepo();
        cleanups.push(skRepo.cleanup);
        const skRes = await installFramework({
          targetDir: skRepo.dir,
          sourceRoot: src.srcDir,
          agents: ['claude'],
          homeDir: emptySshHome,
          sshKey: 'key::sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29tAAAAITestHardwareKeyMaterialOnly',
          yes: true
        });
        assert.equal(skRes.allowedSignersCreated, true);
        const skDoc = runDoctor({ repoRoot: skRepo.dir });
        assert.equal(skDoc.receiptKey.hardwareKey, true);
        assert.equal(skDoc.receiptKey.hardwareKeyWarning, null);

        // Comment-only allowed_signers IS populated when --sshsig is passed
        fs.writeFileSync(path.join(sshRepo.dir, '.agent/allowed_signers'), '# only comment\n', 'utf8');
        const sshPopulated = await installFramework({ targetDir: sshRepo.dir, sourceRoot: src.srcDir, agents: ['claude'], homeDir: sshHome, sshsig: true, yes: true });
        assert.equal(sshPopulated.allowedSignersCreated, true);
        assert.match(fs.readFileSync(path.join(sshRepo.dir, '.agent/allowed_signers'), 'utf8'), /namespaces="sealit-receipt" ssh-ed25519/);

        // When no SSH key exists, warns cleanly and falls back to receipt key creation
        const noKeyRepo = createTempGitRepo();
        cleanups.push(noKeyRepo.cleanup);
        const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-empty-ssh-'));
        cleanups.push(() => fs.rmSync(emptyHome, { recursive: true, force: true }));
        const noKeyRes = await installFramework({ targetDir: noKeyRepo.dir, sourceRoot: src.srcDir, agents: ['claude'], homeDir: emptyHome, sshsig: true, yes: true });
        assert.equal(noKeyRes.allowedSignersCreated, false);
        assert.ok(noKeyRes.warnings.some((w) => /--sshsig requested/i.test(w)));

        // SEC-06: Rejects invalid SSH key material and refuses symlinked .agent/allowed_signers
        const badKeyFile = path.join(sshHome, 'bad.pub');
        fs.writeFileSync(badKeyFile, 'not-a-valid-key-type bogus\n', 'utf8');
        const badKeyRepo = createTempGitRepo();
        cleanups.push(badKeyRepo.cleanup);
        const badKeyRes = await installFramework({ targetDir: badKeyRepo.dir, sourceRoot: src.srcDir, agents: ['claude'], homeDir: sshHome, sshsig: true, sshKey: badKeyFile, yes: true });
        assert.equal(badKeyRes.allowedSignersCreated, false);
        assert.ok(badKeyRes.warnings.some((w) => /valid SSH public key/i.test(w)));

        const symSignersRepo = createTempGitRepo();
        cleanups.push(symSignersRepo.cleanup);
        const outsideSigners = path.join(sshHome, 'outside_signers');
        fs.writeFileSync(outsideSigners, 'DO_NOT_TOUCH\n', 'utf8');
        fs.mkdirSync(path.join(symSignersRepo.dir, '.agent'), { recursive: true });
        fs.symlinkSync(outsideSigners, path.join(symSignersRepo.dir, '.agent/allowed_signers'));
        await assert.rejects(
          () => installFramework({ targetDir: symSignersRepo.dir, sourceRoot: src.srcDir, agents: ['claude'], homeDir: sshHome, sshsig: true, yes: true }),
          /symlink/i
        );
        assert.equal(fs.readFileSync(outsideSigners, 'utf8'), 'DO_NOT_TOUCH\n');
      } finally {
        if (prevSshEnv !== undefined) process.env.SEALIT_SIGNING_KEY = prevSshEnv;
        if (prevGitCfgGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
        else process.env.GIT_CONFIG_GLOBAL = prevGitCfgGlobal;
        if (prevGitCfgNoSys === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
        else process.env.GIT_CONFIG_NOSYSTEM = prevGitCfgNoSys;
      }
    });
  });

  it('MIN-5: buildRulesBlock, repo AGENTS.md/CLAUDE.md rules blocks, and README receipt/verify rows cite docs/audit/records/ and include upgrade + fork-pr', () => {
    const block = buildRulesBlock();
    assert.match(block, /docs\/audit\/records\//);
    assert.match(block, /docs\/AUDIT_CHAIN\.jsonl/);
    assert.match(block, /`upgrade`/);
    assert.match(block, /`fork-pr`/);

    for (const rel of ['AGENTS.md', 'CLAUDE.md']) {
      const raw = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
      assert.equal(raw.includes(block), true, `Expected ${rel} to contain exact buildRulesBlock() output`);
    }

    const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8').replace(/\r\n/g, '\n');
    const receiptRow = readme.split('\n').find((l) => l.startsWith('| `receipt` |'));
    const verifyRow = readme.split('\n').find((l) => l.startsWith('| `verify` |'));
    assert.ok(receiptRow && receiptRow.includes('docs/audit/records/'), `Expected README receipt row to cite docs/audit/records/: ${receiptRow}`);
    assert.ok(verifyRow && verifyRow.includes('docs/audit/records/'), `Expected README verify row to cite docs/audit/records/: ${verifyRow}`);
  });

  it('provisions stack-aware .gitignore entries for Python, Node, Rust, and Java so gate artifacts (.coverage, __pycache__, target, build) never dirty review record --commit', async () => {
    const { runCLI } = await import('../../.agent/scripts/sealit-engine.mjs');

    await withoutReceiptEnv(async () => {
      // 1. Exact reproduction of e2e-polyglot.yml Python failure: fresh repo without .gitignore + pyproject.toml
      const pyRepo = createTempGitRepo({ withDevelop: false, initialBranch: 'main' });
      cleanups.push(pyRepo.cleanup);
      git(pyRepo.dir, 'rm', '-q', '.gitignore');
      git(pyRepo.dir, 'commit', '-qm', 'chore: bare repo without gitignore');

      fs.writeFileSync(path.join(pyRepo.dir, 'pyproject.toml'), '[project]\nname = "py-app"\nversion = "0.1.0"\n', 'utf8');
      fs.writeFileSync(path.join(pyRepo.dir, 'calc.py'), 'def double(x):\n    return x * 2\n', 'utf8');
      await installFramework({ targetDir: pyRepo.dir, sourceRoot: REPO_ROOT, agents: ['claude'], hmac: true, yes: true });
      const cfgPath = path.join(pyRepo.dir, '.agent/sealit-config.json');
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      // Simulate pytest + pytest-cov writing .coverage, .coverage.*, __pycache__/, and .pytest_cache/ during `sealit gate`
      cfg.modules[0].commands = {
        lint: null,
        build: null,
        test: 'node -e "const fs=require(\'node:fs\');fs.writeFileSync(\'.coverage\',\'db\');fs.writeFileSync(\'.coverage.w1\',\'s\');fs.mkdirSync(\'__pycache__\',{recursive:true});fs.writeFileSync(\'__pycache__/calc.pyc\',\'x\');fs.mkdirSync(\'.pytest_cache/v\',{recursive:true});fs.writeFileSync(\'.pytest_cache/v/nodeids\',\'[]\')"',
        coverage: null,
        coverageFile: null,
        mutation: null
      };
      cfg.modules[0].thresholds = { diffCoverage: null, mutationScore: null };
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
      git(pyRepo.dir, 'add', '-A');
      git(pyRepo.dir, 'commit', '-qm', 'chore: initial py scaffold', '--no-verify');

      const begun = await runCLI(['begin', '--title', 'add triple', '--type', 'feat', '--checkout'], null, pyRepo.dir, { isTTY: false });
      assert.equal(begun.success, true, begun.error);
      fs.writeFileSync(path.join(pyRepo.dir, 'calc.py'), 'def double(x):\n    return x * 2\n\ndef triple(x):\n    return x * 3\n', 'utf8');
      git(pyRepo.dir, 'add', '-A');
      git(pyRepo.dir, 'commit', '-qm', 'feat: add triple');

      const gated = await runCLI(['gate', '--no-cache'], null, pyRepo.dir, { isTTY: false });
      assert.equal(gated.success, true, JSON.stringify(gated.gate));
      const sealed = await runCLI(
        ['review', 'record', '--verdict', 'approve', '--reviewer', '@e2e', '--notes', 'E2E OK', '--commit'],
        null,
        pyRepo.dir,
        { isTTY: false }
      );
      assert.equal(sealed.success, true, sealed.error);
      const verified = await runCLI(['verify'], null, pyRepo.dir, { isTTY: false });
      assert.equal(verified.success, true, verified.error);

      // 2. Stack-aware entries across requirements.txt, package.json, Cargo.toml, pom.xml, build.gradle, build.gradle.kts
      for (const [manifest, expectedEntries] of [
        ['requirements.txt', ['__pycache__/', '.pytest_cache/', '.coverage', '.coverage.*']],
        ['package.json', ['node_modules/']],
        ['Cargo.toml', ['target/']],
        ['pom.xml', ['target/']],
        ['build.gradle', ['.gradle/', 'build/']],
        ['build.gradle.kts', ['.gradle/', 'build/']]
      ]) {
        const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-stack-ig-'));
        cleanups.push(() => fs.rmSync(d, { recursive: true, force: true }));
        fs.writeFileSync(path.join(d, manifest), '# manifest\n', 'utf8');
        const res = upsertGitignore(d);
        assert.equal(res.updated, true, manifest);
        const igLines = fs.readFileSync(path.join(d, '.gitignore'), 'utf8').split(/\r?\n/).map((l) => l.trim());
        for (const exp of expectedEntries) {
          assert.ok(igLines.includes(exp), `Expected '${exp}' in .gitignore for ${manifest}, got: ${igLines.join(', ')}`);
        }
        // Idempotent second call returns updated: false
        assert.equal(upsertGitignore(d).updated, false, `Expected idempotent upsertGitignore for ${manifest}`);
      }

      // 3. Respects pre-existing bare / leading-slash spelling variants without duplicating
      const variantDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-ig-var-'));
      cleanups.push(() => fs.rmSync(variantDir, { recursive: true, force: true }));
      fs.writeFileSync(path.join(variantDir, 'pyproject.toml'), '[project]\nname="v"\n', 'utf8');
      fs.writeFileSync(path.join(variantDir, 'Cargo.toml'), '[package]\nname="v"\n', 'utf8');
      fs.writeFileSync(path.join(variantDir, 'build.gradle'), '// gradle\n', 'utf8');
      fs.writeFileSync(
        path.join(variantDir, '.gitignore'),
        ['__pycache__', '/.pytest_cache', '/.coverage', '/.coverage.*', '/target', '/.gradle/', 'build'].join('\n') + '\n',
        'utf8'
      );
      const varRes = upsertGitignore(variantDir);
      for (const alreadyCovered of ['__pycache__/', '.pytest_cache/', '.coverage', '.coverage.*', 'target/', '.gradle/', 'build/']) {
        assert.equal(varRes.added.includes(alreadyCovered), false, `Should not duplicate variant-covered entry '${alreadyCovered}'`);
      }
    });
  });

  it('v0.4.0: interactive level wizard (0..3), runDoctor across Levels 0..2 with --fix, config/stack level migration, and CLI formatting/validation seams', async () => {
    const { runCLI, formatCLIResult } = await import('../../.agent/scripts/sealit-engine.mjs');
    const { upgradeConfigToV010, validateConfigFile } = await import('../../.agent/scripts/lib/config.mjs');

    await withoutReceiptEnv(async () => {
      // 1. Invalid --level rejected cleanly by installFramework & CLI
      const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-badlvl-'));
      cleanups.push(() => fs.rmSync(badDir, { recursive: true, force: true }));
      const badRes = await installFramework({ targetDir: badDir, sourceRoot: REPO_ROOT, level: 'invalid-lvl', yes: true });
      assert.equal(badRes.success, false);
      assert.match(badRes.errors[0], /Invalid --level/);
      assert.match(formatCLIResult('init', { command: 'init', init: badRes }), /Init failed:/);

      // 2. Interactive prompt selecting Level 0 ('check') skips agent prompt and writes sealit-check.yml
      const l0Repo = createTempGitRepo({ withDevelop: false });
      cleanups.push(l0Repo.cleanup);
      const in0 = new PassThrough();
      let out0Txt = '';
      const out0 = new PassThrough();
      out0.on('data', (c) => { out0Txt += String(c); });
      in0.end('check\n');
      const r0 = await installFramework({ targetDir: l0Repo.dir, sourceRoot: REPO_ROOT, promptLevel: true, input: in0, output: out0 });
      assert.equal(r0.success, true);
      assert.equal(r0.level, 0);
      assert.deepEqual(r0.agents, []);
      assert.match(out0Txt, /Adoption levels:/);
      assert.equal(fs.existsSync(path.join(l0Repo.dir, '.github/workflows/sealit-check.yml')), true);
      assert.match(formatCLIResult('init', { command: 'init', init: r0 }), /Initialized sealit level 0 \(check\): wrote \.github\/workflows\/sealit-check\.yml\./);
      const doc0 = runDoctor({ repoRoot: l0Repo.dir, fix: false });
      assert.equal(doc0.passed, true);
      assert.equal(doc0.level, 0);
      fs.writeFileSync(path.join(l0Repo.dir, '.github/workflows/sealit-check.yml'), 'stale\n', 'utf8');
      const doc0Fix = runDoctor({ repoRoot: l0Repo.dir, fix: true });
      assert.equal(doc0Fix.passed, true);
      assert.equal(doc0Fix.level, 0);
      assert.match(fs.readFileSync(path.join(l0Repo.dir, '.github/workflows/sealit-check.yml'), 'utf8'), /fmatar\/sealit-action@/);

      // 3. Interactive prompt with empty lines defaults to Level 1 ('agent') and default agents; runDoctor passes & fixes rules
      const l1Repo = createTempGitRepo({ withDevelop: false });
      cleanups.push(l1Repo.cleanup);
      const in1 = new PassThrough();
      in1.end('\nclaude,cursor\n');
      const r1 = await installFramework({ targetDir: l1Repo.dir, sourceRoot: REPO_ROOT, promptLevel: true, input: in1, output: new PassThrough() });
      assert.equal(r1.success, true);
      assert.equal(r1.level, 1);
      assert.equal(r1.levelName, 'agent');
      assert.equal(fs.existsSync(path.join(l1Repo.dir, '.archlens/policy.json')), false);
      assert.equal(fs.existsSync(path.join(l1Repo.dir, '.git/hooks/pre-commit')), false);
      assert.equal(fs.existsSync(path.join(l1Repo.dir, '.github/workflows/sealit-quality-gate.yml')), false);
      assert.match(fs.readFileSync(path.join(l1Repo.dir, '.cursor/rules/sealit.mdc'), 'utf8'), /Level 1 \(Agent Rules\)/);
      assert.match(formatCLIResult('init', { command: 'init', init: r1 }), /Initialized sealit level 1 \(agent\)/);
      const doc1 = runDoctor({ repoRoot: l1Repo.dir, fix: true });
      assert.equal(doc1.passed, true);
      assert.equal(doc1.level, 1);
      assert.equal(fs.existsSync(path.join(l1Repo.dir, '.archlens/policy.json')), false, 'doctor --fix on Level 1 must not scaffold Level 2+ policy');

      // Step-up l1Repo to Level 2 ('drift') and verify runDoctor + Level 2 workflow
      const r2 = await installFramework({ targetDir: l1Repo.dir, sourceRoot: REPO_ROOT, level: 2, agents: ['claude', 'copilot'], hmac: true, yes: true });
      assert.equal(r2.success, true);
      assert.equal(r2.level, 2);
      assert.equal(fs.existsSync(path.join(l1Repo.dir, '.git/hooks/pre-push')), true);
      assert.equal(fs.existsSync(path.join(l1Repo.dir, '.git/hooks/pre-commit')), false);
      assert.match(fs.readFileSync(path.join(l1Repo.dir, '.github/workflows/sealit-quality-gate.yml'), 'utf8'), /Sealit Drift Guard/);
      assert.match(fs.readFileSync(path.join(l1Repo.dir, '.github/copilot-instructions.md'), 'utf8'), /Level 2 \(Drift Guard\)/);
      const doc2 = runDoctor({ repoRoot: l1Repo.dir, fix: false });
      assert.equal(doc2.passed, true);
      assert.equal(doc2.level, 2);

      // Step-up l1Repo to Level 3 ('proof') seeds receipts.storage='notes'
      const r3 = await installFramework({ targetDir: l1Repo.dir, sourceRoot: REPO_ROOT, level: 'proof', agents: ['claude'], hmac: true, yes: true });
      assert.equal(r3.success, true);
      assert.equal(r3.level, 3);
      const cfg3 = JSON.parse(fs.readFileSync(path.join(l1Repo.dir, '.agent/sealit-config.json'), 'utf8'));
      assert.equal(cfg3.receipts?.storage, 'notes');
      assert.equal(cfg3.receipts?.requireForDocsOnly, false);

      // Interactive prompt choosing 'proof' on a fresh repo also seeds receipts.storage='notes'
      const l3PromptRepo = createTempGitRepo({ withDevelop: false });
      cleanups.push(l3PromptRepo.cleanup);
      const in3 = new PassThrough();
      in3.end('proof\nclaude\n');
      const r3p = await installFramework({ targetDir: l3PromptRepo.dir, sourceRoot: REPO_ROOT, promptLevel: true, hmac: true, input: in3, output: new PassThrough() });
      assert.equal(r3p.level, 3);
      assert.equal(JSON.parse(fs.readFileSync(path.join(l3PromptRepo.dir, '.agent/sealit-config.json'), 'utf8')).receipts?.storage, 'notes');

      // 4. upgradeConfigToV010 & validateConfigFile boundaries + CLI flag validation
      const upCfg = upgradeConfigToV010({ version: '0.1.0', level: 2, branching: 'trunk', receipts: { requireForDocsOnly: true, storage: 'both' }, modules: [] });
      assert.equal(upCfg.level, 2);
      assert.equal(upCfg.branching, 'trunk');
      assert.deepEqual(upCfg.receipts, { requireForDocsOnly: true, storage: 'both' });

      const vDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-vcfg-'));
      cleanups.push(() => fs.rmSync(vDir, { recursive: true, force: true }));
      fs.mkdirSync(path.join(vDir, '.agent'), { recursive: true });
      for (const [badObj, pat] of [
        [{ version: '0.1.0', level: 4, modules: [{ name: 'r', path: '.', commands: {}, thresholds: {} }] }, /"level" must be an integer/],
        [{ version: '0.1.0', branching: 'svn', modules: [{ name: 'r', path: '.', commands: {}, thresholds: {} }] }, /"branching" must be/],
        [{ version: '0.1.0', receipts: [], modules: [{ name: 'r', path: '.', commands: {}, thresholds: {} }] }, /"receipts" must be an object/],
        [{ version: '0.1.0', receipts: { requireForDocsOnly: 'no' }, modules: [{ name: 'r', path: '.', commands: {}, thresholds: {} }] }, /requireForDocsOnly must be a boolean/],
        [{ version: '0.1.0', receipts: { storage: 's3' }, modules: [{ name: 'r', path: '.', commands: {}, thresholds: {} }] }, /receipts\.storage must be/]
      ]) {
        fs.writeFileSync(path.join(vDir, '.agent/sealit-config.json'), JSON.stringify(badObj), 'utf8');
        const vc = validateConfigFile(vDir);
        assert.equal(vc.valid, false);
        assert.ok(vc.errors.some((e) => pat.test(e)), `Expected ${pat} in ${JSON.stringify(vc.errors)}`);
      }

      // CLI flag guards & uninstall format
      assert.equal((await runCLI(['init', '--level', 'check', '--hmac'], null, l3PromptRepo.dir)).exitCode, 2);
      assert.equal((await runCLI(['init', '--level', 'bad'], null, l3PromptRepo.dir)).exitCode, 2);
      assert.equal((await runCLI(['upgrade', '--level', 'bad'], null, l3PromptRepo.dir)).exitCode, 2);
      assert.equal((await runCLI(['review', 'record', '--verdict', 'approve', '--storage', 'bad'], null, l3PromptRepo.dir)).exitCode, 2);
      assert.equal((await runCLI(['receipt', '--storage', 'bad'], null, l3PromptRepo.dir)).exitCode, 2);
      assert.equal((await runCLI(['guard', 'verify', '--chain-only'], null, l3PromptRepo.dir)).success, true);
      const unCli = await runCLI(['uninstall'], null, l3PromptRepo.dir);
      assert.equal(unCli.success, true);
      assert.match(formatCLIResult('uninstall', unCli), /Uninstalled Sealit/);
    });
  });
});
