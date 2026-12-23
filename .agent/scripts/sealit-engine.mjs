#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileExists, resolveGitToplevel, resolveInsideRepo, runConfiguredCommand } from './lib/git.mjs';
import { ENGINE_OWNER_NAMES, addExemption, listExemptions, loadConfig, validateConfigFile } from './lib/config.mjs';
import { checkpointAuditChain, issueGateReceipt, mergeAuditChainFiles, readActiveSession, reindexAuditChain, verifyAuditChain, verifyGateReceipt } from './lib/receipt.mjs';
import { checkArchRings, checkSpecDrift, createADR, decideADR, listADRs } from './lib/drift.mjs';
import { measureModuleCoverage, measureModuleMutation, resolveAffectedTests, runGate } from './lib/measure.mjs';
import {
  applyBranchProtection, beginSession, buildPrSummary, buildReviewPlan, commitAndVerifyAuditReceipt,
  endSession, getSessionStatus, installHooks, postMergeCleanup, recordReviewVerdict,
  verifyCommitGuard, verifyMergeGuard, verifyPushGuard
} from './lib/guard.mjs';
import { auditSkills, installCIWorkflow, installFramework, runDoctor } from './lib/install.mjs';

const ENGINE_FILE = fileURLToPath(import.meta.url);
const ENGINE_VERSION = '0.1.1';
const ENGINE_DIR = path.dirname(ENGINE_FILE);

export function readPackageVersion(engineDir = ENGINE_DIR) {
  const pkgRoot = path.basename(path.dirname(engineDir)) === '.agent' ? path.resolve(engineDir, '../..') : path.resolve(engineDir, '..');
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8'));
    return ENGINE_OWNER_NAMES.has(pkg.name) && pkg.version ? pkg.version : ENGINE_VERSION;
  } catch {
    return ENGINE_VERSION;
  }
}

export function buildHelpText() {
  return `Sealit Alignment + Proof Kernel v${readPackageVersion()}

Usage:
  sealit <command> [flags] [--json] [--verbose]

Onboarding & Health:
  init [--agents antigravity,claude,cursor,codex,copilot] [--sshsig] [--ssh-key <pub>] [--global] [--yes] [--force]
  doctor [--fix]                                        Verify Node >=22, config, hooks, key & skills
  config check                                          Validate .agent/sealit-config.json
  hooks install                                         Install/chain 4-layer Git hooks
  protect [branches...] [--approvals <n>] [--no-admins] Configure GitHub branch protection & hooks
  ci-workflow [--provider github|gitlab] [--force]      Generate/upgrade GitHub Actions or GitLab CI gate
  skill-audit                                           Audit canonical skills in .agent/skills/

Branch & Alignment:
  begin [--issue <id>] [--title "<desc>"] [--type <feat|fix|hotfix|chore|docs|refactor>] [--branch <name>] [--base <branch>] [--checkout] [--worktree <dir>]
  status                                                Show active session, diff mode & gate readiness
  drift [--base <branch>] [--ticket <id>]               Verify spec, dependency, contract & ring alignment
  adr <create|list|decide> [flags]                      Manage Architecture Decision Records in docs/adr/

Verification & Cryptographic Receipt:
  test [--affected-only]                                Run configured or diff-affected unit tests
  coverage                                              Measure diff line coverage against threshold
  mutation [--full] [--force] [--no-cache]              Run diff-scoped or full mutation check
  exemption <add|list> [--mutant <id> --file <p> --reason "<why>"]
  gate [--no-cache] [--force-mutation] [--online]       Single verification path -> writes lastGate record
  review <plan|record|pr-body> [--verdict <approve|request-changes>] [--reviewer <id>] [--notes "<txt>"] [--commit] [--pr <n>]
  pr-body [--base <branch>]                             Generate PR summary, measured proof & merge danger
  receipt [--docs-only] [--commit]                      Sign HEAD + treeSha + specHash Stage 7 receipt
  verify [--sha <sha>] [--branch <name>] [--chain-only] Verify AUDIT_CHAIN.jsonl & signed merge receipt
  audit <verify|reindex|checkpoint|merge-driver> [--base <branch>] [--keep <n>] [--write]  Verify, reindex, checkpoint, or merge ledger
  end [--issue <id>]                                    Close active session after merge`;
}

const VALUE_TAKING_FLAGS = new Set([
  '--agents', '--agent', '--target', '--home', '--ssh-key', '--provider', '--issue', '--title', '--type', '--branch', '--base', '--worktree',
  '--ticket', '--scope', '--supersedes', '--files', '--context', '--decision', '--consequences', '--id', '--status',
  '--by', '--reviewer', '--reason', '--mutant', '--file', '--verdict', '--pr', '--notes', '--peer-review',
  '--arch-review', '--sha', '--approvals', '--keep'
]);

function extractGlobalFlags(rawArgs = []) {
  const rest = [];
  let jsonMode = false;
  let verbose = false;
  let help = false;
  let version = false;

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (arg === '--json') jsonMode = true;
    else if (arg === '--verbose') verbose = true;
    else if (arg === '--help' || arg === '-h') help = true;
    else if (arg === '--version' || arg === '-v') version = true;
    else {
      rest.push(arg);
      if (VALUE_TAKING_FLAGS.has(arg) && i + 1 < rawArgs.length) rest.push(rawArgs[++i]);
    }
  }
  return { rest, jsonMode, verbose, help, version };
}

function parseFlags(args, { bools = [], values = [], deprecatedBools = [] } = {}) {
  const boolSet = new Set(bools);
  const depSet = new Set(deprecatedBools);
  const valSet = new Set(values);
  const flags = {};
  const positionals = [];
  const warnings = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('-') || arg === '-') {
      positionals.push(arg);
      continue;
    }
    const eqIdx = arg.indexOf('=');
    const key = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;

    if (boolSet.has(key)) {
      flags[key] = eqIdx !== -1 ? arg.slice(eqIdx + 1) !== 'false' : true;
      continue;
    }
    if (depSet.has(key)) {
      flags[key] = true;
      warnings.push(`Flag '${key}' is deprecated in v0.1.0 and acts as a no-op.`);
      continue;
    }
    if (valSet.has(key)) {
      if (eqIdx !== -1) {
        flags[key] = arg.slice(eqIdx + 1);
      } else if (i + 1 < args.length) {
        flags[key] = args[++i];
      } else {
        return { error: `Flag '${key}' requires a value.`, exitCode: 2 };
      }
      continue;
    }
    return { error: `Unknown flag '${key}'.`, exitCode: 2 };
  }
  return { flags, positionals, warnings, error: null, exitCode: 0 };
}

function failInvalid(result, message, exitCode = 2) {
  result.success = false;
  result.exitCode = exitCode;
  result.error = message;
  return result;
}

export async function runCLI(customArgs = null, customConfigPath = null, repoRoot = '.', { isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY), onProgress = null, readStdinFn = null } = {}) {
  const rawArgs = Array.isArray(customArgs) ? customArgs : process.argv.slice(2);
  const { rest, jsonMode, verbose, help, version } = extractGlobalFlags(rawArgs);
  const progressFn = !jsonMode ? onProgress : null;

  if (version) {
    return { command: 'version', success: true, version: readPackageVersion() };
  }
  if (help) {
    return { command: 'help', success: true, help: buildHelpText() };
  }

  if (rest.length === 0) {
    const cfgExists = fileExists(path.resolve(repoRoot, '.agent/sealit-config.json')) || fileExists(path.resolve(repoRoot, '.agent/sdlc-config.json'));
    if (!cfgExists && isTTY && !jsonMode) {
      const initRes = await installFramework({ targetDir: repoRoot, yes: false });
      return { command: 'init', success: initRes.success, init: initRes, warnings: initRes.warnings };
    }
    return { command: 'help', success: true, help: buildHelpText() };
  }

  const rawCmd = rest[0].toLowerCase();
  const cmdArgs = rest.slice(1);
  const result = { command: rawCmd, success: true, warnings: [] };

  switch (rawCmd) {
    case 'help':
      result.help = buildHelpText();
      return result;

    case 'init':
    case 'install': {
      const p = parseFlags(cmdArgs, {
        bools: ['--global', '--yes', '-y', '--force', '--sshsig'],
        values: ['--agents', '--agent', '--target', '--home', '--ssh-key'],
        deprecatedBools: ['--with-hooks', '--with-ci', '--with-archlens', '--non-interactive']
      });
      if (p.error) return failInvalid(result, p.error, p.exitCode);
      result.warnings.push(...p.warnings);
      const initRes = await installFramework({
        targetDir: p.flags['--target'] || repoRoot,
        agents: p.flags['--agents'] || p.flags['--agent'] || null,
        globalMode: Boolean(p.flags['--global']),
        homeDir: p.flags['--home'] || null,
        force: Boolean(p.flags['--force']),
        sshsig: Boolean(p.flags['--sshsig'] || p.flags['--ssh-key']),
        sshKey: p.flags['--ssh-key'] || null,
        yes: Boolean(p.flags['--yes'] || p.flags['-y'] || p.flags['--non-interactive'] || jsonMode || !isTTY)
      });
      result.init = initRes;
      result.warnings.push(...(initRes.warnings || []));
      result.success = initRes.success;
      return result;
    }

    case 'doctor': {
      const p = parseFlags(cmdArgs, { bools: ['--fix'] });
      if (p.error) return failInvalid(result, p.error, p.exitCode);
      const doc = runDoctor({ repoRoot, fix: Boolean(p.flags['--fix']) });
      result.doctor = doc;
      result.success = doc.passed;
      return result;
    }

    case 'config': {
      const sub = (cmdArgs[0] || 'check').toLowerCase();
      if (sub !== 'check') return failInvalid(result, `Unknown config subcommand '${sub}'. Expected 'check'.`);
      const p = parseFlags(cmdArgs[0] ? cmdArgs.slice(1) : [], {});
      if (p.error) return failInvalid(result, p.error, p.exitCode);
      const cfg = validateConfigFile(repoRoot, customConfigPath);
      result.config = cfg;
      result.warnings.push(...(cfg.warnings || []));
      result.success = cfg.valid;
      return result;
    }

    case 'skill-audit': {
      const p = parseFlags(cmdArgs, { deprecatedBools: ['--live'] });
      if (p.error) return failInvalid(result, p.error, p.exitCode);
      const audit = auditSkills(repoRoot);
      result.skillAudit = audit;
      result.success = audit.passed;
      return result;
    }

    case 'begin':
    case 'end':
    case 'stage': {
      let action = rawCmd;
      let subArgs = cmdArgs;
      if (rawCmd === 'stage') {
        const sub = (cmdArgs[0] || '').toLowerCase();
        subArgs = cmdArgs.slice(1);
        if (sub === 'begin') action = 'begin';
        else if (sub === 'complete' || sub === 'end') action = 'end';
        else return failInvalid(result, `Unknown stage subcommand '${sub}'. Expected 'begin' or 'complete'.`);
      }
      if (action === 'begin') {
        const p = parseFlags(subArgs, {
          bools: ['--checkout'],
          values: ['--issue', '--title', '--type', '--branch', '--base', '--worktree'],
          deprecatedBools: ['--local', '--ui', '--create-issue']
        });
        if (p.error) return failInvalid(result, p.error, p.exitCode);
        result.warnings.push(...p.warnings);
        const begun = beginSession({
          issueId: p.flags['--issue'] || p.positionals[0] || null,
          title: p.flags['--title'] || p.positionals[1] || 'work',
          type: p.flags['--type'] || 'feat',
          branch: p.flags['--branch'] || null,
          baseBranch: p.flags['--base'] || null,
          checkout: Boolean(p.flags['--checkout']),
          worktree: p.flags['--worktree'] || null,
          repoRoot
        });
        result.command = 'begin';
        result.begin = begun;
        result.success = begun.success;
        if (!begun.success) result.error = begun.error;
        return result;
      }
      const p = parseFlags(subArgs, { values: ['--issue'] });
      if (p.error) return failInvalid(result, p.error, p.exitCode);
      const ended = endSession({ issueId: p.flags['--issue'] || p.positionals[0] || null, repoRoot });
      result.command = 'end';
      result.end = ended;
      result.success = ended.success;
      if (!ended.success) result.error = ended.error;
      return result;
    }

    case 'status':
    case 'session': {
      if (rawCmd === 'session' && cmdArgs[0] && cmdArgs[0].toLowerCase() !== 'status') {
        return failInvalid(result, `Unknown session subcommand '${cmdArgs[0]}'. Expected 'status'.`);
      }
      const subArgs = rawCmd === 'session' && cmdArgs[0] ? cmdArgs.slice(1) : cmdArgs;
      const p = parseFlags(subArgs, {});
      if (p.error) return failInvalid(result, p.error, p.exitCode);
      if (p.positionals.length > 0) return failInvalid(result, `Unexpected argument '${p.positionals[0]}'.`);
      result.command = 'status';
      result.status = getSessionStatus(repoRoot);
      return result;
    }

    case 'drift': {
      const subArgs = cmdArgs[0] && cmdArgs[0].toLowerCase() === 'check' ? cmdArgs.slice(1) : cmdArgs;
      const p = parseFlags(subArgs, { values: ['--base', '--ticket'] });
      if (p.error) return failInvalid(result, p.error, p.exitCode);
      const sess = getSessionStatus(repoRoot);
      const drift = checkSpecDrift({
        ticketId: p.flags['--ticket'] || sess.session?.issueId || null,
        baseBranch: p.flags['--base'] || sess.session?.baseBranch || null,
        repoRoot
      });
      const { config } = loadConfig(repoRoot, customConfigPath);
      const arch =
        config.archlens?.enabled !== false
          ? checkArchRings({ repoRoot, policyPath: config.archlens?.policyPath || '.archlens/policy.json' })
          : { passed: true, violations: [] };
      result.drift = drift;
      result.arch = arch;
      result.success = drift.passed && arch.passed;
      return result;
    }

    case 'adr': {
      const sub = (cmdArgs[0] || 'list').toLowerCase();
      const subArgs = cmdArgs.slice(1);
      if (sub === 'list') {
        const p = parseFlags(subArgs, {});
        if (p.error) return failInvalid(result, p.error, p.exitCode);
        result.adrs = listADRs(repoRoot);
        return result;
      }
      if (sub === 'create') {
        const p = parseFlags(subArgs, {
          values: ['--title', '--scope', '--ticket', '--supersedes', '--files', '--context', '--decision', '--consequences']
        });
        if (p.error) return failInvalid(result, p.error, p.exitCode);
        try {
          result.adr = createADR({
            title: p.flags['--title'],
            scope: p.flags['--scope'] || 'technical',
            ticket: p.flags['--ticket'] || null,
            supersedes: p.flags['--supersedes'] || [],
            files: p.flags['--files'] ?? null,
            context: p.flags['--context'],
            decision: p.flags['--decision'],
            consequences: p.flags['--consequences'],
            repoRoot
          });
        } catch (err) {
          return failInvalid(result, err.message, 1);
        }
        return result;
      }
      if (sub === 'decide') {
        const p = parseFlags(subArgs, { values: ['--id', '--status', '--by', '--reviewer', '--reason', '--files'] });
        if (p.error) return failInvalid(result, p.error, p.exitCode);
        const decided = decideADR({
          adrId: p.flags['--id'] || p.positionals[0],
          status: p.flags['--status'] || p.positionals[1],
          reviewer: p.flags['--reviewer'] || p.flags['--by'] || '@reviewer',
          reason: p.flags['--reason'] || '',
          files: p.flags['--files'] ?? null,
          repoRoot
        });
        result.adr = decided.adr || null;
        result.success = decided.success;
        if (!decided.success) result.error = decided.error;
        return result;
      }
      return failInvalid(result, `Unknown adr subcommand '${sub}'. Expected 'create', 'list', or 'decide'.`);
    }

    case 'test': {
      const p = parseFlags(cmdArgs, { bools: ['--affected-only'] });
      if (p.error) return failInvalid(result, p.error, p.exitCode);
      const { config } = loadConfig(repoRoot, customConfigPath);
      const sessBase = readActiveSession(repoRoot)?.baseBranch || null;
      const usesNodeTest = config.modules.length === 1 && /\bnode\b.*--test\b/.test(String(config.modules[0]?.commands?.test || ''));
      if (p.flags['--affected-only'] && usesNodeTest) {
        const affected = resolveAffectedTests(repoRoot, { baseBranch: sessBase });
        if (affected.length > 0) {
          const safeTestPaths = affected.map((f) => (f.startsWith('./') ? f : `./${f}`));
          runConfiguredCommand([process.execPath, '--test', '--test-reporter=dot', ...safeTestPaths], {
            cwd: path.resolve(repoRoot),
            stdio: verbose && !jsonMode ? 'inherit' : 'pipe'
          });
          result.tests = { mode: 'affected', advisory: true, files: affected, passed: true };
          return result;
        }
      }
      for (const mod of config.modules) {
        if (!mod.commands?.test) continue;
        const modCwd = mod.path && mod.path !== '.' ? resolveInsideRepo(repoRoot, mod.path) : path.resolve(repoRoot);
        runConfiguredCommand(mod.commands.test, { cwd: modCwd, stdio: verbose && !jsonMode ? 'inherit' : 'pipe' });
      }
      result.tests = { mode: 'full', passed: true };
      return result;
    }

    case 'coverage': {
      const p = parseFlags(cmdArgs, { deprecatedBools: ['--no-cache'] });
      if (p.error) return failInvalid(result, p.error, p.exitCode);
      result.warnings.push(...p.warnings);
      const { config } = loadConfig(repoRoot, customConfigPath);
      const sessBase = readActiveSession(repoRoot)?.baseBranch || null;
      const reports = config.modules.map((mod) => ({
        module: mod.name,
        ...measureModuleCoverage(repoRoot, mod, { verbose: verbose && !jsonMode, baseBranch: sessBase })
      }));
      result.coverage = reports;
      result.success = reports.every((r) => r.passed);
      return result;
    }

    case 'mutation': {
      const p = parseFlags(cmdArgs, { bools: ['--full', '--no-cache', '--force'] });
      if (p.error) return failInvalid(result, p.error, p.exitCode);
      const { config } = loadConfig(repoRoot, customConfigPath);
      const sessBase = readActiveSession(repoRoot)?.baseBranch || null;
      const reports = config.modules.map((mod) => ({
        module: mod.name,
        ...measureModuleMutation(repoRoot, mod, {
          full: Boolean(p.flags['--full']),
          forceMutation: Boolean(p.flags['--force'] || p.flags['--no-cache']),
          verbose: verbose && !jsonMode,
          baseBranch: sessBase,
          onProgress: progressFn
        })
      }));
      result.mutation = reports;
      for (const r of reports) if (Array.isArray(r.warnings)) result.warnings.push(...r.warnings);
      result.success = reports.every((r) => r.passed);
      return result;
    }

    case 'exemption': {
      const sub = (cmdArgs[0] || 'list').toLowerCase();
      const subArgs = cmdArgs.slice(1);
      if (sub === 'list') {
        const p = parseFlags(subArgs, {});
        if (p.error) return failInvalid(result, p.error, p.exitCode);
        result.exemptions = listExemptions(repoRoot);
        return result;
      }
      if (sub === 'add') {
        const p = parseFlags(subArgs, { values: ['--mutant', '--id', '--file', '--reason'] });
        if (p.error) return failInvalid(result, p.error, p.exitCode);
        try {
          const added = addExemption({ id: p.flags['--mutant'] || p.flags['--id'], file: p.flags['--file'], reason: p.flags['--reason'], repoRoot });
          result.exemption = added.exemption;
          return result;
        } catch (err) {
          return failInvalid(result, err.message, 2);
        }
      }
      return failInvalid(result, `Unknown exemption subcommand '${sub}'. Expected 'list' or 'add'.`);
    }

    case 'gate': {
      const p = parseFlags(cmdArgs, {
        bools: ['--no-cache', '--force-mutation', '--online'],
        deprecatedBools: ['--strict', '--allow-offline']
      });
      if (p.error) return failInvalid(result, p.error, p.exitCode);
      result.warnings.push(...p.warnings);
      const gate = runGate(repoRoot, {
        noCache: Boolean(p.flags['--no-cache']),
        forceMutation: Boolean(p.flags['--force-mutation']),
        online: Boolean(p.flags['--online']),
        verbose: verbose && !jsonMode,
        onProgress: progressFn
      });
      result.gate = gate;
      result.success = gate.passed;
      return result;
    }

    case 'review': {
      const sub = (cmdArgs[0] || 'plan').toLowerCase();
      const subArgs = cmdArgs.slice(1);
      if (sub === 'plan') {
        const p = parseFlags(subArgs, { values: ['--base'] });
        if (p.error) return failInvalid(result, p.error, p.exitCode);
        result.reviewPlan = buildReviewPlan(repoRoot, { baseBranch: p.flags['--base'] || null });
        return result;
      }
      if (sub === 'record') {
        const p = parseFlags(subArgs, {
          bools: ['--commit'],
          values: ['--verdict', '--reviewer', '--pr', '--notes', '--peer-review', '--arch-review']
        });
        if (p.error) return failInvalid(result, p.error, p.exitCode);
        const rec = recordReviewVerdict({
          verdict: p.flags['--verdict'],
          reviewer: p.flags['--reviewer'] || '@sealit-gate',
          prNumber: p.flags['--pr'] || null,
          notes: p.flags['--notes'] || '',
          peerReview: p.flags['--peer-review'] || '',
          archReview: p.flags['--arch-review'] || '',
          commit: Boolean(p.flags['--commit']),
          repoRoot
        });
        result.review = rec;
        result.success = rec.success;
        if (!rec.success) result.error = rec.reason;
        return result;
      }
      if (sub === 'pr-body') {
        const p = parseFlags(subArgs, { values: ['--base'] });
        if (p.error) return failInvalid(result, p.error, p.exitCode);
        result.command = 'pr-body';
        result.prBody = buildPrSummary(repoRoot, { baseBranch: p.flags['--base'] || null });
        return result;
      }
      return failInvalid(result, `Unknown review subcommand '${sub}'. Expected 'plan', 'record', or 'pr-body'.`);
    }

    case 'pr-body': {
      const p = parseFlags(cmdArgs, { values: ['--base'] });
      if (p.error) return failInvalid(result, p.error, p.exitCode);
      result.prBody = buildPrSummary(repoRoot, { baseBranch: p.flags['--base'] || null });
      return result;
    }

    case 'receipt': {
      const p = parseFlags(cmdArgs, { bools: ['--docs-only', '--commit'] });
      if (p.error) return failInvalid(result, p.error, p.exitCode);
      const issued = issueGateReceipt({ repoRoot, docsOnly: Boolean(p.flags['--docs-only']) });
      if (issued.success && p.flags['--commit']) {
        const committed = commitAndVerifyAuditReceipt({ receiptId: issued.receipt?.receiptId, branch: issued.receipt?.branch || null, repoRoot });
        result.receipt = { ...issued, committed: committed.success, commitSha: committed.commitSha || null, verified: Boolean(committed.verify?.valid), prBody: committed.prBody || null };
        result.success = committed.success;
        if (!committed.success) result.error = committed.reason;
        return result;
      }
      result.receipt = issued;
      result.success = issued.success;
      if (!issued.success) result.error = issued.reason;
      return result;
    }

    case 'verify':
    case 'audit': {
      if (rawCmd === 'audit') {
        const sub = (cmdArgs[0] || 'verify').toLowerCase();
        const subArgs = cmdArgs[0] ? cmdArgs.slice(1) : [];
        if (sub === 'reindex') {
          const p = parseFlags(subArgs, { bools: ['--write'], values: ['--base'] });
          if (p.error) return failInvalid(result, p.error, p.exitCode);
          const reindexed = reindexAuditChain({ baseBranch: p.flags['--base'] || null, repoRoot, write: Boolean(p.flags['--write']) });
          result.command = 'audit'; result.audit = reindexed; result.success = reindexed.success;
          if (!reindexed.success) result.error = reindexed.error;
          return result;
        }
        if (sub === 'checkpoint') {
          const p = parseFlags(subArgs, { bools: ['--write'], values: ['--keep'] });
          if (p.error) return failInvalid(result, p.error, p.exitCode);
          let keep = 50;
          if (p.flags['--keep'] !== undefined) {
            if (!/^\d+$/.test(String(p.flags['--keep']))) return failInvalid(result, `--keep must be a non-negative integer, got '${p.flags['--keep']}'.`, 2);
            keep = Number(p.flags['--keep']);
          }
          const cp = checkpointAuditChain({ keep, write: Boolean(p.flags['--write']), repoRoot });
          result.command = 'audit'; result.audit = cp; result.success = cp.success;
          if (!cp.success) result.error = cp.error;
          return result;
        }
        if (sub === 'merge-driver') {
          const p = parseFlags(subArgs, {});
          if (p.error) return failInvalid(result, p.error, p.exitCode);
          if (p.positionals.length !== 3) return failInvalid(result, 'audit merge-driver expects 3 paths: <base> <ours> <theirs>.', 2);
          const merged = mergeAuditChainFiles({ basePath: p.positionals[0], oursPath: p.positionals[1], theirsPath: p.positionals[2] });
          result.command = 'audit'; result.audit = merged; result.success = merged.success;
          if (!merged.success) result.error = merged.error;
          return result;
        }
        if (sub !== 'verify') {
          return failInvalid(result, `Unknown audit subcommand '${cmdArgs[0]}'. Expected 'verify', 'reindex', 'checkpoint', or 'merge-driver'.`);
        }
      }
      const subArgs = rawCmd === 'audit' && cmdArgs[0]?.toLowerCase() === 'verify' ? cmdArgs.slice(1) : cmdArgs;
      const p = parseFlags(subArgs, { bools: ['--chain-only'], values: ['--sha', '--branch'] });
      if (p.error) return failInvalid(result, p.error, p.exitCode);
      result.command = 'verify';
      if ((rawCmd === 'audit' && !p.flags['--sha'] && !p.flags['--branch'] && !p.positionals.length) || p.flags['--chain-only']) {
        const chain = verifyAuditChain(repoRoot);
        result.verify = chain;
        result.success = chain.valid;
        if (!chain.valid) result.error = chain.error;
        return result;
      }
      const ver = verifyGateReceipt({
        headSha: p.flags['--sha'] || p.positionals[0] || null,
        branch: p.flags['--branch'] || null,
        repoRoot
      });
      result.verify = ver;
      result.success = ver.valid;
      if (!ver.valid) result.error = ver.reason;
      return result;
    }

    case 'guard': {
      const sub = (cmdArgs[0] || 'verify').toLowerCase();
      const subArgs = cmdArgs.slice(1);
      if (sub === 'pre-commit') {
        const p = parseFlags(subArgs, {});
        if (p.error) return failInvalid(result, p.error, p.exitCode);
        const g = verifyCommitGuard({ repoRoot });
        result.guard = g;
        result.success = g.allowed;
        if (!g.allowed) result.error = g.message;
        return result;
      }
      if (sub === 'pre-merge' || sub === 'pre-merge-commit') {
        const p = parseFlags(subArgs, { values: ['--sha', '--branch', '--target'] });
        if (p.error) return failInvalid(result, p.error, p.exitCode);
        const g = verifyMergeGuard({
          targetBranch: p.flags['--target'] || null,
          sourceBranch: p.flags['--branch'] || null,
          sourceSha: p.flags['--sha'] || null,
          repoRoot
        });
        result.guard = g;
        result.success = g.allowed;
        if (!g.allowed) result.error = g.message;
        return result;
      }
      if (sub === 'pre-push') {
        const p = parseFlags(subArgs, {});
        if (p.error) return failInvalid(result, p.error, p.exitCode);
        let stdinText = '';
        let stdinError = null;
        const stdinProvided = Boolean(readStdinFn || (customArgs === null && !process.stdin.isTTY));
        if (stdinProvided) {
          try { stdinText = readStdinFn ? readStdinFn() : fs.readFileSync(0, 'utf8'); } catch (err) { stdinError = err; }
        }
        const g = verifyPushGuard({ stdinText, stdinError, stdinProvided, repoRoot });
        result.guard = g;
        result.success = g.allowed;
        if (!g.allowed) result.error = g.message;
        return result;
      }
      if (sub === 'post-merge') {
        const p = parseFlags(subArgs, {});
        if (p.error) return failInvalid(result, p.error, p.exitCode);
        result.guard = postMergeCleanup({ repoRoot });
        return result;
      }
      if (sub === 'receipt') {
        return runCLI(['receipt', ...subArgs, ...(jsonMode ? ['--json'] : [])], customConfigPath, repoRoot);
      }
      if (sub === 'verify') {
        return runCLI(['verify', ...subArgs, ...(jsonMode ? ['--json'] : [])], customConfigPath, repoRoot);
      }
      return failInvalid(result, `Unknown guard subcommand '${sub}'.`);
    }

    case 'hooks': {
      const sub = (cmdArgs[0] || 'install').toLowerCase();
      if (sub !== 'install') return failInvalid(result, `Unknown hooks subcommand '${sub}'. Expected 'install'.`);
      const p = parseFlags(cmdArgs.slice(1), {});
      if (p.error) return failInvalid(result, p.error, p.exitCode);
      result.hooks = installHooks({ repoRoot });
      return result;
    }

    case 'protect': {
      const p = parseFlags(cmdArgs, { bools: ['--no-admins'], values: ['--approvals'] });
      if (p.error) return failInvalid(result, p.error, p.exitCode);
      if (p.flags['--approvals'] !== undefined && !/^\d+$/.test(String(p.flags['--approvals']).trim())) {
        return failInvalid(result, `Invalid --approvals '${p.flags['--approvals']}': expected non-negative integer.`, 2);
      }
      const branches = p.positionals.length > 0 ? p.positionals : null;
      const prot = applyBranchProtection({
        branches,
        enforceAdmins: !p.flags['--no-admins'],
        requiredApprovals: Number(p.flags['--approvals'] || 0),
        repoRoot
      });
      result.protect = prot;
      result.success = prot.success;
      return result;
    }

    case 'ci-workflow': {
      const p = parseFlags(cmdArgs.filter((a) => a !== 'install'), { bools: ['--force'], values: ['--provider'] });
      if (p.error) return failInvalid(result, p.error, p.exitCode);
      const provider = String(p.flags['--provider'] || 'github').toLowerCase();
      if (provider !== 'github' && provider !== 'gitlab') {
        return failInvalid(result, `Unsupported --provider '${p.flags['--provider']}'. Expected 'github' or 'gitlab'.`, 2);
      }
      result.ciWorkflow = installCIWorkflow({ repoRoot, force: Boolean(p.flags['--force']), upgradeLegacy: true, provider });
      return result;
    }

    default:
      return failInvalid(result, `Unknown command '${rawCmd}'. Run 'sealit --help' for usage.`, 2);
  }
}

export function cliExitCode(res) {
  if (!res) return 1;
  if (typeof res.exitCode === 'number') return res.exitCode;
  return res.success === false ? 1 : 0;
}

export function formatCLIResult(cmd, res = {}) {
  if (res.help) return res.help;
  if (res.version) return res.version;
  if (res.error) return `Error: ${res.error}`;

  switch (res.command || cmd) {
    case 'init':
    case 'install':
      if (res.init?.errors?.length) return `Init failed: ${res.init.errors.join('; ')}`;
      return `Initialized sealit (${(res.init?.agents || []).join(', ')})${res.init?.allowedSignersCreated ? '; created .agent/allowed_signers (SSHSIG, zero CI secret).' : res.init?.receiptKeyCreated ? '; created .agent/.receipt-key (gitignored). Store it as CI secret SEALIT_RECEIPT_KEY.' : ''}`;
    case 'config':
      return res.config ? (res.config.valid ? 'OK' : `Config invalid:\n${(res.config.errors || ['Unknown error']).map((e) => `  - ${e}`).join('\n')}`) : (res.success ? 'OK' : 'Failed');
    case 'skill-audit':
      return res.skillAudit ? (res.skillAudit.passed ? 'OK' : `Skill audit failed (${res.skillAudit.findings?.length || 0} finding(s)):\n${(res.skillAudit.findings || []).map((f) => `  - [${f.rule}] ${f.skill}: ${f.message}`).join('\n')}`) : (res.success ? 'OK' : 'Failed');
    case 'exemption':
      if (Array.isArray(res.exemptions)) return res.exemptions.length ? res.exemptions.map((e) => `${e.file}::${e.id} — ${e.reason}`).join('\n') : 'No mutant exemptions configured.';
      return res.exemption ? `Added exemption ${res.exemption.file}::${res.exemption.id}` : (res.success ? 'OK' : 'Failed');
    case 'protect':
      return res.protect ? (res.protect.success ? `Protected ${(res.protect.protectedBranches || []).map((b) => b.branch).join(', ')}` : `Protect failed:\n${(res.protect.errors || ['Unknown error']).map((e) => `  - ${e}`).join('\n')}`) : (res.success ? 'OK' : 'Failed');
    case 'doctor': {
      const d = res.doctor;
      return [
        `Sealit Doctor: ${d.passed ? 'HEALTHY' : 'ISSUES FOUND'}`,
        `  Node Runtime  : ${d.nodeVersion} (${d.nodeOk ? 'OK' : 'Requires >=22.0.0'})`,
        `  Git Runtime   : ${d.gitVersion || 'missing'} (${d.gitOk ? 'OK' : 'Requires >=2.38'})`,
        `  Config        : ${d.config.valid ? (d.config.legacyNeedsMigration ? 'Valid (Needs migration --fix)' : 'Valid') : `Invalid (${d.config.errors.join('; ')})`}`,
        `  Archlens Rings: ${d.policyOk ? 'Present' : 'Missing'}`,
        `  Gitignore     : ${d.gitignore?.upToDate ? 'Up to date' : `Missing ${d.gitignore?.missing?.length || 0}: ${(d.gitignore?.missing || []).join(', ')}`}`,
        `  4-Layer Hooks : ${d.hooks.upToDate ? `Up to date${d.hooks.chainedHooks?.length ? ` (${d.hooks.chainedHooks.length} chained)` : ''}` : `Missing/Outdated [${[...d.hooks.missingHooks, ...d.hooks.outdatedHooks].join(', ')}]`}`,
        `  CI Workflow   : ${d.workflow.exists ? (d.workflow.legacyNeedsUpgrade ? 'Needs upgrade (--fix)' : 'Up to date') : 'Missing'}`,
        `  Receipt Key   : ${d.receiptKey.source === 'sshsig' ? `sshsig (.agent/allowed_signers, ${d.receiptKey.signersCount} signer(s)${d.receiptKey.sshKeyConfigured ? ', signing key configured' : ', set SEALIT_SIGNING_KEY or git user.signingkey'})` : `${d.receiptKey.source} (${d.receiptKey.usable ? `usable${d.receiptKey.mode !== null ? `, mode 0${d.receiptKey.mode.toString(8)}, untracked${(d.receiptKey.mode & 0o077) !== 0 ? ', UNSAFE PERMS (run doctor --fix)' : ''}` : ''}` : d.receiptKey.error || 'not provisioned'})`}`,
        ...(d.receiptKey.ciSecretHint ? [`                  ${d.receiptKey.ciSecretHint}`] : []),
        `  Skills Audit  : ${d.skills.passed ? `Passed (${d.skills.skillsCount}/6)` : `${d.skills.findings.length} finding(s)`}`,
        `  Audit Ledger  : ${d.auditChain.valid ? `Verified (${d.auditChain.recordsCount} records, ${d.auditChain.gateReceiptsCount} receipts)` : d.auditChain.error}`
      ].join('\n');
    }
    case 'begin':
      return `Session started: #${res.begin?.session?.issueId} on branch '${res.begin?.branch}'`;
    case 'end':
      return `Session #${res.end?.issueId} closed.${res.end?.worktreePreservedReason ? ` Worktree preserved: ${res.end.worktreePreservedReason}` : ''}`;
    case 'status': {
      const s = res.status;
      return `Branch: ${s.branch || 'detached'} | Session: ${s.active ? `#${s.session.issueId}` : 'none'} | Mode: ${s.mode} | Drift: ${s.drift.passed ? 'clean' : 'drift'} | Receipt ready: ${s.readyForReceipt ? 'yes' : 'no'} (advisory: includes uncommitted changes)`;
    }
    case 'drift':
      return `${[res.drift?.message, res.arch?.message].filter(Boolean).join(' | ') || 'Aligned.'} (advisory: includes uncommitted changes)`;
    case 'adr':
      if (Array.isArray(res.adrs)) return `ADRs (${res.adrs.length}): ${res.adrs.map((a) => `${a.id} [${a.status}]`).join(', ') || 'none'}`;
      return `ADR ${res.adr?.id}: ${res.adr?.status} (${res.adr?.file || ''})`;
    case 'gate': {
      const g = res.gate || {};
      const pend = Array.isArray(g.pendingExemptions) && g.pendingExemptions.length > 0
        ? `\n  - pendingExemptions (${g.pendingExemptions.length}, inactive until merged): ${g.pendingExemptions.map((e) => `${e.file}::${e.id}`).join(', ')}`
        : '';
      const header = `Gate ${g.passed ? 'PASSED' : 'FAILED'} [mode=${g.mode || 'unknown'}, head=${g.headSha?.slice(0, 8) || 'dirty'}]${pend}`;
      if (g.passed) return header;
      const details = [];
      if (g.reason) details.push(`  - ${g.reason}`);
      if (g.drift && !g.drift.passed) details.push(`  - drift: ${g.drift.message || 'Spec/ADR drift detected'}`);
      if (g.arch && !g.arch.passed) details.push(`  - arch: ${g.arch.message || `${g.arch.violations?.length || 1} ring violation(s)`}`);
      if (g.secrets && !g.secrets.passed) {
        const parts = [
          ...(g.secrets.secretViolations || []).map((v) => `${v.file} (${v.pattern || v.type || 'secret'})`),
          ...(g.secrets.auditError ? [g.secrets.auditError] : [])
        ];
        details.push(`  - secrets: ${parts.join('; ') || 'secret/audit check failed'}`);
      }
      for (const m of g.modules || []) {
        if (!m.passed) details.push(`  - ${m.module} (${m.failedStep || 'module'}): ${m.error || 'check failed'}`);
      }
      return details.length > 0 ? `${header}\n${details.join('\n')}` : header;
    }
    case 'coverage':
      return (res.coverage || [])
        .map((c) => `${c.module}: ${c.formatted || 'n/a'} (${c.passed ? 'PASS' : c.reason || 'FAIL'}) (advisory: includes uncommitted changes)`)
        .join('\n') || (res.success ? 'OK' : 'Failed');
    case 'mutation':
      return (res.mutation || [])
        .map((m) => `${m.module}: ${m.formatted || 'n/a'} (${m.passed ? 'PASS' : m.reason || 'FAIL'}) (advisory: includes uncommitted changes)`)
        .join('\n') || (res.success ? 'OK' : 'Failed');
    case 'test':
      return res.tests?.mode === 'affected' ? 'OK (advisory: includes uncommitted changes)' : res.success ? 'OK' : 'Failed';
    case 'pr-body':
      return res.prBody?.markdown || '';
    case 'review':
      if (res.reviewPlan) {
        const rp = res.reviewPlan;
        return [`Review plan (${rp.mode}, ${rp.changedLines} lines across ${rp.modifiedFiles.length} file(s)):`, ...(rp.reviewers || []).map((r) => `  - ${r.role} (${r.axis}): ${r.focus}`)].join('\n');
      }
      return res.review?.committed
        ? `Sealed and verified Stage 7 receipt ${res.review.receipt?.receiptId} at ${res.review.commitSha?.slice(0, 8)}${res.review.prBody?.markdown ? `\n\n${res.review.prBody.markdown}` : ''}`
        : res.review?.receipt?.receiptId ? `Recorded review (${res.review.review?.verdict}) and issued Stage 7 receipt ${res.review.receipt.receiptId}` : res.success ? 'OK' : 'Failed';
    case 'receipt':
      return res.receipt?.committed
        ? `Sealed and verified Stage 7 receipt ${res.receipt.receipt?.receiptId} at ${res.receipt.commitSha?.slice(0, 8)}${res.receipt.prBody?.markdown ? `\n\n${res.receipt.prBody.markdown}` : ''}`
        : `Issued Stage 7 receipt ${res.receipt?.receipt?.receiptId}`;
    case 'audit':
      return res.audit?.message || (res.success ? 'OK' : 'Failed');
    case 'verify':
      return res.verify?.receipt
        ? `Verified Stage 7 receipt ${res.verify.receipt.receiptId} for ${res.verify.targetSha?.slice(0, 8)}`
        : res.verify?.message || 'Verified.';
    case 'guard':
      return `Git Guard: ${res.guard?.allowed !== false ? 'ALLOWED' : 'BLOCKED'}`;
    default:
      return res.success ? 'OK' : 'Failed';
  }
}

export async function runCliEntrypoint({
  argv = null,
  stdout = process.stdout,
  stderr = process.stderr,
  exit = (c) => { process.exitCode = c; },
  runner = runCLI
} = {}) {
  const effectiveArgv = Array.isArray(argv) ? argv : process.argv.slice(2);
  const { jsonMode } = extractGlobalFlags(effectiveArgv);
  const onProgress = jsonMode ? null : (msg) => stderr.write(`${msg}\n`);
  const resolvedRoot = resolveGitToplevel('.');
  try {
    const res = await runner(argv, null, resolvedRoot, { onProgress });
    const code = cliExitCode(res);
    if (jsonMode) {
      stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      for (const w of res.warnings || []) stderr.write(`Warning: ${w}\n`);
      const text = formatCLIResult(res.command, res);
      if (code === 0) stdout.write(`${text}\n`);
      else stderr.write(`${text}\n`);
    }
    exit(code);
  } catch (err) {
    if (jsonMode) stdout.write(`${JSON.stringify({ success: false, error: err.message }, null, 2)}\n`);
    else stderr.write(`Error: ${err.message}\n`);
    exit(1);
  }
}

const isDirectRun =
  process.argv[1] &&
  (() => {
    try {
      return fs.realpathSync(process.argv[1]) === fs.realpathSync(ENGINE_FILE);
    } catch {
      return path.resolve(process.argv[1]) === ENGINE_FILE;
    }
  })();

if (isDirectRun) {
  runCliEntrypoint();
}
