import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkArchRings } from '../../.agent/scripts/lib/drift.mjs';
import { auditSkills, CANONICAL_SKILLS } from '../../.agent/scripts/lib/install.mjs';
import { validateConfigFile } from '../../.agent/scripts/lib/config.mjs';
import { verifyAuditChain } from '../../.agent/scripts/lib/receipt.mjs';
import { runCLI, readPackageVersion } from '../../.agent/scripts/sealit-engine.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const EXPECTED_RUNTIME_FILES = [
  '.agent/scripts/sealit-engine.mjs',
  '.agent/scripts/lib/adopt.mjs',
  '.agent/scripts/lib/arch.mjs',
  '.agent/scripts/lib/cli-format.mjs',
  '.agent/scripts/lib/config.mjs',
  '.agent/scripts/lib/drift.mjs',
  '.agent/scripts/lib/git.mjs',
  '.agent/scripts/lib/guard.mjs',
  '.agent/scripts/lib/hooks.mjs',
  '.agent/scripts/lib/install.mjs',
  '.agent/scripts/lib/io.mjs',
  '.agent/scripts/lib/ledger.mjs',
  '.agent/scripts/lib/measure.mjs',
  '.agent/scripts/lib/parsers.mjs',
  '.agent/scripts/lib/receipt.mjs',
  '.agent/scripts/lib/session.mjs',
  '.agent/scripts/lib/signing.mjs',
  '.agent/scripts/lib/stack.mjs',
  '.agent/scripts/lib/workflow.mjs'
];

function walkJsFiles(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkJsFiles(full, base));
    else if (/\.[cm]?[jt]s$/i.test(entry.name)) out.push(path.relative(base, full).replace(/\\/g, '/'));
  }
  return out.sort();
}

describe('sealit v0.1.0 Structural & Governance Invariants', () => {
  it('Invariant 1: Exact 19-file runtime kernel, every file <= 850 LOC, and 0 Archlens ring or cycle violations', () => {
    const actualFiles = walkJsFiles(path.join(REPO_ROOT, '.agent/scripts'), REPO_ROOT);
    assert.deepEqual(actualFiles, [...EXPECTED_RUNTIME_FILES].sort());
    assert.equal(fs.existsSync(path.join(REPO_ROOT, '.agent/scripts/workbench-assets')), false);

    for (const rel of EXPECTED_RUNTIME_FILES) {
      const lines = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8').split('\n').length;
      assert.ok(lines <= 850, `Expected ${rel} <= 850 lines, got ${lines}`);
    }

    const arch = checkArchRings({ repoRoot: REPO_ROOT });
    assert.equal(arch.passed, true, JSON.stringify(arch.violations));
  });

  it('Invariant 2: Package metadata, Node >=22 floor, zero runtime deps, valid dogfood config, and Claude plugin packaging', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.name, '@sealit/cli');
    assert.equal(pkg.publishConfig?.access, 'public');
    assert.equal(pkg.version, '0.3.0');
    assert.equal(pkg.homepage, 'https://sealit.dev');
    assert.equal(readPackageVersion('/nonexistent/sealit-missing/scripts'), pkg.version);
    assert.equal(pkg.engines?.node, '>=22.0.0');
    assert.deepEqual(pkg.dependencies || {}, {});
    assert.match(pkg.scripts.test, /tests\/\*\*\/\*\.test\.mjs/);

    for (const f of pkg.files) {
      assert.equal(fs.existsSync(path.join(REPO_ROOT, f)), true, `package.json files entry missing on disk: ${f}`);
    }
    assert.equal(typeof pkg.bin?.sealit, 'string');
    assert.doesNotMatch(pkg.bin.sealit, /(?:^|\/)\./, 'package.json bin.sealit must not contain dot-segments (npm publish strips dot-prefixed bin paths)');
    const binPath = path.join(REPO_ROOT, pkg.bin.sealit);
    if (process.platform !== 'win32') assert.notEqual(fs.statSync(binPath).mode & 0o111, 0);
    assert.equal(execFileSync(process.execPath, [binPath, '--version'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim(), pkg.version);
    assert.equal(JSON.parse(execFileSync(process.execPath, [binPath, 'config', 'check', '--json'], { cwd: REPO_ROOT, encoding: 'utf8' })).success, true);
    assert.throws(
      () => execFileSync(process.execPath, [binPath, 'nonexistent-cmd'], { cwd: REPO_ROOT, stdio: 'pipe' }),
      (err) => err.status === 2 && /Unknown command/.test(String(err.stderr))
    );
    assert.throws(
      () =>
        execFileSync(process.execPath, [binPath, 'guard', 'pre-push'], {
          cwd: REPO_ROOT,
          input: 'refs/heads/feat/x 1111111111111111111111111111111111111111 refs/heads/main 0000000000000000000000000000000000000000\n',
          stdio: 'pipe'
        }),
      (err) => err.status === 1 && /Direct pushes to 'main'/.test(String(err.stderr))
    );

    const pluginJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.claude-plugin/plugin.json'), 'utf8'));
    assert.equal(pluginJson.name, 'sealit');
    assert.equal(pluginJson.version, '0.3.0');
    assert.deepEqual(pluginJson.skills, CANONICAL_SKILLS.map((s) => `./.agent/skills/${s}`));
    for (const s of CANONICAL_SKILLS) {
      assert.equal(fs.existsSync(path.join(REPO_ROOT, `.agent/skills/${s}/agents/openai.yaml`)), true, `Missing openai.yaml for ${s}`);
    }

    const cfgCheck = validateConfigFile(REPO_ROOT);
    assert.equal(cfgCheck.valid, true, cfgCheck.errors.join('; '));
    assert.deepEqual(cfgCheck.warnings, []);
  });

  it('Invariant 3: Canonical 6 skills pass skill-audit and zero vendored/mirrored bloat remains tracked in git', () => {
    const skillsRes = auditSkills(REPO_ROOT);
    assert.equal(skillsRes.passed, true, JSON.stringify(skillsRes.findings));
    assert.equal(skillsRes.skillsCount, CANONICAL_SKILLS.length);

    for (const s of CANONICAL_SKILLS) {
      const raw = fs.readFileSync(path.join(REPO_ROOT, `.agent/skills/${s}/SKILL.md`), 'utf8');
      assert.doesNotMatch(raw, /^tools:/m, `Unexpected non-portable tools: frontmatter in ${s}`);
      assert.doesNotMatch(raw, /invoke_subagent/, `Unexpected Antigravity-only invoke_subagent token in ${s}`);
      assert.match(raw, /\.agent\/sealit-config\.json/, `Expected kernel check on .agent/sealit-config.json in ${s}`);
      if (s === 'sealit-gate' || s === 'sealit-flow') {
        assert.match(raw, /\/sealit init/, `Expected /sealit init stop-and-offer in ${s}`);
      }
    }

    const tracked = execFileSync('git', ['ls-files'], { cwd: REPO_ROOT, encoding: 'utf8' })
      .split('\n')
      .filter(Boolean);

    const forbiddenPrefixes = [
      '.agent/skills/impeccable/',
      '.agent/workbench/',
      '.agent/skills/sdlc/',
      '.agent/skills/sdlc-spec/',
      '.agent/skills/sdlc-adr/',
      '.agent/skills/sdlc-tdd/',
      '.agent/skills/sdlc-gate/',
      '.agent/skills/sdlc-flow/',
      '.agent/skills/sdlc-doctor/',
      '.agent/skills/sdlc-product/',
      '.agent/skills/sdlc-release/',
      '.agent/skills/sdlc-status/',
      '.agent/skills/sdlc-wiki/',
      '.claude/skills/',
      '.claude/agents/impeccable',
      '.claude/cowork/',
      '.cursor/skills/',
      '.cursor/agents/impeccable',
      '.cursor/rules/',
      '.github/skills/impeccable/',
      '.github/agents/impeccable',
      '.impeccable/',
      'wiki/',
      'docs/KANBAN.md',
      'docs/DECISION_MAP.md',
      'docs/ARCH_TRACE.md',
      '.github/workflows/enforce-branch-flow.yml',
      '.github/workflows/publish-wiki.yml',
      '.github/workflows/sdlc-quality-gate.yml'
    ];
    for (const t of tracked) {
      for (const bad of forbiddenPrefixes) {
        assert.equal(t === bad || t.startsWith(bad), false, `Forbidden legacy/mirrored file still tracked in git: ${t}`);
      }
    }
  });

  it('Invariant 4: Workflows enforce self-hosted runner policy, main-branch release receipt guard, and env-isolated tests', async () => {
    const qg = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/sealit-quality-gate.yml'), 'utf8').replace(/\r\n/g, '\n');
    const cfg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.agent/sealit-config.json'), 'utf8'));
    assert.match(cfg.ci.runsOn, /vars\.SEALIT_RUNS_ON/);
    assert.match(cfg.ci.runsOn, /vars\.SDLC_RUNS_ON/);
    assert.equal(qg.includes(`runs-on: ${cfg.ci.runsOn}`), true);
    assert.match(qg, /runner\.environment == 'github-hosted'/);
    assert.match(qg, /--branch "\$GITHUB_HEAD_REF"/);
    assert.match(qg, /SEALIT_RECEIPT_KEY: ci-dummy-test-key/);
    assert.match(qg, /git archive "origin\/\$BASE_REF"/);
    assert.match(qg, /allowed_signers/);
    assert.doesNotMatch(qg, /- name: Verify Env-Isolated Test Suite/);
    assert.equal((qg.match(/SEALIT_RECEIPT_KEY: ci-dummy-test-key/g) || []).length, 1);
    const { buildQualityGateWorkflow } = await import('../../.agent/scripts/lib/install.mjs');
    assert.equal(qg, buildQualityGateWorkflow({ runsOn: cfg.ci.runsOn, checkName: cfg.ci.checkName, repoRoot: REPO_ROOT }), 'repo workflow must equal the generator output');
    assert.ok(qg.indexOf('Restore Stryker Incremental Cache') > qg.indexOf('Install Dependencies'), 'Stryker cache restore must run after Install Dependencies');
    assert.ok(qg.indexOf('Save Stryker Incremental Cache') > qg.indexOf('Verify Universal Quality Gate'), 'Stryker cache save must run after gate passes');

    const rel = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/release.yml'), 'utf8').replace(/\r\n/g, '\n');
    const splitIdx = rel.indexOf('\n  publish-npm:');
    assert.ok(splitIdx > 0, 'release.yml must define a dedicated publish-npm job');
    const beforePublish = rel.slice(0, splitIdx);
    const publishJob = rel.slice(splitIdx);

    assert.equal(beforePublish.includes(`runs-on: ${cfg.ci.runsOn}`), true);
    assert.match(beforePublish, /runner\.environment == 'github-hosted'/);
    assert.match(beforePublish, /refs\/heads\/main/);
    assert.match(beforePublish, /sealit-engine\.mjs verify/);
    assert.match(beforePublish, /persist-credentials: false/);
    assert.match(beforePublish, /contents: write/);
    assert.match(beforePublish, /npm_published:\s*\$\{\{\s*steps\.version_check\.outputs\.npm_published\s*\}\}/);
    assert.match(beforePublish, /is_private:\s*\$\{\{\s*steps\.version_check\.outputs\.is_private\s*\}\}/);
    assert.doesNotMatch(beforePublish, /id-token: write/);
    assert.doesNotMatch(beforePublish, /npm publish/);
    assert.ok(beforePublish.indexOf('Pre-Install Receipt & Ledger Verification') > -1 && beforePublish.indexOf('Pre-Install Receipt & Ledger Verification') < beforePublish.indexOf('Install Dependencies'));
    assert.ok(beforePublish.indexOf('Restore Stryker Incremental Cache') > beforePublish.indexOf('Install Dependencies'));
    assert.ok(beforePublish.indexOf('Restore Stryker Incremental Cache') < beforePublish.indexOf('Verify Quality Gate'));
    assert.match(beforePublish, /Verify Develop Push Gate Status/);
    assert.match(beforePublish, /sealit-engine\.mjs test/);

    assert.match(publishJob, /needs: release/);
    assert.match(publishJob, /if:\s*needs\.release\.outputs\.npm_published == 'false' && needs\.release\.outputs\.is_private == 'false'/);
    assert.match(publishJob, /runs-on: ubuntu-latest/);
    assert.match(publishJob, /contents: read/);
    assert.match(publishJob, /id-token: write/);
    assert.match(publishJob, /refs\/heads\/main/);
    assert.match(publishJob, /persist-credentials: false/);
    assert.match(publishJob, /package-manager-cache: false/);
    assert.match(publishJob, /node-version: "24"/);
    assert.match(publishJob, /11\.5\.1/);
    assert.match(beforePublish, /hashFiles\('package-lock\.json'/);
    assert.match(publishJob, /npm publish --access public --provenance/);
    assert.match(publishJob, /\n  sync-docs:/);
    assert.match(publishJob, /event_type: 'sealit-release'/);
    assert.doesNotMatch(publishJob, /contents: write/);
    assert.doesNotMatch(publishJob, /registry-url:/);
    assert.doesNotMatch(rel, /NODE_AUTH_TOKEN|secrets\.NPM_TOKEN/);

    // Audit #10: Active docs/skills/specs never claim Audit Ledger is a Merkle tree or invoke unowned unscoped 'npx sealit'
    for (const docRel of ['README.md', 'PRODUCT.md', 'CONTRIBUTING.md', 'docs/PRD.md']) {
      const docTxt = fs.readFileSync(path.join(REPO_ROOT, docRel), 'utf8');
      assert.equal(/\bMerkle\b/i.test(docTxt), false, `Unexpected 'Merkle' terminology in ${docRel}`);
      assert.equal(/\bnpx\s+(?:--yes\s+|-y\s+)?sealit(?:\s|$)/.test(docTxt), false, `Unowned unscoped 'npx sealit' in ${docRel}`);
    }
  });

  it('Invariant 5: Read-only CLI commands never mutate process.env or dirty git status, and audit chain is intact', async () => {
    const envBefore = JSON.stringify(process.env);
    const statusBefore = execFileSync('git', ['status', '--porcelain'], { cwd: REPO_ROOT, encoding: 'utf8' });

    for (const args of [['help'], ['status', '--json'], ['doctor', '--json'], ['skill-audit', '--json'], ['verify', '--chain-only', '--json']]) {
      const res = await runCLI(args, null, REPO_ROOT);
      assert.equal(typeof res, 'object');
    }

    const statusAfter = execFileSync('git', ['status', '--porcelain'], { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.equal(statusAfter, statusBefore);
    assert.equal(JSON.stringify(process.env), envBefore);

    const chain = verifyAuditChain(REPO_ROOT);
    assert.equal(chain.valid, true, chain.error);
    assert.equal(chain.records[0]?.event, 'EPOCH_CHECKPOINT');
    assert.equal(chain.records[0]?.metadata?.frozen, true);
    const archivedReceipts = chain.records[0]?.metadata?.archivedGateReceiptsCount || 0;
    assert.ok(chain.gateReceiptsCount + archivedReceipts >= 40);
  });
});
