import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_CI_RUNS_ON,
  DEFAULT_QUALITY_GATE_CHECK,
  PYTHON_STDLIB_LCOV_SCRIPT,
  cloneCheckWorkspace,
  detectStack,
  detectWorkspaceModules,
  extractAddedLineNumbers,
  generateConfig,
  generateLineMutants,
  isNestedCheckBlocked,
  migrateConfigObject,
  normalizeZeroConfigNodeCmd,
  resolvePythonBin,
  upgradeConfigToV010
} from '../../.agent/scripts/lib/stack.mjs';

const cleanups = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()();
});

function makeTmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-stack-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('Ring 0: lib/stack.mjs — Polyglot Stack Detection & Config Migration', () => {
  it('detects JS/TS package managers, runners (vitest/jest/c8/node), and test roots', () => {
    const vitestDir = makeTmpDir();
    fs.writeFileSync(path.join(vitestDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n', 'utf8');
    fs.writeFileSync(path.join(vitestDir, 'tsconfig.json'), '{}', 'utf8');
    fs.writeFileSync(
      path.join(vitestDir, 'package.json'),
      JSON.stringify({
        name: 'v-app',
        devDependencies: { typescript: '^5.0.0', vitest: '^2.0.0', '@vitest/coverage-v8': '^2.0.0' },
        scripts: { lint: 'eslint .', build: 'tsc' }
      }),
      'utf8'
    );
    const vStack = detectStack(vitestDir);
    assert.equal(vStack.language, 'typescript');
    assert.equal(vStack.commands.lint, 'pnpm run lint');
    assert.equal(vStack.commands.build, 'pnpm run build');
    assert.equal(vStack.commands.test, './node_modules/.bin/vitest run');
    assert.match(vStack.commands.coverage, /vitest run --coverage/);
    assert.equal(vStack.thresholds.diffCoverage, 85);

    const jestDir = makeTmpDir();
    fs.writeFileSync(path.join(jestDir, 'yarn.lock'), '# yarn\n', 'utf8');
    fs.writeFileSync(path.join(jestDir, 'package.json'), JSON.stringify({ devDependencies: { jest: '^29.0.0' } }), 'utf8');
    const jStack = detectStack(jestDir);
    assert.equal(jStack.language, 'javascript');
    assert.equal(jStack.commands.test, './node_modules/.bin/jest');
    assert.match(jStack.commands.coverage, /jest --coverage/);

    const c8Dir = makeTmpDir();
    fs.writeFileSync(path.join(c8Dir, 'bun.lock'), '', 'utf8');
    fs.writeFileSync(path.join(c8Dir, 'package.json'), JSON.stringify({ scripts: { test: 'node test.js' }, devDependencies: { c8: '^10.0.0' } }), 'utf8');
    const cStack = detectStack(c8Dir);
    assert.equal(cStack.commands.test, 'bun run test');
    assert.match(cStack.commands.coverage, /c8 --reporter=lcov --reports-dir=coverage bun run test/);

    const nodeDir = makeTmpDir();
    fs.mkdirSync(path.join(nodeDir, 'test'), { recursive: true });
    fs.writeFileSync(path.join(nodeDir, 'package.json'), JSON.stringify({ name: 'plain' }), 'utf8');
    const nStack = detectStack(nodeDir);
    assert.match(nStack.commands.test, /"test\/\*\*\/\*\.test\.\*"/);
    assert.match(nStack.commands.coverage, /"test\/\*\*\/\*\.test\.\*"/);
  });

  it('detects Rust (cargo llvm-cov), Go, Python, Java (Maven/Gradle), and generic fallback', () => {
    const rsDir = makeTmpDir();
    fs.writeFileSync(path.join(rsDir, 'Cargo.toml'), '[package]\nname="demo"\n', 'utf8');
    const rs = detectStack(rsDir);
    assert.equal(rs.language, 'rust');
    assert.equal(rs.commands.coverage, 'cargo llvm-cov --lcov --output-path coverage/lcov.info');
    assert.equal(rs.commands.coverageFile, 'coverage/lcov.info');

    const goDir = makeTmpDir();
    fs.writeFileSync(path.join(goDir, 'go.mod'), 'module example.com/demo\n', 'utf8');
    assert.equal(detectStack(goDir).language, 'go');

    const pyDir = makeTmpDir();
    fs.writeFileSync(path.join(pyDir, 'pyproject.toml'), '[project]\nname="demo"\n', 'utf8');
    assert.equal(detectStack(pyDir).language, 'python');

    const mvnDir = makeTmpDir();
    fs.writeFileSync(path.join(mvnDir, 'pom.xml'), '<project/>', 'utf8');
    assert.equal(detectStack(mvnDir).commands.coverageFile, 'target/site/jacoco/jacoco.xml');

    const grDir = makeTmpDir();
    fs.writeFileSync(path.join(grDir, 'build.gradle.kts'), '', 'utf8');
    assert.equal(detectStack(grDir).commands.coverageFile, 'build/reports/jacoco/test/jacocoTestReport.xml');

    const genDir = makeTmpDir();
    const gen = generateConfig(genDir);
    assert.equal(gen.modules[0].language, 'generic');
    assert.equal(gen.modules[0].thresholds.diffCoverage, null);
    assert.equal(gen.ci.checkName, DEFAULT_QUALITY_GATE_CHECK);
  });

  it('migrates and upgrades legacy v0 config objects cleanly', () => {
    assert.equal(migrateConfigObject(null).config, null);
    assert.equal(upgradeConfigToV010(null), null);

    const legacy = {
      version: '0.0.1',
      gates: { minDiffCoverage: 90, minMutationScore: 70 },
      testing: { testCommand: 'npm test', coverageCommand: 'npm run cov', mutationCommand: './node_modules/.bin/stryker run' },
      ci: { runsOn: "${{ vars.SDLC_RUNS_ON || 'ubuntu-latest' }}" },
      modules: [{ name: 'root', path: '.', language: 'javascript' }]
    };
    const mig = migrateConfigObject(legacy);
    assert.equal(mig.migrated, true);
    assert.equal(mig.warnings.length, 2);
    assert.equal(mig.config.modules[0].thresholds.diffCoverage, 90);
    assert.equal(mig.config.modules[0].thresholds.mutationScore, 70);

    const upgraded = upgradeConfigToV010(legacy);
    assert.equal(upgraded.version, '0.1.0');
    assert.equal(upgraded.ci.runsOn, DEFAULT_CI_RUNS_ON);
    assert.equal(upgraded.ci.checkName, DEFAULT_QUALITY_GATE_CHECK);
    assert.equal(upgraded.gates, undefined);
  });

  it('auto-discovers npm/pnpm, Cargo, and go.work workspace monorepo modules with unique names', () => {
    // 1. pnpm-workspace.yaml + package.json workspaces with colliding basenames (apps/web + packages/web), ignored/traversal/trailing-slash patterns
    const pnpmMono = makeTmpDir();
    fs.writeFileSync(path.join(pnpmMono, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n', 'utf8');
    fs.writeFileSync(path.join(pnpmMono, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*/' # comment\n  - 'apps/*'\n  - '!packages/ignored'\n  - '../escape'\n  - '.'\nother:\n  - 'not-packages/*'\n", 'utf8');
    fs.writeFileSync(path.join(pnpmMono, 'package.json'), JSON.stringify({ name: 'mono', private: true, workspaces: { packages: ['packages/*'] } }), 'utf8');
    for (const rel of ['apps/web', 'packages/api', 'packages/web']) {
      fs.mkdirSync(path.join(pnpmMono, rel), { recursive: true });
      fs.writeFileSync(path.join(pnpmMono, rel, 'package.json'), JSON.stringify({ name: rel, scripts: { test: 'node --test', lint: 'eslint .' } }), 'utf8');
    }
    const pnpmCfg = generateConfig(pnpmMono);
    assert.equal(pnpmCfg.modules.length, 3);
    assert.deepEqual(pnpmCfg.modules.map((m) => m.path), ['apps/web', 'packages/api', 'packages/web']);
    assert.equal(new Set(pnpmCfg.modules.map((m) => m.name)).size, 3, 'duplicate basenames must get distinct module names');
    assert.equal(pnpmCfg.modules[0].commands.test, 'pnpm test', 'workspace members inherit root pnpm lockfile');
    assert.equal(pnpmCfg.modules[0].commands.lint, 'pnpm run lint');

    // Yarn & Bun root lockfiles propagate parentPm to workspace members
    for (const [lockfile, expectedTest] of [['yarn.lock', 'yarn test'], ['bun.lock', 'bun run test']]) {
      const pmMono = makeTmpDir();
      fs.writeFileSync(path.join(pmMono, lockfile), '', 'utf8');
      fs.writeFileSync(path.join(pmMono, 'package.json'), JSON.stringify({ name: 'pm', workspaces: ['pkgs/*'] }), 'utf8');
      fs.mkdirSync(path.join(pmMono, 'pkgs/a'), { recursive: true });
      fs.writeFileSync(path.join(pmMono, 'pkgs/a/package.json'), JSON.stringify({ name: 'a', scripts: { test: 'echo ok' } }), 'utf8');
      const mods = detectWorkspaceModules(pmMono);
      assert.equal(mods.length, 1);
      assert.equal(mods[0].commands.test, expectedTest);
    }

    // 2. Cargo workspace followed by another TOML section + symlinked crate ignored
    const rsMono = makeTmpDir();
    fs.writeFileSync(path.join(rsMono, 'Cargo.toml'), '[workspace]\nmembers = ["crates/*"]\n\n[profile.release]\nmembers = ["fake/*"]\n', 'utf8');
    for (const c of ['crates/core', 'crates/cli']) {
      fs.mkdirSync(path.join(rsMono, c), { recursive: true });
      fs.writeFileSync(path.join(rsMono, c, 'Cargo.toml'), `[package]\nname="${path.basename(c)}"\n`, 'utf8');
    }
    const outsideCrate = makeTmpDir();
    fs.writeFileSync(path.join(outsideCrate, 'Cargo.toml'), '[package]\nname="evil"\n', 'utf8');
    fs.symlinkSync(outsideCrate, path.join(rsMono, 'crates/sym'));
    const rsMods = detectWorkspaceModules(rsMono);
    assert.deepEqual(rsMods.map((m) => m.path), ['crates/cli', 'crates/core']);
    assert.ok(rsMods.every((m) => m.language === 'rust'));

    // 3. Go workspace (go.work) with both use (...) block and single-line use ./svc-c
    const goMono = makeTmpDir();
    fs.writeFileSync(path.join(goMono, 'go.work'), 'go 1.22\n\nuse (\n  ./svc-a\n  ./svc-b // comment\n)\nuse ./svc-c\n', 'utf8');
    for (const g of ['svc-a', 'svc-b', 'svc-c']) {
      fs.mkdirSync(path.join(goMono, g), { recursive: true });
      fs.writeFileSync(path.join(goMono, g, 'go.mod'), `module example.com/${g}\n`, 'utf8');
    }
    const goMods = detectWorkspaceModules(goMono);
    assert.deepEqual(goMods.map((m) => m.path), ['svc-a', 'svc-b', 'svc-c']);
    assert.ok(goMods.every((m) => m.language === 'go'));

    // 4. Recursive globstar ** workspace patterns discover nested packages and skip symlinks/node_modules/dotfiles
    const deepMono = makeTmpDir();
    fs.writeFileSync(path.join(deepMono, 'package.json'), JSON.stringify({ name: 'deep', workspaces: ['packages/**'] }), 'utf8');
    for (const rel of ['packages/a', 'packages/group/api', 'packages/group/sub/worker', 'packages/node_modules/skip', 'packages/.hidden']) {
      fs.mkdirSync(path.join(deepMono, rel), { recursive: true });
      fs.writeFileSync(path.join(deepMono, rel, 'package.json'), JSON.stringify({ name: rel, scripts: { test: 'node --test' } }), 'utf8');
    }
    const symTarget = makeTmpDir();
    fs.writeFileSync(path.join(symTarget, 'package.json'), JSON.stringify({ name: 'sym-outside' }), 'utf8');
    fs.symlinkSync(symTarget, path.join(deepMono, 'packages/group/sym'));
    const deepMods = detectWorkspaceModules(deepMono);
    assert.deepEqual(deepMods.map((m) => m.path), ['packages/a', 'packages/group/api', 'packages/group/sub/worker']);
  });

  it('v0.3.0: generateLineMutants mutates changed executable lines safely across JS/TS, Python, and Go, skips strings/comments, and enforces maxMutants cap', async () => {
    const { execFileSync } = await import('node:child_process');
    const tsSrc = [
      '// header comment',
      'import { helper } from "./h.js";',
      'export function charge(amount, active) {',
      '  const label = "a === b && true + 1"; // inline === comment',
      '  if (amount > 0 && active === true) {',
      '    return amount * 2;',
      '  }',
      '  return 42;',
      '}'
    ].join('\n');

    const tsRes = generateLineMutants('src/billing.ts', tsSrc, [1, 2, 4, 5, 6, 8], { maxMutants: 60 });
    assert.equal(tsRes.budgetExhausted, false);
    assert.equal(tsRes.mutants.some((m) => m.line === 1 || m.line === 2 || m.line === 4), false, 'must not mutate comments, imports, or string literals');
    assert.ok(tsRes.mutants.some((m) => m.line === 5 && m.mutator === 'ConditionalExpression' && m.replacement === 'true'));
    assert.ok(tsRes.mutants.some((m) => m.line === 5 && m.mutator === 'EqualityOperator'));
    assert.ok(tsRes.mutants.some((m) => m.line === 5 && m.mutator === 'LogicalOperator'));
    assert.ok(tsRes.mutants.some((m) => m.line === 6 && m.mutator === 'ArithmeticOperator'));
    assert.ok(tsRes.mutants.some((m) => m.line === 8 && m.mutator === 'NumericLiteral' && m.replacement === '0'));

    // Cap enforcement sets budgetExhausted: true
    const capped = generateLineMutants('src/billing.ts', tsSrc, [5, 6, 8], { maxMutants: 2 });
    assert.equal(capped.mutants.length, 2);
    assert.equal(capped.budgetExhausted, true);

    // Python and Go syntax-safe mutations (including Python inline # comment)
    const pyRes = generateLineMutants('billing.py', 'def ok(x, flag):\n    if x >= 10 and flag: # inline == comment\n        return True\n    return False\n', [2, 3]);
    assert.ok(pyRes.mutants.some((m) => m.line === 2 && m.mutator === 'ConditionalExpression' && m.replacement === 'True'));
    assert.ok(pyRes.mutants.some((m) => m.line === 2 && m.mutator === 'LogicalOperator' && m.mutatedContent.includes('# inline == comment')));
    assert.equal(pyRes.mutants.some((m) => m.line === 2 && m.replacement === '!='), false);
    assert.ok(pyRes.mutants.some((m) => m.line === 3 && m.mutator === 'BooleanLiteral' && m.replacement === 'False'));

    const goRes = generateLineMutants('calc.go', 'package calc\nfunc Check(x int) int {\n\tif err := f(); err != nil {\n\t\treturn 0\n\t}\n\tif x > 0 {\n\t\treturn x - 1\n\t}\n\treturn 0\n}\n', [3, 4, 6, 7]);
    assert.equal(goRes.mutants.some((m) => m.line === 3 && m.mutator === 'ConditionalExpression'), false, 'Go init-statement if must not replace whole header with bool');
    assert.ok(goRes.mutants.some((m) => m.line === 3 && m.mutator === 'EqualityOperator' && m.replacement === '=='));
    assert.ok(goRes.mutants.some((m) => m.line === 4 && m.mutator === 'NumericLiteral' && m.replacement === '1'));
    assert.ok(goRes.mutants.some((m) => m.line === 6 && m.mutator === 'ConditionalExpression'));
    assert.ok(goRes.mutants.some((m) => m.line === 7 && m.mutator === 'ArithmeticOperator' && m.replacement === '+'));

    // CRLF preservation, escaped quotes, ==, !==, <=, <, ||, +
    const crlfSrc = 'const s = "escaped \\" === quote";\r\nif (a !== b || c <= 5 || d < 3 || e == 1) {\r\n  return c + d;\r\n}\r\n';
    const crlfRes = generateLineMutants('src/ops.js', crlfSrc);
    assert.equal(crlfRes.mutants.some((m) => m.line === 1), false, 'escaped quote string must not mutate');
    assert.ok(crlfRes.mutants.every((m) => m.mutatedContent.includes('\r\n')), 'must preserve CRLF line endings');
    assert.ok(crlfRes.mutants.some((m) => m.replacement === '==='));
    assert.ok(crlfRes.mutants.some((m) => m.replacement === '&&'));
    assert.ok(crlfRes.mutants.some((m) => m.replacement === '>'));
    assert.ok(crlfRes.mutants.some((m) => m.replacement === '>='));
    assert.ok(crlfRes.mutants.some((m) => m.replacement === '!='));
    assert.ok(crlfRes.mutants.some((m) => m.line === 3 && m.replacement === '-'));

    // Zero-dependency Python stdlib LCOV tracer emits hit and missed DA lines
    const pyCovDir = makeTmpDir();
    fs.writeFileSync(path.join(pyCovDir, 'calc.py'), 'def classify(x):\n    if x > 0:\n        return "pos"\n    return "nonpos"\n', 'utf8');
    fs.writeFileSync(
      path.join(pyCovDir, 'test_calc.py'),
      'import unittest\nfrom calc import classify\nclass T(unittest.TestCase):\n    def test_pos(self):\n        self.assertEqual(classify(5), "pos")\n',
      'utf8'
    );
    fs.writeFileSync(path.join(pyCovDir, '.sealit-pycov.py'), PYTHON_STDLIB_LCOV_SCRIPT, 'utf8');
    const pyBin = resolvePythonBin();
    assert.ok(pyBin, 'expected python3 or python binary on test runner');
    execFileSync(pyBin.file, [...pyBin.prefixArgs, '.sealit-pycov.py'], { cwd: pyCovDir, stdio: 'pipe' });
    const lcov = fs.readFileSync(path.join(pyCovDir, 'coverage/lcov.info'), 'utf8');
    assert.match(lcov, /SF:.*calc\.py/);
    assert.match(lcov, /DA:3,1/);
    assert.match(lcov, /DA:4,0/);
    execFileSync(pyBin.file, [...pyBin.prefixArgs, '.sealit-pycov.py', '--test-only'], { cwd: pyCovDir, stdio: 'pipe' });

    // cloneCheckWorkspace preserves nested src/reports, symlinks nested packages/*/node_modules, keeps relative symlinks verbatim, and skips root coverage
    fs.mkdirSync(path.join(pyCovDir, 'node_modules/pkg'), { recursive: true });
    fs.writeFileSync(path.join(pyCovDir, 'node_modules/pkg/index.js'), 'export default 1;\n', 'utf8');
    fs.mkdirSync(path.join(pyCovDir, 'packages/sub/node_modules/subpkg'), { recursive: true });
    fs.writeFileSync(path.join(pyCovDir, 'packages/sub/node_modules/subpkg/index.js'), 'export default 2;\n', 'utf8');
    fs.mkdirSync(path.join(pyCovDir, 'src/reports'), { recursive: true });
    fs.writeFileSync(path.join(pyCovDir, 'src/reports/ledger.js'), 'export const x = 1;\n', 'utf8');
    fs.symlinkSync('./reports/ledger.js', path.join(pyCovDir, 'src/alias.js'));
    const cloned = cloneCheckWorkspace(pyCovDir);
    cleanups.push(() => fs.rmSync(cloned, { recursive: true, force: true }));
    assert.equal(fs.lstatSync(path.join(cloned, 'node_modules')).isSymbolicLink(), true);
    assert.equal(fs.lstatSync(path.join(cloned, 'packages/sub/node_modules')).isSymbolicLink(), true);
    assert.equal(fs.existsSync(path.join(cloned, 'src/reports/ledger.js')), true, 'nested src/reports source dir must not be stripped');
    assert.equal(fs.readlinkSync(path.join(cloned, 'src/alias.js')).replace(/\\/g, '/'), './reports/ledger.js', 'relative symlinks must stay relative inside tmpRepo');
    assert.equal(fs.existsSync(path.join(cloned, 'coverage')), false);

    // Re-entrancy guard blocks same-workspace or depth >= 2 recursion
    assert.equal(isNestedCheckBlocked(cloned, { SEALIT_CHECK_WORKSPACE: cloned, SEALIT_CHECK_DEPTH: '1' }), true);
    assert.equal(isNestedCheckBlocked(pyCovDir, { SEALIT_CHECK_WORKSPACE: cloned, SEALIT_CHECK_DEPTH: '2' }), true);
    assert.equal(isNestedCheckBlocked(pyCovDir, { SEALIT_CHECK_WORKSPACE: cloned, SEALIT_CHECK_DEPTH: '1' }), false);

    assert.deepEqual([...extractAddedLineNumbers('diff --git a/a.js b/a.js\n@@ -1,2 +10,3 @@\n ctx\n+added1\n-del\n+added2\n')], [11, 12]);
    assert.equal(normalizeZeroConfigNodeCmd(null, pyCovDir), null);
    assert.deepEqual(normalizeZeroConfigNodeCmd('pytest -q', pyCovDir), ['pytest', '-q']);
    assert.deepEqual(normalizeZeroConfigNodeCmd('node --test "missing/**/*.test.mjs"', pyCovDir), ['node', '--test']);
    fs.mkdirSync(path.join(pyCovDir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(pyCovDir, 'tests/ok.test.mjs'), '', 'utf8');
    assert.deepEqual(normalizeZeroConfigNodeCmd('node --test "tests/**/*.test.mjs"', pyCovDir), ['node', '--test', 'tests/**/*.test.mjs']);
  });
});
