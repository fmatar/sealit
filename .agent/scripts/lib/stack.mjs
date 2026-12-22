import fs from 'node:fs';
import path from 'node:path';
import { fileExists, readFileSafe, resolveInsideRepo } from './git.mjs';

export const DEFAULT_QUALITY_THRESHOLDS = Object.freeze({
  diffCoverage: 85,
  mutationScore: null
});

export const DEFAULT_QUALITY_GATE_CHECK = 'Sealit Quality Gate & Merge Receipt Verification';
export const DEFAULT_CI_RUNS_ON = "${{ vars.SEALIT_RUNS_ON || vars.SDLC_RUNS_ON || 'ubuntu-latest' }}";
const LEGACY_CI_RUNS_ON = new Set(["${{ vars.SDLC_RUNS_ON || 'ubuntu-latest' }}", "${{ vars.SEALIT_RUNS_ON || 'ubuntu-latest' }}"]);

export const LEGACY_TOP_KEYS = Object.freeze(['gates', 'testing', 'lanes', 'projectManagement', 'profile', 'generatedAt']);
export const COMMAND_KEYS = Object.freeze(['lint', 'build', 'test', 'coverage', 'mutation']);

export const CONFIG_SCHEMA_KEYS = Object.freeze({
  root: Object.freeze(['$schema', 'version', 'ci', 'archlens', 'modules', 'exemptions', ...LEGACY_TOP_KEYS]),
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

export function generateConfig(repoRoot = '.') {
  const modules = detectWorkspaceModules(repoRoot);
  return {
    $schema: './schemas/sealit-config.schema.json',
    version: '0.1.0',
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
