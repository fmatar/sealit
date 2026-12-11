import path from 'node:path';
import { fileExists, readFileSafe } from './git.mjs';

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

export function detectStack(repoRoot = '.') {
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
    const pm = fileExists(path.join(abs, 'pnpm-lock.yaml'))
      ? 'pnpm'
      : fileExists(path.join(abs, 'yarn.lock'))
        ? 'yarn'
        : fileExists(path.join(abs, 'bun.lockb')) || fileExists(path.join(abs, 'bun.lock'))
          ? 'bun'
          : 'npm';
    const runScript = (name, silent = false) => (pm === 'npm' ? (silent ? `npm run --silent ${name}` : `npm run ${name}`) : `${pm} run ${name}`);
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
      name: 'root',
      path: '.',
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
        name: 'root',
        path: '.',
        language,
        commands: { lint, build, test, coverage, coverageFile, mutation: null },
        thresholds: { diffCoverage: 85, mutationScore: null }
      };
    }
  }

  return {
    name: 'root',
    path: '.',
    language: 'generic',
    commands: { lint: null, build: null, test: null, coverage: null, coverageFile: null, mutation: null },
    thresholds: { diffCoverage: null, mutationScore: null }
  };
}

export function generateConfig(repoRoot = '.') {
  const detected = detectStack(repoRoot);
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
    modules: [detected],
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
