import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildGitLabCIWorkflow,
  buildQualityGateWorkflow,
  installCIWorkflow,
  workflowNeedsUpgrade
} from '../../.agent/scripts/lib/workflow.mjs';

const cleanups = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()();
});

function makeTmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-wf-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('Ring 2: lib/workflow.mjs — Polyglot CI Workflow Generation & Pre-Install Receipt Security', () => {
  it('emits SHA-pinned language-appropriate toolchain setup steps strictly AFTER Verify Signed Stage 7 Gate Receipt', () => {
    const cases = [
      { lang: 'python', manifest: ['pyproject.toml', '[project]\nname="app"\n'], expected: ['actions/setup-python@a26af69be951a213d495a4c3e4e4022e16d87065 # v5', 'Install Python Dependencies'] },
      { lang: 'go', manifest: ['go.mod', 'module example.com/app\n'], expected: ['actions/setup-go@40f1582b2485089dde7abd97c1529aa768e1baff # v5', 'go mod download'] },
      { lang: 'rust', manifest: ['Cargo.toml', '[package]\nname="app"\n'], expected: ['dtolnay/rust-toolchain@e3de266d830a87de7ef0d2a8fd0427848d6e58f1 # stable', 'cargo fetch'] },
      { lang: 'java', manifest: ['pom.xml', '<project/>'], expected: ['actions/setup-java@cf277c60eb25467037889841efdb72551f06f6c3 # v4', 'temurin'] }
    ];

    for (const tc of cases) {
      const dir = makeTmpDir();
      fs.writeFileSync(path.join(dir, tc.manifest[0]), tc.manifest[1], 'utf8');
      const yaml = buildQualityGateWorkflow({ repoRoot: dir });

      const verifyIdx = yaml.indexOf('Verify Signed Stage 7 Gate Receipt');
      assert.ok(verifyIdx > 0, `Missing receipt verify step for ${tc.lang}`);
      assert.match(yaml, /package-manager-cache: false/, `Non-npm ${tc.lang} repo must disable setup-node cache`);
      assert.equal(yaml.includes('npm ci --no-audit'), false, `Pure ${tc.lang} repo should not emit npm ci`);
      assert.ok(yaml.includes('TRUSTED_GATE_DIR='), `Consumer ${tc.lang} workflow must extract trusted base engine`);

      for (const token of tc.expected) {
        const idx = yaml.indexOf(token);
        assert.ok(idx > verifyIdx, `Expected '${token}' strictly after pre-install receipt verification for ${tc.lang}`);
      }
    }
  });

  it('supports multi-language configs and installs/upgrades legacy workflows idempotently', () => {
    const dir = makeTmpDir();
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"poly"}\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'package-lock.json'), '{}\n', 'utf8');
    fs.mkdirSync(path.join(dir, '.agent'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.agent/sealit-config.json'),
      JSON.stringify({
        version: '0.1.0',
        modules: [
          { name: 'web', path: 'web', language: 'typescript', commands: { test: 'npm test' } },
          { name: 'ml', path: 'ml', language: 'python', commands: { test: 'pytest' } }
        ]
      }),
      'utf8'
    );

    const res = installCIWorkflow({ repoRoot: dir });
    assert.equal(res.installed, true);
    const content = fs.readFileSync(res.path, 'utf8');
    assert.ok(content.includes("cache: 'npm'"));
    assert.ok(content.includes('npm ci --no-audit --no-fund'));
    assert.match(content, /actions\/setup-python@[0-9a-f]{40} # v5/);
    assert.equal(workflowNeedsUpgrade(content, dir), false);

    // Second install without force skips cleanly
    assert.equal(installCIWorkflow({ repoRoot: dir }).skipped, true);

    // Legacy workflow triggers upgrade (including polyglot install before receipt verification)
    assert.equal(workflowNeedsUpgrade('node .agent/scripts/sdlc-engine.mjs gate --strict', dir), true);
    const badPolyOrder = content.replace('Verify Signed Stage 7 Gate Receipt', 'TEMP').replace('Setup Python Runtime', 'Verify Signed Stage 7 Gate Receipt').replace('TEMP', 'Setup Python Runtime');
    assert.equal(workflowNeedsUpgrade(badPolyOrder, dir), true);

    // Sanitizes control characters in runsOn and includes cargo-llvm-cov for Rust
    const rsDir = makeTmpDir();
    fs.writeFileSync(path.join(rsDir, 'Cargo.toml'), '[package]\nname="r"\n', 'utf8');
    const rsYaml = buildQualityGateWorkflow({ repoRoot: rsDir, runsOn: 'ubuntu-latest\n    env: evil' });
    assert.match(rsYaml, /taiki-e\/install-action@[0-9a-f]{40} # cargo-llvm-cov/);
    assert.equal(rsYaml.includes('\n    env: evil'), false);

    // installCIWorkflow refuses symlinked .github/workflows directly
    const symRepo = makeTmpDir();
    const extDir = makeTmpDir();
    fs.mkdirSync(path.join(symRepo, '.github'), { recursive: true });
    fs.symlinkSync(extDir, path.join(symRepo, '.github/workflows'));
    assert.throws(() => installCIWorkflow({ repoRoot: symRepo }), /Path traversal refused|symlink/i);
  });

  it('emits tamper-safe Stryker incremental cache restore/save strictly after receipt verification & install, and omits it for non-Stryker repos', () => {
    const plainDir = makeTmpDir();
    fs.writeFileSync(path.join(plainDir, 'package.json'), '{"name":"plain-app"}\n', 'utf8');
    const plainYaml = buildQualityGateWorkflow({ repoRoot: plainDir });
    assert.equal(plainYaml.includes('Restore Stryker Incremental Cache'), false);
    assert.equal(plainYaml.includes('Save Stryker Incremental Cache'), false);

    // Stryker detected via stryker.config.json
    const strykerDir = makeTmpDir();
    fs.writeFileSync(path.join(strykerDir, 'package.json'), '{"name":"stryker-app"}\n', 'utf8');
    fs.writeFileSync(path.join(strykerDir, 'stryker.config.json'), '{"incremental":true}\n', 'utf8');
    const strykerYaml = buildQualityGateWorkflow({ repoRoot: strykerDir });

    const verifyIdx = strykerYaml.indexOf('Verify Signed Stage 7 Gate Receipt');
    const installIdx = strykerYaml.indexOf('Install Dependencies');
    const cleanIdx = strykerYaml.indexOf('Clean Untrusted Stryker Cache');
    const restoreIdx = strykerYaml.indexOf('Restore Stryker Incremental Cache');
    const gateIdx = strykerYaml.indexOf('Verify Universal Quality Gate');
    const saveIdx = strykerYaml.indexOf('Save Stryker Incremental Cache');

    assert.ok(verifyIdx > 0 && installIdx > verifyIdx, 'Install must run after receipt verification');
    assert.ok(cleanIdx > installIdx && restoreIdx > cleanIdx && restoreIdx < gateIdx, 'Stryker cache clean & restore must run after install and before gate');
    assert.ok(saveIdx > gateIdx, 'Stryker cache save must run strictly after gate passes');

    // Bug 3: Verify step must use mktemp -d with EXIT trap (no shared fixed path) and NEVER fall back to PR-controlled .agent/scripts/sealit-engine.mjs
    const verifySection = strykerYaml.slice(verifyIdx, installIdx);
    assert.match(verifySection, /TRUSTED_DIR="\$\(mktemp -d\)"/);
    assert.match(verifySection, /trap 'rm -rf "\$TRUSTED_DIR"' EXIT/);
    assert.equal(verifySection.includes('sealit-trusted-verifier'), false);
    assert.equal(verifySection.includes('elif [ -f ".agent/scripts/sealit-engine.mjs" ]'), false);
    assert.equal(workflowNeedsUpgrade(strykerYaml.replace('TRUSTED_DIR="$(mktemp -d)"', 'TRUSTED_DIR="/tmp/sealit-trusted-verifier"'), strykerDir), true);

    // Track 3A: ci-workflow --provider gitlab generates hardened .gitlab-ci.yml with pre-install verify & mktemp -d
    const glDir = makeTmpDir();
    fs.writeFileSync(path.join(glDir, 'package.json'), '{"name":"gl-app"}\n', 'utf8');
    fs.writeFileSync(path.join(glDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n', 'utf8');
    const glRes = installCIWorkflow({ repoRoot: glDir, provider: 'gitlab' });
    assert.equal(glRes.installed, true);
    assert.equal(glRes.provider, 'gitlab');
    const glYaml = fs.readFileSync(path.join(glDir, '.gitlab-ci.yml'), 'utf8');
    assert.equal(glYaml, buildGitLabCIWorkflow({ repoRoot: glDir }));
    assert.ok(glYaml.indexOf('sealit-verify:') < glYaml.indexOf('sealit-gate:'));
    assert.match(glYaml, /TRUSTED_DIR="\$\(mktemp -d\)"/);
    assert.match(glYaml, /pnpm install --frozen-lockfile/);
    assert.equal(installCIWorkflow({ repoRoot: glDir, provider: 'gitlab' }).skipped, true);
    assert.throws(() => installCIWorkflow({ repoRoot: glDir, provider: 'jenkins' }), /Unsupported CI provider/);
    assert.match(strykerYaml, /uses: actions\/cache\/restore@[0-9a-f]{40} # v4/);
    assert.match(strykerYaml, /uses: actions\/cache\/save@[0-9a-f]{40} # v4/);
    assert.match(
      strykerYaml,
      /key: sealit-stryker-\$\{\{ runner\.os \}\}-\$\{\{ hashFiles\('package-lock\.json', 'pnpm-lock\.yaml', 'yarn\.lock', 'bun\.lock\*'\) \|\| 'nolock' \}\}-/
    );
    assert.match(strykerYaml, /if: github\.event_name == 'push' && \(github\.ref == 'refs\/heads\/develop' \|\| github\.ref == 'refs\/heads\/main'\)/);
    assert.equal(workflowNeedsUpgrade(strykerYaml, strykerDir), false);
    const unhashedCacheKeyYaml = strykerYaml.replaceAll(
      "${{ hashFiles('package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock*') || 'nolock' }}-",
      ''
    );
    assert.equal(workflowNeedsUpgrade(unhashedCacheKeyYaml, strykerDir), true);

    // Pre-verify cache restore triggers workflowNeedsUpgrade
    const badCacheOrder = strykerYaml
      .replace('Verify Signed Stage 7 Gate Receipt', 'TEMP_VERIFY')
      .replace('Restore Stryker Incremental Cache', 'Verify Signed Stage 7 Gate Receipt')
      .replace('TEMP_VERIFY', 'Restore Stryker Incremental Cache');
    assert.equal(workflowNeedsUpgrade(badCacheOrder, strykerDir), true);

    // Stryker detected via .agent/sealit-config.json mutation command (without stryker.config.json)
    const cfgStrykerDir = makeTmpDir();
    fs.writeFileSync(path.join(cfgStrykerDir, 'package.json'), '{"name":"cfg-stryker"}\n', 'utf8');
    fs.mkdirSync(path.join(cfgStrykerDir, '.agent'), { recursive: true });
    fs.writeFileSync(
      path.join(cfgStrykerDir, '.agent/sealit-config.json'),
      JSON.stringify({
        version: '0.1.0',
        modules: [{ name: 'root', path: '.', commands: { mutation: './node_modules/.bin/stryker run' } }]
      }),
      'utf8'
    );
    const cfgYaml = buildQualityGateWorkflow({ repoRoot: cfgStrykerDir });
    assert.ok(cfgYaml.includes('Restore Stryker Incremental Cache'));
    assert.ok(cfgYaml.includes('Save Stryker Incremental Cache'));
  });

  it('v0.0.5: supports trunk-only main/master repos, pnpm/yarn/bun install steps, Rust llvm-tools-preview, combined Python manifests, and YAML-quoted runsOn', () => {
    // Trunk-only master repo gates Enforce Branch Flow Policy on origin/develop and preserves --branch on trunk PRs
    const masterDir = makeTmpDir();
    fs.mkdirSync(path.join(masterDir, '.agent'), { recursive: true });
    fs.writeFileSync(path.join(masterDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n', 'utf8');
    fs.writeFileSync(path.join(masterDir, 'package.json'), JSON.stringify({ name: 'p' }), 'utf8');
    fs.writeFileSync(path.join(masterDir, 'Cargo.toml'), '[package]\nname="r"\n', 'utf8');
    fs.writeFileSync(path.join(masterDir, 'pyproject.toml'), '[project]\nname="py"\n', 'utf8');
    fs.writeFileSync(path.join(masterDir, 'requirements.txt'), 'pytest\n', 'utf8');
    fs.writeFileSync(
      path.join(masterDir, '.agent/sealit-config.json'),
      JSON.stringify({
        version: '0.1.0',
        modules: [
          { name: 'js', path: '.', language: 'javascript', commands: {}, thresholds: {} },
          { name: 'rs', path: '.', language: 'rust', commands: {}, thresholds: {} },
          { name: 'py', path: '.', language: 'python', commands: {}, thresholds: {} }
        ]
      }),
      'utf8'
    );
    const yml = buildQualityGateWorkflow({ repoRoot: masterDir, runsOn: 'ubuntu:24.04 # custom' });
    assert.match(yml, /git show-ref --verify --quiet refs\/remotes\/origin\/develop/);
    assert.match(yml, /pnpm\/action-setup@[0-9a-f]{40} # v4\n\s+with:\n\s+version: 9/);
    assert.match(yml, /pnpm install --frozen-lockfile/);
    // When packageManager is present in package.json, pnpm/action-setup omits hardcoded version
    fs.writeFileSync(path.join(masterDir, 'package.json'), JSON.stringify({ name: 'p', packageManager: 'pnpm@10.0.0' }), 'utf8');
    assert.doesNotMatch(buildQualityGateWorkflow({ repoRoot: masterDir }), /pnpm\/action-setup@[0-9a-f]{40} # v4\n\s+with:/);
    assert.match(yml, /llvm-tools-preview/);
    assert.match(yml, /pip install -e/);
    assert.match(yml, /pip install -r requirements\.txt/);
    assert.match(yml, /runs-on: "ubuntu:24\.04 # custom"/);

    // Yarn & Bun detection
    const yarnDir = makeTmpDir();
    fs.writeFileSync(path.join(yarnDir, 'yarn.lock'), '', 'utf8');
    fs.writeFileSync(path.join(yarnDir, 'package.json'), JSON.stringify({ name: 'y' }), 'utf8');
    assert.match(buildQualityGateWorkflow({ repoRoot: yarnDir }), /yarn install --frozen-lockfile/);

    const bunDir = makeTmpDir();
    fs.writeFileSync(path.join(bunDir, 'bun.lock'), '', 'utf8');
    fs.writeFileSync(path.join(bunDir, 'package.json'), JSON.stringify({ name: 'b' }), 'utf8');
    assert.match(buildQualityGateWorkflow({ repoRoot: bunDir }), /oven-sh\/setup-bun/);
    assert.match(buildQualityGateWorkflow({ repoRoot: bunDir }), /bun install --frozen-lockfile/);
  });

  it('Track 3A & SEC-04: buildGitLabCIWorkflow enforces fork MR guard, scrubs HMAC secrets inside sealit-gate script, and fails closed on fetch', () => {
    const glDir = makeTmpDir();
    fs.writeFileSync(path.join(glDir, 'package.json'), JSON.stringify({ name: 'gl-app' }), 'utf8');
    const glYaml = buildGitLabCIWorkflow({ repoRoot: glDir });
    assert.match(glYaml, /sealit-verify:/);
    assert.match(glYaml, /sealit-gate:/);
    assert.match(glYaml, /CI_MERGE_REQUEST_SOURCE_PROJECT_ID/);
    assert.match(glYaml, /unset SEALIT_RECEIPT_KEY SDLC_RECEIPT_KEY/);
    assert.match(glYaml, /export SEALIT_RECEIPT_KEY="ci-dummy" SDLC_RECEIPT_KEY="ci-dummy"/);
    assert.doesNotMatch(glYaml, /git fetch origin .* \|\| true/);

    const installed = installCIWorkflow({ repoRoot: glDir, provider: 'gitlab', force: true });
    assert.equal(installed.installed, true);
    assert.equal(installed.upgraded, false);
    assert.equal(fs.existsSync(path.join(glDir, '.gitlab-ci.yml')), true);
    // Second install without force skips cleanly; force upgrades cleanly; provider is case-insensitive
    const glSkip = installCIWorkflow({ repoRoot: glDir, provider: 'GitLab', force: false });
    assert.equal(glSkip.skipped, true);
    assert.equal(glSkip.installed, false);
    const glUp = installCIWorkflow({ repoRoot: glDir, provider: 'gitlab', force: true });
    assert.equal(glUp.upgraded, true);

    // GitLab package manager detection across pnpm, yarn, and npm
    for (const [lockfile, expectedCmd] of [
      ['pnpm-lock.yaml', 'corepack enable && pnpm install --frozen-lockfile'],
      ['yarn.lock', 'corepack enable && yarn install --frozen-lockfile'],
      ['package-lock.json', 'npm ci --no-audit --no-fund']
    ]) {
      const pmDir = makeTmpDir();
      fs.writeFileSync(path.join(pmDir, 'package.json'), JSON.stringify({ name: 'pm-gl' }), 'utf8');
      fs.writeFileSync(path.join(pmDir, lockfile), '', 'utf8');
      assert.ok(buildGitLabCIWorkflow({ repoRoot: pmDir }).includes(expectedCmd), `Expected ${expectedCmd} for ${lockfile}`);
    }
  });

  it('O10 & O7: pins all GitHub Actions uses: directives to 40-char commit SHAs across generators + repo workflows, emits polyglot GitLab toolchains, and points fork PRs to sealit fork-pr', () => {
    const allLangsYaml = buildQualityGateWorkflow({ languages: ['javascript', 'python', 'go', 'rust', 'java'] });
    assert.match(allLangsYaml, /sealit fork-pr/);
    const usesMatches = [...allLangsYaml.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)].map((m) => m[1]);
    assert.ok(usesMatches.length >= 6);
    for (const ref of usesMatches) {
      assert.match(ref, /^[^@]+@[0-9a-f]{40}$/, `Expected 40-hex commit SHA pin on action '${ref}'`);
    }

    const wfDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.github/workflows');
    for (const name of fs.readdirSync(wfDir).filter((f) => f.endsWith('.yml'))) {
      const raw = fs.readFileSync(path.join(wfDir, name), 'utf8');
      for (const m of raw.matchAll(/^\s*(?:-\s*)?uses:\s*([^\s#]+)/gm)) {
        assert.match(m[1], /^[^@]+@[0-9a-f]{40}$/, `Unpinned GitHub Action '${m[1]}' in .github/workflows/${name}`);
      }
    }

    // Polyglot GitLab CI setup strictly inside sealit-gate (never before sealit-verify)
    const polyGlDir = makeTmpDir();
    fs.writeFileSync(path.join(polyGlDir, 'pyproject.toml'), '[project]\nname="p"\n', 'utf8');
    fs.writeFileSync(path.join(polyGlDir, 'go.mod'), 'module example.com/p\n', 'utf8');
    fs.writeFileSync(path.join(polyGlDir, 'Cargo.toml'), '[package]\nname="p"\n', 'utf8');
    fs.writeFileSync(path.join(polyGlDir, 'pom.xml'), '<project/>\n', 'utf8');
    const polyGl = buildGitLabCIWorkflow({ repoRoot: polyGlDir, languages: ['python', 'go', 'rust', 'java'] });
    assert.match(polyGl, /sealit fork-pr/);
    const gateStart = polyGl.indexOf('sealit-gate:');
    const verifyBlock = polyGl.slice(0, gateStart);
    const gateBlock = polyGl.slice(gateStart);
    assert.doesNotMatch(verifyBlock, /python3|cargo|rust-clippy|openjdk|go mod/);
    assert.match(gateBlock, /python3/);
    assert.match(gateBlock, /go mod download/);
    assert.match(gateBlock, /apk add --no-cache [^\n]*\brust\b[^\n]*\bcargo\b[^\n]*\brust-clippy\b/);
    assert.match(gateBlock, /command -v cargo-llvm-cov[^\n]*cargo install cargo-llvm-cov --locked/);
    assert.match(gateBlock, /cargo fetch/);
    assert.match(gateBlock, /openjdk21/);
  });

  it('MIN-1: workflowNeedsUpgrade detects unpinned tags on all Sealit-managed polyglot & Stryker steps while preserving user-appended custom steps', () => {
    const strykerPolyDir = makeTmpDir();
    fs.writeFileSync(path.join(strykerPolyDir, 'package.json'), JSON.stringify({ name: 'sp' }), 'utf8');
    fs.writeFileSync(path.join(strykerPolyDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n', 'utf8');
    fs.writeFileSync(path.join(strykerPolyDir, 'stryker.config.json'), '{}\n', 'utf8');
    const pinnedPoly = buildQualityGateWorkflow({
      repoRoot: strykerPolyDir,
      languages: ['javascript', 'python', 'go', 'rust', 'java']
    });
    assert.equal(workflowNeedsUpgrade(pinnedPoly, strykerPolyDir), false);
    assert.equal(
      workflowNeedsUpgrade(`${pinnedPoly}      - uses: ruby/setup-ruby@v1\n`, strykerPolyDir),
      false,
      'User-appended custom tag-pinned step must not trigger workflow regeneration'
    );
    assert.equal(
      workflowNeedsUpgrade(`${pinnedPoly}      - name: Custom Post-Gate Step\n        uses: actions/setup-python@v5\n`, strykerPolyDir),
      false,
      'User-appended named custom step must not trigger workflow regeneration'
    );
    assert.equal(
      workflowNeedsUpgrade(`${pinnedPoly}      # - name: Setup Python Runtime\n      - uses: ruby/setup-ruby@v1\n`, strykerPolyDir),
      false,
      'Commented step header before custom step must not trigger workflow regeneration'
    );
    assert.equal(
      workflowNeedsUpgrade(pinnedPoly.replace(/actions\/setup-python@[0-9a-f]{40} # v5/, `actions/setup-python@${'a'.repeat(39)}`), strykerPolyDir),
      true,
      'Truncated 39-hex action ref must require upgrade'
    );
    assert.equal(
      workflowNeedsUpgrade(pinnedPoly.replace(/actions\/setup-python@[0-9a-f]{40} # v5/, `actions/setup-python@${'a'.repeat(41)}`), strykerPolyDir),
      true,
      'Overlong 41-hex action ref must require upgrade'
    );

    for (const [label, pattern, unpinnedReplacement] of [
      ['Checkout Code (@main)', /actions\/checkout@[0-9a-f]{40} # v7/, 'actions/checkout@main'],
      ['Setup Node.js Runtime (@main)', /actions\/setup-node@[0-9a-f]{40} # v7/, 'actions/setup-node@main'],
      ['Restore Stryker Incremental Cache', /actions\/cache\/restore@[0-9a-f]{40} # v4/, 'actions/cache/restore@v4'],
      ['Save Stryker Incremental Cache', /actions\/cache\/save@[0-9a-f]{40} # v4/, 'actions/cache/save@v4'],
      ['Setup pnpm', /pnpm\/action-setup@[0-9a-f]{40} # v4/, 'pnpm/action-setup@v4'],
      ['Setup Python Runtime', /actions\/setup-python@[0-9a-f]{40} # v5/, 'actions/setup-python@v5'],
      ['Setup Go Runtime', /actions\/setup-go@[0-9a-f]{40} # v5/, 'actions/setup-go@v5'],
      ['Setup Rust Toolchain', /dtolnay\/rust-toolchain@[0-9a-f]{40} # stable/, 'dtolnay/rust-toolchain@stable'],
      ['Install Rust Coverage Tool', /taiki-e\/install-action@[0-9a-f]{40} # cargo-llvm-cov/, 'taiki-e/install-action@cargo-llvm-cov'],
      ['Setup Java Runtime', /actions\/setup-java@[0-9a-f]{40} # v4/, 'actions/setup-java@v4']
    ]) {
      const degraded = pinnedPoly.replace(pattern, unpinnedReplacement);
      assert.notEqual(degraded, pinnedPoly, `Failed to construct unpinned fixture for ${label}`);
      assert.equal(workflowNeedsUpgrade(degraded, strykerPolyDir), true, `Expected unpinned '${label}' step to require upgrade`);
    }

    const bunDir = makeTmpDir();
    fs.writeFileSync(path.join(bunDir, 'package.json'), JSON.stringify({ name: 'b' }), 'utf8');
    fs.writeFileSync(path.join(bunDir, 'bun.lock'), '', 'utf8');
    const pinnedBun = buildQualityGateWorkflow({ repoRoot: bunDir, languages: ['javascript'] });
    assert.equal(workflowNeedsUpgrade(pinnedBun, bunDir), false);
    assert.equal(
      workflowNeedsUpgrade(pinnedBun.replace(/oven-sh\/setup-bun@[0-9a-f]{40} # v2/, 'oven-sh/setup-bun@v2'), bunDir),
      true,
      "Expected unpinned 'Setup Bun' step to require upgrade"
    );
  });

  it('v0.4.0: fetches refs/notes/sealit in GitHub/GitLab CI, syncs notes in pre-push hook, and caches .agent/.cache/gate-cache.json for tree-hash gate reuse', async () => {
    const { buildManagedHookBlock } = await import('../../.agent/scripts/lib/hooks.mjs');
    const dir = makeTmpDir();
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"stryker-notes"}\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'stryker.config.json'), '{"incremental":true}\n', 'utf8');

    const ghYaml = buildQualityGateWorkflow({ repoRoot: dir });
    assert.match(ghYaml, /refs\/notes\/sealit:refs\/notes\/sealit/);
    assert.match(ghYaml, /\.agent\/\.cache\/gate-cache\.json/);
    assert.doesNotMatch(ghYaml, /gate --no-cache/);
    assert.match(ghYaml, /\bgate\b/);

    const glYaml = buildGitLabCIWorkflow({ repoRoot: dir });
    assert.match(glYaml, /refs\/notes\/sealit:refs\/notes\/sealit/);
    assert.doesNotMatch(glYaml, /gate --no-cache/);

    const prePushHook = buildManagedHookBlock('pre-push');
    assert.match(prePushHook, /SEALIT_NOTES_SYNCING/);
    assert.match(prePushHook, /refs\/notes\/sealit:refs\/notes\/sealit/);
  });
});
