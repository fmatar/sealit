import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildHelpText,
  cliExitCode,
  extractGlobalFlags,
  formatCLIResult,
  parseFlags
} from '../../.agent/scripts/lib/cli-format.mjs';

describe('Ring 3: lib/cli-format.mjs', () => {
  it('parses global/command flags, exit codes, help text, and structured CLI summaries', () => {
    assert.match(buildHelpText('0.2.0'), /Sealit Alignment \+ Proof Kernel v0\.2\.0/);
    assert.match(buildHelpText('0.2.0'), /upgrade \[--create-adr\]/);
    assert.match(buildHelpText('0.2.0'), /fork-pr <pr-number>/);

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
    assert.equal(formatCLIResult('fork-pr', { command: 'fork-pr', forkPr: { branch: 'fork/pr-12' }, success: true }), "Imported fork PR onto 'fork/pr-12'.");
  });
});
