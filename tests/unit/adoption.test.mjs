import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTempGitRepo, git, withoutReceiptEnv } from '../helpers/test-harness.mjs';
import { installFramework } from '../../.agent/scripts/lib/install.mjs';
import { runCLI } from '../../.agent/scripts/sealit-engine.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const cleanups = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()();
});

describe('End-to-End First Adoption Flow', () => {
  it('fresh JS repo (U2): init seeds & signs ADR-001 -> begin -> commit -> gate -> review record --commit -> verify passes with zero manual ADR ceremony', async () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    await withoutReceiptEnv(async () => {
      // Seed a realistic fresh JS repo with bare .gitignore (no pre-populated Sealit entries)
      fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0', type: 'module' }, null, 2) + '\n', 'utf8');
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src/add.mjs'), 'export const add = (a, b) => a + b;\n', 'utf8');
      fs.writeFileSync(
        path.join(dir, 'tests/add.test.mjs'),
        "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/add.mjs';\ntest('add', () => assert.equal(add(2, 3), 5));\n",
        'utf8'
      );
      git(dir, 'add', '-A');
      git(dir, 'commit', '-qm', 'chore: initial app');

      const init = await installFramework({ targetDir: dir, sourceRoot: REPO_ROOT, agents: ['claude'], hmac: true, yes: true });
      assert.equal(init.success, true);
      assert.equal(init.receiptKeyCreated, true);
      assert.equal(init.seededAdr, 'ADR-001');
      assert.equal(fs.existsSync(path.join(dir, '.agent/.receipt-key')), true);

      const doc = await runCLI(['doctor'], null, dir);
      assert.equal(doc.success, true);
      assert.ok(doc.doctor.receiptKey.ciSecretHint?.includes('gh secret set SEALIT_RECEIPT_KEY'));

      const begun = await runCLI(['begin', '--title', 'adopt', '--type', 'chore', '--checkout'], null, dir);
      assert.equal(begun.success, true);

      git(dir, 'add', '-A');
      assert.equal(git(dir, 'commit', '-qm', 'chore: adopt sealit').status, 0);

      const gate = await runCLI(['gate', '--no-cache'], null, dir);
      assert.equal(gate.success, true, JSON.stringify(gate.gate));

      const rev = await runCLI(['review', 'record', '--verdict', 'approve', '--reviewer', '@lead', '--notes', 'Verified onboarding', '--commit'], null, dir);
      assert.equal(rev.success, true, rev.error || '');

      const ver = await runCLI(['verify'], null, dir);
      assert.equal(ver.success, true, ver.error || '');
    });
  });
});
