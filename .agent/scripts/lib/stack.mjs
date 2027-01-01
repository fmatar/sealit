import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileExists, hasBranch, parseCommandArgv, readFileSafe, resolveInsideRepo } from './git.mjs';

export const DEFAULT_QUALITY_THRESHOLDS = Object.freeze({
  diffCoverage: 85,
  mutationScore: null
});

export const DEFAULT_QUALITY_GATE_CHECK = 'Sealit Quality Gate & Merge Receipt Verification';
export const DEFAULT_CI_RUNS_ON = "${{ vars.SEALIT_RUNS_ON || vars.SDLC_RUNS_ON || 'ubuntu-latest' }}";
const LEGACY_CI_RUNS_ON = new Set(["${{ vars.SDLC_RUNS_ON || 'ubuntu-latest' }}", "${{ vars.SEALIT_RUNS_ON || 'ubuntu-latest' }}"]);

export const LEGACY_TOP_KEYS = Object.freeze(['gates', 'testing', 'lanes', 'projectManagement', 'profile', 'generatedAt']);
export const COMMAND_KEYS = Object.freeze(['lint', 'build', 'test', 'coverage', 'mutation']);

export const ADOPTION_LEVEL_NAMES = Object.freeze(['check', 'agent', 'drift', 'proof']);
export const ADOPTION_LEVEL_DESCRIPTIONS = Object.freeze({
  0: '0 (check) — GitHub Action only: changed-line coverage and mutation check on pull requests.',
  1: '1 (agent) — Agent rules & skills: AI agent runs sealit check before finishing; never blocks commits.',
  2: '2 (drift) — Drift guard: spec, dependency, and API contract changes require a signed ADR.',
  3: '3 (proof) — Full merge proof: protected branches, two independent reviews, and signed merge receipts.'
});

export function parseAdoptionLevel(raw) {
  if (raw === 0 || raw === 1 || raw === 2 || raw === 3) return raw;
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (s === '0' || s === 'check') return 0;
  if (s === '1' || s === 'agent') return 1;
  if (s === '2' || s === 'drift') return 2;
  if (s === '3' || s === 'proof') return 3;
  return null;
}

export const CONFIG_SCHEMA_KEYS = Object.freeze({
  root: Object.freeze(['$schema', 'version', 'level', 'branching', 'receipts', 'ci', 'archlens', 'modules', 'exemptions', ...LEGACY_TOP_KEYS]),
  receipts: Object.freeze(['requireForDocsOnly', 'storage']),
  ci: Object.freeze(['runsOn', 'checkName']),
  archlens: Object.freeze(['enabled', 'policyPath']),
  module: Object.freeze(['name', 'path', 'language', 'stack', 'commands', 'thresholds']),
  commands: Object.freeze([...COMMAND_KEYS, 'coverageFile']),
  thresholds: Object.freeze(['diffCoverage', 'mutationScore']),
  exemption: Object.freeze(['id', 'file', 'reason', 'addedAt'])
});

function normalizeThreshold(val, fallback) {
  if (val === null || val === false) return null;
  if (val === undefined) return fallback;
  const num = Number(val);
  return Number.isFinite(num) ? num : fallback;
}

export function migrateConfigObject(rawCfg) {
  const warnings = [];
  if (!rawCfg || typeof rawCfg !== 'object' || Array.isArray(rawCfg)) {
    return { config: null, warnings, migrated: false };
  }

  const clone = structuredClone(rawCfg);
  let migrated = false;

  for (const legacyKey of LEGACY_TOP_KEYS) {
    if (Object.prototype.hasOwnProperty.call(clone, legacyKey)) {
      migrated = true;
      warnings.push(`Deprecated config key '${legacyKey}' detected; run 'sealit doctor --fix' to upgrade to v0.1.0 schema.`);
    }
  }

  const gates = clone.gates && typeof clone.gates === 'object' ? clone.gates : {};
  const testing = clone.testing && typeof clone.testing === 'object' ? clone.testing : {};

  if (Array.isArray(clone.modules) && clone.modules.length > 0 && clone.modules[0] && typeof clone.modules[0] === 'object') {
    const first = clone.modules[0];
    first.commands = first.commands && typeof first.commands === 'object' ? { ...first.commands } : {};
    first.thresholds = first.thresholds && typeof first.thresholds === 'object' ? { ...first.thresholds } : {};

    if (first.commands.test === undefined && testing.testCommand !== undefined) {
      first.commands.test = testing.testCommand;
    }
    if (first.commands.coverage === undefined && testing.coverageCommand !== undefined) {
      first.commands.coverage = testing.coverageCommand;
    }
    if (first.commands.mutation === undefined && testing.mutationCommand !== undefined) {
      first.commands.mutation = testing.mutationCommand;
    }

    if (first.thresholds.diffCoverage === undefined) {
      if (gates.minDiffCoverage !== undefined) first.thresholds.diffCoverage = gates.minDiffCoverage;
      else if (testing.coverageThreshold !== undefined) first.thresholds.diffCoverage = testing.coverageThreshold;
    }
    if (first.thresholds.mutationScore === undefined) {
      if (gates.minMutationScore !== undefined) first.thresholds.mutationScore = gates.minMutationScore;
      else if (testing.mutationThreshold !== undefined) first.thresholds.mutationScore = testing.mutationThreshold;
    }
  }

  if (Array.isArray(clone.modules)) {
    for (const mod of clone.modules) {
      if (!mod || typeof mod !== 'object') continue;
      mod.commands = mod.commands && typeof mod.commands === 'object' ? mod.commands : {};
      const defaultCov = mod.commands.coverage ? DEFAULT_QUALITY_THRESHOLDS.diffCoverage : null;
      const defaultMut = mod.commands.mutation ? 80 : DEFAULT_QUALITY_THRESHOLDS.mutationScore;
      mod.thresholds = {
        diffCoverage: normalizeThreshold(mod.thresholds?.diffCoverage, defaultCov),
        mutationScore: normalizeThreshold(mod.thresholds?.mutationScore, defaultMut)
      };
    }
  }

  if (!Array.isArray(clone.exemptions)) {
    const legacyExPath = clone.__legacyExemptions;
    clone.exemptions = Array.isArray(legacyExPath) ? legacyExPath : [];
  }

  clone.ci = {
    runsOn: clone.ci?.runsOn || DEFAULT_CI_RUNS_ON,
    checkName: clone.ci?.checkName || DEFAULT_QUALITY_GATE_CHECK
  };
  clone.archlens = {
    enabled: clone.archlens?.enabled !== false,
    policyPath: clone.archlens?.policyPath || '.archlens/policy.json'
  };

  return { config: clone, warnings, migrated };
}

function detectNodeTestGlobs(abs) {
  const dirs = ['tests', 'test', '__tests__'].filter((d) => fileExists(path.join(abs, d)));
  if (dirs.length > 0) return dirs.map((d) => `"${d}/**/*.test.*"`).join(' ');
  if (fileExists(path.join(abs, 'src'))) return '"src/**/*.test.*"';
  return '"tests/**/*.test.mjs"';
}

function detectPm(abs) {
  if (fileExists(path.join(abs, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fileExists(path.join(abs, 'yarn.lock'))) return 'yarn';
  if (fileExists(path.join(abs, 'bun.lockb')) || fileExists(path.join(abs, 'bun.lock'))) return 'bun';
  return null;
}

export function detectStack(repoRoot = '.', { name = 'root', relPath = '.', parentPm = null } = {}) {
  const abs = path.resolve(repoRoot);
  const pkgPath = path.join(abs, 'package.json');

  if (fileExists(pkgPath)) {
    let pkg = {};
    try {
      pkg = JSON.parse(readFileSafe(pkgPath) || '{}');
    } catch {}
    const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    const isTs = fileExists(path.join(abs, 'tsconfig.json')) || Boolean(deps.typescript);
    const hasStryker = Boolean(deps['@stryker-mutator/core']) || fileExists(path.join(abs, 'stryker.config.json'));
    const pm = detectPm(abs) || parentPm || 'npm';
    const runScript = (sName, silent = false) => (pm === 'npm' ? (silent ? `npm run --silent ${sName}` : `npm run ${sName}`) : `${pm} run ${sName}`);
    const hasVitest = Boolean(deps.vitest);
    const hasVitestCov = hasVitest && Boolean(deps['@vitest/coverage-v8'] || deps['@vitest/coverage-istanbul']);
    const hasJest = Boolean(deps.jest);
    const hasC8 = Boolean(deps.c8);
    const nodeGlobs = detectNodeTestGlobs(abs);

    const testCmd = scripts.test
      ? (pm === 'bun' ? 'bun run test' : `${pm} test`)
      : hasVitest
        ? './node_modules/.bin/vitest run'
        : hasJest
          ? './node_modules/.bin/jest'
          : `node --test --test-reporter=dot ${nodeGlobs}`;
    const covCmd = scripts['test:coverage']
      ? runScript('test:coverage')
      : hasVitestCov
        ? './node_modules/.bin/vitest run --coverage --coverage.reporter=lcov --coverage.reportsDirectory=coverage'
        : hasVitest
          ? null
          : hasJest
            ? './node_modules/.bin/jest --coverage --coverageReporters=lcov --coverageDirectory=coverage'
            : hasC8 && scripts.test
              ? `./node_modules/.bin/c8 --reporter=lcov --reports-dir=coverage ${pm === 'bun' ? 'bun run test' : `${pm} test`}`
              : `node --test --experimental-test-coverage --test-reporter=lcov --test-reporter-destination=coverage/lcov.info --test-reporter=dot --test-reporter-destination=stdout ${nodeGlobs}`;

    return {
      name,
      path: relPath,
      language: isTs ? 'typescript' : 'javascript',
      commands: {
        lint: scripts.lint ? runScript('lint', true) : null,
        build: scripts.build ? runScript('build') : null,
        test: testCmd,
        coverage: covCmd,
        coverageFile: covCmd ? 'coverage/lcov.info' : null,
        mutation: hasStryker ? './node_modules/.bin/stryker run' : null
      },
      thresholds: {
        diffCoverage: covCmd ? 85 : null,
        mutationScore: hasStryker ? 80 : null
      }
    };
  }

  const presets = [
    [['Cargo.toml'], 'rust', 'cargo clippy -- -D warnings', 'cargo build', 'cargo test', 'cargo llvm-cov --lcov --output-path coverage/lcov.info', 'coverage/lcov.info'],
    [['go.mod'], 'go', 'go vet ./...', 'go build ./...', 'go test ./...', 'go test -coverprofile=coverage/cover.out ./...', 'coverage/cover.out'],
    [['pyproject.toml', 'requirements.txt'], 'python', null, null, 'pytest', 'pytest --cov --cov-report=xml:coverage/coverage.xml', 'coverage/coverage.xml'],
    [['pom.xml'], 'java', null, 'mvn test-compile', 'mvn test', 'mvn jacoco:prepare-agent test jacoco:report', 'target/site/jacoco/jacoco.xml'],
    [['build.gradle', 'build.gradle.kts'], 'java', null, './gradlew classes', './gradlew test', './gradlew test jacocoTestReport', 'build/reports/jacoco/test/jacocoTestReport.xml']
  ];
  for (const [manifests, language, lint, build, test, coverage, coverageFile] of presets) {
    if (manifests.some((m) => fileExists(path.join(abs, m)))) {
      return {
        name,
        path: relPath,
        language,
        commands: { lint, build, test, coverage, coverageFile, mutation: null },
        thresholds: { diffCoverage: 85, mutationScore: null }
      };
    }
  }

  return {
    name,
    path: relPath,
    language: 'generic',
    commands: { lint: null, build: null, test: null, coverage: null, coverageFile: null, mutation: null },
    thresholds: { diffCoverage: null, mutationScore: null }
  };
}

function expandWorkspacePattern(absRoot, rawPat) {
  const clean = String(rawPat || '').trim().replace(/^['"]|['"]$/g, '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!clean || clean.startsWith('!') || clean.includes('..') || clean === '.') return [];
  const segs = clean.split('/').filter(Boolean);
  if (segs.length > 8) return [];
  let dirs = [absRoot];
  for (const seg of segs) {
    const next = [];
    for (const d of dirs) {
      if (next.length >= 256) break;
      if (seg === '**') {
        const seenDirs = new Set(next);
        const queue = [{ dir: d, depth: 0 }];
        while (queue.length > 0 && next.length < 256) {
          const { dir: curDir, depth } = queue.shift();
          if (!seenDirs.has(curDir)) {
            seenDirs.add(curDir);
            next.push(curDir);
            if (next.length >= 256) break;
          }
          if (depth >= 8) continue;
          let entries = [];
          try { entries = fs.readdirSync(curDir, { withFileTypes: true }); } catch { continue; }
          for (const e of entries) {
            if (!e.isDirectory() || e.isSymbolicLink() || e.name.startsWith('.') || e.name === 'node_modules') continue;
            queue.push({ dir: path.join(curDir, e.name), depth: depth + 1 });
          }
        }
      } else if (seg === '*') {
        let entries = [];
        try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
        for (const e of entries) {
          if (!e.isDirectory() || e.isSymbolicLink() || e.name.startsWith('.') || e.name === 'node_modules') continue;
          next.push(path.join(d, e.name));
          if (next.length >= 256) break;
        }
      } else {
        const cand = path.join(d, seg);
        try {
          const st = fs.lstatSync(cand);
          if (st.isDirectory() && !st.isSymbolicLink()) next.push(cand);
        } catch {}
      }
    }
    dirs = next;
  }
  const out = [];
  for (const d of dirs) {
    const rel = path.relative(absRoot, d).replace(/\\/g, '/');
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    try { resolveInsideRepo(absRoot, rel); out.push(rel); } catch {}
  }
  return out;
}

export function detectWorkspaceModules(repoRoot = '.') {
  const absRoot = path.resolve(repoRoot);
  const parentPm = detectPm(absRoot);
  const memberSpecs = [];

  // 1. JS/TS workspaces (package.json workspaces & pnpm-workspace.yaml)
  const jsPatterns = [];
  const pkgRaw = readFileSafe(path.join(absRoot, 'package.json'));
  if (pkgRaw) {
    try {
      const pkg = JSON.parse(pkgRaw);
      const ws = Array.isArray(pkg.workspaces) ? pkg.workspaces : Array.isArray(pkg.workspaces?.packages) ? pkg.workspaces.packages : [];
      jsPatterns.push(...ws);
    } catch {}
  }
  const pnpmWs = readFileSafe(path.join(absRoot, 'pnpm-workspace.yaml'));
  if (pnpmWs) {
    let inPackages = false;
    for (const line of pnpmWs.replace(/\r\n/g, '\n').split('\n')) {
      if (/^\s*packages\s*:/.test(line)) { inPackages = true; continue; }
      if (inPackages && /^\S/.test(line)) inPackages = false;
      const m = inPackages && line.match(/^\s*-\s*(.+?)\s*$/);
      if (m) jsPatterns.push(m[1].replace(/\s+#.*$/, '').trim());
    }
  }
  for (const pat of jsPatterns) {
    for (const rel of expandWorkspacePattern(absRoot, pat)) {
      if (fileExists(path.join(absRoot, rel, 'package.json'))) memberSpecs.push(rel);
    }
  }

  // 2. Rust Cargo workspace
  const cargoRaw = readFileSafe(path.join(absRoot, 'Cargo.toml'));
  if (cargoRaw && /^\s*\[workspace\]/m.test(cargoRaw)) {
    const wsSec = cargoRaw.match(/(?:^|\r?\n)\s*\[workspace\]([\s\S]*?)(?=\r?\n\s*\[|$)/);
    const m = wsSec && wsSec[1].match(/\bmembers\s*=\s*\[([\s\S]*?)\]/);
    if (m) {
      for (const item of m[1].matchAll(/["']([^"']+)["']/g)) {
        for (const rel of expandWorkspacePattern(absRoot, item[1])) {
          if (fileExists(path.join(absRoot, rel, 'Cargo.toml'))) memberSpecs.push(rel);
        }
      }
    }
  }

  // 3. Go workspace (go.work)
  const goWork = readFileSafe(path.join(absRoot, 'go.work'));
  if (goWork) {
    for (const block of goWork.matchAll(/use\s*\(([\s\S]*?)\)/g)) {
      for (const line of block[1].split(/\r?\n/)) {
        const cleaned = line.replace(/\/\/.*$/, '').trim().replace(/^["']|["']$/g, '');
        for (const rel of expandWorkspacePattern(absRoot, cleaned)) {
          if (fileExists(path.join(absRoot, rel, 'go.mod'))) memberSpecs.push(rel);
        }
      }
    }
    for (const single of goWork.matchAll(/^\s*use\s+([^\s(]+)\s*$/gm)) {
      for (const rel of expandWorkspacePattern(absRoot, single[1])) {
        if (fileExists(path.join(absRoot, rel, 'go.mod'))) memberSpecs.push(rel);
      }
    }
  }

  const uniqueRels = [...new Set(memberSpecs)].sort();
  if (uniqueRels.length === 0) return [detectStack(absRoot)];

  const usedNames = new Set();
  return uniqueRels.map((rel) => {
    const baseName = path.posix.basename(rel).replace(/[^A-Za-z0-9._-]/g, '-') || 'pkg';
    let modName = usedNames.has(baseName) ? rel.replace(/[^A-Za-z0-9._-]/g, '-') : baseName;
    while (usedNames.has(modName)) modName += '_';
    usedNames.add(modName);
    return detectStack(path.join(absRoot, rel), { name: modName, relPath: rel, parentPm });
  });
}

export function generateConfig(repoRoot = '.', { level = null, branching = null, receipts = null } = {}) {
  const modules = detectWorkspaceModules(repoRoot);
  const parsedLevel = level !== null && level !== undefined ? parseAdoptionLevel(level) : null;
  const hasGit = fileExists(path.resolve(repoRoot, '.git'));
  const inferredBranching = branching || (hasGit && !hasBranch('develop', repoRoot) ? 'trunk' : null);
  return {
    $schema: './schemas/sealit-config.schema.json',
    version: '0.1.0',
    ...(parsedLevel !== null ? { level: parsedLevel } : {}),
    ...(inferredBranching ? { branching: inferredBranching } : {}),
    ...(receipts && typeof receipts === 'object' ? { receipts: { ...receipts } } : {}),
    ci: {
      runsOn: DEFAULT_CI_RUNS_ON,
      checkName: DEFAULT_QUALITY_GATE_CHECK
    },
    archlens: {
      enabled: true,
      policyPath: '.archlens/policy.json'
    },
    modules,
    exemptions: []
  };
}

export function upgradeConfigToV010(rawCfg) {
  const { config } = migrateConfigObject(rawCfg);
  if (!config) return null;
  const cleanModules = (config.modules || []).map((mod) => ({
    name: mod.name,
    path: mod.path,
    ...(mod.language ? { language: mod.language } : {}),
    commands: {
      lint: mod.commands?.lint ?? null,
      build: mod.commands?.build ?? null,
      test: mod.commands?.test ?? null,
      coverage: mod.commands?.coverage ?? null,
      coverageFile: mod.commands?.coverageFile ?? null,
      mutation: mod.commands?.mutation ?? null
    },
    thresholds: {
      diffCoverage: mod.commands?.coverage ? (mod.thresholds?.diffCoverage ?? DEFAULT_QUALITY_THRESHOLDS.diffCoverage) : null,
      mutationScore: mod.commands?.mutation ? (mod.thresholds?.mutationScore ?? 80) : null
    }
  }));
  const rawRunsOn = config.ci?.runsOn;
  return {
    $schema: './schemas/sealit-config.schema.json',
    version: '0.1.0',
    ...(Number.isInteger(config.level) && config.level >= 0 && config.level <= 3 ? { level: config.level } : {}),
    ...(config.branching === 'trunk' || config.branching === 'gitflow' ? { branching: config.branching } : {}),
    ...(config.receipts && typeof config.receipts === 'object' && !Array.isArray(config.receipts) ? { receipts: config.receipts } : {}),
    ci: {
      runsOn: !rawRunsOn || LEGACY_CI_RUNS_ON.has(rawRunsOn) ? DEFAULT_CI_RUNS_ON : rawRunsOn,
      checkName: config.ci?.checkName || DEFAULT_QUALITY_GATE_CHECK
    },
    archlens: {
      enabled: config.archlens?.enabled !== false,
      policyPath: config.archlens?.policyPath || '.archlens/policy.json'
    },
    modules: cleanModules,
    exemptions: Array.isArray(config.exemptions) ? config.exemptions : []
  };
}

export const PYTHON_STDLIB_LCOV_SCRIPT = [
  'import ast, importlib.util, os, sys, trace, unittest',
  'root = os.path.realpath(os.getcwd())',
  'sys.path.insert(0, root)',
  'def run_plain_funcs():',
  '    ran = 0',
  '    for dp, dns, fns in os.walk(root):',
  '        dns[:] = [d for d in dns if not d.startswith(".") and d not in ("venv", "node_modules", "__pycache__", "coverage")]',
  '        for f in sorted(fns):',
  '            if not (f.startswith("test_") or f.endswith("_test.py")) or not f.endswith(".py"): continue',
  '            sp = importlib.util.spec_from_file_location(f"_t_{ran}", os.path.join(dp, f))',
  '            mod = importlib.util.module_from_spec(sp)',
  '            sp.loader.exec_module(mod)',
  '            for k, v in list(vars(mod).items()):',
  '                if k.startswith("test_") and callable(v) and not isinstance(v, type): ran += 1; v()',
  '    return ran',
  'def run_suite():',
  '    try:',
  '        import pytest',
  '        return pytest.main(["-q"]) == 0',
  '    except ImportError:',
  '        suite = unittest.defaultTestLoader.discover(root)',
  '        res = unittest.TextTestRunner(stream=open(os.devnull, "w"), verbosity=0).run(suite)',
  '        if not res.wasSuccessful(): return False',
  '        if suite.countTestCases() == 0:',
  '            try: run_plain_funcs()',
  '            except Exception: return False',
  '        return True',
  'if "--test-only" in sys.argv[1:]: sys.exit(0 if run_suite() else 1)',
  'tr = trace.Trace(count=1, trace=0)',
  'ok = tr.runfunc(run_suite)',
  'if not ok: sys.exit(1)',
  'counts = {}',
  'for (fn, ln), c in tr.results().counts.items():',
  '    rf = os.path.realpath(fn)',
  '    if rf.startswith(root + os.sep) and not os.path.basename(rf).startswith(".sealit-"):',
  '        counts.setdefault(rf, {})[ln] = counts.get(rf, {}).get(ln, 0) + c',
  'os.makedirs("coverage", exist_ok=True)',
  'with open("coverage/lcov.info", "w", encoding="utf-8") as out:',
  '    for dirpath, dirnames, filenames in os.walk(root):',
  '        dirnames[:] = [d for d in dirnames if not d.startswith(".") and d not in ("venv", "node_modules", "__pycache__", "coverage")]',
  '        for f in sorted(filenames):',
  '            if not f.endswith(".py") or f.startswith("test_") or f.endswith("_test.py") or f == "conftest.py": continue',
  '            af = os.path.realpath(os.path.join(dirpath, f))',
  '            try: tree = ast.parse(open(af, "r", encoding="utf-8").read(), filename=af)',
  '            except Exception: continue',
  '            stmts = sorted({n.lineno for n in ast.walk(tree) if isinstance(n, ast.stmt) and hasattr(n, "lineno") and not (isinstance(n, ast.Expr) and isinstance(getattr(n, "value", None), ast.Constant) and isinstance(n.value.value, str))})',
  '            if not stmts: continue',
  '            rel = os.path.relpath(af, root).replace(os.sep, "/")',
  '            out.write(f"SF:{rel}\\n")',
  '            fc = counts.get(af, {})',
  '            lh = 0',
  '            for ln in stmts:',
  '                h = fc.get(ln, 0)',
  '                if h > 0: lh += 1',
  '                out.write(f"DA:{ln},{h}\\n")',
  '            out.write(f"LF:{len(stmts)}\\nLH:{lh}\\nend_of_record\\n")'
].join('\n');

function maskStringsAndSplitComment(line, isPy) {
  let masked = '';
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && i + 1 < line.length) {
        masked += '__';
        i++;
        continue;
      }
      if (ch === quote) {
        quote = '';
        masked += ch;
      } else {
        masked += '_';
      }
      continue;
    }
    if (!isPy && ch === '/' && line[i + 1] === '/') {
      return { code: line.slice(0, i), maskedCode: masked, comment: line.slice(i) };
    }
    if (isPy && ch === '#') {
      return { code: line.slice(0, i), maskedCode: masked, comment: line.slice(i) };
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    masked += ch;
  }
  return { code: line, maskedCode: masked, comment: '' };
}

export function generateLineMutants(relFile, rawContent, changedLines = null, { maxMutants = 60 } = {}) {
  const eol = String(rawContent || '').includes('\r\n') ? '\r\n' : '\n';
  const lines = String(rawContent || '').replace(/\r\n/g, '\n').split('\n');
  const lineFilter = Array.isArray(changedLines) ? new Set(changedLines) : changedLines instanceof Set ? changedLines : null;
  const isPy = /\.py$/i.test(relFile);
  const isGoOrRs = /\.(?:go|rs)$/i.test(relFile);
  const cap = Number.isInteger(maxMutants) && maxMutants > 0 ? maxMutants : 60;
  const mutants = [];
  const seen = new Set();
  let budgetExhausted = false;

  const pushMutant = (idx, nextLine, mutator, replacement) => {
    if (nextLine === lines[idx]) return false;
    const copy = [...lines];
    copy[idx] = nextLine;
    const mutatedContent = copy.join(eol);
    if (seen.has(mutatedContent)) return false;
    if (mutants.length >= cap) {
      budgetExhausted = true;
      return false;
    }
    seen.add(mutatedContent);
    mutants.push({ file: relFile, line: idx + 1, mutator, replacement, mutatedContent });
    return true;
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    if (lineFilter && !lineFilter.has(lineNo)) continue;
    const trimmed = lines[idx].trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('/*') || trimmed.startsWith('*') || trimmed.startsWith('@')) continue;
    if (/^(?:import\b|from\s+\S+\s+import\b|package\s+\w+|(?:export\s+)?(?:type|interface)\s+\w+)/.test(trimmed)) continue;

    const { code, maskedCode, comment } = maskStringsAndSplitComment(lines[idx], isPy);
    if (!code.trim()) continue;
    let addedOnLine = 0;

    if (isPy) {
      const cm = /^(\s*(?:if|elif)\s+)(.+?)(:\s*)$/.exec(code);
      if (cm) {
        for (const lit of ['True', 'False']) {
          if (cm[2].trim() !== lit && pushMutant(idx, `${cm[1]}${lit}${cm[3]}${comment}`, 'ConditionalExpression', lit)) addedOnLine++;
        }
      }
    } else if (isGoOrRs) {
      const cm = /^(\s*(?:else\s+)?if\s+)(.+?)(\s*\{\s*)$/.exec(code);
      if (cm && !maskedCode.includes(';') && !maskedCode.includes(':=') && !/\blet\b/.test(maskedCode)) {
        for (const lit of ['true', 'false']) {
          if (cm[2].trim() !== lit && pushMutant(idx, `${cm[1]}${lit}${cm[3]}${comment}`, 'ConditionalExpression', lit)) addedOnLine++;
        }
      }
    } else {
      const cm = /^(\s*(?:else\s+)?if\s*\()(.+)(\)\s*\{\s*)$/.exec(code);
      if (cm) {
        for (const lit of ['true', 'false']) {
          if (cm[2].trim() !== lit && pushMutant(idx, `${cm[1]}${lit}${cm[3]}${comment}`, 'ConditionalExpression', lit)) addedOnLine++;
        }
      }
    }

    const eqPairs = [['===', '!=='], ['!==', '==='], ['>=', '<'], ['<=', '>'], [' > ', ' <= '], [' < ', ' >= ']];
    for (const [from, to] of eqPairs) {
      const pos = maskedCode.indexOf(from);
      if (pos !== -1 && pushMutant(idx, `${code.slice(0, pos)}${to}${code.slice(pos + from.length)}${comment}`, 'EqualityOperator', to.trim())) addedOnLine++;
    }
    const dblEq = /(?<![=!])==(?!=)/.exec(maskedCode);
    if (dblEq && pushMutant(idx, `${code.slice(0, dblEq.index)}!=${code.slice(dblEq.index + 2)}${comment}`, 'EqualityOperator', '!=')) addedOnLine++;
    const notEq = /!=(?!=)/.exec(maskedCode);
    if (notEq && pushMutant(idx, `${code.slice(0, notEq.index)}==${code.slice(notEq.index + 2)}${comment}`, 'EqualityOperator', '==')) addedOnLine++;

    const logPairs = isPy ? [[' and ', ' or '], [' or ', ' and ']] : [[' && ', ' || '], [' || ', ' && ']];
    for (const [from, to] of logPairs) {
      const pos = maskedCode.indexOf(from);
      if (pos !== -1 && pushMutant(idx, `${code.slice(0, pos)}${to}${code.slice(pos + from.length)}${comment}`, 'LogicalOperator', to.trim())) addedOnLine++;
    }

    const boolRe = isPy ? /\b(True|False)\b/ : /\b(true|false)\b/;
    const bm = boolRe.exec(maskedCode);
    if (bm) {
      const nextBool = isPy ? (bm[1] === 'True' ? 'False' : 'True') : (bm[1] === 'true' ? 'false' : 'true');
      if (pushMutant(idx, `${code.slice(0, bm.index)}${nextBool}${code.slice(bm.index + bm[1].length)}${comment}`, 'BooleanLiteral', nextBool)) addedOnLine++;
    }

    const arithPairs = [[' * ', ' / '], [' - ', ' + '], ...(!/['"`]/.test(code) ? [[' + ', ' - ']] : [])];
    for (const [from, to] of arithPairs) {
      const pos = maskedCode.indexOf(from);
      if (pos !== -1 && pushMutant(idx, `${code.slice(0, pos)}${to}${code.slice(pos + from.length)}${comment}`, 'ArithmeticOperator', to.trim())) addedOnLine++;
    }

    if (addedOnLine === 0) {
      const nm = /\b(\d+)\b/.exec(maskedCode);
      if (nm) {
        const rep = nm[1] === '0' ? '1' : '0';
        pushMutant(idx, `${code.slice(0, nm.index)}${rep}${code.slice(nm.index + nm[1].length)}${comment}`, 'NumericLiteral', rep);
      }
    }
    if (budgetExhausted) break;
  }

  return { mutants, budgetExhausted };
}

const ROOT_CHECK_SKIP_DIRS = new Set(['coverage', 'reports', 'target', '.stryker-tmp', '.worktrees']);
const CHECK_SYMLINK_DIRS = new Set(['node_modules', '.venv', 'venv']);

let cachedPythonBin;
export function resolvePythonBin() {
  if (cachedPythonBin !== undefined) return cachedPythonBin;
  for (const [file, prefixArgs] of [['python3', []], ['python', []], ['py', ['-3']]]) {
    const r = spawnSync(file, [...prefixArgs, '-c', 'import sys; sys.exit(0)'], { shell: false, stdio: 'ignore' });
    if (!r.error && r.status === 0) {
      cachedPythonBin = { file, prefixArgs };
      return cachedPythonBin;
    }
  }
  cachedPythonBin = null;
  return null;
}

export function isNestedCheckBlocked(absRepo, env = process.env) {
  if ((Number(env.SEALIT_CHECK_DEPTH) || 0) >= 2) return true;
  if (!env.SEALIT_CHECK_WORKSPACE) return false;
  const realpath = fs.realpathSync.native || fs.realpathSync;
  try {
    return realpath(path.resolve(absRepo)) === realpath(path.resolve(env.SEALIT_CHECK_WORKSPACE));
  } catch {
    return path.resolve(absRepo) === path.resolve(env.SEALIT_CHECK_WORKSPACE);
  }
}

export function cloneCheckWorkspace(absRepo) {
  const realpath = fs.realpathSync.native || fs.realpathSync;
  const realSrcRoot = realpath(path.resolve(absRepo));
  const tmpRepo = realpath(fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-check-')));
  const linkRels = [];
  try {
    fs.cpSync(realSrcRoot, tmpRepo, {
      recursive: true,
      verbatimSymlinks: true,
      filter: (src) => {
        if (src === realSrcRoot) return true;
        const rel = path.relative(realSrcRoot, src).replace(/\\/g, '/');
        const base = path.basename(src);
        if (!rel.includes('/') && ROOT_CHECK_SKIP_DIRS.has(base)) return false;
        if (CHECK_SYMLINK_DIRS.has(base)) {
          linkRels.push(rel);
          return false;
        }
        const st = fs.lstatSync(src, { throwIfNoEntry: false });
        if (st && (st.isSocket() || st.isFIFO())) return false;
        return true;
      }
    });
    for (const rel of linkRels) {
      const srcLink = path.join(realSrcRoot, rel);
      const dstLink = path.join(tmpRepo, rel);
      if (fileExists(srcLink) && !fs.lstatSync(dstLink, { throwIfNoEntry: false })) {
        fs.mkdirSync(path.dirname(dstLink), { recursive: true });
        fs.symlinkSync(srcLink, dstLink, process.platform === 'win32' ? 'junction' : 'dir');
      }
    }
    return tmpRepo;
  } catch (err) {
    try { fs.rmSync(tmpRepo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
    throw err;
  }
}

export function extractAddedLineNumbers(patch = '') {
  const out = new Set();
  let ln = 0;
  let inHunk = false;
  for (const line of String(patch || '').replace(/\r\n/g, '\n').split('\n')) {
    if (line.startsWith('diff --git ')) { inHunk = false; continue; }
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (m) { ln = Number(m[1]); inHunk = true; continue; }
    if (!inHunk) continue;
    if (line.startsWith('+')) out.add(ln++);
    else if (line.startsWith(' ')) ln++;
  }
  return out;
}

export function normalizeZeroConfigNodeCmd(cmdSpec, cwd) {
  if (!cmdSpec) return cmdSpec;
  const parsed = parseCommandArgv(cmdSpec);
  if (parsed.file !== 'node' || !parsed.args.includes('--test')) return [parsed.file, ...parsed.args];
  const globs = parsed.args.filter((a) => !a.startsWith('-') && /[?*]/.test(a));
  if (globs.length > 0 && globs.every((g) => fs.globSync(g, { cwd }).length === 0)) {
    return [parsed.file, ...parsed.args.filter((a) => !globs.includes(a))];
  }
  return [parsed.file, ...parsed.args];
}
