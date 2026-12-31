import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTempGitRepo, git } from '../helpers/test-harness.mjs';
import {
  extractChangedHunkRanges,
  isTestFilePath,
  isTrackableSourceFile,
  parseCoverageReport,
  parseMutationReport,
  requireFreshReport
} from '../../.agent/scripts/lib/parsers.mjs';

const cleanups = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()();
});

function setupBranchWithFile(relPath, content) {
  const repo = createTempGitRepo();
  cleanups.push(repo.cleanup);
  git(repo.dir, 'checkout', '-q', '-b', 'feat/polyglot', 'develop');
  const full = path.join(repo.dir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  git(repo.dir, 'add', relPath);
  git(repo.dir, 'commit', '-q', '-m', `feat: add ${relPath}`);
  return repo.dir;
}

describe('Ring 1: lib/parsers.mjs — Polyglot Per-Line Diff Coverage & Mutation Parsers', () => {
  it('classifies test vs trackable source files, checks report freshness, and merges diff hunk ranges', () => {
    assert.equal(isTestFilePath('tests/a.test.mjs'), true);
    assert.equal(isTestFilePath('pkg/foo_test.go'), true);
    assert.equal(isTestFilePath('src/service.py'), false);
    assert.equal(isTrackableSourceFile('src/service.py'), true);
    assert.equal(isTrackableSourceFile('src/service.go'), true);
    assert.equal(isTrackableSourceFile('src/Service.java'), true);
    assert.equal(isTrackableSourceFile('src/service_test.go'), false);
    assert.equal(isTrackableSourceFile('README.md'), false);

    assert.deepEqual(extractChangedHunkRanges(''), []);
    assert.deepEqual(extractChangedHunkRanges('Binary files a/x and b/x differ'), []);
    assert.deepEqual(
      extractChangedHunkRanges('@@ -1,0 +10,2 @@\n+a\n+b\n@@ -5,0 +14,2 @@\n+c\n+d\n@@ -20,0 +50 @@\n+e\n'),
      [{ start: 10, end: 15 }, { start: 50, end: 50 }]
    );
    const manyHunks = Array.from({ length: 6 }, (_, i) => `@@ -1,0 +${(i + 1) * 20},1 @@\n+x`).join('\n');
    assert.deepEqual(extractChangedHunkRanges(manyHunks, { maxGapLines: 2, maxRanges: 3 }), [{ start: 20, end: 120 }]);

    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);
    assert.equal(requireFreshReport({ found: false }, { path: '.' }, dir, Date.now()).passed, false);
    assert.equal(requireFreshReport({ found: true, file: 'missing.info' }, { path: '.' }, dir, Date.now()).stale, true);

    fs.writeFileSync(path.join(dir, 'rep.info'), 'SF:a.mjs\nend_of_record\n', 'utf8');
    const oldTime = new Date(Date.now() - 10000);
    fs.utimesSync(path.join(dir, 'rep.info'), oldTime, oldTime);
    assert.equal(requireFreshReport({ found: true, file: 'rep.info', passed: true }, { path: '.' }, dir, Date.now()).stale, true);
    const now = new Date();
    fs.utimesSync(path.join(dir, 'rep.info'), now, now);
    assert.equal(requireFreshReport({ found: true, file: 'rep.info', passed: true }, { path: '.' }, dir, Date.now() - 500).passed, true);
  });

  it('Cobertura XML evaluates per-line diff coverage (0%-covered new file fails at 95% repo coverage; covered file passes at 20%)', () => {
    const dir = setupBranchWithFile('src/new_mod.py', 'def f(x):\n    y = x + 1\n    return y\n');
    fs.mkdirSync(path.join(dir, 'coverage'), { recursive: true });

    // High repo line-rate (95%), but changed file src/new_mod.py has 0 hits on lines 1..3 -> MUST FAIL!
    fs.writeFileSync(
      path.join(dir, 'coverage/coverage.xml'),
      `<?xml version="1.0"?>
<coverage line-rate="0.95">
  <sources><source>src</source></sources>
  <packages><package name="pkg"><classes>
    <class name="old_mod.py" filename="old_mod.py">
      <lines><line number="1" hits="10"/><line number="2" hits="10"/></lines>
    </class>
    <class name="new_mod.py" filename="new_mod.py">
      <lines><line number="1" hits="0"/><line number="2" hits="0"/><line number="3" hits="0"/></lines>
    </class>
  </classes></package></packages>
</coverage>`,
      'utf8'
    );
    const failRes = parseCoverageReport(dir, { name: 'py', path: '.', commands: { coverageFile: 'coverage/coverage.xml' }, thresholds: { diffCoverage: 85 } });
    assert.equal(failRes.found, true);
    assert.equal(failRes.repoLineCoverage, 95);
    assert.equal(failRes.diffLineCoverage, 0);
    assert.equal(failRes.passed, false);

    // Low repo line-rate (20%), but changed file src/new_mod.py is 100% covered -> MUST PASS!
    fs.writeFileSync(
      path.join(dir, 'coverage/coverage.xml'),
      `<?xml version="1.0"?>
<coverage line-rate="0.20">
  <sources><source>src</source></sources>
  <packages><package name="pkg"><classes>
    <class name="new_mod.py" filename="new_mod.py">
      <lines><line number="1" hits="1"/><line number="2" hits="1"/><line number="3" hits="1"/></lines>
    </class>
  </classes></package></packages>
</coverage>`,
      'utf8'
    );
    const passRes = parseCoverageReport(dir, { name: 'py', path: '.', commands: { coverageFile: 'coverage/coverage.xml' }, thresholds: { diffCoverage: 85 } });
    assert.equal(passRes.passed, true);
    assert.equal(passRes.diffLineCoverage, 100);
    assert.equal(passRes.repoLineCoverage, 20);

    // Changed file completely omitted from Cobertura XML still counts executable lines as 0% covered
    fs.writeFileSync(
      path.join(dir, 'coverage/coverage.xml'),
      `<?xml version="1.0"?>
<coverage line-rate="0.98">
  <packages><package name="pkg"><classes>
    <class name="other.py" filename="src/other.py"><lines><line number="1" hits="5"/></lines></class>
  </classes></package></packages>
</coverage>`,
      'utf8'
    );
    const unimported = parseCoverageReport(dir, { name: 'py', path: '.', commands: { coverageFile: 'coverage/coverage.xml' }, thresholds: { diffCoverage: 85 } });
    assert.equal(unimported.passed, false);
    assert.equal(unimported.diffLineCoverage, 0);
  });

  it('JaCoCo XML evaluates per-line diff coverage (0%-covered new Java file fails at 95% repo coverage; covered file passes at 20%)', () => {
    const dir = setupBranchWithFile(
      'src/main/java/com/acme/Billing.java',
      'package com.acme;\nclass Billing {\n  int total(int a, int b) {\n    return a + b;\n  }\n}\n'
    );
    fs.mkdirSync(path.join(dir, 'target/site/jacoco'), { recursive: true });

    fs.writeFileSync(
      path.join(dir, 'target/site/jacoco/jacoco.xml'),
      `<?xml version="1.0"?>
<report name="demo">
  <package name="com/acme">
    <sourcefile name="Billing.java">
      <line nr="3" mi="2" ci="0"/>
      <line nr="4" mi="3" ci="0"/>
    </sourcefile>
  </package>
  <counter type="LINE" missed="5" covered="95"/>
</report>`,
      'utf8'
    );
    const failRes = parseCoverageReport(dir, { name: 'jvm', path: '.', commands: { coverageFile: 'target/site/jacoco/jacoco.xml' }, thresholds: { diffCoverage: 85 } });
    assert.equal(failRes.repoLineCoverage, 95);
    assert.equal(failRes.diffLineCoverage, 0);
    assert.equal(failRes.passed, false);

    fs.writeFileSync(
      path.join(dir, 'target/site/jacoco/jacoco.xml'),
      `<?xml version="1.0"?>
<report name="demo">
  <package name="com/acme">
    <sourcefile name="Billing.java">
      <line nr="3" mi="0" ci="2"/>
      <line nr="4" mi="0" ci="3"/>
    </sourcefile>
  </package>
  <counter type="LINE" missed="80" covered="20"/>
</report>`,
      'utf8'
    );
    const passRes = parseCoverageReport(dir, { name: 'jvm', path: '.', commands: { coverageFile: 'target/site/jacoco/jacoco.xml' }, thresholds: { diffCoverage: 85 } });
    assert.equal(passRes.repoLineCoverage, 20);
    assert.equal(passRes.diffLineCoverage, 100);
    assert.equal(passRes.passed, true);
  });

  it('Go cover.out strips go.mod module prefix and evaluates per-line diff coverage accurately', () => {
    const dir = setupBranchWithFile('pkg/calc/calc.go', 'package calc\nfunc Add(a, b int) int {\n\treturn a + b\n}\n');
    fs.writeFileSync(path.join(dir, 'go.mod'), 'module github.com/acme/demo\n\ngo 1.22\n', 'utf8');
    fs.mkdirSync(path.join(dir, 'coverage'), { recursive: true });

    // Legacy file 95% covered, new file pkg/calc/calc.go 0% covered -> MUST FAIL!
    fs.writeFileSync(
      path.join(dir, 'coverage/cover.out'),
      [
        'mode: set',
        'github.com/acme/demo/pkg/old/old.go:1.1,10.2 95 1',
        'github.com/acme/demo/pkg/calc/calc.go:2.24,4.2 5 0'
      ].join('\n') + '\n',
      'utf8'
    );
    const failRes = parseCoverageReport(dir, { name: 'go', path: '.', commands: { coverageFile: 'coverage/cover.out' }, thresholds: { diffCoverage: 85 } });
    assert.equal(failRes.repoLineCoverage, 95);
    assert.equal(failRes.diffLineCoverage, 0);
    assert.equal(failRes.passed, false);

    // Covered new file passes even with low repo coverage (10%)
    fs.writeFileSync(
      path.join(dir, 'coverage/cover.out'),
      [
        'mode: count',
        'github.com/acme/demo/pkg/old/old.go:1.1,10.2 90 0',
        'github.com/acme/demo/pkg/calc/calc.go:2.24,4.2 10 3'
      ].join('\n') + '\n',
      'utf8'
    );
    const passRes = parseCoverageReport(dir, { name: 'go', path: '.', commands: { coverageFile: 'coverage/cover.out' }, thresholds: { diffCoverage: 85 } });
    assert.equal(passRes.repoLineCoverage, 10);
    assert.equal(passRes.diffLineCoverage, 100);
    assert.equal(passRes.passed, true);
  });

  it('fails closed on summary-only formats (coverage-summary.json, jacoco.csv, line-less XML) when source files changed and diffCoverage is numeric', () => {
    const dir = setupBranchWithFile('src/new.mjs', 'export const x = 1;\nexport const y = 2;\n');
    fs.mkdirSync(path.join(dir, 'coverage'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'target/site/jacoco'), { recursive: true });

    fs.writeFileSync(path.join(dir, 'coverage/coverage-summary.json'), JSON.stringify({ total: { lines: { pct: 99 } } }), 'utf8');
    const jsonFail = parseCoverageReport(dir, { name: 'js', path: '.', commands: { coverageFile: 'coverage/coverage-summary.json' }, thresholds: { diffCoverage: 85 } });
    assert.equal(jsonFail.passed, false);
    assert.equal(jsonFail.summaryOnly, true);
    assert.equal(jsonFail.diffLineCoverage, null);
    assert.match(jsonFail.reason, /Summary-only coverage report/);

    // threshold: null allows summary-only report (no diff-coverage gate requested)
    const jsonNull = parseCoverageReport(dir, { name: 'js', path: '.', commands: { coverageFile: 'coverage/coverage-summary.json' }, thresholds: { diffCoverage: null } });
    assert.equal(jsonNull.passed, true);

    fs.writeFileSync(path.join(dir, 'target/site/jacoco/jacoco.csv'), 'GROUP,PACKAGE,CLASS,LINE_MISSED,LINE_COVERED\ng,p,C,1,99\n', 'utf8');
    const csvFail = parseCoverageReport(dir, { name: 'jvm', path: '.', commands: { coverageFile: 'target/site/jacoco/jacoco.csv' }, thresholds: { diffCoverage: 85 } });
    assert.equal(csvFail.passed, false);
    assert.equal(csvFail.summaryOnly, true);

    // Line-less Cobertura XML fails closed on source diff
    fs.writeFileSync(path.join(dir, 'coverage/coverage.xml'), '<coverage line-rate="0.99"></coverage>', 'utf8');
    const xmlFail = parseCoverageReport(dir, { name: 'py', path: '.', commands: { coverageFile: 'coverage/coverage.xml' }, thresholds: { diffCoverage: 85 } });
    assert.equal(xmlFail.passed, false);
    assert.equal(xmlFail.summaryOnly, true);

    // When no trackable source files changed (e.g. test-only diff), summary-only format is not blocked
    const testOnlyDir = setupBranchWithFile('tests/unit.test.mjs', 'export const ok = true;\n');
    fs.mkdirSync(path.join(testOnlyDir, 'coverage'), { recursive: true });
    fs.writeFileSync(path.join(testOnlyDir, 'coverage/coverage-summary.json'), JSON.stringify({ total: { lines: { pct: 95 } } }), 'utf8');
    const testOnlyOk = parseCoverageReport(testOnlyDir, { name: 'js', path: '.', commands: { coverageFile: 'coverage/coverage-summary.json' }, thresholds: { diffCoverage: 85 } });
    assert.equal(testOnlyOk.passed, true);
  });

  it('parseMutationReport handles Stryker ranges/exemptions, PITest subdirs, cargo-mutants, mutmut JSON/TXT, and go-mutesting', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    assert.equal(parseMutationReport(dir, { path: '.', thresholds: { mutationScore: 60 } }).found, false);

    // PITest subdir discovery + MEMORY_ERROR skip
    fs.mkdirSync(path.join(dir, 'target/pit-reports/20261126'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'target/pit-reports/20261126/mutations.xml'),
      '<mutations><mutation detected="true" status="KILLED"/><mutation detected="false" status="MEMORY_ERROR"/><mutation detected="false" status="SURVIVED"/></mutations>',
      'utf8'
    );
    const pit = parseMutationReport(dir, { path: '.', thresholds: { mutationScore: 50 } });
    assert.equal(pit.passed, true);
    assert.equal(pit.score, 50);
    fs.rmSync(path.join(dir, 'target'), { recursive: true, force: true });

    // cargo-mutants
    fs.mkdirSync(path.join(dir, 'mutants.out'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'mutants.out/outcomes.json'), JSON.stringify({ outcomes: [{ summary: 'CaughtMutant' }, { summary: 'Timeout' }, { summary: 'MissedMutant' }] }), 'utf8');
    const cargo = parseMutationReport(dir, { path: '.', thresholds: { mutationScore: 60 } });
    assert.equal(cargo.passed, true);
    assert.equal(cargo.killed, 2);
    assert.equal(cargo.survived, 1);
    fs.rmSync(path.join(dir, 'mutants.out'), { recursive: true, force: true });

    // mutmut json & txt
    fs.writeFileSync(path.join(dir, '.mutmut-results.json'), JSON.stringify({ killed: 3, timeout: 1, survived: 0 }), 'utf8');
    assert.equal(parseMutationReport(dir, { path: '.', thresholds: { mutationScore: 80 } }).score, 100);
    fs.unlinkSync(path.join(dir, '.mutmut-results.json'));

    fs.writeFileSync(path.join(dir, '.mutmut-results.txt'), 'Killed: 4\nTimeout: 0\nSurvived: 1\n', 'utf8');
    assert.equal(parseMutationReport(dir, { path: '.', thresholds: { mutationScore: 80 } }).score, 80);
    fs.unlinkSync(path.join(dir, '.mutmut-results.txt'));

    // go-mutesting
    fs.mkdirSync(path.join(dir, 'reports/mutation'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'reports/mutation/go-mutesting.txt'), 'PASS: m1\nPASS: m2\nFAIL: m3\n', 'utf8');
    assert.equal(parseMutationReport(dir, { path: '.', thresholds: { mutationScore: 60 } }).passed, true);
  });

  it('resists XML ReDoS and confines coverage/mutation report paths strictly inside repoRoot', async () => {
    const os = await import('node:os');
    const dir = setupBranchWithFile('src/new_mod.py', 'def f():\n    return 1\n');
    fs.mkdirSync(path.join(dir, 'coverage'), { recursive: true });

    // 1. Cobertura XML with 10,000 spaces inside <source> and <line> must parse linearly (< 250ms), and outside-repo <source>/etc must be rejected
    const spaces = ' '.repeat(10000);
    fs.writeFileSync(
      path.join(dir, 'coverage/coverage.xml'),
      `<coverage line-rate="0.99"><sources><source>${spaces}</source><source>/etc</source></sources><packages><package name="p"><classes><class filename="passwd"><lines><line number="1" hits="9" ${spaces}/></lines></class></classes></package></packages></coverage>`,
      'utf8'
    );
    const t0 = Date.now();
    const res = parseCoverageReport(dir, { name: 'py', path: '.', commands: { coverageFile: 'coverage/coverage.xml' }, thresholds: { diffCoverage: 85 } });
    assert.ok(Date.now() - t0 < 3000, 'XML parsing must not exhibit quadratic/cubic ReDoS backtracking');
    assert.equal(res.passed, false);
    assert.equal(res.diffLineCoverage, 0);

    // 2. Symlinked mutation report pointing outside repoRoot fails closed (found: false)
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-outside-mut-'));
    cleanups.push(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
    const outsideMut = path.join(outsideDir, 'mutation.json');
    fs.writeFileSync(outsideMut, JSON.stringify({ files: { 'src/new_mod.py': { mutants: [{ id: '1', status: 'Killed', mutatorName: 'X', replacement: 'Y', location: { start: { line: 1, column: 0 } } }] } } }), 'utf8');
    fs.mkdirSync(path.join(dir, 'reports/mutation'), { recursive: true });
    fs.symlinkSync(outsideMut, path.join(dir, 'reports/mutation/mutation.json'));
    const mutRes = parseMutationReport(dir, { path: '.', thresholds: { mutationScore: 50 } });
    assert.equal(mutRes.found, false);
    assert.equal(mutRes.passed, false);
  });

  it('supports quote/order-agnostic XML attributes and diff-scoped mutation filtering + exemptions for PITest, cargo-mutants, and go-mutesting', async () => {
    const { formatMutantIdentity } = await import('../../.agent/scripts/lib/config.mjs');
    const { buildMutationPlan } = await import('../../.agent/scripts/lib/measure.mjs');

    // 1. PITest: single quotes, status before detected, hunk range filtering, and stable mutant exemption
    const javaDir = setupBranchWithFile(
      'src/main/java/com/acme/Calc.java',
      'package com.acme;\nclass Calc {\n  int add(int a, int b) {\n    return a + b;\n  }\n}\n'
    );
    fs.mkdirSync(path.join(javaDir, 'target/pit-reports'), { recursive: true });
    const pitExId = formatMutantIdentity({
      mutatorName: 'MathMutator',
      location: { start: { line: 4, column: 0 } },
      replacement: 'com.acme.Calc#add'
    });
    fs.writeFileSync(
      path.join(javaDir, 'target/pit-reports/mutations.xml'),
      `<mutations>
        <mutation status='SURVIVED' detected='false'>
          <sourceFile>Old.java</sourceFile>
          <mutatedClass>com.acme.Old</mutatedClass>
          <mutatedMethod>legacy</mutatedMethod>
          <lineNumber>99</lineNumber>
          <mutator>org.pitest.mutationtest.engine.gregor.mutators.MathMutator</mutator>
        </mutation>
        <mutation status='KILLED' detected='true'>
          <sourceFile>Calc.java</sourceFile>
          <mutatedClass>com.acme.Calc</mutatedClass>
          <mutatedMethod>add</mutatedMethod>
          <lineNumber>3</lineNumber>
          <mutator>org.pitest.mutationtest.engine.gregor.mutators.ReturnValsMutator</mutator>
        </mutation>
        <mutation status='SURVIVED' detected='false'>
          <sourceFile>Calc.java</sourceFile>
          <mutatedClass>com.acme.Calc</mutatedClass>
          <mutatedMethod>add</mutatedMethod>
          <lineNumber>4</lineNumber>
          <mutator>org.pitest.mutationtest.engine.gregor.mutators.MathMutator</mutator>
        </mutation>
      </mutations>`,
      'utf8'
    );
    const pitPlan = buildMutationPlan(javaDir, { name: 'jvm', path: '.', commands: { mutation: 'mvn pitest:mutationCoverage' } });
    assert.equal(pitPlan.diffScoped, true);
    assert.deepEqual(pitPlan.targets, ['src/main/java/com/acme/Calc.java:1-6']);

    const pitScoped = parseMutationReport(javaDir, { path: '.', thresholds: { mutationScore: 60 } }, { targets: pitPlan.targets });
    assert.equal(pitScoped.killed, 1);
    assert.equal(pitScoped.survived, 1);
    assert.equal(pitScoped.score, 50);
    assert.equal(pitScoped.passed, false);

    const pitExempted = parseMutationReport(
      javaDir,
      { path: '.', thresholds: { mutationScore: 80 } },
      { targets: pitPlan.targets, exemptions: [{ id: pitExId, file: 'src/main/java/com/acme/Calc.java', reason: 'Equivalent boundary mutant' }] }
    );
    assert.equal(pitExempted.exempted, 1);
    assert.equal(pitExempted.score, 100);
    assert.equal(pitExempted.passed, true);

    // 2. cargo-mutants diff-scoped filtering + exemption
    const rsDir = setupBranchWithFile('src/lib.rs', 'pub fn add(a: i32, b: i32) -> i32 {\n    a + b\n}\n');
    fs.mkdirSync(path.join(rsDir, 'mutants.out'), { recursive: true });
    const rsExId = formatMutantIdentity({
      mutatorName: 'CargoMutant',
      location: { start: { line: 2, column: 6 } },
      replacement: '-'
    });
    fs.writeFileSync(
      path.join(rsDir, 'mutants.out/outcomes.json'),
      JSON.stringify({
        outcomes: [
          { scenario: { Mutant: { file: 'src/other.rs', span: { start: { line: 50, column: 1 } }, replacement: '*' } }, summary: 'MissedMutant' },
          { scenario: { Mutant: { file: 'src/lib.rs', span: { start: { line: 1, column: 1 } }, replacement: '0' } }, summary: 'CaughtMutant' },
          { scenario: { Mutant: { file: 'src/lib.rs', span: { start: { line: 2, column: 6 } }, replacement: '-' } }, summary: 'MissedMutant' }
        ]
      }),
      'utf8'
    );
    const rsScoped = parseMutationReport(rsDir, { path: '.', thresholds: { mutationScore: 80 } }, { targets: ['src/lib.rs:1-3'] });
    assert.equal(rsScoped.killed, 1);
    assert.equal(rsScoped.survived, 1);
    assert.equal(rsScoped.passed, false);

    const rsExempt = parseMutationReport(
      rsDir,
      { path: '.', thresholds: { mutationScore: 80 } },
      { targets: ['src/lib.rs:1-3'], exemptions: [{ id: rsExId, file: 'src/lib.rs', reason: 'Equivalent rust mutant' }] }
    );
    assert.equal(rsExempt.exempted, 1);
    assert.equal(rsExempt.score, 100);
    assert.equal(rsExempt.passed, true);

    // 3. go-mutesting diff-scoped filtering
    const goDir = setupBranchWithFile('pkg/calc.go', 'package pkg\nfunc Add(a, b int) int {\n\treturn a + b\n}\n');
    fs.mkdirSync(path.join(goDir, 'reports/mutation'), { recursive: true });
    fs.writeFileSync(
      path.join(goDir, 'reports/mutation/go-mutesting.txt'),
      'FAIL "pkg/legacy.go:88:1" survived\nPASS "pkg/calc.go:3:9" killed\n',
      'utf8'
    );
    const goScoped = parseMutationReport(goDir, { path: '.', thresholds: { mutationScore: 80 } }, { targets: ['pkg/calc.go:1-4'] });
    assert.equal(goScoped.killed, 1);
    assert.equal(goScoped.survived, 0);
    assert.equal(goScoped.score, 100);
    assert.equal(goScoped.passed, true);

    // 4. Non-Stryker buildMutationPlan skips cleanly when no trackable source files changed
    const docsDir = setupBranchWithFile('README.md', '# Hello\n');
    const skipPlan = buildMutationPlan(docsDir, { name: 'py', path: '.', commands: { mutation: 'mutmut run' } });
    assert.equal(skipPlan.skip, true);
    assert.equal(skipPlan.reason, 'diff-no-mutated-sources');

    // 5. Coordinate-less mutants fail closed (0 counted) when rangeFilter is active
    const coordlessJava = setupBranchWithFile('src/main/java/A.java', 'class A {}\n');
    fs.mkdirSync(path.join(coordlessJava, 'target/pit-reports'), { recursive: true });
    fs.writeFileSync(path.join(coordlessJava, 'target/pit-reports/mutations.xml'), '<mutations><mutation detected="true" status="KILLED"/></mutations>', 'utf8');
    assert.equal(parseMutationReport(coordlessJava, { path: '.' }, { targets: ['src/main/java/A.java:1-1'] }).zeroMutants, true);

    const coordlessGo = setupBranchWithFile('pkg/a.go', 'package pkg\n');
    fs.mkdirSync(path.join(coordlessGo, 'reports/mutation'), { recursive: true });
    fs.writeFileSync(path.join(coordlessGo, 'reports/mutation/go-mutesting.txt'), 'PASS: no-coords\n', 'utf8');
    assert.equal(parseMutationReport(coordlessGo, { path: '.' }, { targets: ['pkg/a.go:1-1'] }).zeroMutants, true);

    // 6. Single-quoted & reordered attributes work in Cobertura & JaCoCo coverage XML
    const singleQPy = setupBranchWithFile('src/mod.py', 'def f():\n    return 1\n');
    fs.mkdirSync(path.join(singleQPy, 'coverage'), { recursive: true });
    fs.writeFileSync(
      path.join(singleQPy, 'coverage/coverage.xml'),
      `<coverage line-rate='0.50'><packages><package name='p'><classes><class filename='src/mod.py'><lines><line hits='2' number='1'/><line hits='2' number='2'/></lines></class></classes></package></packages></coverage>`,
      'utf8'
    );
    const sqCob = parseCoverageReport(singleQPy, { name: 'py', path: '.', commands: { coverageFile: 'coverage/coverage.xml' }, thresholds: { diffCoverage: 85 } });
    assert.equal(sqCob.passed, true);
    assert.equal(sqCob.repoLineCoverage, 50);
    assert.equal(sqCob.diffLineCoverage, 100);

    const singleQJava = setupBranchWithFile('src/main/java/com/acme/B.java', 'package com.acme;\nclass B {\n  int x() { return 1; }\n}\n');
    fs.mkdirSync(path.join(singleQJava, 'target/site/jacoco'), { recursive: true });
    fs.writeFileSync(
      path.join(singleQJava, 'target/site/jacoco/jacoco.xml'),
      `<report name='d'><package name='com/acme'><sourcefile name='B.java'><line ci='2' mi='0' nr='3'/></sourcefile></package><counter covered='75' missed='25' type='LINE'/></report>`,
      'utf8'
    );
    const sqJac = parseCoverageReport(singleQJava, { name: 'jvm', path: '.', commands: { coverageFile: 'target/site/jacoco/jacoco.xml' }, thresholds: { diffCoverage: 85 } });
    assert.equal(sqJac.passed, true);
    assert.equal(sqJac.repoLineCoverage, 75);
  });

  it('v0.0.5: preserves src/spec/ files, excludes .d.ts & TS interfaces, handles comment-only diffs, self-closing XML, BOM, ignored/multi-line mutants, mutmut emoji, and real go-mutesting paths', () => {
    // src/spec/ and src/test/ are NOT misclassified as test files
    assert.equal(isTestFilePath('src/spec/parser.ts'), false);
    assert.equal(isTestFilePath('src/test/runner.ts'), false);
    assert.equal(isTestFilePath('tests/unit/a.test.mjs'), true);
    assert.equal(isTrackableSourceFile('src/types.d.ts'), false);

    // Comment-only & TS interface/type-alias diff returns 100% diff coverage (BOM stripped cleanly)
    const tsDir = setupBranchWithFile('src/model.ts', 'export interface User {\n  readonly id: string;\n}\nexport type UserId = string;\ntype Config<T> = { host: T };\n// comment only\n');
    fs.mkdirSync(path.join(tsDir, 'coverage'), { recursive: true });
    fs.writeFileSync(path.join(tsDir, 'coverage/lcov.info'), '\uFEFFSF:src/model.ts\nLF:0\nLH:0\nend_of_record\n', 'utf8');
    const tsCov = parseCoverageReport(tsDir, { name: 'ts', path: '.', commands: { coverageFile: 'coverage/lcov.info' }, thresholds: { diffCoverage: 85 } });
    assert.equal(tsCov.passed, true);
    assert.equal(tsCov.diffLineCoverage, 100);

    // Self-closing Cobertura <class/> + XML comments + JaCoCo <sourcefile/> do not swallow subsequent elements
    const cobDir = setupBranchWithFile('src/b.py', 'def b():\n    return 2\n');
    fs.mkdirSync(path.join(cobDir, 'coverage'), { recursive: true });
    fs.writeFileSync(
      path.join(cobDir, 'coverage/coverage.xml'),
      `<!-- <class filename="fake.py"><line number="1" hits="9"/></class> --><coverage line-rate="1.0"><packages><package name="p"><classes><class filename="src/empty.py"/><class filename="src/b.py"><lines><line number="1" hits="1"/><line number="2" hits="1"/></lines></class></classes></package></packages></coverage>`,
      'utf8'
    );
    const cobRes = parseCoverageReport(cobDir, { name: 'py', path: '.', commands: { coverageFile: 'coverage/coverage.xml' }, thresholds: { diffCoverage: 85 } });
    assert.equal(cobRes.passed, true);
    assert.equal(cobRes.diffLineCoverage, 100);

    // Multi-line mutant span, ignored count, real go-mutesting file:line format, and mutmut emoji text format
    const mutDir = setupBranchWithFile('src/calc.mjs', 'export const calc = (a, b) => {\n  return a + b;\n};\n');
    fs.mkdirSync(path.join(mutDir, 'reports/mutation'), { recursive: true });
    fs.writeFileSync(
      path.join(mutDir, 'reports/mutation/mutation.json'),
      JSON.stringify({
        files: {
          'src/calc.mjs': {
            mutants: [
              { id: '1', mutatorName: 'BlockStatement', status: 'Killed', location: { start: { line: 1 }, end: { line: 3 } } },
              { id: '2', mutatorName: 'ArithmeticOperator', status: 'Ignored', location: { start: { line: 2 }, end: { line: 2 } } }
            ]
          }
        }
      }),
      'utf8'
    );
    const mlMut = parseMutationReport(mutDir, { path: '.', thresholds: { mutationScore: 50 } }, { targets: ['src/calc.mjs:2-2'] });
    assert.equal(mlMut.killed, 1);
    assert.equal(mlMut.ignored, 1);

    const goDir = setupBranchWithFile('pkg/math.go', 'package pkg\nfunc Add(a, b int) int { return a + b }\n');
    fs.writeFileSync(path.join(goDir, 'go.mod'), 'module "example.com/quoted"\n', 'utf8');
    fs.mkdirSync(path.join(goDir, 'reports/mutation'), { recursive: true });
    fs.writeFileSync(
      path.join(goDir, 'reports/mutation/go-mutesting.txt'),
      'PASS "pkg/math.go.0" with checksum abc (pkg/math.go:2:33)\nFAIL "pkg/math.go.1" with checksum def (pkg/math.go:2:35)\n',
      'utf8'
    );
    const goRes = parseMutationReport(goDir, { path: '.', thresholds: { mutationScore: 50 } }, { targets: ['pkg/math.go:2-2'] });
    assert.equal(goRes.killed, 1);
    assert.equal(goRes.survived, 1);
    assert.equal(goRes.score, 50);

    const pyDir = setupBranchWithFile('src/m.py', 'def f(): return 1\n');
    fs.writeFileSync(pyDir + '/.mutmut-results.txt', '🎉 8 ⏰ 1 🙁 1\nKilled 🎉 (8)\nTimeout ⏰ (1)\nSurvived 🙁 (1)\n', 'utf8');
    const pyMut = parseMutationReport(pyDir, { path: '.', thresholds: { mutationScore: 80 } });
    assert.equal(pyMut.killed, 9); // 8 killed + 1 timeout
    assert.equal(pyMut.survived, 1);
    assert.equal(pyMut.score, 90);

    // Round-2/3: JVM/monorepo test paths (case-sensitive suffix so Audit.java / Credit.java / Commit.java stay tracked!)
    assert.equal(isTestFilePath('src/test/java/com/acme/BillingTest.java'), true);
    assert.equal(isTestFilePath('src/test/kotlin/com/acme/BillingTest.kt'), true);
    assert.equal(isTestFilePath('packages/api/test/helper.ts'), true);
    assert.equal(isTestFilePath('src/main/java/com/acme/Audit.java'), false);
    assert.equal(isTestFilePath('src/main/java/com/acme/Credit.java'), false);
    assert.equal(isTestFilePath('src/main/java/com/acme/Contest.java'), false);
    assert.equal(isTestFilePath('src/main/kotlin/com/acme/Commit.kt'), false);

    const ppDir = setupBranchWithFile('src/inc.mjs', 'let c = 0;\n++c;\nexport const u = 1;\n');
    fs.mkdirSync(path.join(ppDir, 'coverage'), { recursive: true });
    fs.writeFileSync(path.join(ppDir, 'coverage/lcov.info'), 'SF:src/inc.mjs\nDA:1,1\nDA:2,1\nDA:3,0\nLF:3\nLH:2\nend_of_record\n', 'utf8');
    const ppCov = parseCoverageReport(ppDir, { name: 'js', path: '.', commands: { coverageFile: 'coverage/lcov.info' }, thresholds: { diffCoverage: 85 } });
    assert.equal(ppCov.passed, false);
    assert.ok(ppCov.diffLineCoverage < 70, `Expected ~66.7%, got ${ppCov.diffLineCoverage}`);

    const cmtBypassDir = setupBranchWithFile('src/stealth.mjs', '/* */ export function steal(x) { return x + 1; }\na: steal(1);\n');
    fs.mkdirSync(path.join(cmtBypassDir, 'coverage'), { recursive: true });
    fs.writeFileSync(path.join(cmtBypassDir, 'coverage/lcov.info'), 'SF:src/other.mjs\nDA:1,1\nLF:1\nLH:1\nend_of_record\n', 'utf8');
    const cmtCov = parseCoverageReport(cmtBypassDir, { name: 'js', path: '.', commands: { coverageFile: 'coverage/lcov.info' }, thresholds: { diffCoverage: 85 } });
    assert.equal(cmtCov.passed, false);
    assert.equal(cmtCov.diffLineCoverage, 0);

    fs.writeFileSync(
      path.join(mutDir, 'reports/mutation/mutation.json'),
      JSON.stringify({
        files: {
          'src/calc.mjs': {
            mutants: [
              { id: '1', mutatorName: 'ArithmeticOperator', status: 'Ignored', statusReason: 'perf', static: false, location: { start: { line: 2 }, end: { line: 2 } } },
              { id: '2', mutatorName: 'StringLiteral', status: 'Ignored', statusReason: 'Static mutant (and "ignoreStatic" was enabled)', static: false, location: { start: { line: 1 }, end: { line: 1 } } },
              { id: '3', mutatorName: 'StringLiteral', status: 'Ignored', statusReason: 'Ignored because of excluded mutation "StringLiteral"', static: false, location: { start: { line: 2 }, end: { line: 2 } } },
              { id: '4', mutatorName: 'BooleanLiteral', status: 'Ignored', statusReason: 'Ignored because of excluded mutation "StringLiteral"', static: false, location: { start: { line: 3 }, end: { line: 3 } } },
              { id: '5', mutatorName: 'BooleanLiteral', status: 'Ignored', statusReason: 'Static mutant', static: false, location: { start: { line: 3 }, end: { line: 3 } } }
            ]
          }
        }
      }),
      'utf8'
    );
    const trustedCfg = { ignoreStatic: true, mutator: { excludedMutations: ['StringLiteral'] } };
    const customIgn = parseMutationReport(mutDir, { path: '.', thresholds: { mutationScore: 50 } }, { targets: ['src/calc.mjs:1-3'], strykerConfig: trustedCfg });
    assert.equal(customIgn.ignored, 3, 'trusted ignoreStatic & matching excludedMutations pass while custom/mismatched/spoofed ignored mutants fail closed');
    const strictIgn = parseMutationReport(mutDir, { path: '.', thresholds: { mutationScore: 50 } }, { targets: ['src/calc.mjs:1-3'], strykerConfig: { ignoreStatic: false } });
    assert.equal(strictIgn.ignored, 5, 'without base ignoreStatic/excludedMutations all 5 ignored mutants fail closed');

    // Bug 11: pytest test_*.py/conftest.py, root tool configs excluded from trackable sources, executable line edge cases, and LCOV file:/// URI
    assert.equal(isTestFilePath('pkg/test_auth.py'), true);
    assert.equal(isTestFilePath('conftest.py'), true);
    assert.equal(isTestFilePath('pkg/conftest.py'), true);
    assert.equal(isTrackableSourceFile('vitest.config.ts'), false);
    assert.equal(isTrackableSourceFile('packages/web/eslint.config.mjs'), false);
    assert.equal(isTrackableSourceFile('stryker.config.js'), false);
    assert.equal(isTrackableSourceFile('src/config.ts'), true);

    const execDir = setupBranchWithFile(
      'src/edge.mjs',
      [
        'export function f(x) {',
        '  switch (x) {',
        '    default: return x;',
        '  }',
        '}',
        'outer: break;',
        'import("./side-effect.js");',
        'const ptr = 1;',
        '*ptr = 42;'
      ].join('\n') + '\n'
    );
    fs.mkdirSync(path.join(execDir, 'coverage'), { recursive: true });
    const absEdge = path.join(execDir, 'src/edge.mjs').replace(/\\/g, '/');
    const fileUri = `file://${absEdge.startsWith('/') ? '' : '/'}${absEdge}`;
    fs.writeFileSync(
      path.join(execDir, 'coverage/lcov.info'),
      `SF:${fileUri}\nDA:1,1\nDA:2,1\nDA:3,0\nDA:6,0\nDA:7,0\nDA:8,1\nDA:9,0\nLF:7\nLH:3\nend_of_record\n`,
      'utf8'
    );
    const execCov = parseCoverageReport(execDir, { name: 'js', path: '.', commands: { coverageFile: 'coverage/lcov.info' }, thresholds: { diffCoverage: 85 } });
    assert.equal(execCov.passed, false);
    assert.ok(execCov.diffLineCoverage > 40 && execCov.diffLineCoverage < 45, `LCOV file:/// URI should match ~42.86%, got ${execCov.diffLineCoverage}`);

    // Unreported file with only default:/labeled break/dynamic import/pointer deref must score 0% (all executable, not 100%)
    const unrepDir = setupBranchWithFile('src/unrep.mjs', 'default: return x;\nouter: break;\nimport("./side-effect.js");\n*ptr = 42;\n');
    fs.mkdirSync(path.join(unrepDir, 'coverage'), { recursive: true });
    fs.writeFileSync(path.join(unrepDir, 'coverage/lcov.info'), 'SF:src/other.mjs\nDA:1,1\nLF:1\nLH:1\nend_of_record\n', 'utf8');
    const unrepCov = parseCoverageReport(unrepDir, { name: 'js', path: '.', commands: { coverageFile: 'coverage/lcov.info' }, thresholds: { diffCoverage: 85 } });
    assert.equal(unrepCov.passed, false);
    assert.equal(unrepCov.diffLineCoverage, 0);
  });

  it('fails closed on empty lcov.info, honors go-mutesting stable exemptions, and warns on mutmut diff-scope limitation', async () => {
    const { formatMutantIdentity } = await import('../../.agent/scripts/lib/config.mjs');

    // Empty lcov.info with comment-only source change must fail closed (not 100%)
    const emptyLcovDir = setupBranchWithFile('src/comment.mjs', '// just a comment\n');
    fs.mkdirSync(path.join(emptyLcovDir, 'coverage'), { recursive: true });
    fs.writeFileSync(path.join(emptyLcovDir, 'coverage/lcov.info'), '', 'utf8');
    const emptyRes = parseCoverageReport(emptyLcovDir, { name: 'js', path: '.', commands: { coverageFile: 'coverage/lcov.info' }, thresholds: { diffCoverage: 85 } });
    assert.equal(emptyRes.passed, false);
    assert.equal(emptyRes.emptyReport, true);
    assert.match(emptyRes.reason, /EMPTY_REPORT/);

    // go-mutesting stable GoMutant exemption skips matching mutant
    const goDir = setupBranchWithFile('pkg/calc.go', 'package pkg\nfunc Add(a, b int) int { return a + b }\n');
    const failLine = 'FAIL "pkg/calc.go:2:9" survived';
    fs.mkdirSync(path.join(goDir, 'reports/mutation'), { recursive: true });
    fs.writeFileSync(path.join(goDir, 'reports/mutation/go-mutesting.txt'), `${failLine}\nPASS "pkg/calc.go:2:1" killed\n`, 'utf8');
    const goExId = formatMutantIdentity({ mutatorName: 'GoMutant', location: { start: { line: 2, column: 9 } }, replacement: failLine });
    const goRes = parseMutationReport(
      goDir,
      { path: '.', thresholds: { mutationScore: 80 } },
      { targets: ['pkg/calc.go:1-2'], exemptions: [{ id: goExId, file: 'pkg/calc.go', reason: 'Equivalent Go mutant' }] }
    );
    assert.equal(goRes.exempted, 1);
    assert.equal(goRes.killed, 1);
    assert.equal(goRes.survived, 0);
    assert.equal(goRes.passed, true);

    // mutmut summary warns and sets diffScopedUnsupported when rangeFilter is active
    const pyDir = setupBranchWithFile('app.py', 'def f():\n    return 1\n');
    fs.writeFileSync(path.join(pyDir, '.mutmut-results.json'), JSON.stringify({ killed: 4, timeout: 0, survived: 1 }), 'utf8');
    const pyRes = parseMutationReport(pyDir, { path: '.', thresholds: { mutationScore: 80 } }, { targets: ['app.py:1-2'] });
    assert.equal(pyRes.diffScopedUnsupported, true);
    assert.ok(pyRes.warnings.some((w) => /mutmut summary reports lack line coordinates/i.test(w)));

    fs.unlinkSync(path.join(pyDir, '.mutmut-results.json'));
    fs.writeFileSync(path.join(pyDir, '.mutmut-results.txt'), 'Killed: 4\nSurvived: 1\n', 'utf8');
    const pyTxtRes = parseMutationReport(pyDir, { path: '.', thresholds: { mutationScore: 80 } }, { targets: ['app.py:1-2'] });
    assert.equal(pyTxtRes.diffScopedUnsupported, true);
    assert.ok(pyTxtRes.warnings.some((w) => /mutmut summary reports lack line coordinates/i.test(w)));
  });

  it('v0.3.0: parseCoverageReport extracts uncovered line numbers and parseMutationReport extracts survivedMutants coordinates across runners', () => {
    const dir = setupBranchWithFile('src/billing.ts', 'export function charge(x: number) {\n  if (x <= 0) {\n    return 0;\n  }\n  return x * 2;\n}\n');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src/untracked_mod.ts'), '// comment\nexport const tax = (v: number) => v * 0.1;\n', 'utf8');
    fs.mkdirSync(path.join(dir, 'coverage'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'coverage/lcov.info'),
      'SF:src/billing.ts\nDA:1,1\nDA:2,1\nDA:3,0\nDA:5,1\nLF:4\nLH:3\nend_of_record\n',
      'utf8'
    );
    const cov = parseCoverageReport(dir, { name: 'root', path: '.', commands: { coverageFile: 'coverage/lcov.info' }, thresholds: { diffCoverage: 85 } });
    assert.deepEqual(cov.uncovered, [
      { file: 'src/billing.ts', lines: [3] },
      { file: 'src/untracked_mod.ts', lines: [2] }
    ]);

    // Stryker survivedMutants
    fs.mkdirSync(path.join(dir, 'reports/mutation'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'reports/mutation/mutation.json'),
      JSON.stringify({
        files: {
          'src/billing.ts': {
            mutants: [
              { id: '1', mutatorName: 'ConditionalExpression', replacement: 'true', location: { start: { line: 2, column: 6 }, end: { line: 2, column: 12 } }, status: 'Survived' },
              { id: '2', mutatorName: 'ArithmeticOperator', replacement: 'x / 2', location: { start: { line: 5, column: 9 }, end: { line: 5, column: 14 } }, status: 'Killed' }
            ]
          }
        }
      }),
      'utf8'
    );
    const strykerMut = parseMutationReport(dir, { path: '.', thresholds: { mutationScore: 80 } }, { targets: ['src/billing.ts:1-6'] });
    assert.deepEqual(strykerMut.survivedMutants, [
      { file: 'src/billing.ts', line: 2, mutator: 'ConditionalExpression', replacement: 'true' }
    ]);

    // cargo-mutants survivedMutants
    const rustDir = setupBranchWithFile('src/lib.rs', 'pub fn ok(x: i32) -> bool { x > 0 }\n');
    fs.mkdirSync(path.join(rustDir, 'mutants.out'), { recursive: true });
    fs.writeFileSync(
      path.join(rustDir, 'mutants.out/outcomes.json'),
      JSON.stringify({
        outcomes: [
          { summary: 'MissedMutant', scenario: { Mutant: { file: 'src/lib.rs', replacement: 'true', span: { start: { line: 1, column: 29 }, end: { line: 1, column: 34 } } } } },
          { summary: 'CaughtMutant', scenario: { Mutant: { file: 'src/lib.rs', replacement: 'false', span: { start: { line: 1, column: 29 }, end: { line: 1, column: 34 } } } } }
        ]
      }),
      'utf8'
    );
    const cargoMut = parseMutationReport(rustDir, { path: '.', thresholds: { mutationScore: 80 } }, { targets: ['src/lib.rs:1-1'] });
    assert.deepEqual(cargoMut.survivedMutants, [
      { file: 'src/lib.rs', line: 1, mutator: 'CargoMutant', replacement: 'true' }
    ]);

    // go-mutesting survivedMutants
    const goDir = setupBranchWithFile('calc.go', 'package main\nfunc Pos(x int) bool { return x > 0 }\n');
    fs.mkdirSync(path.join(goDir, 'reports/mutation'), { recursive: true });
    fs.writeFileSync(path.join(goDir, 'reports/mutation/go-mutesting.txt'), 'FAIL "calc.go:2:10" > -> >=\nPASS "calc.go:2:10" > -> <\n', 'utf8');
    const goMut = parseMutationReport(goDir, { path: '.', thresholds: { mutationScore: 80 } }, { targets: ['calc.go:1-2'] });
    assert.deepEqual(goMut.survivedMutants, [
      { file: 'calc.go', line: 2, mutator: 'GoMutant', replacement: 'FAIL "calc.go:2:10" > -> >=' }
    ]);

    // PITest XML survivedMutants + git mv promoted non-source uncovered lines
    const javaDir = setupBranchWithFile('src/main/java/com/app/Calc.java', 'package com.app;\npublic class Calc {\n  public boolean pos(int x) { return x > 0; }\n}\n');
    fs.mkdirSync(path.join(javaDir, 'target/pit-reports'), { recursive: true });
    fs.writeFileSync(
      path.join(javaDir, 'target/pit-reports/mutations.xml'),
      '<mutations><mutation detected="false" status="SURVIVED"><sourceFile>Calc.java</sourceFile><mutatedClass>com.app.Calc</mutatedClass><mutatedMethod>pos</mutatedMethod><lineNumber>3</lineNumber><mutator>org.pitest.mutationtest.engine.gregor.mutators.ConditionalsBoundaryMutator</mutator><description>changed conditional boundary</description></mutation></mutations>',
      'utf8'
    );
    const pitMut = parseMutationReport(javaDir, { path: '.', thresholds: { mutationScore: 80 } }, { targets: ['src/main/java/com/app/Calc.java:1-4'] });
    assert.deepEqual(pitMut.survivedMutants, [
      { file: 'src/main/java/com/app/Calc.java', line: 3, mutator: 'ConditionalsBoundaryMutator', replacement: 'changed conditional boundary' }
    ]);

    // git mv promoted non-source file uncovered lines
    const mvRepo = createTempGitRepo();
    cleanups.push(mvRepo.cleanup);
    fs.writeFileSync(path.join(mvRepo.dir, 'notes.txt'), 'export const x = 1;\nexport const y = 2;\n', 'utf8');
    git(mvRepo.dir, 'add', 'notes.txt');
    git(mvRepo.dir, 'commit', '-qm', 'docs: seed txt');
    git(mvRepo.dir, 'checkout', '-q', '-b', 'feat/mv', 'develop');
    git(mvRepo.dir, 'mv', 'notes.txt', 'promoted.mjs');
    git(mvRepo.dir, 'commit', '-qm', 'feat: promote txt to mjs');
    fs.mkdirSync(path.join(mvRepo.dir, 'coverage'), { recursive: true });
    fs.writeFileSync(path.join(mvRepo.dir, 'coverage/lcov.info'), 'SF:promoted.mjs\nDA:1,1\nDA:2,0\nLF:2\nLH:1\nend_of_record\n', 'utf8');
    const mvCov = parseCoverageReport(mvRepo.dir, { name: 'root', path: '.', commands: { coverageFile: 'coverage/lcov.info' }, thresholds: { diffCoverage: 85 } });
    assert.deepEqual(mvCov.uncovered, [{ file: 'promoted.mjs', lines: [2] }]);
  });
});
