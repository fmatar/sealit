import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkArchRings, patternMatchesPath } from '../../.agent/scripts/lib/arch.mjs';
import { createTempGitRepo, git } from '../helpers/test-harness.mjs';

const cleanups = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()();
});

function makeTmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-arch-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('Ring 1: lib/arch.mjs — Glob Matching & Concentric Clean Architecture Verification', () => {
  it('matches exact paths, directory prefixes, single-segment * and globstar ** patterns', () => {
    assert.equal(patternMatchesPath('src/core.mjs', './src/core.mjs'), true);
    assert.equal(patternMatchesPath('src/domain', 'src/domain/user.mjs'), true);
    assert.equal(patternMatchesPath('src/domain/', 'src/domain/user.mjs'), true);
    assert.equal(patternMatchesPath('src/domain', 'src/domain-extra/user.mjs'), false);
    assert.equal(patternMatchesPath('src/*.mjs', 'src/a.mjs'), true);
    assert.equal(patternMatchesPath('src/*.mjs', 'src/sub/a.mjs'), false);
    assert.equal(patternMatchesPath('src/**/*.mjs', 'src/sub/deep/a.mjs'), true);
    assert.equal(patternMatchesPath('src/a+b(1).mjs', 'src/a+b(1).mjs'), true);
  });

  it('skips cleanly when policy or src root is absent, and fails closed on invalid policy JSON', () => {
    const dir = makeTmpDir();
    assert.equal(checkArchRings({ repoRoot: dir }).passed, true);

    fs.mkdirSync(path.join(dir, '.archlens'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.archlens/policy.json'), '{ bad json', 'utf8');
    const bad = checkArchRings({ repoRoot: dir });
    assert.equal(bad.passed, false);
    assert.equal(bad.violations[0].type, 'POLICY_PARSE_ERROR');

    fs.writeFileSync(path.join(dir, '.archlens/policy.json'), JSON.stringify({ src: 'missing-src', levels: [] }), 'utf8');
    assert.equal(checkArchRings({ repoRoot: dir }).passed, true);
  });

  it('detects layer inversions, unmapped modules, circular dependencies, dynamic imports, and ignores comments/URLs', () => {
    const dir = makeTmpDir();
    fs.mkdirSync(path.join(dir, '.archlens'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src/core'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src/app'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src/unmapped'), { recursive: true });

    fs.writeFileSync(
      path.join(dir, '.archlens/policy.json'),
      JSON.stringify({
        src: 'src',
        order: ['domain-core', 'application'],
        levels: [['src/core/**'], ['src/app/**']]
      }),
      'utf8'
    );

    // Clean inward dependency + commented-out bad import + URL string literal
    fs.writeFileSync(
      path.join(dir, 'src/core/model.mjs'),
      `// import '../app/service.mjs';\n/* import('../app/service.mjs') */\nexport const URL = 'https://sealit.dev/docs';\n`,
      'utf8'
    );
    fs.writeFileSync(path.join(dir, 'src/app/service.mjs'), `import { URL } from '../core/model';\nexport const u = URL;\n`, 'utf8');
    const clean = checkArchRings({ repoRoot: dir });
    assert.equal(clean.passed, true, JSON.stringify(clean.violations));
    assert.equal(clean.filesChecked, 2);

    // Layer inversion via dynamic import + unmapped module + intra-ring cycle
    fs.writeFileSync(
      path.join(dir, 'src/core/model.mjs'),
      `export const load = () => import('../app/service.mjs');\n`,
      'utf8'
    );
    fs.writeFileSync(path.join(dir, 'src/app/a.mjs'), `import './b.mjs';\n`, 'utf8');
    fs.writeFileSync(path.join(dir, 'src/app/b.mjs'), `import './a.mjs';\n`, 'utf8');
    fs.writeFileSync(path.join(dir, 'src/unmapped/orphan.mjs'), `export const x = 1;\n`, 'utf8');

    const bad = checkArchRings({ repoRoot: dir });
    assert.equal(bad.passed, false);
    const types = new Set(bad.violations.map((v) => v.type));
    assert.equal(types.has('LAYER_VIOLATION'), true);
    assert.equal(types.has('CYCLE_VIOLATION'), true);
    assert.equal(types.has('UNMAPPED_MODULE'), true);
  });

  it('verifies concentric rings directly from immutable git commit objects (sha mode)', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    fs.mkdirSync(path.join(dir, '.archlens'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src/core'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src/app'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.archlens/policy.json'),
      JSON.stringify({
        src: 'src',
        order: ['domain-core', 'application'],
        levels: [['src/core/**'], ['src/app/**']]
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(dir, 'src/core/a.ts'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src/app/b.ts'), "import { a } from '../core/a.js';\nexport const b = a;\n", 'utf8');
    git(dir, 'add', '.archlens/policy.json', 'src');
    git(dir, 'commit', '-q', '-m', 'feat: valid rings');
    const cleanSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();

    const cleanRes = checkArchRings({ repoRoot: dir, sha: cleanSha });
    assert.equal(cleanRes.passed, true, JSON.stringify(cleanRes.violations));
    assert.equal(cleanRes.filesChecked, 2);

    // Dirty working tree violation must NOT affect immutable cleanSha check
    fs.writeFileSync(path.join(dir, 'src/core/a.ts'), "import '../app/b.js';\n", 'utf8');
    assert.equal(checkArchRings({ repoRoot: dir, sha: cleanSha }).passed, true);
    assert.equal(checkArchRings({ repoRoot: dir }).passed, false);
  });

  it('v0.0.5: lexical JS/TS scanner handles regex literals with /*, ignores imports inside strings/templates, resolves dotted filenames, .jsx, and src/**/foo.ts globs', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    fs.mkdirSync(path.join(dir, '.archlens'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src/core'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src/adapters'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.archlens/policy.json'),
      JSON.stringify({
        src: 'src',
        order: ['core', 'adapters'],
        levels: [['src/**/core/**'], ['src/adapters/**']]
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(dir, 'src/adapters/user.service.ts'), 'export const svc = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src/adapters/view.jsx'), 'export const View = () => null;\n', 'utf8');
    // Benign string/template containing fake import MUST NOT produce false violation
    fs.writeFileSync(
      path.join(dir, 'src/core/safe.ts'),
      'const doc = "import \'../adapters/user.service\';";\nconst tpl = `import "../adapters/view.jsx"`;\nexport const ok = doc + tpl;\n',
      'utf8'
    );
    assert.equal(checkArchRings({ repoRoot: dir }).passed, true);

    // Regex literal with /* followed by real import to dotted filename MUST be caught!
    fs.writeFileSync(
      path.join(dir, 'src/core/bad.ts'),
      'const re = /[/*]/g;\nimport { svc } from "../adapters/user.service";\nexport { svc as "x" } from "../adapters/view";\nexport const x = re.test("a") ? svc : 0;\n',
      'utf8'
    );
    const bad = checkArchRings({ repoRoot: dir });
    assert.equal(bad.passed, false);
    assert.ok(bad.violations.some((v) => v.toFile === 'src/adapters/user.service.ts'), JSON.stringify(bad.violations));
    assert.ok(bad.violations.some((v) => v.toFile === 'src/adapters/view.jsx'), JSON.stringify(bad.violations));

    // Round-2 R2-4: numeric division before URL string, quoted '{' inside template ${...}, and dynamic import inside ${...}
    fs.unlinkSync(path.join(dir, 'src/core/bad.ts'));
    fs.writeFileSync(
      path.join(dir, 'src/core/div.ts'),
      'const ratio = 1 / 2; const u = "https://example.com/a";\nimport { svc } from "../adapters/user.service";\nexport const v = ratio + u.length + svc;\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'src/core/tpl.ts'),
      'const x = `${"{"}`;\nconst rx = `${/\'/.test("a")}`;\nimport { svc } from "../adapters/user.service";\nconst dyn = `${await import("../adapters/view.jsx")}`;\nexport const y = x + rx + svc + dyn;\n',
      'utf8'
    );
    const r2 = checkArchRings({ repoRoot: dir });
    assert.equal(r2.passed, false);
    assert.ok(r2.violations.some((v) => v.fromFile === 'src/core/div.ts' && v.toFile === 'src/adapters/user.service.ts'), JSON.stringify(r2.violations));
    assert.ok(r2.violations.some((v) => v.fromFile === 'src/core/tpl.ts' && v.toFile === 'src/adapters/user.service.ts'), JSON.stringify(r2.violations));
    assert.ok(r2.violations.some((v) => v.fromFile === 'src/core/tpl.ts' && v.toFile === 'src/adapters/view.jsx'), JSON.stringify(r2.violations));

    // Bug 8b: unescaped ? in patternMatchesPath must act as single-char glob wildcard, never regex quantifier
    assert.equal(patternMatchesPath('?*.md', 'a.md'), true);
    assert.equal(patternMatchesPath('?*.md', '.md'), false);
    assert.equal(patternMatchesPath('docs/*/foo?.md', 'docs/a/foo1.md'), true);
    assert.equal(patternMatchesPath('docs/*/foo?.md', 'docs/a/fo.md'), false);
    assert.equal(patternMatchesPath('docs/foo?.md', 'docs/foo1.md'), true);
    assert.equal(patternMatchesPath('docs/foo?.md', 'docs/fo.md'), false);

    // Bug 9: postfix ++/--, if (...) /re/, export default /re/, JSX closing tags + apostrophes, export * as default, unicode escapes, and ?query/#hash
    fs.writeFileSync(path.join(dir, 'src/core/post.ts'), 'let x = 1;\nconst y = x++ / 2; const z = x-- / 3;\nimport { svc } from "../adapters/user.service.js?v=1#top";\nexport const p = y + z + svc;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src/core/ctrl.ts'), 'if (true) /don\'t/.test("a");\nexport default /can\'t/;\nimport { svc } from "../\\u0061dapters/user.service";\nexport const c = svc;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src/core/view.tsx'), 'export const V = () => <div>hi</div>;\nexport const W = () => <div>don\'t break</div>; import { svc } from "../adapters/user.service";\nexport const u = svc;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src/core/spaceless.tsx'), "import svc from'../adapters/user.service';\nexport const S = () => <span>{svc}</span>;\n", 'utf8');
    fs.writeFileSync(path.join(dir, 'src/core/reexport.ts'), 'export * as default from "../adapters/user.service";\n', 'utf8');
    const r3 = checkArchRings({ repoRoot: dir });
    assert.equal(r3.passed, false);
    for (const fromFile of ['src/core/post.ts', 'src/core/ctrl.ts', 'src/core/view.tsx', 'src/core/spaceless.tsx', 'src/core/reexport.ts']) {
      assert.ok(r3.violations.some((v) => v.fromFile === fromFile && v.toFile === 'src/adapters/user.service.ts'), `Expected layer violation from ${fromFile}: ${JSON.stringify(r3.violations)}`);
    }
  });

  it('H1: resolves tsconfig.json and jsconfig.json compilerOptions.paths and baseUrl aliases (with JSONC comments, trailing commas, and extends) in disk and sha modes', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    fs.mkdirSync(path.join(dir, '.archlens'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src/core'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src/adapters'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.archlens/policy.json'),
      JSON.stringify({
        src: 'src',
        order: ['core', 'adapters'],
        levels: [['src/core/**'], ['src/adapters/**']]
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'tsconfig.base.json'),
      [
        '{',
        '  // JSONC single-line comment with https://url/inside',
        '  /* Block comment */',
        '  "compilerOptions": {',
        '    "baseUrl": ".",',
        '    "paths": {',
        '      "@/*": ["src/*",],',
        '      "@core/*": ["src/core/*"],',
        '    },',
        '  },',
        '}'
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'tsconfig.json'),
      '{\n  "extends": "./tsconfig.base.json",\n  "compilerOptions": {\n    "strict": true,\n  },\n}\n',
      'utf8'
    );
    fs.writeFileSync(path.join(dir, 'src/adapters/http.ts'), 'export const fetchUser = () => ({ id: 1 });\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'src/core/usecase.ts'),
      "import { fetchUser } from '@/adapters/http';\nexport const run = () => fetchUser();\n",
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'src/core/baseurl-bad.ts'),
      "import { fetchUser } from 'src/adapters/http';\nexport const run2 = () => fetchUser();\n",
      'utf8'
    );

    const diskRes = checkArchRings({ repoRoot: dir });
    assert.equal(diskRes.passed, false, 'Alias import from core -> @/adapters/http must trigger LAYER_VIOLATION');
    assert.ok(diskRes.violations.some((v) => v.type === 'LAYER_VIOLATION' && v.fromFile === 'src/core/usecase.ts' && v.toFile === 'src/adapters/http.ts'));
    assert.ok(diskRes.violations.some((v) => v.type === 'LAYER_VIOLATION' && v.fromFile === 'src/core/baseurl-bad.ts' && v.toFile === 'src/adapters/http.ts'));

    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'test: alias violation');
    const sha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
    const shaRes = checkArchRings({ repoRoot: dir, sha });
    assert.equal(shaRes.passed, false);
    assert.ok(shaRes.violations.some((v) => v.type === 'LAYER_VIOLATION' && v.fromFile === 'src/core/usecase.ts' && v.toFile === 'src/adapters/http.ts'));
    assert.ok(shaRes.violations.some((v) => v.type === 'LAYER_VIOLATION' && v.fromFile === 'src/core/baseurl-bad.ts' && v.toFile === 'src/adapters/http.ts'));

    // jsconfig.json fallback when tsconfig.json is removed
    fs.rmSync(path.join(dir, 'tsconfig.json'));
    fs.rmSync(path.join(dir, 'tsconfig.base.json'));
    fs.unlinkSync(path.join(dir, 'src/core/baseurl-bad.ts'));
    fs.writeFileSync(
      path.join(dir, 'jsconfig.json'),
      JSON.stringify({ compilerOptions: { baseUrl: 'src', paths: { '@/*': ['./*'] } } }, null, 2),
      'utf8'
    );
    const jsRes = checkArchRings({ repoRoot: dir });
    assert.equal(jsRes.passed, false);
    assert.ok(jsRes.violations.some((v) => v.type === 'LAYER_VIOLATION' && v.fromFile === 'src/core/usecase.ts' && v.toFile === 'src/adapters/http.ts'));
  });

  it('H2: reports skipped (no JS/TS sources) instead of verified (0 modules) on Python/Go repositories', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    fs.mkdirSync(path.join(dir, '.archlens'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'app'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.archlens/policy.json'), JSON.stringify({ src: '.', order: [], levels: [] }), 'utf8');
    fs.writeFileSync(path.join(dir, 'app/main.py'), 'def main():\n    return 0\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'main.go'), 'package main\nfunc main() {}\n', 'utf8');

    const diskRes = checkArchRings({ repoRoot: dir });
    assert.equal(diskRes.passed, true);
    assert.equal(diskRes.skipped, true);
    assert.equal(diskRes.filesChecked, 0);
    assert.match(diskRes.message, /skipped \(no JS\/TS sources\)/i);

    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'chore: python + go sources');
    const sha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
    const shaRes = checkArchRings({ repoRoot: dir, sha });
    assert.equal(shaRes.passed, true);
    assert.equal(shaRes.skipped, true);
    assert.match(shaRes.message, /skipped \(no JS\/TS sources\)/i);
  });

  it('MIN-2: child compilerOptions.paths replaces parent paths wholesale (tsc extends semantics) and resolves relative to declaring config dir without baseUrl', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    fs.mkdirSync(path.join(dir, '.archlens'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src/core'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src/adapters'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.archlens/policy.json'),
      JSON.stringify({
        src: 'src',
        order: ['core', 'adapters'],
        levels: [['src/core/**'], ['src/adapters/**']]
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'tsconfig.base.json'),
      JSON.stringify({
        compilerOptions: {
          paths: {
            '@parent-only/*': ['./adapters/*']
          }
        }
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'src/tsconfig.json'),
      JSON.stringify({
        extends: '../tsconfig.base.json',
        compilerOptions: {
          paths: {
            '@child-adapters/*': ['./adapters/*']
          }
        }
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(dir, 'src/adapters/http.ts'), 'export const fetchUser = () => 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'src/core/clean.ts'),
      "import { x } from '@parent-only/http';\nexport const clean = () => x;\n",
      'utf8'
    );

    // @parent-only/* was overridden wholesale by child src/tsconfig.json compilerOptions.paths
    const cleanRes = checkArchRings({ repoRoot: dir });
    assert.equal(cleanRes.passed, true, `Overridden parent paths key must not resolve: ${JSON.stringify(cleanRes.violations)}`);

    // Child @child-adapters/* declared in src/tsconfig.json (without baseUrl) resolves relative to src/
    fs.writeFileSync(
      path.join(dir, 'src/core/violate.ts'),
      "import { fetchUser } from '@child-adapters/http';\nexport const bad = () => fetchUser();\n",
      'utf8'
    );
    const badRes = checkArchRings({ repoRoot: dir });
    assert.equal(badRes.passed, false);
    assert.ok(
      badRes.violations.some((v) => v.type === 'LAYER_VIOLATION' && v.fromFile === 'src/core/violate.ts' && v.toFile === 'src/adapters/http.ts'),
      JSON.stringify(badRes.violations)
    );
  });
});
