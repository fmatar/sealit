export function buildHelpText(version = '0.1.1') {
  return `Sealit Alignment + Proof Kernel v${version}

Usage:
  sealit <command> [flags] [--json] [--verbose]

Onboarding & Health:
  init [--agents antigravity,claude,cursor,codex,copilot] [--sshsig] [--ssh-key <pub>] [--hmac] [--global] [--yes] [--force]
  upgrade [--create-adr] [--force]                      Upgrade vendored kernel, skills & workflow and draft ADR
  doctor [--fix]                                        Verify Node >=22, config, hooks, key & skills
  config check                                          Validate .agent/sealit-config.json
  hooks install                                         Install/chain 4-layer Git hooks
  protect [branches...] [--approvals <n>] [--strict] [--no-admins]  Configure GitHub branch protection & hooks
  ci-workflow [--provider github|gitlab] [--force]      Generate/upgrade GitHub Actions or GitLab CI gate
  skill-audit                                           Audit canonical skills in .agent/skills/

Branch & Alignment:
  begin [--issue <id>] [--title "<desc>"] [--type <feat|fix|hotfix|chore|docs|refactor>] [--branch <name>] [--base <branch>] [--checkout] [--worktree <dir>]
  fork-pr <pr-number> [--remote <name>] [--branch <name>] [--provider github|gitlab] [--checkout]  Import fork PR into same-repo session
  status                                                Show active session, diff mode & gate readiness
  drift [--base <branch>] [--ticket <id>]               Verify spec, dependency, contract & ring alignment
  adr <create|list|decide|index> [flags]                Manage Architecture Decision Records in docs/adr/

Verification & Cryptographic Receipt:
  test [--affected-only]                                Run configured or diff-affected unit tests
  coverage                                              Measure diff line coverage against threshold
  mutation [--full] [--force] [--no-cache]              Run diff-scoped or full mutation check
  exemption <add|list> [--mutant <id> --file <p> --reason "<why>"]
  gate [--no-cache] [--force-mutation] [--online]       Single verification path -> writes lastGate record
  review <plan|record|pr-body> [--verdict <approve|request-changes>] [--reviewer <id>] [--notes "<txt>"] [--commit] [--pr <n>]
  pr-body [--base <branch>]                             Generate PR summary, measured proof & merge danger
  receipt [--docs-only] [--commit]                      Sign HEAD + treeSha + specHash Stage 7 receipt
  verify [--sha <sha>] [--branch <name>] [--chain-only] Verify audit records & signed merge receipt
  audit <verify|reindex|checkpoint|migrate|merge-driver> [--base <branch>] [--keep <n>] [--write]  Manage audit store
  end [--issue <id>]                                    Close active session after merge`;
}

export const VALUE_TAKING_FLAGS = new Set([
  '--agents', '--agent', '--target', '--home', '--ssh-key', '--provider', '--issue', '--title', '--type', '--branch', '--base', '--worktree',
  '--ticket', '--scope', '--supersedes', '--files', '--context', '--decision', '--consequences', '--id', '--status',
  '--by', '--reviewer', '--reason', '--mutant', '--file', '--verdict', '--pr', '--notes', '--peer-review',
  '--arch-review', '--sha', '--approvals', '--keep', '--remote'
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

export function formatCLIResult(cmd, res = {}) {
  if (res.help) return res.help;
  if (res.version) return res.version;
  if (res.error) return `Error: ${res.error}`;

  switch (res.command || cmd) {
    case 'init':
    case 'install':
      if (res.init?.errors?.length) return `Init failed: ${res.init.errors.join('; ')}`;
      return `Initialized sealit (${(res.init?.agents || []).join(', ')})${res.init?.allowedSignersCreated ? '; created .agent/allowed_signers (SSHSIG, zero CI secret).' : res.init?.receiptKeyCreated ? '; created .agent/.receipt-key (gitignored). Store it as CI secret SEALIT_RECEIPT_KEY.' : ''}${res.init?.seededAdr ? `; seeded ${res.init.seededAdr}.` : ''}`;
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
        `  Archlens Rings: ${d.policyOk ? 'Present' : 'Missing'}`,
        `  Gitignore     : ${d.gitignore?.upToDate ? 'Up to date' : `Missing ${d.gitignore?.missing?.length || 0}: ${(d.gitignore?.missing || []).join(', ')}`}`,
        `  4-Layer Hooks : ${d.hooks.upToDate ? `Up to date${d.hooks.chainedHooks?.length ? ` (${d.hooks.chainedHooks.length} chained)` : ''}` : `Missing/Outdated [${[...d.hooks.missingHooks, ...d.hooks.outdatedHooks].join(', ')}]`}`,
        `  CI Workflow   : ${d.workflow.exists ? (d.workflow.legacyNeedsUpgrade ? 'Needs upgrade (--fix)' : 'Up to date') : 'Missing'}`,
        `  Receipt Key   : ${d.receiptKey.source === 'sshsig' ? `sshsig (.agent/allowed_signers, ${d.receiptKey.signersCount} signer(s)${d.receiptKey.hardwareKey ? ', hardware sk-* key' : ''}${d.receiptKey.sshKeyConfigured ? ', signing key configured' : ', set SEALIT_SIGNING_KEY or git user.signingkey'})` : `${d.receiptKey.source} (${d.receiptKey.usable ? `usable${d.receiptKey.mode !== null ? `, mode 0${d.receiptKey.mode.toString(8)}, untracked${(d.receiptKey.mode & 0o077) !== 0 ? ', UNSAFE PERMS (run doctor --fix)' : ''}` : ''}` : d.receiptKey.error || 'not provisioned'})`}`,
        ...(d.receiptKey.hardwareKeyWarning ? [`                  Warning: ${d.receiptKey.hardwareKeyWarning}`] : []),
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
