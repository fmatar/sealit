#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileExists, resolveGitToplevel, resolveInsideRepo, runConfiguredCommand } from './lib/git.mjs';
import { ENGINE_OWNER_NAMES, addExemption, listExemptions, loadConfig, parseAdoptionLevel, validateConfigFile } from './lib/config.mjs';
import { checkpointAuditChain, issueGateReceipt, mergeAuditChainFiles, migrateAuditChainToRecords, readActiveSession, reindexAuditChain, verifyAuditChain, verifyGateReceipt } from './lib/receipt.mjs';
import { buildProductAdrIndexMarkdown, checkArchRings, checkSpecDrift, createADR, decideADR, listADRs, syncProductAdrIndex } from './lib/drift.mjs';
import { measureModuleCoverage, measureModuleMutation, resolveAffectedTests, runCheck, runGate } from './lib/measure.mjs';
import {
  applyBranchProtection, beginSession, buildPrSummary, buildReviewPlan, commitAndVerifyAuditReceipt,
  endSession, getSessionStatus, installHooks, postMergeCleanup, recordReviewVerdict,
  verifyCommitGuard, verifyGuardTarget, verifyMergeGuard, verifyPreToolGuard, verifyPushGuard
} from './lib/guard.mjs';
import { auditSkills, installCIWorkflow, installFramework, runDoctor } from './lib/install.mjs';
import { importForkPullRequest, uninstallFramework, upgradeFramework } from './lib/adopt.mjs';
import {
  buildHelpText as formatHelpText,
  cliExitCode,
  extractGlobalFlags,
  formatCLIResult,
  parseFlags
} from './lib/cli-format.mjs';

export { cliExitCode, extractGlobalFlags, formatCLIResult, parseFlags };

const ENGINE_FILE = fileURLToPath(import.meta.url);
const ENGINE_VERSION = '0.4.0';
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
  return formatHelpText(readPackageVersion());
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
      const initRes = await installFramework({ targetDir: repoRoot, promptLevel: true, yes: false });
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

    case 'check': {
      const p = parseFlags(cmdArgs, {
        values: ['--base', '--format', '--mutation', '--budget', '--max-mutants', '--fail-on']
      });
      if (p.error) return failInvalid(result, p.error, p.exitCode);
      if (p.positionals.length > 0) return failInvalid(result, `Unexpected argument '${p.positionals[0]}'.`, 2);
      if (p.flags['--base'] !== undefined && (!String(p.flags['--base']).trim() || String(p.flags['--base']).trim().startsWith('-') || /[\r\n\0]/.test(String(p.flags['--base'])))) {
        return failInvalid(result, `Invalid --base '${p.flags['--base']}': expected a valid Git ref name.`, 2);
      }
      const format = String(p.flags['--format'] || (jsonMode ? 'json' : 'text')).toLowerCase();
      if (!['text', 'json', 'markdown'].includes(format)) {
        return failInvalid(result, `Invalid --format '${p.flags['--format']}': expected 'text', 'json', or 'markdown'.`, 2);
      }
      const mutation = String(p.flags['--mutation'] || 'auto').toLowerCase();
      if (!['auto', 'on', 'off'].includes(mutation)) {
        return failInvalid(result, `Invalid --mutation '${p.flags['--mutation']}': expected 'auto', 'on', or 'off'.`, 2);
      }
      const failOn = String(p.flags['--fail-on'] || 'survived').toLowerCase();
      if (!['survived', 'coverage', 'any', 'none'].includes(failOn)) {
        return failInvalid(result, `Invalid --fail-on '${p.flags['--fail-on']}': expected 'survived', 'coverage', 'any', or 'none'.`, 2);
      }
      const budgetSeconds = p.flags['--budget'] !== undefined ? Number(p.flags['--budget']) : 180;
      if (!Number.isFinite(budgetSeconds) || budgetSeconds <= 0) {
        return failInvalid(result, `Invalid --budget '${p.flags['--budget']}': expected a positive number of seconds.`, 2);
      }
      const maxMutants = p.flags['--max-mutants'] !== undefined ? Number(p.flags['--max-mutants']) : 60;
      if (!Number.isInteger(maxMutants) || maxMutants <= 0) {
        return failInvalid(result, `Invalid --max-mutants '${p.flags['--max-mutants']}': expected a positive integer.`, 2);
      }
      const chk = runCheck(repoRoot, {
        baseBranch: p.flags['--base'] || null,
        mutation,
        budgetSeconds,
        maxMutants,
        failOn,
        verbose: verbose && !jsonMode && format === 'text',
        onProgress: format === 'text' ? progressFn : null
      });
      return {
        ...result,
        format,
        success: chk.passed,
        exitCode: chk.exitCode,
        base: chk.base,
        head: chk.head,
        coverage: chk.coverage,
        mutation: chk.mutation,
        verdict: chk.verdict,
        reasons: chk.reasons,
        check: { base: chk.base, head: chk.head, coverage: chk.coverage, mutation: chk.mutation, verdict: chk.verdict, reasons: chk.reasons }
      };
    }

    case 'uninstall': {
      const p = parseFlags(cmdArgs, { values: ['--target'] });
      if (p.error) return failInvalid(result, p.error, p.exitCode);
      result.init = uninstallFramework({ targetDir: p.flags['--target'] || repoRoot });
      return result;
    }

    case 'init':
    case 'install': {
      const p = parseFlags(cmdArgs, {
        bools: ['--global', '--yes', '-y', '--force', '--sshsig', '--hmac', '--uninstall'],
        values: ['--agents', '--agent', '--target', '--home', '--ssh-key', '--level'],
        deprecatedBools: ['--with-hooks', '--with-ci', '--with-archlens', '--non-interactive']
      });
      if (p.error) return failInvalid(result, p.error, p.exitCode);
      const targetRoot = p.flags['--target'] || repoRoot;
      if (p.flags['--uninstall']) {
        result.init = uninstallFramework({ targetDir: targetRoot });
        return result;
      }
      if (p.flags['--hmac'] && (p.flags['--sshsig'] || p.flags['--ssh-key'])) {
        return failInvalid(result, 'Cannot combine --hmac with --sshsig or --ssh-key.', 2);
      }
      let explicitLevel = null;
      if (p.flags['--level'] !== undefined) {
        explicitLevel = parseAdoptionLevel(p.flags['--level']);
        if (explicitLevel === null) {
          return failInvalid(result, `Invalid --level '${p.flags['--level']}'. Expected 'check' (0), 'agent' (1), 'drift' (2), or 'proof' (3).`, 2);
        }
        if (explicitLevel < 2 && (p.flags['--hmac'] || p.flags['--sshsig'] || p.flags['--ssh-key'])) {
          return failInvalid(result, `Signing flags (--hmac/--sshsig/--ssh-key) require --level drift (2) or proof (3), got '${p.flags['--level']}'.`, 2);
        }
      }
      result.warnings.push(...p.warnings);
      const hasSigningFlags = Boolean(p.flags['--hmac'] || p.flags['--sshsig'] || p.flags['--ssh-key']);
      const initRes = await installFramework({
        targetDir: targetRoot,
        agents: p.flags['--agents'] || p.flags['--agent'] || null,
        globalMode: Boolean(p.flags['--global']),
        level: explicitLevel,
        promptLevel: explicitLevel === null && !hasSigningFlags && !p.flags['--global'],
        homeDir: p.flags['--home'] || null,
        force: Boolean(p.flags['--force']),
        sshsig: Boolean(p.flags['--sshsig'] || p.flags['--ssh-key']),
        sshKey: p.flags['--ssh-key'] || null,
        hmac: Boolean(p.flags['--hmac']),
        yes: Boolean(p.flags['--yes'] || p.flags['-y'] || p.flags['--non-interactive'] || jsonMode || !isTTY)
      });
      result.init = initRes;
      result.warnings.push(...(initRes.warnings || []));
      result.success = initRes.success;
      if (!initRes.success && initRes.errors?.length) result.error = initRes.errors.join('; ');
      return result;
    }

    case 'upgrade': {
      const p = parseFlags(cmdArgs, {
        bools: ['--force', '--no-adr', '--create-adr', '--yes', '-y', '--hmac', '--sshsig'],
        values: ['--agents', '--agent', '--target', '--level', '--ssh-key', '--home']
      });
      if (p.error) return failInvalid(result, p.error, p.exitCode);
      if (p.flags['--level'] !== undefined && parseAdoptionLevel(p.flags['--level']) === null) {
        return failInvalid(result, `Invalid --level '${p.flags['--level']}'. Expected 'check' (0), 'agent' (1), 'drift' (2), or 'proof' (3).`, 2);
      }
      const up = await upgradeFramework({
        targetDir: p.flags['--target'] || repoRoot,
        level: p.flags['--level'] !== undefined ? p.flags['--level'] : null,
        hmac: Boolean(p.flags['--hmac']),
        sshsig: Boolean(p.flags['--sshsig'] || p.flags['--ssh-key']),
        sshKey: p.flags['--ssh-key'] || null,
        homeDir: p.flags['--home'] || null,
        agents: p.flags['--agents'] || p.flags['--agent'] || null,
        createAdr: !p.flags['--no-adr'],
        force: Boolean(p.flags['--force']),
        yes: Boolean(p.flags['--yes'] || p.flags['-y'] || jsonMode || !isTTY)
      });
      result.upgrade = up;
      result.warnings.push(...(up.warnings || []));
      result.success = up.success;
      if (!up.success) result.error = up.error;
      return result;
    }

    case 'fork-pr': {
      const p = parseFlags(cmdArgs, {
        bools: ['--checkout', '--no-checkout', '--force'],
        values: ['--pr', '--remote', '--branch', '--base', '--provider']
      });
      if (p.error) return failInvalid(result, p.error, p.exitCode);
      const prNum = p.flags['--pr'] || p.positionals[0] || null;
      if (!prNum) return failInvalid(result, "Usage: sealit fork-pr <pr-number> [--remote origin] [--branch <name>] [--provider github|gitlab].", 2);
      const imported = importForkPullRequest({
        prNumber: prNum,
        remote: p.flags['--remote'] || 'origin',
        branch: p.flags['--branch'] || null,
        baseBranch: p.flags['--base'] || null,
        provider: p.flags['--provider'] || 'github',
        checkout: p.flags['--no-checkout'] ? false : true,
        force: Boolean(p.flags['--force']),
        repoRoot
      });
      result.forkPr = imported;
      result.success = imported.success;
      if (!imported.success) result.error = imported.error;
      return result;
    }

    case 'doctor': {
      const p = parseFlags(cmdArgs, { bools: ['--fix'] });
      if (p.error) return failInvalid(result, p.error, p.exitCode);
      const doc = runDoctor({ repoRoot, fix: Boolean(p.flags['--fix']) });
      if (doc.receiptKey?.hardwareKeyWarning) result.warnings.push(doc.receiptKey.hardwareKeyWarning);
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
      if (sub === 'index') {
        const p = parseFlags(subArgs, { bools: ['--write'] });
        if (p.error) return failInvalid(result, p.error, p.exitCode);
        const idxRes = p.flags['--write'] ? syncProductAdrIndex(repoRoot) : { updated: false, markdown: buildProductAdrIndexMarkdown(repoRoot) };
        result.adrIndex = idxRes.markdown;
        result.updated = idxRes.updated;
        return result;
      }
      if (sub === 'create') {
        const p = parseFlags(subArgs, {
          values: ['--id', '--title', '--scope', '--ticket', '--supersedes', '--files', '--context', '--decision', '--consequences']
        });
        if (p.error) return failInvalid(result, p.error, p.exitCode);
        try {
          result.adr = createADR({
            id: p.flags['--id'] || null,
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
      return failInvalid(result, `Unknown adr subcommand '${sub}'. Expected 'create', 'list', 'decide', or 'index'.`);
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
          values: ['--verdict', '--reviewer', '--pr', '--notes', '--peer-review', '--arch-review', '--storage']
        });
        if (p.error) return failInvalid(result, p.error, p.exitCode);
        if (p.flags['--storage'] && !['notes', 'records', 'both'].includes(p.flags['--storage'])) {
          return failInvalid(result, `Invalid --storage '${p.flags['--storage']}'. Expected 'notes', 'records', or 'both'.`, 2);
        }
        const rec = recordReviewVerdict({
          verdict: p.flags['--verdict'],
          reviewer: p.flags['--reviewer'] || '@sealit-gate',
          prNumber: p.flags['--pr'] || null,
          notes: p.flags['--notes'] || '',
          peerReview: p.flags['--peer-review'] || '',
          archReview: p.flags['--arch-review'] || '',
          commit: Boolean(p.flags['--commit']),
          storageOverride: p.flags['--storage'] || null,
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
      const p = parseFlags(cmdArgs, { bools: ['--docs-only', '--commit', '--notes'], values: ['--storage'] });
      if (p.error) return failInvalid(result, p.error, p.exitCode);
      if (p.flags['--storage'] && !['notes', 'records', 'both'].includes(p.flags['--storage'])) {
        return failInvalid(result, `Invalid --storage '${p.flags['--storage']}'. Expected 'notes', 'records', or 'both'.`, 2);
      }
      const storageOverride = p.flags['--storage'] || (p.flags['--notes'] ? 'notes' : null);
      const issued = issueGateReceipt({ repoRoot, docsOnly: Boolean(p.flags['--docs-only']), storageOverride });
      if (issued.success && p.flags['--commit']) {
        const committed = commitAndVerifyAuditReceipt({ receiptId: issued.receipt?.receiptId, branch: issued.receipt?.branch || null, storage: issued.storage, repoRoot });
        result.receipt = { ...issued, committed: Boolean(committed.success && !committed.storedInNotes), storedInNotes: Boolean(committed.storedInNotes), commitSha: committed.commitSha || null, verified: Boolean(committed.verify?.valid), prBody: committed.prBody || null };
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
        if (sub === 'migrate') {
          const p = parseFlags(subArgs, { bools: ['--write', '--force'], values: ['--base'] });
          if (p.error) return failInvalid(result, p.error, p.exitCode);
          const mig = migrateAuditChainToRecords({
            write: Boolean(p.flags['--write']),
            force: Boolean(p.flags['--force']),
            baseBranch: p.flags['--base'] || null,
            repoRoot
          });
          result.command = 'audit'; result.audit = mig; result.success = mig.success;
          if (!mig.success) result.error = mig.error;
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
          return failInvalid(result, `Unknown audit subcommand '${cmdArgs[0]}'. Expected 'verify', 'reindex', 'checkpoint', 'migrate', or 'merge-driver'.`);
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
      if (sub === 'pre-tool') {
        const p = parseFlags(subArgs, {});
        if (p.error) return failInvalid(result, p.error, p.exitCode);
        let stdinText = '';
        let stdinError = null;
        if (readStdinFn || (customArgs === null && !process.stdin.isTTY)) {
          try { stdinText = readStdinFn ? readStdinFn() : fs.readFileSync(0, 'utf8'); } catch (err) { stdinError = err; }
        }
        const g = verifyPreToolGuard(stdinText, { stdinError, repoRoot });
        result.guard = g;
        result.success = g.allowed;
        if (!g.allowed) {
          result.error = g.message;
          result.exitCode = g.exitCode || 2;
        }
        return result;
      }
      if (sub === 'receipt') {
        return runCLI(['receipt', ...subArgs, ...(jsonMode ? ['--json'] : [])], customConfigPath, repoRoot);
      }
      if (sub === 'verify') {
        const p = parseFlags(subArgs, { bools: ['--chain-only'], values: ['--sha', '--branch'] });
        if (p.error) return failInvalid(result, p.error, p.exitCode);
        result.command = 'verify';
        if (p.flags['--chain-only']) {
          const chain = verifyAuditChain(repoRoot);
          result.verify = chain;
          result.success = chain.valid;
          if (!chain.valid) result.error = chain.error;
          return result;
        }
        const ver = verifyGuardTarget({
          headSha: p.flags['--sha'] || p.positionals[0] || null,
          branch: p.flags['--branch'] || null,
          repoRoot
        });
        result.verify = ver;
        result.success = ver.valid;
        if (!ver.valid) result.error = ver.reason;
        return result;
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
      const p = parseFlags(cmdArgs, { bools: ['--no-admins', '--strict'], values: ['--approvals'] });
      if (p.error) return failInvalid(result, p.error, p.exitCode);
      if (p.flags['--approvals'] !== undefined && !/^\d+$/.test(String(p.flags['--approvals']).trim())) {
        return failInvalid(result, `Invalid --approvals '${p.flags['--approvals']}': expected non-negative integer.`, 2);
      }
      const branches = p.positionals.length > 0 ? p.positionals : null;
      const prot = applyBranchProtection({
        branches,
        enforceAdmins: !p.flags['--no-admins'],
        requiredApprovals: Number(p.flags['--approvals'] || 0),
        strict: Boolean(p.flags['--strict']),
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
      if (code === 0 || (res.command === 'check' && !res.error)) stdout.write(`${text}\n`);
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
