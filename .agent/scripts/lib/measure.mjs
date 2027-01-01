import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  EMPTY_TREE_SHA, TRUE_BINARY_EXT_RE, assertNoSymlinkAncestors, computeContentTreeSha, fileExists, getCurrentGitBranch, gitExecBuffer, gitOutput,
  hasDirtyNonGovernanceFiles, isDocsOnlyDiff, parseCommandArgv, readBlobs, readChangeSet, readCiTargetBranch,
  readFileSafe, resolveInsideRepo, resolveRange, runConfiguredCommand, writeFileAtomic
} from './git.mjs';
import { resolveWindowsNodeBin } from './io.mjs';
import {
  PYTHON_STDLIB_LCOV_SCRIPT, cloneCheckWorkspace, extractAddedLineNumbers, generateLineMutants, isNestedCheckBlocked, normalizeZeroConfigNodeCmd, resolvePythonBin
} from './stack.mjs';
import {
  isEngineOwnerRepo, isVendoredEnginePath, loadConfig, loadEffectivePolicy, matchesMutatePatterns, validateConfigFile
} from './config.mjs';
import { computeTreeHash, isTrackedGateCache, readActiveSession, readGateCache, writeActiveSession, writeGateCache } from './session.mjs';
import { extractChangedHunkRanges, isTestFilePath, isTrackableSourceFile, parseCoverageReport, parseMutationReport, requireFreshReport } from './parsers.mjs';
import { checkArchRings, checkSpecDrift, computeAlignmentHashes } from './drift.mjs';

export { extractChangedHunkRanges, parseCoverageReport, parseMutationReport, requireFreshReport };

const SECRET_PATTERNS = [
  { name: 'Private Key / PGP Block', regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----/ },
  { name: 'AWS Access Key ID', regex: /(?:A3T[A-Z0-9]|AKIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA|ASIA)[A-Z0-9]{16}/ },
  { name: 'GitHub Personal Access Token', regex: /(?:gh[pousr]_[A-Za-z0-9_]{36,255}|github_pat_[A-Za-z0-9_]{22,255})/ },
  { name: 'OpenAI / Anthropic Secret Key', regex: /sk-(?:(?:proj|svcacct|ant)-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{48}\b)/ },
  { name: 'Stripe Live Key', regex: /[sr]k_live_[A-Za-z0-9]{20,}/ },
  { name: 'Slack Token', regex: /xox[baprs]-[A-Za-z0-9-]{10,}/ },
  { name: 'npm Automation Token', regex: /npm_[A-Za-z0-9]{36}/ },
  { name: 'Google Cloud API Key', regex: /AIza[0-9A-Za-z-_]{35}/ },
  { name: 'Credentialed Database URL', regex: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s'"`]+:[^@\s'"`]{6,}@/i },
  { name: 'Sealit Receipt Secret', regex: /\b(?:SEALIT|SDLC)_RECEIPT_KEY\s*=\s*['"]?[A-Za-z0-9+/=._-]{16,}['"]?/ },
  { name: 'Hardcoded Secret Assignment', regex: /(?:api_?key|secret_?key|private_?key|receipt_?key|access_?token|auth_?token|client_?secret|bearer_?token)\s*[:=]\s*['"`][A-Za-z0-9+/=._-]{20,}['"`]/i, skipInTests: true }
];

const FORBIDDEN_SECRET_FILES_RE = /(?:^|\/)(?:\.agent\/\.receipt-key|\.env(?:\.local)?)$/;

export function scanDiffSecrets(repoRoot = '.', { baseBranch = null, changeSet = null, runNpmAudit = false } = {}) {
  const secretViolations = [];
  let diffFiles = [];
  try {
    const cs = changeSet || readChangeSet({ ...resolveRange({ baseBranch, repoRoot }), source: 'worktree', repoRoot });
    diffFiles = cs.paths;
    const binEntries = cs.entries.filter(
      (e) => e.status !== 'D' && !TRUE_BINARY_EXT_RE.test(e.path) && /^Binary files .* differ$/m.test(cs.patches.get(e.path) || '')
    );
    const binBlobs =
      cs.source === 'commit' && cs.headSha && binEntries.length > 0
        ? readBlobs(binEntries.map((e) => `${cs.headSha}:${e.path}`), repoRoot)
        : new Map();

    for (const entry of cs.entries) {
      const file = entry.path;
      try {
        if (entry.status === 'D' || (!/^0+$/.test(entry.oldOid) && entry.oldOid === entry.newOid && entry.oldMode !== entry.newMode)) continue;
        if (FORBIDDEN_SECRET_FILES_RE.test(file)) {
          secretViolations.push({ file, type: 'SECRET_LEAK', pattern: 'Committed Secret File (.env / .receipt-key)', addedLineIndex: 1 });
          continue;
        }
        if (entry.newMode === '160000' || TRUE_BINARY_EXT_RE.test(file) || entry.newOid === 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391') continue;
        const diffOutput = cs.patches.get(file) || '';
        if (!diffOutput) { secretViolations.push({ file, type: 'SCAN_ERROR', error: 'Modified file missing from ChangeSet patches.' }); continue; }
        let addedLines = [];
        if (/^Binary files .* differ$/m.test(diffOutput)) {
          let rawText = null;
          if (cs.source === 'commit' && cs.headSha) rawText = binBlobs.get(`${cs.headSha}:${file}`) ?? null;
          else {
            const abs = resolveInsideRepo(repoRoot, file);
            if (fileExists(abs)) {
              if (fs.statSync(abs).size > 16 * 1024 * 1024) throw new Error(`File '${file}' exceeds 16 MiB for secret scan.`);
              rawText = fs.readFileSync(abs).toString('utf8');
            } else {
              const idx = gitExecBuffer(['show', `:${file}`], repoRoot);
              if (!idx.error && idx.status === 0) rawText = idx.stdout.toString('utf8');
            }
          }
          if (rawText === null) { secretViolations.push({ file, type: 'SCAN_ERROR', error: 'Unexpanded binary text diff.' }); continue; }
          addedLines = rawText.replace(/\0/g, '').replace(/\r\n/g, '\n').split('\n');
        } else {
          let inHunk = false;
          for (const line of diffOutput.replace(/\r\n/g, '\n').split('\n')) {
            if (line.startsWith('diff --git ')) { inHunk = false; continue; }
            if (line.startsWith('@@ ')) { inHunk = true; continue; }
            if (inHunk && line.startsWith('+')) addedLines.push(line.slice(1));
          }
        }
        const isTest = isTestFilePath(file);
        for (let idx = 0; idx < addedLines.length; idx++) {
          const line = addedLines[idx];
          for (const sp of SECRET_PATTERNS) {
            if (sp.skipInTests && isTest) continue;
            if (sp.regex.test(line)) secretViolations.push({ file, type: 'SECRET_LEAK', pattern: sp.name, addedLineIndex: idx + 1 });
          }
        }
      } catch (err) {
        secretViolations.push({ file, type: 'SCAN_ERROR', error: err.message });
      }
    }
  } catch (err) {
    secretViolations.push({ file: '*', type: 'SCAN_ERROR', error: err.message });
  }

  let auditError = null;
  if (runNpmAudit && fileExists(path.resolve(repoRoot, 'package.json')) && fileExists(path.resolve(repoRoot, 'package-lock.json'))) {
    const npmBin = resolveWindowsNodeBin('npm', ['audit', '--json', '--audit-level=high'], path.resolve(repoRoot));
    const res = spawnSync(npmBin.file, npmBin.args, {
      cwd: path.resolve(repoRoot), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024
    });
    if (res.error) {
      auditError = `npm audit execution failed: ${res.error.message}`;
    } else {
      try {
        const parsed = JSON.parse(res.stdout || '{}');
        if (parsed?.error || (res.status !== 0 && !parsed?.metadata?.vulnerabilities)) {
          auditError = `npm audit failed (exit ${res.status}): ${parsed?.error?.summary || 'missing vulnerability metadata'}`;
        } else {
          const vulns = parsed?.metadata?.vulnerabilities || {};
          const highCount = Number(vulns.high || 0) + Number(vulns.critical || 0);
          if (highCount > 0) auditError = `npm audit reported ${highCount} high/critical vulnerability(s).`;
        }
      } catch (err) {
        auditError = `npm audit returned unparseable JSON: ${err.message}`;
      }
    }
  }

  return { passed: secretViolations.length === 0 && !auditError, filesScanned: diffFiles.length, secretViolations, auditError };
}

function mapSourceToUnitTest(modRelSource, modCwd) {
  const norm = modRelSource.replace(/\\/g, '/');
  if (norm === '.agent/scripts/sealit-engine.mjs' || norm === '.agent/scripts/sdlc-engine.mjs') {
    const cand = 'tests/unit/cli.test.mjs';
    return fileExists(path.join(modCwd, cand)) ? cand : null;
  }
  const stem = path.basename(norm).replace(/\.[cm]?[jt]sx?$/i, '');
  const cand = `tests/unit/${stem}.test.mjs`;
  return fileExists(path.join(modCwd, cand)) ? cand : null;
}

function mapUnitTestToSource(modRelTest, explicitMutateFiles) {
  const m = modRelTest.replace(/\\/g, '/').match(/^tests\/unit\/(.+?)\.test\.[cm]?[jt]s$/);
  if (!m) return null;
  if (m[1] === 'cli') return explicitMutateFiles.find((f) => f.endsWith('sealit-engine.mjs')) || explicitMutateFiles.find((f) => f.endsWith('sdlc-engine.mjs')) || null;
  return explicitMutateFiles.find((f) => path.basename(f).replace(/\.[cm]?[jt]sx?$/i, '') === m[1]) || null;
}

function resolveShardConcurrency(shardCount) {
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : (os.cpus()?.length || 2);
  const envPar = Number(process.env.SEALIT_SHARD_CONCURRENCY);
  const par = Number.isInteger(envPar) && envPar > 0 ? envPar : Math.min(3, Math.max(1, Math.floor(cpus / 2)));
  return { cpus, maxPar: Math.min(shardCount, Math.max(1, par)) };
}

function appendCliFlags(baseTokens, extra) {
  if (!extra || extra.length === 0) return [...baseTokens];
  const pm = path.posix.basename(String(baseTokens[0] || '').replace(/\\/g, '/')).toLowerCase().replace(/\.(?:cmd|exe)$/i, '');
  const needsSep = ['npm', 'pnpm', 'yarn', 'bun'].includes(pm) && !baseTokens.includes('--');
  return needsSep ? [...baseTokens, '--', ...extra] : [...baseTokens, ...extra];
}

export function buildMutationPlan(repoRoot = '.', mod = {}, { full = false, forceMutation = false, baseBranch = null, changeSet = null, strykerConfig = null } = {}) {
  const baseCmd = mod?.commands?.mutation;
  if (!baseCmd) return { skip: true, reason: 'not-configured', commandArgv: null, targets: [] };
  const parsed = parseCommandArgv(baseCmd);
  const baseTokens = [parsed.file, ...parsed.args];
  const absRepo = path.resolve(repoRoot);
  const modCwd = mod?.path && mod.path !== '.' ? resolveInsideRepo(absRepo, mod.path) : absRepo;
  const modPrefix = path.relative(absRepo, modCwd).replace(/\\/g, '/');

  if (!baseTokens.some((t) => /stryker/i.test(t))) {
    if (full) return { skip: false, diffScoped: false, full: true, commandArgv: baseTokens, targets: [] };
    const cs = changeSet || readChangeSet({ ...resolveRange({ baseBranch, repoRoot: absRepo }), source: 'worktree', repoRoot: absRepo });
    const isCopiedEngine = isEngineOwnerRepo({ repoRoot: absRepo, baseSha: cs.baseSha ?? EMPTY_TREE_SHA }) ? () => false : (f) => isVendoredEnginePath(modPrefix ? `${modPrefix}/${f}` : f);
    const modified = cs.entries.filter((e) => e.status !== 'D' && e.newMode !== '160000').map((e) => e.path)
      .filter((f) => (!modPrefix ? true : f === modPrefix || f.startsWith(`${modPrefix}/`)))
      .map((f) => (!modPrefix ? f : f.slice(modPrefix.length + 1)));
    const directSources = modified.filter((f) => isTrackableSourceFile(f) && !isCopiedEngine(f));
    if (directSources.length === 0) {
      return { skip: true, diffScoped: true, reason: 'diff-no-mutated-sources', commandArgv: null, targets: [] };
    }
    const targets = [];
    for (const src of directSources) {
      const fullRel = modPrefix ? `${modPrefix}/${src}` : src;
      const renamedFrom = cs.renames?.get(fullRel) || cs.renames?.get(src) || null;
      if (renamedFrom && !isTrackableSourceFile(renamedFrom)) {
        targets.push(src);
        continue;
      }
      const ranges = extractChangedHunkRanges(cs.patches.get(fullRel) || cs.patches.get(src) || '');
      targets.push(...(ranges.length > 0 ? ranges.map((r) => `${src}:${r.start}-${r.end}`) : [src]));
    }
    return { skip: false, diffScoped: true, full: false, commandArgv: baseTokens, targets, matchedSources: directSources };
  }
  const strykerCfgPath = path.join(modCwd, 'stryker.config.json');
  const strykerCfg = strykerConfig || (fileExists(strykerCfgPath) ? JSON.parse(readFileSafe(strykerCfgPath) || '{}') : {});
  const explicitMutate = Array.isArray(strykerCfg.mutate) ? strykerCfg.mutate.map((f) => f.replace(/^\.\//, '')) : [];
  const concreteMutate = explicitMutate.filter((f) => !f.startsWith('!') && !/[?*[\]{}]/.test(f) && matchesMutatePatterns(f, explicitMutate) && fileExists(path.join(modCwd, f)));
  const defaultIncFile = strykerCfg.incrementalFile || 'reports/stryker-incremental.json';
  const extraFlags = forceMutation ? ['--force'] : [];
  const runIdx = baseTokens.indexOf('run');
  const hasPositionalCfg = runIdx >= 0 && baseTokens.slice(runIdx + 1).some((t) => !t.startsWith('-'));
  const isInProcNodeRunner = strykerCfg.testRunner === 'sealit-node' || strykerCfg.testRunner === 'sdlc-node';
  const canScopeTap = runIdx >= 0 && !hasPositionalCfg && (fileExists(strykerCfgPath) || Boolean(strykerConfig)) && (!strykerCfg.testRunner || strykerCfg.testRunner === 'tap' || isInProcNodeRunner) && Array.isArray(strykerCfg?.tap?.testFiles);
  const modSlug = String(mod.name || 'root').replace(/[^a-zA-Z0-9_-]/g, '_');
  const scopedReporters = [...new Set([...(Array.isArray(strykerCfg.reporters) ? strykerCfg.reporters : ['clear-text', 'progress']), 'json'])];
  const jsonRepArgs = !Array.isArray(strykerCfg.reporters) || !strykerCfg.reporters.includes('json') ? ['--reporters', scopedReporters.join(',')] : [];
  const writeScopedCfg = (name, extra) => {
    const absCfg = path.join(absRepo, '.agent/.cache', `${modSlug}-${name}`);
    writeFileAtomic(absCfg, JSON.stringify({ ...strykerCfg, reporters: scopedReporters, ...extra }, null, 2) + '\n');
    return path.relative(modCwd, absCfg).replace(/\\/g, '/');
  };

  const orderTests = (primary) => (isInProcNodeRunner ? [primary, ...strykerCfg.tap.testFiles.filter((f) => f !== primary)] : [primary]);
  const makeShards = (sources, targetsBySource = null) => {
    const stems = sources.map((s) => path.basename(s).replace(/\.[cm]?[jt]sx?$/i, ''));
    if (sources.length <= 1 || !canScopeTap || new Set(stems).size !== sources.length) return null;
    const paired = sources.map((s) => mapSourceToUnitTest(s, modCwd));
    if (!paired.every(Boolean) || new Set(paired).size !== paired.length) return null;
    const { cpus, maxPar: shardPar } = resolveShardConcurrency(sources.length);
    const perShardConcurrency = shardPar > 1 ? Math.max(1, Math.floor(Math.max(1, cpus - 1) / shardPar)) : strykerCfg.concurrency;
    return sources.map((src, idx) => {
      const stem = stems[idx].replace(/[^A-Za-z0-9._-]/g, '_');
      const reportRel = `reports/mutation/shard-${idx}-${stem}.json`;
      const tempDirName = `.stryker-tmp/shard-${idx}-${stem}`;
      const cfgRel = writeScopedCfg(`stryker-shard-${idx}-${stem}.config.json`, {
        tempDirName,
        ignorePatterns: [...new Set([...(Array.isArray(strykerCfg.ignorePatterns) ? strykerCfg.ignorePatterns : []), '.stryker-tmp', ...(strykerCfg.tempDirName ? [strykerCfg.tempDirName] : [])])],
        ...(perShardConcurrency ? { concurrency: perShardConcurrency } : {}),
        thresholds: { ...(strykerCfg.thresholds || {}), break: null },
        jsonReporter: { ...(strykerCfg.jsonReporter || {}), fileName: reportRel },
        tap: { ...strykerCfg.tap, testFiles: orderTests(paired[idx]) }
      });
      const mutSpec = (targetsBySource?.get(src) || [src]).join(',');
      return { src, reportRel, tempDirName, commandArgv: appendCliFlags(baseTokens, [cfgRel, '-m', mutSpec, '--incrementalFile', `reports/stryker-${stem}-incremental.json`, ...extraFlags, '--allowEmpty']) };
    });
  };

  if (full) {
    return { skip: false, diffScoped: false, full: true, commandArgv: appendCliFlags(baseTokens, [...jsonRepArgs, ...extraFlags]), targets: [], shards: makeShards(concreteMutate) };
  }

  const cs = changeSet || readChangeSet({ ...resolveRange({ baseBranch, repoRoot: absRepo }), source: 'worktree', repoRoot: absRepo });
  const isCopiedEngine = isEngineOwnerRepo({ repoRoot: absRepo, baseSha: cs.baseSha ?? EMPTY_TREE_SHA }) ? () => false : (f) => isVendoredEnginePath(modPrefix ? `${modPrefix}/${f}` : f);
  const modified = cs.entries.filter((e) => e.status !== 'D' && e.newMode !== '160000').map((e) => e.path)
    .filter((f) => (!modPrefix ? true : f === modPrefix || f.startsWith(`${modPrefix}/`)))
    .map((f) => (!modPrefix ? f : f.slice(modPrefix.length + 1)));
  if (explicitMutate.length > 0) {
    const negPatterns = explicitMutate.filter((p) => p.startsWith('!')).map((p) => p.slice(1));
    const unmutatedSources = modified.filter(
      (f) => isTrackableSourceFile(f) && !isCopiedEngine(f) && !matchesMutatePatterns(f, explicitMutate) && (negPatterns.length === 0 || !matchesMutatePatterns(f, negPatterns))
    );
    if (unmutatedSources.length > 0) {
      return { skip: false, diffScoped: true, status: 'diff-unmutated-sources', unmutatedSources, reason: `Changed source file(s) outside Stryker mutate scope: ${unmutatedSources.join(', ')}`, commandArgv: null, targets: [] };
    }
  }
  const directSources = modified.filter((f) => (explicitMutate.length > 0 ? matchesMutatePatterns(f, explicitMutate) : isTrackableSourceFile(f) && !isCopiedEngine(f)));
  const directSet = new Set(directSources);
  const pairedSources = modified.filter((f) => isTestFilePath(f)).map((t) => mapUnitTestToSource(t, concreteMutate)).filter((s) => s && !directSet.has(s));
  const allSources = [...new Set([...directSources, ...pairedSources])];
  if (allSources.length === 0) {
    return { skip: true, diffScoped: true, reason: 'diff-no-mutated-sources', commandArgv: null, targets: [] };
  }

  const targets = [];
  const targetsBySource = new Map();
  for (const src of directSources) {
    const fullRel = modPrefix ? `${modPrefix}/${src}` : src;
    const renamedFrom = cs.renames?.get(fullRel) || cs.renames?.get(src) || null;
    const ranges = renamedFrom && !isTrackableSourceFile(renamedFrom)
      ? []
      : extractChangedHunkRanges(cs.patches.get(fullRel) || cs.patches.get(src) || '');
    const srcTargets = ranges.length > 0 ? ranges.map((r) => `${src}:${r.start}-${r.end}`) : [src];
    targets.push(...srcTargets);
    targetsBySource.set(src, srcTargets);
  }
  for (const ps of pairedSources) {
    targets.push(ps);
    targetsBySource.set(ps, [ps]);
  }

  let configArg = [];
  let incFile = defaultIncFile;
  if (allSources.length === 1 && canScopeTap) {
    const pairedTest = mapSourceToUnitTest(allSources[0], modCwd);
    if (pairedTest) {
      const stem = path.basename(allSources[0]).replace(/\.[cm]?[jt]sx?$/i, '');
      configArg = [writeScopedCfg('stryker-diff.config.json', {
        jsonReporter: { ...(strykerCfg.jsonReporter || {}), fileName: 'reports/mutation/mutation.json' },
        tap: { ...strykerCfg.tap, testFiles: orderTests(pairedTest) }
      })];
      incFile = `reports/stryker-${stem}-incremental.json`;
    }
  }

  const shards = makeShards(allSources, targetsBySource);
  const scopedTokens = appendCliFlags(baseTokens, [...(configArg.length > 0 ? configArg : jsonRepArgs), '-m', targets.join(','), '--incrementalFile', incFile, ...extraFlags, '--allowEmpty']);
  return { skip: false, diffScoped: true, full: false, commandArgv: scopedTokens, targets, matchedSources: allSources, shards };
}

export function measureModuleCoverage(repoRoot = '.', mod = {}, { verbose = false, baseBranch = null, changeSet = null } = {}) {
  if (!mod.commands?.coverage) {
    return { found: false, passed: false, reason: `Module '${mod.name}' has no coverage command configured.` };
  }
  const modCwd = mod.path && mod.path !== '.' ? resolveInsideRepo(repoRoot, mod.path) : path.resolve(repoRoot);
  if (mod.commands.coverageFile) {
    fs.mkdirSync(path.dirname(path.resolve(modCwd, mod.commands.coverageFile)), { recursive: true });
  }
  const startedAt = Date.now();
  runConfiguredCommand(mod.commands.coverage, { cwd: modCwd, stdio: verbose ? 'inherit' : 'pipe', encoding: 'utf8' });
  return requireFreshReport(parseCoverageReport(repoRoot, mod, { baseBranch, changeSet }), mod, repoRoot, startedAt);
}

function checkSafeStrykerIncrementalFiles(absRepo, modCwd, plan, strykerCfg = null) {
  const incPaths = new Set();
  const extractInc = (argv) => {
    if (!Array.isArray(argv)) return;
    for (let i = 0; i < argv.length; i++) {
      const tok = String(argv[i] || '');
      if (tok === '--incrementalFile' && argv[i + 1]) incPaths.add(argv[++i]);
      else if (tok.startsWith('--incrementalFile=') && tok.length > '--incrementalFile='.length) incPaths.add(tok.slice('--incrementalFile='.length));
    }
  };
  extractInc(plan.commandArgv);
  for (const s of plan.shards || []) extractInc(s.commandArgv);
  const usesStryker = incPaths.size > 0 || (Array.isArray(plan.commandArgv) && plan.commandArgv.some((t) => /stryker/i.test(String(t))));
  if (!usesStryker) return { ok: true };
  if (strykerCfg?.incrementalFile) incPaths.add(String(strykerCfg.incrementalFile));
  if (incPaths.size === 0) incPaths.add('reports/stryker-incremental.json');

  const trackedCandidates = new Set();
  const modPrefix = path.relative(absRepo, modCwd).replace(/\\/g, '/').replace(/^\.$/, '');
  trackedCandidates.add(modPrefix ? `${modPrefix}/reports/stryker*-incremental.json` : 'reports/stryker*-incremental.json');
  for (const relInc of incPaths) {
    const absInc = path.resolve(modCwd, relInc);
    assertNoSymlinkAncestors(modCwd, absInc);
    const repoRel = path.relative(absRepo, absInc).replace(/\\/g, '/');
    if (repoRel && !repoRel.startsWith('..')) trackedCandidates.add(repoRel);
  }
  const tracked = (gitOutput(['ls-files', '--', ...trackedCandidates], absRepo) || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (tracked.length > 0) {
    return {
      ok: false,
      reason: `Refusing git-tracked Stryker incremental cache file(s) (${tracked.join(', ')}): incremental caches must be untracked (gitignored) to prevent mutation cache poisoning.`
    };
  }
  return { ok: true };
}

const MUTATION_DISABLE_DIRECTIVE_RE = new RegExp('(?://|/\\*)\\s*' + 'Stryker\\s+disable\\b|#!?\\[[^\\]]*mutants\\s*::\\s*skip\\b[^\\]]*\\]', 'i');

function findAddedDisableDirectives(cs, absRepo, modCwd) {
  if (!cs?.patches) return [];
  const modPrefix = path.relative(absRepo, modCwd).replace(/\\/g, '/');
  const hits = [];
  for (const [file, patch] of cs.patches.entries()) {
    if (!isTrackableSourceFile(file)) continue;
    if (modPrefix && modPrefix !== '.' && !file.startsWith(`${modPrefix}/`)) continue;
    const renamedFrom = cs.renames?.get(file);
    if (renamedFrom && !isTrackableSourceFile(renamedFrom)) {
      const fullTxt = cs.source === 'commit' && cs.headSha
        ? readBlobs([`${cs.headSha}:${file}`], absRepo).get(`${cs.headSha}:${file}`) || ''
        : readFileSafe(path.resolve(absRepo, file)) || '';
      if (MUTATION_DISABLE_DIRECTIVE_RE.test(fullTxt)) { hits.push(file); continue; }
    }
    let inHunk = false;
    for (const line of String(patch || '').replace(/\r\n/g, '\n').split('\n')) {
      if (line.startsWith('diff --git ')) { inHunk = false; continue; }
      if (line.startsWith('@@ ')) { inHunk = true; continue; }
      if (inHunk && line.startsWith('+') && MUTATION_DISABLE_DIRECTIVE_RE.test(line.slice(1))) {
        hits.push(file);
        break;
      }
    }
  }
  return hits;
}

const SHARD_POOL_SCRIPT = [
  'import fs from "node:fs"; import { spawn } from "node:child_process";',
  'const { jobs, concurrency, verbose } = JSON.parse(fs.readFileSync(0, "utf8"));',
  'const env = { ...process.env, NODE_V8_COVERAGE: "" }; for (const k of ["NODE_TEST_CONTEXT", "NODE_OPTIONS"]) delete env[k];',
  'let next = 0, failed = null;',
  'const runOne = (job) => new Promise((resolve) => {',
  '  const child = spawn(job.file, job.args, { cwd: job.cwd, env, shell: false, stdio: verbose ? "inherit" : ["ignore", "ignore", "pipe"] });',
  '  let errBuf = ""; if (!verbose && child.stderr) child.stderr.on("data", (d) => { if (errBuf.length < 4096) errBuf += String(d).slice(0, 4096 - errBuf.length); });',
  '  child.on("error", (e) => resolve({ ok: false, src: job.src, status: 1, msg: e.message }));',
  '  child.on("close", (code) => resolve({ ok: code === 0, src: job.src, status: code ?? 1, msg: errBuf.trim() || `exit ${code}` }));',
  '});',
  'async function worker() { while (!failed && next < jobs.length) { const j = jobs[next++]; const r = await runOne(j); if (!r.ok && !failed) failed = r; } }',
  'await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()));',
  'if (failed) { process.stderr.write(`Shard ${failed.src} failed (exit ${failed.status}): ${failed.msg}\\n`); process.exit(failed.status || 1); }'
].join('\n');

function runMutationShards(shards, modCwd, { verbose = false, onProgress = null } = {}) {
  const { maxPar } = resolveShardConcurrency(shards.length);
  const shardStarts = new Map();
  for (const s of shards) {
    const shardRepAbs = path.join(modCwd, s.reportRel);
    assertNoSymlinkAncestors(modCwd, shardRepAbs);
    fs.rmSync(shardRepAbs, { force: true });
    if (s.tempDirName) {
      const shardTmpAbs = path.join(modCwd, s.tempDirName);
      assertNoSymlinkAncestors(modCwd, shardTmpAbs);
      fs.mkdirSync(path.dirname(shardTmpAbs), { recursive: true });
    }
    shardStarts.set(s.reportRel, Date.now());
  }
  if (maxPar <= 1) {
    for (let i = 0; i < shards.length; i++) {
      const shard = shards[i];
      if (onProgress) onProgress(`[gate] Mutation shard ${i + 1}/${shards.length}: ${shard.src}`);
      runConfiguredCommand(shard.commandArgv, { cwd: modCwd, stdio: verbose ? 'inherit' : 'pipe', encoding: 'utf8' });
    }
    return shardStarts;
  }
  const jobs = shards.map((s) => {
    const parsed = parseCommandArgv(s.commandArgv);
    const resolved = resolveWindowsNodeBin(parsed.file, parsed.args, modCwd);
    return { src: s.src, file: resolved.file, args: resolved.args, cwd: modCwd };
  });
  const poolEnv = { ...process.env, NODE_V8_COVERAGE: '' };
  for (const k of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS']) delete poolEnv[k];
  if (onProgress) onProgress(`[gate] Running ${shards.length} mutation shards in parallel (concurrency=${maxPar}): ${shards.map((s) => s.src).join(', ')}`);
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', SHARD_POOL_SCRIPT], {
    cwd: modCwd, env: poolEnv, input: JSON.stringify({ jobs, concurrency: maxPar, verbose }), encoding: 'utf8',
    stdio: ['pipe', verbose ? 'inherit' : 'pipe', verbose ? 'inherit' : 'pipe']
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    const err = new Error((res.stderr || '').trim() || `Parallel mutation shard failed (exit ${res.status}).`);
    err.status = res.status;
    throw err;
  }
  return shardStarts;
}

export function measureModuleMutation(repoRoot = '.', mod = {}, { full = false, forceMutation = false, verbose = false, baseBranch = null, changeSet = null, strykerConfig = null, exemptions = null, onProgress = null } = {}) {
  const plan = buildMutationPlan(repoRoot, mod, { full, forceMutation, baseBranch, changeSet, strykerConfig });
  if (plan.status === 'diff-unmutated-sources') {
    return { found: false, passed: false, skipped: false, score: null, status: plan.status, unmutatedSources: plan.unmutatedSources, formatted: '0.0% (diff-unmutated-sources)', reason: plan.reason };
  }
  if (plan.skip) {
    const status = plan.reason || 'not-configured';
    return { found: false, passed: true, skipped: true, score: null, status, formatted: `skipped (${status})` };
  }
  const absRepo = path.resolve(repoRoot);
  const modCwd = mod.path && mod.path !== '.' ? resolveInsideRepo(repoRoot, mod.path) : absRepo;
  const strykerCfgFile = path.join(modCwd, 'stryker.config.json');
  const effStrykerCfg = strykerConfig || (fileExists(strykerCfgFile) ? (() => { try { return JSON.parse(readFileSafe(strykerCfgFile) || '{}'); } catch { return {}; } })() : null);
  const incSafety = checkSafeStrykerIncrementalFiles(absRepo, modCwd, plan, effStrykerCfg);
  if (!incSafety.ok) {
    return { found: false, passed: false, threshold: mod?.thresholds?.mutationScore ?? 80, reason: incSafety.reason };
  }
  if (plan.diffScoped) {
    const csForDir = changeSet || readChangeSet({ ...resolveRange({ baseBranch, head: 'HEAD', repoRoot: absRepo }), source: 'worktree', repoRoot: absRepo });
    const disabledFiles = findAddedDisableDirectives(csForDir, absRepo, modCwd);
    if (disabledFiles.length > 0) {
      return { found: false, passed: false, skipped: false, status: 'diff-ignored-mutants', threshold: mod?.thresholds?.mutationScore ?? 80, reason: `Added mutation-disable directive in changed source file(s): ${disabledFiles.join(', ')}. Use base-approved exemptions instead.` };
    }
  }
  const startedAt = Date.now();
  let runnerErr = null;
  if (Array.isArray(plan.shards) && plan.shards.length > 0) {
    const mergedReportAbs = path.join(modCwd, 'reports/mutation/mutation.json');
    assertNoSymlinkAncestors(modCwd, mergedReportAbs);
    fs.rmSync(mergedReportAbs, { force: true });
    const mergedFiles = {};
    const shardStarts = runMutationShards(plan.shards, modCwd, { verbose, onProgress });
    for (const shard of plan.shards) {
      const shardAbs = path.join(modCwd, shard.reportRel);
      const shardStart = shardStarts.get(shard.reportRel) || startedAt;
      let shardFiles = null;
      if (fileExists(shardAbs) && fs.statSync(shardAbs).mtimeMs + 2000 >= shardStart) {
        try {
          const parsed = JSON.parse(fs.readFileSync(shardAbs, 'utf8'));
          if (parsed?.files && typeof parsed.files === 'object' && !Array.isArray(parsed.files)) shardFiles = parsed.files;
        } catch {}
      }
      if (!shardFiles) {
        return { found: false, passed: false, threshold: mod?.thresholds?.mutationScore ?? 80, reason: `Invalid or missing mutation shard report '${shard.reportRel}'.` };
      }
      Object.assign(mergedFiles, shardFiles);
    }
    writeFileAtomic(mergedReportAbs, JSON.stringify({ schemaVersion: '2', files: mergedFiles }, null, 2) + '\n');
  } else {
    if (onProgress) onProgress(`[gate] Running mutation check (${mod.name})...`);
    try { runConfiguredCommand(plan.commandArgv, { cwd: modCwd, stdio: verbose ? 'inherit' : 'pipe', encoding: 'utf8' }); } catch (err) { runnerErr = err; }
  }
  const checked = requireFreshReport(parseMutationReport(repoRoot, mod, { targets: plan.diffScoped ? plan.targets : null, exemptions, strykerConfig: effStrykerCfg }), mod, repoRoot, startedAt);
  if (checked.found && !checked.stale) {
    if (plan.diffScoped && (checked.ignored || 0) > 0) {
      return { ...checked, passed: false, skipped: false, status: 'diff-ignored-mutants', reason: `${checked.ignored} mutant(s) in changed hunks were disabled/ignored without a base exemption.` };
    }
    if (plan.diffScoped && (checked.unmatchedCount || 0) > 0) {
      return { ...checked, passed: false, skipped: false, status: 'diff-unmatched-mutants', reason: `${checked.unmatchedCount} mutant(s) lacked resolvable source coordinates for diff-scoped verification.` };
    }
    if (checked.zeroMutants && plan.diffScoped && !runnerErr) {
      return { ...checked, passed: true, skipped: true, score: null, status: 'diff-zero-mutants', formatted: 'skipped (diff-zero-mutants)' };
    }
    const isThresholdExit = Boolean(runnerErr && [1, 2, 3].includes(runnerErr.status) && ((checked.survived || 0) > 0 || (checked.exempted || 0) > 0));
    if (!runnerErr || (!checked.zeroMutants && isThresholdExit)) return { ...checked, status: 'measured' };
  }
  if (runnerErr) throw runnerErr;
  return checked;
}

export function runGate(repoRoot = '.', { noCache = false, forceMutation = false, online = false, verbose = false, baseBranch = null, writeSessionFn = null, onProgress = null } = {}) {
  const cfgCheck = validateConfigFile(repoRoot);
  if (!cfgCheck.valid) {
    return { passed: false, stage: 'config', errors: cfgCheck.errors, reason: `Invalid configuration: ${cfgCheck.errors.join('; ')}` };
  }
  if (hasDirtyNonGovernanceFiles(repoRoot, { allowAuditChain: true })) {
    return { passed: false, stage: 'dirty', dirty: true, reason: 'DIRTY_WORKING_TREE: commit or stash before gating.' };
  }
  if (isTrackedGateCache(repoRoot)) {
    return { passed: false, stage: 'security', reason: "Refusing git-tracked '.agent/.cache/gate-cache.json' (untrusted cache file)." };
  }
  const curBranch = getCurrentGitBranch(repoRoot);
  const activeSession = readActiveSession(repoRoot, curBranch);
  const ciTarget = readCiTargetBranch();
  const sessBase = activeSession?.baseBranch && activeSession.baseBranch !== curBranch ? activeSession.baseBranch : null;
  const effectiveBase = baseBranch || ciTarget || sessBase || null;
  const range = resolveRange({ baseBranch: effectiveBase, head: 'HEAD', repoRoot });
  const cs = readChangeSet({ ...range, source: 'commit', repoRoot });
  const policy = loadEffectivePolicy({ repoRoot, baseSha: range.baseSha, headSha: range.headSha, changedPaths: cs.paths });
  const config = policy.config;
  const modifiedFiles = cs.paths;
  const mode = isDocsOnlyDiff(cs) ? 'docs-only' : 'code';
  const recordedHeadSha = range.headSha;
  const treeSha = recordedHeadSha ? computeContentTreeSha(recordedHeadSha, repoRoot) : null;

  if (onProgress) onProgress(`[gate] Checking spec/ADR drift, architecture rings & secrets (mode=${mode})...`);
  const drift = checkSpecDrift({ ticketId: activeSession?.issueId || null, baseBranch: range.effectiveBase, changeSet: cs, policyTriggers: policy.policyTriggers, repoRoot });
  const arch =
    config.archlens?.enabled !== false
      ? checkArchRings({ repoRoot, policyPath: config.archlens?.policyPath || '.archlens/policy.json', sha: range.headSha })
      : { passed: true, violations: [] };
  const secrets = scanDiffSecrets(repoRoot, { baseBranch: range.effectiveBase, changeSet: cs, runNpmAudit: Boolean(online || process.env.CI === 'true') });

  const moduleResults = [];
  let [lintPassed, buildPassed, testsPassed, minDiffCov, minMutation] = [true, true, true, null, null];
  const MUT_RANK = { 'not-configured': 0, 'diff-no-mutated-sources': 1, 'diff-zero-mutants': 2, measured: 3 };
  let mutationStatus = mode === 'docs-only' ? 'docs-only' : 'not-configured';
  const mergeMutStatus = (next) => {
    if (!next || mode === 'docs-only') return;
    if ((MUT_RANK[next] ?? 3) >= (MUT_RANK[mutationStatus] ?? 0)) mutationStatus = next;
  };

  if (mode === 'code' && drift.passed && arch.passed && secrets.passed) {
    for (const mod of config.modules) {
      const modCwd = mod.path && mod.path !== '.' ? resolveInsideRepo(repoRoot, mod.path) : path.resolve(repoRoot);
      const tree = computeTreeHash({
        repoRoot,
        modulePath: mod.path || '.',
        checkType: 'gate',
        baseBranch: range.effectiveBase,
        modulePolicy: { commands: mod.commands, thresholds: mod.thresholds, stryker: policy.strykerByModule?.[mod.name] ?? null },
        precomputed: { range, treeSha, cleanTree: true }
      });
      const cached = !noCache && !forceMutation && tree.cacheable ? readGateCache(repoRoot, mod.name, tree.hash) : null;

      if (cached && cached.passed === true) {
        if (typeof cached.diffCoveragePct === 'number') minDiffCov = minDiffCov === null ? cached.diffCoveragePct : Math.min(minDiffCov, cached.diffCoveragePct);
        if (typeof cached.mutationPct === 'number') minMutation = minMutation === null ? cached.mutationPct : Math.min(minMutation, cached.mutationPct);
        if (cached.mutationStatus) mergeMutStatus(cached.mutationStatus);
        moduleResults.push({ module: mod.name, cached: true, ...cached });
        continue;
      }

      const stdioOpt = verbose ? 'inherit' : 'pipe';
      const runCmd = (spec) => runConfiguredCommand(spec, { cwd: modCwd, stdio: stdioOpt, encoding: 'utf8' });
      let [modCovPct, modMutPct, modMutStatus] = [null, null, 'not-configured'];

      if (mod.commands?.lint) {
        if (onProgress) onProgress(`[gate] Running lint (${mod.name})...`);
        try { runCmd(mod.commands.lint); } catch (err) {
          lintPassed = false;
          moduleResults.push({ module: mod.name, passed: false, failedStep: 'lint', error: err.message });
          break;
        }
      }
      if (mod.commands?.build) {
        if (onProgress) onProgress(`[gate] Running build (${mod.name})...`);
        try { runCmd(mod.commands.build); } catch (err) {
          buildPassed = false;
          moduleResults.push({ module: mod.name, passed: false, failedStep: 'build', error: err.message });
          break;
        }
      }
      try {
        if (mod.thresholds?.diffCoverage !== null && mod.thresholds?.diffCoverage !== undefined) {
          if (onProgress) onProgress(`[gate] Measuring diff coverage (${mod.name})...`);
          const cov = measureModuleCoverage(repoRoot, mod, { verbose, baseBranch: range.effectiveBase, changeSet: cs });
          modCovPct = cov.diffLineCoverage ?? null;
          if (!cov.passed) {
            testsPassed = false;
            moduleResults.push({ module: mod.name, passed: false, failedStep: 'coverage', coverage: cov, error: cov.reason });
            break;
          }
        } else if (mod.commands?.test) {
          if (onProgress) onProgress(`[gate] Running tests (${mod.name})...`);
          runCmd(mod.commands.test);
        }
      } catch (err) {
        testsPassed = false;
        moduleResults.push({ module: mod.name, passed: false, failedStep: 'test', error: err.message });
        break;
      }

      if (mod.thresholds?.mutationScore !== null && mod.thresholds?.mutationScore !== undefined) {
        if (!mod.commands?.mutation) {
          moduleResults.push({ module: mod.name, passed: false, failedStep: 'mutation', error: `Module '${mod.name}' has no mutation command configured.` });
          break;
        }
        try {
          const mut = measureModuleMutation(repoRoot, mod, { forceMutation, verbose, baseBranch: range.effectiveBase, changeSet: cs, strykerConfig: policy.strykerByModule?.[mod.name] ?? null, exemptions: config.exemptions, onProgress });
          modMutPct = mut.score ?? null;
          modMutStatus = mut.status || 'measured';
          if (!mut.passed) {
            mergeMutStatus(modMutStatus);
            moduleResults.push({ module: mod.name, passed: false, failedStep: 'mutation', diffCoveragePct: modCovPct, mutationPct: modMutPct, mutationStatus: modMutStatus, mutation: mut, error: mut.reason });
            break;
          }
        } catch (err) {
          moduleResults.push({ module: mod.name, passed: false, failedStep: 'mutation', error: err.message });
          break;
        }
      }

      if (modCovPct !== null) minDiffCov = minDiffCov === null ? modCovPct : Math.min(minDiffCov, modCovPct);
      if (modMutPct !== null) minMutation = minMutation === null ? modMutPct : Math.min(minMutation, modMutPct);
      mergeMutStatus(modMutStatus);
      const entrySummary = { passed: true, diffCoveragePct: modCovPct, mutationPct: modMutPct, mutationStatus: modMutStatus };
      if (tree.cacheable) writeGateCache(repoRoot, mod.name, tree.hash, entrySummary);
      moduleResults.push({ module: mod.name, cached: false, ...entrySummary });
    }
  }

  const allModulesPassed =
    mode === 'docs-only' || (moduleResults.length === config.modules.length && moduleResults.every((m) => m.passed === true));
  const passed = drift.passed && arch.passed && secrets.passed && lintPassed && buildPassed && testsPassed && allModulesPassed;
  const { specHash, adrHashes } = computeAlignmentHashes({ sha: recordedHeadSha || 'HEAD', repoRoot });

  const lastGate = {
    passed, headSha: recordedHeadSha, baseSha: range.baseSha || null, treeSha, mode, specHash, adrHashes,
    policySource: policy.policySource, pendingExemptions: policy.pendingExemptions,
    lintPassed, buildPassed, testsPassed, diffCoveragePct: minDiffCov,
    mutationPct: minMutation, mutationStatus, secretScanPassed: secrets.passed,
    archPassed: arch.passed, driftPassed: drift.passed,
    modules: moduleResults.map((m) => ({ module: m.module, passed: m.passed, diffCoveragePct: m.diffCoveragePct ?? null, mutationPct: m.mutationPct ?? null, mutationStatus: m.mutationStatus || 'not-configured' })),
    measuredAt: new Date().toISOString()
  };

  const persistFn = writeSessionFn || writeActiveSession;
  if (activeSession || writeSessionFn) {
    persistFn(repoRoot, (store) => {
      const activeEntry = store.activeSessionId ? store.sessions?.[store.activeSessionId] : null;
      const targetKey =
        (activeEntry && activeEntry.active !== false && activeEntry.branch === curBranch ? store.activeSessionId : null) ||
        Object.keys(store.sessions || {}).find((k) => store.sessions[k]?.active !== false && store.sessions[k]?.branch === curBranch) ||
        (writeSessionFn && !curBranch ? store.activeSessionId : null);
      if (targetKey && store.sessions[targetKey]) store.sessions[targetKey].lastGate = lastGate;
      return store;
    });
  }

  return { passed, mode, dirty: false, headSha: recordedHeadSha, policySource: policy.policySource, pendingExemptions: policy.pendingExemptions, modifiedFiles, drift, arch, secrets, modules: moduleResults, lastGate };
}

export function resolveAffectedTests(repoRoot = '.', { baseBranch = null } = {}) {
  const absRepo = path.resolve(repoRoot);
  const modified = readChangeSet({ ...resolveRange({ baseBranch, repoRoot: absRepo }), source: 'worktree', repoRoot: absRepo })
    .entries.filter((e) => e.status !== 'D')
    .map((e) => e.path);
  const tests = new Set();
  for (const f of modified) {
    if (/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(f) && !f.startsWith('-') && fileExists(path.join(absRepo, f))) {
      tests.add(f);
      continue;
    }
    if (isTestFilePath(f)) return [];
    const mapped = mapSourceToUnitTest(f, absRepo);
    if (mapped) tests.add(mapped);
  }
  return [...tests].sort();
}

function execCheckCmd(cmdSpec, cwd, timeoutMs, verbose = false, workspaceRoot = cwd) {
  const parsed = parseCommandArgv(cmdSpec);
  const resolved = resolveWindowsNodeBin(parsed.file, parsed.args, cwd);
  const env = { ...process.env, SEALIT_CHECK_WORKSPACE: workspaceRoot, SEALIT_CHECK_DEPTH: String((Number(process.env.SEALIT_CHECK_DEPTH) || 0) + 1) };
  for (const k of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'NODE_V8_COVERAGE']) delete env[k];
  const res = spawnSync(resolved.file, resolved.args, { cwd, env, timeout: Math.max(1, Math.floor(timeoutMs)), maxBuffer: 32 * 1024 * 1024, encoding: 'utf8', stdio: verbose ? 'inherit' : 'pipe' });
  return { ok: !res.error && res.status === 0, timedOut: res.error?.code === 'ETIMEDOUT' || Boolean(res.signal), status: res.status };
}

export function runCheck(repoRoot = '.', { baseBranch = null, mutation = 'auto', budgetSeconds = 180, maxMutants = 60, failOn = 'survived', verbose = false, onProgress = null } = {}) {
  const absRepo = path.resolve(repoRoot);
  const range = resolveRange({ baseBranch: baseBranch || readCiTargetBranch() || readActiveSession(absRepo)?.baseBranch || null, head: 'HEAD', repoRoot: absRepo });
  const cs = readChangeSet({ ...range, source: 'worktree', repoRoot: absRepo });
  const hasOriginBase = Boolean((gitOutput(['rev-parse', '--verify', '-q', '--end-of-options', `origin/${range.effectiveBase}`], absRepo) || '').trim());
  const baseLabel = baseBranch || (hasOriginBase ? `origin/${range.effectiveBase}` : range.effectiveBase);
  const headLabel = range.headSha || 'HEAD';
  const keepEngine = isEngineOwnerRepo({ repoRoot: absRepo, baseSha: cs.baseSha ?? EMPTY_TREE_SHA });
  const changedSources = isNestedCheckBlocked(absRepo) ? [] : cs.entries.filter((e) => e.status !== 'D' && e.newMode !== '160000' && e.newMode !== '120000' && isTrackableSourceFile(e.path) && (keepEngine || !isVendoredEnginePath(e.path))).map((e) => e.path);

  if (changedSources.length === 0) {
    return { passed: true, exitCode: 0, base: baseLabel, head: headLabel, coverage: { pct: 100, uncovered: [] }, mutation: { score: null, measured: 0, survived: [], budgetExhausted: false }, verdict: 'pass', reasons: [] };
  }

  const cfgLoaded = loadConfig(absRepo);
  const deadline = Date.now() + Math.max(1, Number(budgetSeconds) || 180) * 1000;
  const remMs = () => Math.max(0, deadline - Date.now());
  let remainingCap = Math.max(1, Math.floor(Number(maxMutants) || 60));
  const [uncovered, survived] = [[], []];
  let [covPct, covFloor, killedTotal, measuredTotal, budgetExhausted, testsFailed, mutRequiredFailed] = [null, null, 0, 0, false, false, false];
  const tmpRepo = cloneCheckWorkspace(absRepo);

  try {
    for (const rawMod of cfgLoaded.config?.modules || []) {
      const modPrefix = rawMod.path && rawMod.path !== '.' ? rawMod.path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '') : '';
      const modSources = changedSources.filter((f) => (!modPrefix ? true : f === modPrefix || f.startsWith(`${modPrefix}/`)));
      if (modSources.length === 0) continue;
      const tmpModCwd = modPrefix ? resolveInsideRepo(tmpRepo, modPrefix) : tmpRepo;
      const mod = structuredClone(rawMod);
      if (!cfgLoaded.exists && (mod.language === 'javascript' || mod.language === 'typescript')) {
        mod.commands.test = normalizeZeroConfigNodeCmd(mod.commands.test, tmpModCwd);
        mod.commands.coverage = normalizeZeroConfigNodeCmd(mod.commands.coverage, tmpModCwd);
      }
      if (typeof mod.thresholds?.diffCoverage === 'number') covFloor = covFloor === null ? mod.thresholds.diffCoverage : Math.max(covFloor, mod.thresholds.diffCoverage);

      if (mod.commands?.coverage && remMs() > 0) {
        if (onProgress) onProgress(`[check] Measuring changed-line coverage (${mod.name})...`);
        if (mod.commands.coverageFile) fs.mkdirSync(path.dirname(resolveInsideRepo(tmpModCwd, mod.commands.coverageFile)), { recursive: true });
        let covRun = execCheckCmd(mod.commands.coverage, tmpModCwd, remMs(), verbose, tmpRepo);
        const pyBin = !covRun.ok && !covRun.timedOut && !cfgLoaded.exists && mod.language === 'python' ? resolvePythonBin() : null;
        if (pyBin) {
          fs.writeFileSync(path.join(tmpModCwd, '.sealit-pycov.py'), PYTHON_STDLIB_LCOV_SCRIPT, 'utf8');
          mod.commands.coverageFile = 'coverage/lcov.info';
          mod.commands.test = [pyBin.file, ...pyBin.prefixArgs, '.sealit-pycov.py', '--test-only'];
          covRun = execCheckCmd([pyBin.file, ...pyBin.prefixArgs, '.sealit-pycov.py'], tmpModCwd, remMs(), verbose, tmpRepo);
        }
        if (covRun.timedOut) budgetExhausted = true;
        else if (!covRun.ok) { testsFailed = true; break; }
        else {
          const parsedCov = parseCoverageReport(tmpRepo, mod, { baseBranch: range.effectiveBase, changeSet: cs });
          if (parsedCov.found && typeof parsedCov.diffLineCoverage === 'number') {
            covPct = covPct === null ? parsedCov.diffLineCoverage : Number(Math.min(covPct, parsedCov.diffLineCoverage).toFixed(2));
            if (Array.isArray(parsedCov.uncovered)) uncovered.push(...parsedCov.uncovered);
          }
        }
      }

      if (mutation === 'off' || testsFailed) continue;
      if (remMs() <= 0 || remainingCap <= 0) { budgetExhausted = true; continue; }

      if (mod.commands?.mutation) {
        if (onProgress) onProgress(`[check] Running configured diff mutation (${mod.name})...`);
        const plan = buildMutationPlan(tmpRepo, mod, { baseBranch: range.effectiveBase, changeSet: cs });
        if (!plan.skip && plan.commandArgv) {
          const mutRun = execCheckCmd(plan.commandArgv, tmpModCwd, remMs(), verbose, tmpRepo);
          if (mutRun.timedOut) budgetExhausted = true;
          const mutRep = parseMutationReport(tmpRepo, mod, { targets: plan.diffScoped ? plan.targets : null, exemptions: cfgLoaded.config.exemptions });
          if (mutRep.found && !mutRep.zeroMutants) {
            const totalEval = (mutRep.killed || 0) + (mutRep.survived || 0);
            const take = Math.min(totalEval, remainingCap);
            if (totalEval > remainingCap) budgetExhausted = true;
            const survSample = (Array.isArray(mutRep.survivedMutants) ? mutRep.survivedMutants : []).slice(0, take);
            survived.push(...survSample);
            killedTotal += totalEval > remainingCap ? Math.max(0, take - survSample.length) : (mutRep.killed || 0);
            measuredTotal += take;
            remainingCap -= take;
          }
        }
      } else if (mod.commands?.test) {
        const t0 = Date.now();
        const baseTest = execCheckCmd(mod.commands.test, tmpModCwd, remMs(), false, tmpRepo);
        if (baseTest.timedOut) { budgetExhausted = true; continue; }
        if (!baseTest.ok) { testsFailed = true; break; }
        const perMutLimit = Math.max(4000, (Date.now() - t0) * 4 + 1500);
        const candidates = [];
        for (let i = 0; i < modSources.length; i++) {
          const srcRel = modSources[i];
          const absSrc = resolveInsideRepo(tmpRepo, srcRel);
          if (!fileExists(absSrc)) continue;
          const orig = fs.readFileSync(absSrc, 'utf8');
          const gen = generateLineMutants(srcRel, orig, extractAddedLineNumbers(cs.patches.get(srcRel) || ''), { maxMutants: remainingCap - candidates.length });
          for (const m of gen.mutants) candidates.push({ ...m, absSrc, orig });
          if (gen.budgetExhausted || (candidates.length >= remainingCap && i + 1 < modSources.length)) { budgetExhausted = true; break; }
        }
        if (onProgress && candidates.length > 0) onProgress(`[check] Testing ${candidates.length} changed-line mutant(s) (${mod.name})...`);
        for (let idx = 0; idx < candidates.length; idx++) {
          if (remMs() <= 0) { budgetExhausted = true; break; }
          const cand = candidates[idx];
          try {
            fs.writeFileSync(cand.absSrc, cand.mutatedContent, 'utf8');
            const run = execCheckCmd(mod.commands.test, tmpModCwd, Math.min(remMs(), perMutLimit), false, tmpRepo);
            if (run.timedOut && remMs() <= 0) { budgetExhausted = true; break; }
            measuredTotal++;
            remainingCap--;
            if (run.ok) survived.push({ file: cand.file, line: cand.line, mutator: cand.mutator, replacement: cand.replacement });
            else killedTotal++;
          } finally {
            fs.writeFileSync(cand.absSrc, cand.orig, 'utf8');
          }
        }
      } else if (mutation === 'on') {
        mutRequiredFailed = true;
      }
    }
  } finally {
    try { fs.rmSync(tmpRepo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }

  const mutScore = measuredTotal > 0 ? Number(((killedTotal / measuredTotal) * 100).toFixed(1)) : null;
  const effCovFloor = covFloor ?? 85;
  const covFailed = covPct !== null && covPct < effCovFloor;
  const reasons = [];
  if (testsFailed) reasons.push('Tests failed on current changes');
  if (mutRequiredFailed) reasons.push('Mutation check requested (--mutation on) but no test runner was detected');
  if (survived.length > 0) reasons.push(`${survived.length} mutant${survived.length === 1 ? '' : 's'} survived on changed lines`);
  if (covFailed) reasons.push(`Changed-line coverage ${covPct.toFixed(1)}% is below ${effCovFloor}%`);

  const verdict = reasons.length === 0 ? 'pass' : 'fail';
  const failedByMode = failOn === 'none' ? false
    : failOn === 'survived' ? (testsFailed || mutRequiredFailed || survived.length > 0)
      : failOn === 'coverage' ? (testsFailed || mutRequiredFailed || covFailed) : reasons.length > 0;

  return {
    passed: !failedByMode, exitCode: failedByMode ? 1 : 0, base: baseLabel, head: headLabel,
    coverage: { pct: covPct !== null ? Number(covPct.toFixed(1)) : null, uncovered },
    mutation: { score: mutScore, measured: measuredTotal, survived, budgetExhausted },
    verdict, reasons
  };
}
