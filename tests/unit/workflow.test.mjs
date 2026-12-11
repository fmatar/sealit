import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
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
  it('emits language-appropriate toolchain setup steps strictly AFTER Verify Signed Stage 7 Gate Receipt', () => {
    const cases = [
      { lang: 'python', manifest: ['pyproject.toml', '[project]\nname="app"\n'], expected: ['actions/setup-python@v5', 'Install Python Dependencies'] },
      { lang: 'go', manifest: ['go.mod', 'module example.com/app\n'], expected: ['actions/setup-go@v5', 'go mod download'] },
      { lang: 'rust', manifest: ['Cargo.toml', '[package]\nname="app"\n'], expected: ['dtolnay/rust-toolchain@stable', 'cargo fetch'] },
      { lang: 'java', manifest: ['pom.xml', '<project/>'], expected: ['actions/setup-java@v4', 'temurin'] }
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
    assert.ok(content.includes('actions/setup-python@v5'));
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
    assert.ok(rsYaml.includes('taiki-e/install-action@cargo-llvm-cov'));
    assert.equal(rsYaml.includes('\n    env: evil'), false);

    // installCIWorkflow refuses symlinked .github/workflows directly
    const symRepo = makeTmpDir();
    const extDir = makeTmpDir();
    fs.mkdirSync(path.join(symRepo, '.github'), { recursive: true });
    fs.symlinkSync(extDir, path.join(symRepo, '.github/workflows'));
    assert.throws(() => installCIWorkflow({ repoRoot: symRepo }), /Path traversal refused|symlink/i);
  });
});
