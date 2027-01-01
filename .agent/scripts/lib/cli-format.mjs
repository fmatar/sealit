export function buildHelpText(version = '0.4.0') {
  return `Sealit v${version} — catches when your AI agent fakes its tests

Usage:
  sealit <command> [flags] [--json] [--verbose]

Quick Check (zero config):
  check [--base <ref>] [--format text|json|markdown] [--mutation auto|on|off] [--budget <seconds>] [--max-mutants <n>] [--fail-on survived|coverage|any|none]

Onboarding & Health:
  init [--level check|agent|drift|proof] [--agents antigravity,claude,cursor,codex,copilot] [--sshsig] [--ssh-key <pub>] [--hmac] [--uninstall] [--global] [--yes] [--force]
  upgrade [--create-adr] [--level check|agent|drift|proof] [--force]  Upgrade engine/level, skills & workflow
  doctor [--fix]                                        Verify Node >=22, config, hooks, key & skills
  config check                                          Validate .agent/sealit-config.json
  hooks install                                         Install/chain Git hooks
  protect [branches...] [--approvals <n>] [--strict] [--no-admins]  Configure GitHub branch protection & hooks
  ci-workflow [--provider github|gitlab] [--force]      Generate/upgrade GitHub Actions or GitLab CI gate
  skill-audit                                           Audit canonical skills in .agent/skills/

Branch & Alignment:
  begin [--issue <id>] [--title "<desc>"] [--type <feat|fix|hotfix|chore|docs|refactor>] [--branch <name>] [--base <branch>] [--checkout] [--worktree <dir>]
  fork-pr <pr-number> [--remote <name>] [--branch <name>] [--provider github|gitlab] [--checkout]  Import fork PR into same-repo session
  status                                                Show active session, diff mode & gate readiness
  drift [--base <branch>] [--ticket <id>]               Verify spec, dependency, contract & layer rule alignment
  adr <create|list|decide|index> [flags]                Manage Architecture Decision Records in docs/adr/

Verification & Merge Receipt:
  test [--affected-only]                                Run configured or diff-affected unit tests
  coverage                                              Measure diff line coverage against threshold
  mutation [--full] [--force] [--no-cache]              Run diff-scoped or full mutation check
  exemption <add|list> [--mutant <id> --file <p> --reason "<why>"]
  gate [--no-cache] [--force-mutation] [--online]       Single verification gate -> writes lastGate record
  review <plan|record|pr-body> [--verdict <approve|request-changes>] [--reviewer <id>] [--notes "<txt>"] [--commit] [--pr <n>]
  pr-body [--base <branch>]                             Generate PR summary, measured proof & merge danger
  receipt [--docs-only] [--commit]                      Sign HEAD + treeSha + specHash merge receipt
  verify [--sha <sha>] [--branch <name>] [--chain-only] Verify audit history & signed merge receipt
  audit <verify|reindex|checkpoint|migrate|merge-driver> [--base <branch>] [--keep <n>] [--write]  Manage audit store
  end [--issue <id>]                                    Close active session after merge`;
}

export const VALUE_TAKING_FLAGS = new Set([
  '--agents', '--agent', '--target', '--home', '--ssh-key', '--provider', '--issue', '--title', '--type', '--branch', '--base', '--worktree',
  '--ticket', '--scope', '--supersedes', '--files', '--context', '--decision', '--consequences', '--id', '--status',
  '--by', '--reviewer', '--reason', '--mutant', '--file', '--verdict', '--pr', '--notes', '--peer-review',
  '--arch-review', '--sha', '--approvals', '--keep', '--remote', '--format', '--mutation', '--budget', '--max-mutants', '--fail-on', '--level'
]);

export function extractGlobalFlags(rawArgs = []) {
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

export function parseFlags(args, { bools = [], values = [], deprecatedBools = [] } = {}) {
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

export function cliExitCode(res) {
  if (!res) return 1;
  if (typeof res.exitCode === 'number') return res.exitCode;
  return res.success === false ? 1 : 0;
}

const MUTATOR_PHRASES = {
  ConditionalExpression: 'the condition',
  EqualityOperator: 'the comparison',
  LogicalOperator: 'the logical operator',
  BooleanLiteral: 'the boolean value',
  ArithmeticOperator: 'the arithmetic expression',
  NumericLiteral: 'the numeric value'
};

function sanitizeCodeSpan(raw) {
  const collapsed = String(raw ?? '').replace(/[\r\n]+/g, ' ').trim();
  return collapsed.includes('`') ? `\`\` ${collapsed.replace(/``/g, '` `')} \`\`` : `\`${collapsed}\``;
}

function explainSurvivingMutant(m) {
  const what = MUTATOR_PHRASES[m.mutator] || sanitizeCodeSpan(m.mutator || 'expression');
  const verb = m.mutator === 'ConditionalExpression' ? 'replacing' : 'changing';
  const prep = m.mutator === 'ConditionalExpression' ? 'with' : 'to';
  return `${sanitizeCodeSpan(`${m.file}:${m.line}`)}: ${verb} ${what} ${prep} ${sanitizeCodeSpan(m.replacement)} didn't fail any test — the test runs this line but never checks its effect.`;
}

export function formatCheckResult(check = {}, format = 'text', { passed = null } = {}) {
  const payload = {
    base: check.base || 'HEAD',
    head: check.head || 'HEAD',
    coverage: check.coverage || { pct: null, uncovered: [] },
    mutation: check.mutation || { score: null, measured: 0, survived: [], budgetExhausted: false },
    verdict: check.verdict || 'pass',
    reasons: Array.isArray(check.reasons) ? check.reasons : []
  };
  if (format === 'json') return JSON.stringify(payload, null, 2);

  const surv = Array.isArray(payload.mutation.survived) ? payload.mutation.survived : [];
  const measured = Number(payload.mutation.measured || 0);
  const uncov = Array.isArray(payload.coverage.uncovered) ? payload.coverage.uncovered : [];
  const covStr = payload.coverage.pct !== null && payload.coverage.pct !== undefined ? `${payload.coverage.pct}%` : 'n/a';
  const mutStr = payload.mutation.score !== null && payload.mutation.score !== undefined
    ? `${payload.mutation.score}% (${Math.max(0, measured - surv.length)}/${measured} caught)`
    : 'not run';

  if (format === 'markdown') {
    const lines = [];
    if (surv.length > 0) {
      lines.push(`**${surv.length} of ${measured} mutant${measured === 1 ? '' : 's'} survived on changed lines.**`);
      for (const m of surv.slice(0, 10)) lines.push(`- ${explainSurvivingMutant(m)}`);
      if (surv.length > 10) lines.push(`- _...and ${surv.length - 10} more surviving mutant(s)._`);
    } else if (payload.verdict === 'fail') {
      lines.push(`**Sealit check failed:** ${payload.reasons.join('; ') || 'verification failed'}.`);
    } else if (measured > 0) {
      lines.push(`**All ${measured} changed-line mutant${measured === 1 ? '' : 's'} caught (${covStr} changed-line coverage).**`);
    } else {
      lines.push(`**Sealit check passed (${covStr} changed-line coverage, 0 changed-line mutants).**`);
    }
    if (uncov.length > 0) {
      for (const u of uncov) lines.push(`- Uncovered changed lines in ${sanitizeCodeSpan(u.file)}: ${u.lines.join(', ')}`);
    }
    if (payload.mutation.budgetExhausted) {
      lines.push(`> Note: stopped after ${measured} mutant(s) due to time or mutant budget (partial result).`);
    }
    lines.push('', `Coverage: ${covStr} · Mutation: ${mutStr} · Range: ${sanitizeCodeSpan(`${payload.base}..${String(payload.head).slice(0, 8)}`)}`);
    return lines.join('\n');
  }

  const headLine = payload.verdict === 'pass'
    ? 'Sealit check: PASS'
    : passed === true
      ? `Sealit check: PASS (advisory findings: ${payload.reasons.join('; ') || 'see below'})`
      : `Sealit check: FAIL (${payload.reasons.join('; ') || 'failed'})`;
  const out = [
    headLine,
    `  Coverage : ${covStr}${uncov.length ? ` (uncovered: ${uncov.map((u) => `${u.file}:${u.lines.join(',')}`).join('; ')})` : ''}`,
    `  Mutation : ${mutStr}${payload.mutation.budgetExhausted ? ' [partial — budget reached]' : ''}`
  ];
  for (const m of surv.slice(0, 10)) {
    out.push(`  - ${m.file}:${m.line} [${m.mutator} -> ${m.replacement}] survived — test didn't check this line's effect`);
  }
  return out.join('\n');
}

export function formatCLIResult(cmd, res = {}) {
  if (res.help) return res.help;
  if (res.version) return res.version;
  if (res.error) return `Error: ${res.error}`;

  switch (res.command || cmd) {
    case 'check':
      return formatCheckResult(res.check || res, res.format || 'text', { passed: typeof res.success === 'boolean' ? res.success : null });
    case 'init':
    case 'install':
    case 'uninstall':
      if (res.init?.uninstalled) return res.init.message || 'Uninstalled sealit.';
      if (res.init?.errors?.length) return `Init failed: ${res.init.errors.join('; ')}`;
      if (res.init?.level === 0) return `Initialized sealit level 0 (check): wrote ${res.init.workflowPath}.`;
      return `Initialized sealit${typeof res.init?.level === 'number' ? ` level ${res.init.level} (${res.init.levelName})` : ''} (${(res.init?.agents || []).join(', ')})${res.init?.allowedSignersCreated ? '; created .agent/allowed_signers (SSHSIG, zero CI secret).' : res.init?.receiptKeyCreated ? '; created .agent/.receipt-key (gitignored). Store it as CI secret SEALIT_RECEIPT_KEY.' : ''}${res.init?.seededAdr ? `; seeded ${res.init.seededAdr}.` : ''}`;
    case 'upgrade':
      return res.upgrade?.message || (res.success ? 'Upgraded sealit.' : 'Upgrade failed.');
    case 'fork-pr':
      return res.forkPr?.message || (res.success ? `Imported fork PR onto '${res.forkPr?.branch || ''}'.` : 'Fork PR import failed.');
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
        `  Layer Rules   : ${d.policyOk ? 'Present' : 'Missing'}`,
        `  Gitignore     : ${d.gitignore?.upToDate ? 'Up to date' : `Missing ${d.gitignore?.missing?.length || 0}: ${(d.gitignore?.missing || []).join(', ')}`}`,
        `  Git Hooks     : ${d.hooks.upToDate ? `Up to date${d.hooks.chainedHooks?.length ? ` (${d.hooks.chainedHooks.length} chained)` : ''}` : `Missing/Outdated [${[...d.hooks.missingHooks, ...d.hooks.outdatedHooks].join(', ')}]`}`,
        `  CI Workflow   : ${d.workflow.exists ? (d.workflow.legacyNeedsUpgrade ? 'Needs upgrade (--fix)' : 'Up to date') : 'Missing'}`,
        `  Receipt Key   : ${d.receiptKey.source === 'sshsig' ? `sshsig (.agent/allowed_signers, ${d.receiptKey.signersCount} signer(s)${d.receiptKey.hardwareKey ? ', hardware sk-* key' : ''}${d.receiptKey.sshKeyConfigured ? ', signing key configured' : ', set SEALIT_SIGNING_KEY or git user.signingkey'})` : `${d.receiptKey.source} (${d.receiptKey.usable ? `usable${d.receiptKey.mode !== null ? `, mode 0${d.receiptKey.mode.toString(8)}, untracked${(d.receiptKey.mode & 0o077) !== 0 ? ', UNSAFE PERMS (run doctor --fix)' : ''}` : ''}` : d.receiptKey.error || 'not provisioned'})`}`,
        ...(d.receiptKey.hardwareKeyWarning ? [`                  Warning: ${d.receiptKey.hardwareKeyWarning}`] : []),
        ...(d.receiptKey.ciSecretHint ? [`                  ${d.receiptKey.ciSecretHint}`] : []),
        `  Skills Audit  : ${d.skills.passed ? `Passed (${d.skills.skillsCount}/6)` : `${d.skills.findings.length} finding(s)`}`,
        `  Audit History : ${d.auditChain.valid ? `Verified (${d.auditChain.recordsCount} records, ${d.auditChain.gateReceiptsCount} receipts)` : d.auditChain.error}`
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
      if (typeof res.adrIndex === 'string') return res.adrIndex;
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
      if (g.arch && !g.arch.passed) details.push(`  - arch: ${g.arch.message || `${g.arch.violations?.length || 1} layer violation(s)`}`);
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
        ? `Sealed and verified merge receipt ${res.review.receipt?.receiptId} at ${res.review.commitSha?.slice(0, 8)}${res.review.prBody?.markdown ? `\n\n${res.review.prBody.markdown}` : ''}`
        : res.review?.receipt?.receiptId ? `Recorded review (${res.review.review?.verdict}) and issued merge receipt ${res.review.receipt.receiptId}` : res.success ? 'OK' : 'Failed';
    case 'receipt':
      return res.receipt?.committed
        ? `Sealed and verified merge receipt ${res.receipt.receipt?.receiptId} at ${res.receipt.commitSha?.slice(0, 8)}${res.receipt.prBody?.markdown ? `\n\n${res.receipt.prBody.markdown}` : ''}`
        : `Issued merge receipt ${res.receipt?.receipt?.receiptId}`;
    case 'audit':
      return res.audit?.message || (res.success ? 'OK' : 'Failed');
    case 'verify':
      return res.verify?.receipt
        ? `Verified merge receipt ${res.verify.receipt.receiptId} for ${res.verify.targetSha?.slice(0, 8)}`
        : res.verify?.message || 'Verified.';
    case 'guard':
      return `Git Guard: ${res.guard?.allowed !== false ? 'ALLOWED' : 'BLOCKED'}`;
    default:
      return res.success ? 'OK' : 'Failed';
  }
}
