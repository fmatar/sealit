import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildHelpText,
  cliExitCode,
  extractGlobalFlags,
  formatCLIResult,
  formatCheckResult,
  parseFlags
} from '../../.agent/scripts/lib/cli-format.mjs';

describe('Ring 3: lib/cli-format.mjs', () => {
  it('parses global/command flags, exit codes, help text, and structured CLI summaries', () => {
    assert.match(buildHelpText('0.3.0'), /Sealit.*v0\.3\.0/);
    assert.match(buildHelpText('0.3.0'), /check \[--base <ref>\]/);
    assert.match(buildHelpText('0.3.0'), /upgrade \[--create-adr\]/);
    assert.match(buildHelpText('0.3.0'), /fork-pr <pr-number>/);

    const g = extractGlobalFlags(['gate', '--json', '--verbose', '--base', 'develop']);
    assert.equal(g.jsonMode, true);
    assert.equal(g.verbose, true);
    assert.deepEqual(g.rest, ['gate', '--base', 'develop']);

    const p = parseFlags(['--force', '--keep=25', 'pos1'], { bools: ['--force'], values: ['--keep'] });
    assert.equal(p.error, null);
    assert.equal(p.flags['--force'], true);
    assert.equal(p.flags['--keep'], '25');
    assert.deepEqual(p.positionals, ['pos1']);

    assert.equal(parseFlags(['--unknown'], {}).exitCode, 2);
    assert.equal(parseFlags(['--keep'], { values: ['--keep'] }).exitCode, 2);
    assert.equal(cliExitCode(null), 1);
    assert.equal(cliExitCode({ success: true }), 0);
    assert.equal(cliExitCode({ success: false }), 1);
    assert.equal(cliExitCode({ exitCode: 2 }), 2);

    assert.match(
      formatCLIResult('init', { command: 'init', init: { agents: ['claude'], allowedSignersCreated: true, seededAdr: 'ADR-001' } }),
      /allowed_signers.*seeded ADR-001/
    );
    assert.equal(formatCLIResult('upgrade', { command: 'upgrade', upgrade: { message: 'Upgraded 19 modules.' } }), 'Upgraded 19 modules.');
    assert.equal(formatCLIResult('upgrade', { command: 'upgrade', success: true }), 'Upgraded sealit.');
    assert.equal(formatCLIResult('upgrade', { command: 'upgrade', success: false }), 'Upgrade failed.');
    assert.equal(formatCLIResult('fork-pr', { command: 'fork-pr', forkPr: { message: 'Custom msg' } }), 'Custom msg');
    assert.equal(formatCLIResult('fork-pr', { command: 'fork-pr', forkPr: { branch: 'fork/pr-12' }, success: true }), "Imported fork PR onto 'fork/pr-12'.");
    assert.equal(formatCLIResult('fork-pr', { command: 'fork-pr', success: false }), 'Fork PR import failed.');

    // Global flags defaults, -h/--help, -v/--version, trailing value flag
    const gDef = extractGlobalFlags();
    assert.deepEqual(gDef, { rest: [], jsonMode: false, verbose: false, help: false, version: false });
    assert.equal(extractGlobalFlags(['-h']).help, true);
    assert.equal(extractGlobalFlags(['--help']).help, true);
    assert.equal(extractGlobalFlags(['-v']).version, true);
    assert.equal(extractGlobalFlags(['--version']).version, true);
    assert.deepEqual(extractGlobalFlags(['--base']).rest, ['--base']);

    // parseFlags: --flag=false, deprecatedBools, bare '-', space-separated values
    const p2 = parseFlags(['-', '--force=false', '--strict', '--base', 'main'], {
      bools: ['--force'],
      values: ['--base'],
      deprecatedBools: ['--strict']
    });
    assert.equal(p2.error, null);
    assert.deepEqual(p2.positionals, ['-']);
    assert.equal(p2.flags['--force'], false);
    assert.equal(p2.flags['--strict'], true);
    assert.equal(p2.flags['--base'], 'main');
    assert.equal(p2.warnings.length, 1);
    assert.match(p2.warnings[0], /deprecated/);

    // formatCLIResult across remaining branches & fallbacks
    assert.equal(formatCLIResult('help', { help: 'HELP_TXT' }), 'HELP_TXT');
    assert.equal(formatCLIResult('version', { version: '1.2.3' }), '1.2.3');
    assert.equal(formatCLIResult('gate', { error: 'bad arg' }), 'Error: bad arg');
    assert.equal(formatCLIResult('init', { init: { errors: ['e1', 'e2'] } }), 'Init failed: e1; e2');
    assert.match(formatCLIResult('init', { init: { agents: ['cursor'], receiptKeyCreated: true } }), /SEALIT_RECEIPT_KEY/);
    assert.equal(formatCLIResult('config', { config: { valid: true } }), 'OK');
    assert.match(formatCLIResult('config', { config: { valid: false } }), /Unknown error/);
    assert.equal(formatCLIResult('config', { success: true }), 'OK');
    assert.equal(formatCLIResult('config', { success: false }), 'Failed');
    assert.equal(formatCLIResult('skill-audit', { skillAudit: { passed: true } }), 'OK');
    assert.equal(formatCLIResult('skill-audit', { success: false }), 'Failed');
    assert.equal(formatCLIResult('exemption', { exemptions: [] }), 'No mutant exemptions configured.');
    assert.equal(formatCLIResult('exemption', { success: false }), 'Failed');
    assert.match(formatCLIResult('protect', { protect: { success: false } }), /Unknown error/);
    assert.equal(formatCLIResult('protect', { success: true }), 'OK');
    assert.match(
      formatCLIResult('doctor', {
        doctor: {
          passed: false, nodeVersion: 'v20.0.0', nodeOk: false, gitVersion: null, gitOk: false,
          config: { valid: false, errors: ['bad'] }, policyOk: false,
          gitignore: { upToDate: false, missing: ['.env'] },
          hooks: { upToDate: false, missingHooks: ['pre-commit'], outdatedHooks: ['pre-push'] },
          workflow: { exists: false, legacyNeedsUpgrade: false },
          receiptKey: { source: 'sshsig', signersCount: 1, hardwareKey: true, sshKeyConfigured: true, hardwareKeyWarning: 'hw-warn', ciSecretHint: 'ci-hint' },
          skills: { passed: false, findings: [{ skill: 's', rule: 'R', message: 'm' }] },
          auditChain: { valid: false, error: 'corrupt' }
        }
      }),
      /ISSUES FOUND[\s\S]*Requires >=22\.0\.0[\s\S]*missing \(Requires >=2\.38\)[\s\S]*hardware sk-\* key[\s\S]*Warning: hw-warn[\s\S]*ci-hint[\s\S]*corrupt/
    );
    assert.equal(formatCLIResult('adr', { adrIndex: '<!-- idx -->' }), '<!-- idx -->');
    assert.equal(formatCLIResult('adr', { adrs: [] }), 'ADRs (0): none');
    assert.match(formatCLIResult('adr', { adr: { id: 'ADR-001', status: 'accepted', file: 'docs/adr/ADR-001.md' } }), /ADR ADR-001: accepted/);
    assert.equal(formatCLIResult('coverage', { coverage: [], success: false }), 'Failed');
    assert.equal(formatCLIResult('mutation', { mutation: [{ module: 'm', formatted: '60%', passed: false, reason: 'low' }] }), 'm: 60% (low) (advisory: includes uncommitted changes)');
    assert.equal(formatCLIResult('mutation', { mutation: [], success: true }), 'OK');
    assert.equal(formatCLIResult('test', { tests: { mode: 'affected' } }), 'OK (advisory: includes uncommitted changes)');
    assert.equal(formatCLIResult('test', { success: false }), 'Failed');
    assert.equal(formatCLIResult('pr-body', { prBody: { markdown: '# PR' } }), '# PR');
    assert.match(formatCLIResult('review', { review: { committed: true, receipt: { receiptId: 'R-1' }, commitSha: '1234567890', prBody: { markdown: 'BODY' } } }), /Sealed and verified merge receipt R-1 at 12345678\n\nBODY/);
    assert.match(formatCLIResult('review', { review: { review: { verdict: 'approve' }, receipt: { receiptId: 'R-2' } } }), /Recorded review \(approve\) and issued merge receipt R-2/);
    assert.match(formatCLIResult('receipt', { receipt: { committed: true, receipt: { receiptId: 'R-3' }, commitSha: 'abcdef1234', prBody: { markdown: 'PB' } } }), /Sealed and verified merge receipt R-3 at abcdef12\n\nPB/);
    assert.equal(formatCLIResult('receipt', { receipt: { receipt: { receiptId: 'R-4' } } }), 'Issued merge receipt R-4');
    assert.equal(formatCLIResult('verify', { verify: { message: 'Chain ok' } }), 'Chain ok');
    assert.equal(formatCLIResult('guard', { guard: { allowed: false } }), 'Git Guard: BLOCKED');
    assert.equal(formatCLIResult('guard', { guard: { allowed: true } }), 'Git Guard: ALLOWED');
    assert.equal(formatCLIResult('unknown', { success: true }), 'OK');
    assert.equal(formatCLIResult('unknown', { success: false }), 'Failed');
  });

  it('v0.3.0: formatCheckResult renders json, markdown, and text reports with plain-English mutant explanations', () => {
    const gCheck = extractGlobalFlags(['check', '--format', 'markdown', '--mutation', 'auto', '--budget', '120', '--max-mutants', '40', '--fail-on', 'survived']);
    assert.deepEqual(gCheck.rest, ['check', '--format', 'markdown', '--mutation', 'auto', '--budget', '120', '--max-mutants', '40', '--fail-on', 'survived']);

    const sampleFail = {
      base: 'origin/main',
      head: 'abc123456789',
      coverage: { pct: 91.2, uncovered: [{ file: 'src/billing.ts', lines: [44, 45] }] },
      mutation: {
        score: 64.3,
        measured: 14,
        survived: [
          { file: 'src/billing.ts', line: 52, mutator: 'ConditionalExpression', replacement: 'true' },
          { file: 'src/billing.ts', line: 58, mutator: 'EqualityOperator', replacement: '!==' }
        ],
        budgetExhausted: true
      },
      verdict: 'fail',
      reasons: ['2 mutants survived on changed lines']
    };

    const asJson = JSON.parse(formatCheckResult(sampleFail, 'json'));
    assert.deepEqual(asJson, sampleFail);

    const asMd = formatCheckResult(sampleFail, 'markdown');
    assert.match(asMd, /\*\*2 of 14 mutants survived on changed lines\.\*\*/);
    assert.match(asMd, /`src\/billing\.ts:52`: replacing the condition with `true` didn't fail any test — the test runs this line but never checks its effect\./);
    assert.match(asMd, /`src\/billing\.ts:58`: .*`!==` didn't fail any test/);
    assert.match(asMd, /src\/billing\.ts.*44, 45/);
    assert.match(asMd, /partial result/i);

    const asTxt = formatCLIResult('check', { command: 'check', format: 'text', success: false, check: sampleFail });
    assert.match(asTxt, /Sealit check: FAIL/);
    assert.match(asTxt, /src\/billing\.ts:52/);
    assert.match(asTxt, /partial/);

    const asAdvisoryTxt = formatCLIResult('check', { command: 'check', format: 'text', success: true, check: sampleFail });
    assert.match(asAdvisoryTxt, /Sealit check: PASS \(advisory findings:/);

    const backtickMd = formatCheckResult({
      ...sampleFail,
      mutation: { ...sampleFail.mutation, survived: [{ file: 'src/tpl.ts', line: 9, mutator: 'EqualityOperator', replacement: '`a`\nb' }] }
    }, 'markdown');
    assert.match(backtickMd, /`` `a` b ``/);

    const samplePass = {
      base: 'main',
      head: 'def987654321',
      coverage: { pct: 100, uncovered: [] },
      mutation: { score: 100, measured: 5, survived: [], budgetExhausted: false },
      verdict: 'pass',
      reasons: []
    };
    assert.match(formatCheckResult(samplePass, 'markdown'), /\*\*All 5 changed-line mutants caught/);
    assert.match(formatCheckResult(samplePass, 'text'), /Sealit check: PASS/);
  });
});
