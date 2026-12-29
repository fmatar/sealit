import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTempGitRepo, git } from '../helpers/test-harness.mjs';
import { readChangeSet, resolveRange } from '../../.agent/scripts/lib/git.mjs';
import {
  listADRs,
  createADR,
  decideADR,
  buildProductAdrIndexMarkdown,
  syncProductAdrIndex,
  computeAlignmentHashes,
  checkSpecDrift,
  checkArchRings
} from '../../.agent/scripts/lib/drift.mjs';

const cleanups = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()();
});

describe('Ring 1: lib/drift.mjs', () => {
  it('parses ADR_TEMPLATE.md frontmatter (ticket/ticketId, bracketed lists, CRLF) and drives createADR -> decideADR lifecycle', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    fs.writeFileSync(
      path.join(dir, 'PRODUCT.md'),
      '# Product\n\n<!-- ADR_INDEX_START -->\n| ADR ID | Title | Scope | Status | Ticket | Supersedes |\n| :--- | :--- | :--- | :--- | :--- | :--- |\n<!-- ADR_INDEX_END -->\n',
      'utf8'
    );
    git(dir, 'add', 'PRODUCT.md');
    git(dir, 'commit', '-q', '-m', 'chore: add PRODUCT.md');

    git(dir, 'checkout', '-q', '-b', 'feat/adr-flow', 'develop');
    fs.writeFileSync(path.join(dir, 'PRODUCT.md'), fs.readFileSync(path.join(dir, 'PRODUCT.md'), 'utf8') + '\n## Vision\nUpdated.\n', 'utf8');

    // Drift fails before ADR exists
    const beforeAdr = checkSpecDrift({ ticketId: '77', repoRoot: dir });
    assert.equal(beforeAdr.passed, false);
    assert.ok(beforeAdr.triggers.some((t) => t.file === 'PRODUCT.md'));

    // Create ADR -> starts pending_approval -> blocks drift check
    const created = createADR({
      title: 'Update Vision Section',
      scope: 'product',
      ticket: '#77',
      supersedes: '[CAP-01, CAP-02]',
      context: 'Need clearer vision.',
      decision: 'Add Vision heading.',
      consequences: 'Clearer scope.',
      repoRoot: dir
    });
    assert.equal(created.success, true);
    assert.match(created.id, /^ADR-\d{8}-[0-9a-f]{6}$/);

    const pendingCheck = checkSpecDrift({ ticketId: '77', repoRoot: dir });
    assert.equal(pendingCheck.passed, false);
    assert.deepEqual(pendingCheck.blockingADRs, [created.id]);

    // Approve ADR -> drift check passes (PRODUCT.md index is synced on demand via syncProductAdrIndex)
    const approved = decideADR({
      adrId: created.id,
      status: 'approve',
      reviewer: '@architect',
      reason: 'Aligned with product scope',
      repoRoot: dir
    });
    assert.equal(approved.success, true);
    assert.equal(approved.adr.status, 'accepted');

    const passedCheck = checkSpecDrift({ ticketId: '77', repoRoot: dir });
    assert.equal(passedCheck.passed, true);
    assert.deepEqual(passedCheck.linkedADRs, [created.id]);
    const idxDry = syncProductAdrIndex({ repoRoot: dir, write: false });
    assert.equal(idxDry.changed, true);
    assert.equal(idxDry.updated, false);
    assert.equal(idxDry.written, false);
    const idxWritten = syncProductAdrIndex({ repoRoot: dir, write: true });
    assert.equal(idxWritten.written, true);
    assert.equal(idxWritten.updated, true);
    assert.equal(idxWritten.changed, true);
    assert.match(fs.readFileSync(path.join(dir, 'PRODUCT.md'), 'utf8'), new RegExp(created.id));
    // Idempotent second run reports changed: false, updated: false, written: false
    const idxAgain = syncProductAdrIndex(dir);
    assert.equal(idxAgain.changed, false);
    assert.equal(idxAgain.updated, false);
    assert.equal(idxAgain.written, false);

    // syncProductAdrIndex handles missing PRODUCT.md and PRODUCT.md without markers, plus pipe-escaping & None/N/A defaults
    const noMarkerDir = createTempGitRepo();
    cleanups.push(noMarkerDir.cleanup);
    assert.equal(syncProductAdrIndex(noMarkerDir.dir).updated, false);
    fs.writeFileSync(path.join(noMarkerDir.dir, 'PRODUCT.md'), '# No markers here\n', 'utf8');
    assert.equal(syncProductAdrIndex(noMarkerDir.dir).updated, false);
    const pipeAdr = createADR({ id: '42', title: 'A | B Pipe', scope: 'technical', files: ['PRODUCT.md'], repoRoot: noMarkerDir.dir });
    assert.equal(pipeAdr.id, 'ADR-042');
    const hashIdAdr = createADR({ id: 'ADR-20261229-A1B2C3', title: 'Hash ID', scope: 'technical', files: ['PRODUCT.md'], repoRoot: noMarkerDir.dir });
    assert.equal(hashIdAdr.id, 'ADR-20261229-a1b2c3');
    assert.throws(() => createADR({ id: 'BAD ID!', title: 'Bad', scope: 'technical', files: ['PRODUCT.md'], repoRoot: noMarkerDir.dir }), /Invalid explicit ADR id/);
    const idxMd = buildProductAdrIndexMarkdown(noMarkerDir.dir);
    assert.match(idxMd, /\| ADR-042 \| A \\\| B Pipe \| `technical` \| `pending_approval` \| N\/A \| None \|/);

    // Manual ADR authored from template with ticketId: and CRLF also parses cleanly
    fs.writeFileSync(
      path.join(dir, 'docs/adr/ADR-002-manual.md'),
      '---\r\nid: ADR-002\r\ntitle: "Manual ADR"\r\nscope: technical\r\nstatus: accepted\r\nticketId: 88\r\nsupersedes: [CAP-03]\r\n---\r\n# ADR-002\r\n',
      'utf8'
    );
    const adrs = listADRs(dir);
    const adr2 = adrs.find((a) => a.id === 'ADR-002');
    assert.equal(adr2?.ticket, '88');
    assert.deepEqual(adr2?.supersedes, ['CAP-03']);
  });

  it('catches 2-commit new package.json dependency drift, develop->main drift, and exempts non-structural package.json edits', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    git(dir, 'checkout', '-q', '-b', 'feat/two-commits', 'develop');
    // Commit 1 adds brand-new package.json with dependencies
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'app', version: '0.1.0', dependencies: { zod: '^3.23.0' } }, null, 2),
      'utf8'
    );
    git(dir, 'add', 'package.json');
    git(dir, 'commit', '-q', '-m', 'feat: add package.json with zod');

    // Commit 2 edits README.md (previously HEAD~1 fallback hid package.json!)
    fs.writeFileSync(path.join(dir, 'README.md'), '# Updated\n', 'utf8');
    git(dir, 'add', 'README.md');
    git(dir, 'commit', '-q', '-m', 'docs: update readme');

    const drift2Commit = checkSpecDrift({ ticketId: '50', repoRoot: dir });
    assert.equal(drift2Commit.passed, false);
    assert.ok(drift2Commit.triggers.some((t) => t.file === 'package.json'));

    // Non-structural package.json change (version/scripts/files) does NOT trigger drift
    const repo2 = createTempGitRepo();
    cleanups.push(repo2.cleanup);
    fs.writeFileSync(path.join(repo2.dir, 'package.json'), JSON.stringify({ name: 'x', version: '0.0.1', dependencies: {} }), 'utf8');
    git(repo2.dir, 'add', 'package.json');
    git(repo2.dir, 'commit', '-q', '-m', 'chore: base pkg');
    git(repo2.dir, 'branch', '-f', 'main', 'HEAD');
    git(repo2.dir, 'checkout', '-q', '-b', 'feat/bump', 'develop');
    fs.writeFileSync(
      path.join(repo2.dir, 'package.json'),
      JSON.stringify({ name: 'x', version: '0.1.0', scripts: { test: 'node --test' }, dependencies: {} }),
      'utf8'
    );
    assert.equal(checkSpecDrift({ repoRoot: repo2.dir }).passed, true);

    // develop -> main PR (GITHUB_BASE_REF=main) catches drift on develop vs main
    git(repo2.dir, 'checkout', '-q', 'develop');
    fs.mkdirSync(path.join(repo2.dir, 'docs/specs'), { recursive: true });
    fs.writeFileSync(path.join(repo2.dir, 'docs/specs/cap-01.md'), '# Spec 1\n', 'utf8');
    git(repo2.dir, 'add', 'docs/specs/cap-01.md');
    git(repo2.dir, 'commit', '-q', '-m', 'feat: unapproved spec on develop');

    const prevBaseRef = process.env.GITHUB_BASE_REF;
    const prevGhActions = process.env.GITHUB_ACTIONS;
    process.env.GITHUB_ACTIONS = 'true';
    process.env.GITHUB_BASE_REF = 'main';
    try {
      const devToMain = checkSpecDrift({ repoRoot: repo2.dir });
      assert.equal(devToMain.passed, false);
      assert.ok(devToMain.triggers.some((t) => t.file === 'docs/specs/cap-01.md'));
    } finally {
      if (prevBaseRef === undefined) delete process.env.GITHUB_BASE_REF;
      else process.env.GITHUB_BASE_REF = prevBaseRef;
      if (prevGhActions === undefined) delete process.env.GITHUB_ACTIONS;
      else process.env.GITHUB_ACTIONS = prevGhActions;
    }
  });

  it('fails closed on malformed OpenAPI JSON/YAML contracts and computes deterministic alignment hashes', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    git(dir, 'checkout', '-q', '-b', 'feat/contract', 'develop');
    fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'docs/openapi.json'), '{ invalid json', 'utf8');

    // Even with an accepted ADR, malformed OpenAPI JSON fails closed!
    const adr = createADR({ title: 'API Contract', scope: 'contract', ticket: '91', files: ['docs/openapi.*'], repoRoot: dir });
    decideADR({ adrId: adr.id, status: 'approve', reviewer: '@rev', reason: 'ok', repoRoot: dir });

    const badJsonDrift = checkSpecDrift({ ticketId: '91', repoRoot: dir });
    assert.equal(badJsonDrift.passed, false);
    assert.ok(badJsonDrift.triggers.some((t) => t.type === 'CONTRACT_PARSE_ERROR'));

    fs.writeFileSync(path.join(dir, 'docs/openapi.json'), JSON.stringify({ openapi: '3.1.0', info: { title: 'API', version: '1.0.0' }, paths: {} }), 'utf8');
    assert.equal(checkSpecDrift({ ticketId: '91', repoRoot: dir }).passed, true);

    // Valid YAML OpenAPI contract passes; invalid scope/id/status on createADR/decideADR handled cleanly
    fs.writeFileSync(path.join(dir, 'docs/openapi.yaml'), 'openapi: "3.1.0"\ninfo:\n  title: "Demo"\n  version: "1.0"\npaths: {}\n', 'utf8');
    assert.equal(checkSpecDrift({ ticketId: '91', repoRoot: dir }).passed, true);
    assert.throws(() => createADR({ title: '', repoRoot: dir }));
    assert.throws(() => createADR({ title: 'Bad Scope', scope: 'invalid', repoRoot: dir }));
    assert.equal(decideADR({ adrId: '', status: 'approve', repoRoot: dir }).success, false);
    assert.equal(decideADR({ adrId: 'ADR-999', status: 'approve', repoRoot: dir }).success, false);
    assert.equal(decideADR({ adrId: adr.id, status: 'banana', repoRoot: dir }).success, false);
    assert.equal(decideADR({ adrId: adr.id, status: 'supersede', repoRoot: dir }).adr.status, 'superseded');
    assert.equal(decideADR({ adrId: adr.id, status: 'approve', repoRoot: dir }).adr.status, 'accepted');

    // Cross-nested YAML brackets or missing OpenAPI info/paths fails closed
    fs.writeFileSync(path.join(dir, 'docs/openapi.yaml'), 'openapi: "3.1.0"\ninfo: { title: [bad }\npaths: {}\n', 'utf8');
    assert.equal(checkSpecDrift({ ticketId: '91', repoRoot: dir }).passed, false);
    fs.unlinkSync(path.join(dir, 'docs/openapi.yaml'));

    // Newborn 1-commit repo catches dependency drift on root commit
    const nb = createTempGitRepo({ withDevelop: false, initialBranch: 'feat/genesis' });
    cleanups.push(nb.cleanup);
    fs.writeFileSync(path.join(nb.dir, 'package.json'), JSON.stringify({ name: 'nb', dependencies: { express: '^5.0.0' } }), 'utf8');
    git(nb.dir, 'add', 'package.json');
    git(nb.dir, 'commit', '--amend', '-q', '--no-edit');
    assert.equal(checkSpecDrift({ repoRoot: nb.dir }).passed, false);

    const h1 = computeAlignmentHashes(dir);
    fs.writeFileSync(path.join(dir, 'PRODUCT.md'), '# Constitution v1\n', 'utf8');
    assert.deepEqual(computeAlignmentHashes(dir), h1, 'uncommitted PRODUCT.md must not affect commit-sourced alignment hash');
    git(dir, 'add', 'PRODUCT.md');
    git(dir, 'commit', '-q', '-m', 'docs: commit constitution');
    const h2 = computeAlignmentHashes(dir);
    assert.notEqual(h1.specHash, h2.specHash);

    // Deleting an accepted ADR or docs/AUDIT_CHAIN.jsonl triggers SPEC_DELETED drift
    const delRepo = createTempGitRepo();
    cleanups.push(delRepo.cleanup);
    const createdDelAdr = createADR({ title: 'Baseline Decision', scope: 'technical', ticket: '12', repoRoot: delRepo.dir });
    decideADR({ adrId: createdDelAdr.id, status: 'approve', reviewer: '@arch', reason: 'ok', repoRoot: delRepo.dir });
    git(delRepo.dir, 'add', createdDelAdr.file, 'docs/AUDIT_CHAIN.jsonl');
    git(delRepo.dir, 'commit', '-q', '-m', 'chore: baseline ADR and audit ledger');
    git(delRepo.dir, 'checkout', '-q', '-b', 'feat/delete-adr', 'develop');
    git(delRepo.dir, 'rm', '-q', createdDelAdr.file, 'docs/AUDIT_CHAIN.jsonl');
    const delDrift = checkSpecDrift({ repoRoot: delRepo.dir });
    assert.equal(delDrift.passed, false);
    assert.ok(delDrift.triggers.some((t) => t.file === createdDelAdr.file && t.type === 'SPEC_DELETED'));
    assert.ok(delDrift.triggers.some((t) => t.file === 'docs/AUDIT_CHAIN.jsonl' && t.type === 'SPEC_DELETED'));
  });

  it('checkArchRings enforces concentric rings across .mjs and extensionless .ts/.tsx imports and detects cycles', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    fs.mkdirSync(path.join(dir, '.archlens'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src/core'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src/adapters'), { recursive: true });

    fs.writeFileSync(
      path.join(dir, '.archlens/policy.json'),
      JSON.stringify({
        title: 'demo',
        src: 'src',
        order: ['core', 'adapters'],
        levels: [['src/core/entity.ts', 'src/core/helper.ts'], ['src/adapters/http.ts']],
        omit: ['node_modules']
      }),
      'utf8'
    );

    // Valid inward dependency: adapters -> core (extensionless TS import)
    fs.writeFileSync(path.join(dir, 'src/core/helper.ts'), 'export const h = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src/core/entity.ts'), "import { h } from './helper';\nexport const e = h;\n", 'utf8');
    fs.writeFileSync(path.join(dir, 'src/adapters/http.ts'), "import { e } from '../core/entity';\nexport const server = e;\n", 'utf8');

    const cleanRes = checkArchRings({ repoRoot: dir });
    assert.equal(cleanRes.passed, true);
    assert.deepEqual(cleanRes.violations, []);

    // Upward ring violation: core -> adapters (extensionless TS import)
    fs.writeFileSync(
      path.join(dir, 'src/core/entity.ts'),
      "import { server } from '../adapters/http';\nexport const e = server;\n",
      'utf8'
    );
    const upwardRes = checkArchRings({ repoRoot: dir });
    assert.equal(upwardRes.passed, false);
    assert.ok(upwardRes.violations.some((v) => v.type === 'LAYER_VIOLATION'));

    // Intra-ring cycle violation: entity <-> helper
    fs.writeFileSync(path.join(dir, 'src/core/entity.ts'), "import { h } from './helper';\nexport const e = h;\n", 'utf8');
    fs.writeFileSync(path.join(dir, 'src/core/helper.ts'), "import { e } from './entity';\nexport const h = e;\n", 'utf8');
    const cycleRes = checkArchRings({ repoRoot: dir });
    assert.equal(cycleRes.passed, false);
    assert.ok(cycleRes.violations.some((v) => v.type === 'CYCLE_VIOLATION'));

    // String literal containing '/*' does NOT hide subsequent upward import before a block comment!
    fs.writeFileSync(path.join(dir, 'src/core/helper.ts'), 'export const h = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'src/core/entity.ts'),
      "export const glob = 'packages/*';\nimport { server } from '../adapters/http';\n/* trailing comment */\nexport const e = server;\n",
      'utf8'
    );
    const commentStringRes = checkArchRings({ repoRoot: dir });
    assert.equal(commentStringRes.passed, false);
    assert.ok(commentStringRes.violations.some((v) => v.type === 'LAYER_VIOLATION'));

    // Comments containing fake imports are stripped; dynamic import()/require(), unmapped modules, glob patterns, and invalid policy JSON are enforced
    fs.writeFileSync(
      path.join(dir, 'src/core/entity.ts'),
      "// import '../adapters/http';\n/* import '../adapters/http'; */\nexport const s = \"escaped \\\" /* still string\";\nexport const h = 1;\n",
      'utf8'
    );
    assert.equal(checkArchRings({ repoRoot: dir }).passed, true);

    fs.writeFileSync(path.join(dir, 'src/core/entity.ts'), "export const dyn = () => import('../adapters/http');\n", 'utf8');
    assert.equal(checkArchRings({ repoRoot: dir }).passed, false);

    fs.writeFileSync(path.join(dir, 'src/core/unmapped.ts'), 'export const u = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src/core/entity.ts'), 'export const e = 1;\n', 'utf8');
    assert.ok(checkArchRings({ repoRoot: dir }).violations.some((v) => v.type === 'UNMAPPED_MODULE'));
    fs.unlinkSync(path.join(dir, 'src/core/unmapped.ts'));

    // Glob level pattern matching + invalid JSON policy + missing policy file
    fs.writeFileSync(
      path.join(dir, '.archlens/policy.json'),
      JSON.stringify({ title: 'glob', src: 'src', order: ['core', 'adapters'], levels: [['src/core/**'], ['src/adapters/**']] }),
      'utf8'
    );
    assert.equal(checkArchRings({ repoRoot: dir }).passed, true);
    fs.writeFileSync(path.join(dir, '.archlens/policy.json'), '{bad-policy', 'utf8');
    assert.equal(checkArchRings({ repoRoot: dir }).passed, false);
    fs.unlinkSync(path.join(dir, '.archlens/policy.json'));
    assert.equal(checkArchRings({ repoRoot: dir }).passed, true);

    // OpenAPI JSON/YAML validation branches: missing version, missing info/paths, tab indentation, comments with brackets, escaped quotes, unbalanced quotes
    git(dir, 'checkout', '-q', '-b', 'feat/oas-edges', 'develop');
    fs.mkdirSync(path.join(dir, 'api'), { recursive: true });
    for (const [name, body, expectPass] of [
      ['openapi-no-ver.json', JSON.stringify({ info: {}, paths: {} }), false],
      ['openapi-no-paths.json', JSON.stringify({ openapi: '3.0.0', info: {} }), false],
      ['openapi-no-ver.yaml', 'info:\n  title: x\npaths: {}\n', false],
      ['openapi-no-info.yaml', 'openapi: 3.0.0\npaths: {}\n', false],
      ['openapi-tabs.yaml', 'openapi: 3.0.0\ninfo:\n\ttitle: tab\npaths: {}\n', false],
      ['openapi-unbalanced.yaml', 'openapi: 3.0.0\ninfo:\n  title: "unclosed\npaths: {}\n', false],
      ['openapi-comments.yaml', 'openapi: 3.0.0\n# comment with [unmatched {\ninfo: { title: "a\\"b", desc: \'c#d\' }\nwebhooks: {}\n', true]
    ]) {
      const p = path.join(dir, 'api', name);
      fs.writeFileSync(p, body, 'utf8');
      if (expectPass) {
        const a = createADR({ title: `Contract ${name}`, scope: 'contract', ticket: '99', repoRoot: dir });
        decideADR({ adrId: a.id, status: 'approve', reviewer: '@r', reason: 'ok', repoRoot: dir });
      }
      assert.equal(checkSpecDrift({ ticketId: '99', repoRoot: dir }).passed, expectPass, `Failed expectation for ${name}`);
      fs.unlinkSync(p);
    }
  });

  it('checkSpecDrift flags git-mv of governance files as SPEC_DELETED (spec, PRODUCT.md, ring policy, ledger)', () => {
    for (const [from, to, content] of [
      ['docs/specs/cap-01.md', 'docs/archive/cap-01.md', '# Cap 1\n'],
      ['PRODUCT.md', 'docs/PRODUCT-v1.md', '# Product\n'],
      ['.archlens/policy.json', '.archlens/policy.old.json', '{"title":"t","order":["core"],"levels":[["src/**"]]}'],
      ['docs/AUDIT_CHAIN.jsonl', 'docs/AUDIT_CHAIN.old.jsonl', '{"index":0}\n']
    ]) {
      const { dir, cleanup } = createTempGitRepo();
      cleanups.push(cleanup);

      fs.mkdirSync(path.dirname(path.join(dir, from)), { recursive: true });
      fs.mkdirSync(path.dirname(path.join(dir, to)), { recursive: true });
      fs.writeFileSync(path.join(dir, from), content, 'utf8');
      git(dir, 'add', from);
      git(dir, 'commit', '-q', '-m', `chore: add ${from}`);

      git(dir, 'checkout', '-q', '-b', 'feat/rename-gov', 'develop');
      git(dir, 'mv', from, to);
      git(dir, 'commit', '-q', '-m', `refactor: rename ${from}`);

      const d = checkSpecDrift({ baseBranch: 'develop', repoRoot: dir });
      assert.equal(d.passed, false, `Expected failure for rename of ${from}`);
      assert.ok(
        d.triggers.some((t) => t.file === from && t.type === 'SPEC_DELETED'),
        `Expected SPEC_DELETED trigger for ${from}, got ${JSON.stringify(d.triggers)}`
      );
      if (from === 'docs/AUDIT_CHAIN.jsonl') {
        assert.match(d.message, /cannot be deleted/);
      }
    }
  });

  it('an edit to an ADR accepted at merge base does not govern drift and raises ADR_MUTATION', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    fs.mkdirSync(path.join(dir, 'docs/adr'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'docs/adr/ADR-001-base.md'),
      '---\nid: ADR-001\ntitle: Base\nstatus: accepted\nscope: technical\nticket: "1"\n---\n\n# ADR-001\n',
      'utf8'
    );
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', dependencies: {} }, null, 2) + '\n', 'utf8');
    git(dir, 'add', 'docs/adr/ADR-001-base.md', 'package.json');
    git(dir, 'commit', '-q', '-m', 'chore: base accepted ADR and pkg');

    git(dir, 'checkout', '-q', '-b', 'feat/edit-accepted-adr', 'develop');
    fs.appendFileSync(path.join(dir, 'docs/adr/ADR-001-base.md'), 'typo fix\n', 'utf8');
    git(dir, 'commit', '-qam', 'docs: typo in accepted ADR');

    const adrOnly = checkSpecDrift({ baseBranch: 'develop', repoRoot: dir });
    assert.equal(adrOnly.passed, false);
    assert.deepEqual(adrOnly.triggers.map((t) => t.type), ['ADR_MUTATION']);
    assert.deepEqual(adrOnly.linkedADRs, []);

    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', dependencies: { lodash: '^4' } }, null, 2) + '\n', 'utf8');
    git(dir, 'commit', '-qam', 'feat: add lodash');

    const withDep = checkSpecDrift({ baseBranch: 'develop', repoRoot: dir });
    assert.equal(withDep.passed, false);
    assert.deepEqual(withDep.triggers.map((t) => t.type).sort(), ['ADR_MUTATION', 'DEPENDENCY_DRIFT']);
    assert.deepEqual(withDep.linkedADRs, []);

    // Renaming (or case-renaming) an accepted-at-base ADR still triggers ADR_MUTATION + SPEC_DELETED and never governs drift
    git(dir, 'mv', 'docs/adr/ADR-001-base.md', 'docs/adr/ADR-001-renamed.md');
    git(dir, 'commit', '-qm', 'refactor: rename base ADR alongside dep change');
    const afterRename = checkSpecDrift({ baseBranch: 'develop', repoRoot: dir });
    assert.equal(afterRename.passed, false);
    assert.deepEqual(afterRename.linkedADRs, []);
    assert.ok(afterRename.triggers.some((t) => t.type === 'ADR_MUTATION'));
    assert.ok(afterRename.triggers.some((t) => t.type === 'SPEC_DELETED' && t.file === 'docs/adr/ADR-001-base.md'));

    // Case-only rename of AUDIT_CHAIN.jsonl on case-insensitive FS still raises contract error
    fs.writeFileSync(path.join(dir, 'docs/AUDIT_CHAIN.jsonl'), '{"index":0}\n', 'utf8');
    git(dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
    git(dir, 'commit', '--amend', '--no-edit', '-q');
    git(dir, 'checkout', '-q', 'develop');
    fs.writeFileSync(path.join(dir, 'docs/AUDIT_CHAIN.jsonl'), '{"index":0}\n', 'utf8');
    git(dir, 'add', 'docs/AUDIT_CHAIN.jsonl');
    git(dir, 'commit', '-qm', 'chore: add base ledger');
    git(dir, 'checkout', '-q', '-b', 'feat/case-ledger', 'develop');
    git(dir, 'mv', 'docs/AUDIT_CHAIN.jsonl', 'docs/audit_chain.jsonl');
    git(dir, 'commit', '-qm', 'refactor: lowercase ledger');
    const caseLedgerDrift = checkSpecDrift({ baseBranch: 'develop', repoRoot: dir });
    assert.equal(caseLedgerDrift.passed, false);
    assert.match(caseLedgerDrift.message, /cannot be deleted/);
  });

  it('editing a superseded-at-base ADR back to accepted cannot govern new drift', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    fs.mkdirSync(path.join(dir, 'docs/adr'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'docs/adr/ADR-001-old.md'),
      '---\nid: ADR-001\ntitle: Old\nstatus: superseded\nscope: technical\nticket: "1"\n---\n\n# ADR-001\n',
      'utf8'
    );
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', dependencies: {} }, null, 2) + '\n', 'utf8');
    git(dir, 'add', 'docs/adr/ADR-001-old.md', 'package.json');
    git(dir, 'commit', '-q', '-m', 'chore: base superseded ADR');

    git(dir, 'checkout', '-q', '-b', 'feat/resurrect-adr', 'develop');
    fs.writeFileSync(
      path.join(dir, 'docs/adr/ADR-001-old.md'),
      '---\nid: ADR-001\ntitle: Old\nstatus: accepted\nscope: technical\nticket: "1"\n---\n\n# ADR-001\n',
      'utf8'
    );
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', dependencies: { lodash: '^4' } }, null, 2) + '\n', 'utf8');
    git(dir, 'commit', '-qam', 'chore: flip superseded ADR to accepted');

    const d = checkSpecDrift({ baseBranch: 'develop', repoRoot: dir });
    assert.equal(d.passed, false);
    assert.deepEqual(d.linkedADRs, []);
    assert.ok(d.triggers.some((t) => t.type === 'ADR_MUTATION'));
  });

  it('createADR rejects frontmatter injection and duplicate frontmatter keys never upgrade an ADR to accepted', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);
    fs.writeFileSync(path.join(dir, 'PRODUCT.md'), '# Product\n\n<!-- ADR_INDEX_START -->\n<!-- ADR_INDEX_END -->\n', 'utf8');

    assert.throws(() => createADR({ title: 'Inject', ticket: 'L-3\nstatus: accepted\ndecidedBy: @human', repoRoot: dir }), /Invalid ADR ticket/);
    assert.throws(() => createADR({ title: 'Inject', ticket: 'L-3', supersedes: 'ADR-1\nstatus: accepted', repoRoot: dir }), /Invalid ADR supersedes/);
    assert.equal(listADRs(dir).length, 0, 'rejected input must not write an ADR');

    // Title newlines are JSON-escaped, so they can never introduce a status line
    const created = createADR({ title: 'Title\nstatus: accepted', ticket: 'L-3', supersedes: '[ADR-001, CAP-02]', repoRoot: dir });
    assert.equal(created.success, true);
    assert.equal(listADRs(dir).find((a) => a.id === created.id).status, 'pending_approval');

    // Hand-edited duplicate keys: the first occurrence wins (matches decideADR, which rewrites the first status line)
    fs.writeFileSync(
      path.join(dir, 'docs/adr/ADR-099-dup.md'),
      '---\nid: ADR-099\ntitle: Dup\nstatus: pending_approval\nticket: "1"\nstatus: accepted\n---\n\n# ADR-099\n',
      'utf8'
    );
    assert.equal(listADRs(dir).find((a) => a.id === 'ADR-099').status, 'pending_approval');
  });

  it('a new accepted ADR still governs drift, including superseding an older accepted ADR', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    fs.mkdirSync(path.join(dir, 'docs/adr'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'docs/adr/ADR-001-old.md'),
      '---\nid: ADR-001\ntitle: Old\nstatus: accepted\nscope: technical\nticket: "1"\n---\n\n# ADR-001\n',
      'utf8'
    );
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', dependencies: {} }, null, 2) + '\n', 'utf8');
    git(dir, 'add', 'docs/adr/ADR-001-old.md', 'package.json');
    git(dir, 'commit', '-q', '-m', 'chore: base');

    git(dir, 'checkout', '-q', '-b', 'feat/supersede', 'develop');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', dependencies: { lodash: '^4' } }, null, 2) + '\n', 'utf8');

    const created = createADR({ title: 'New Choice', scope: 'technical', ticket: '2', supersedes: 'ADR-001', repoRoot: dir });
    assert.equal(created.success, true);
    assert.equal(decideADR({ adrId: created.id, status: 'approve', reviewer: '@r', reason: 'ok', repoRoot: dir }).success, true);
    assert.equal(decideADR({ adrId: 'ADR-001', status: 'supersede', reviewer: '@r', reason: 'replaced', repoRoot: dir }).success, true);

    const d = checkSpecDrift({ baseBranch: 'develop', repoRoot: dir });
    assert.equal(d.passed, true);
    assert.deepEqual(d.linkedADRs, [created.id]);
    assert.ok(d.triggers.some((t) => t.type === 'ADR_MUTATION' && t.file.includes('ADR-001')));
  });

  it('commit-sourced drift and checkArchRings read committed blobs only, detect ADR_ID_COLLISION, and createADR skips ids on origin/<base>', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    fs.mkdirSync(path.join(dir, 'docs/adr'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.archlens'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'docs/adr/ADR-020-base-accepted.md'),
      '---\nid: ADR-020\ntitle: Base\nstatus: accepted\nscope: architectural\nticket: "1"\n---\n\n# ADR-020\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, '.archlens/policy.json'),
      JSON.stringify({ src: 'src', order: ['domain', 'outer'], levels: [['src/domain/**'], ['src/outer/**']] }, null, 2) + '\n',
      'utf8'
    );
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'chore: base ADR-020 and archlens policy');
    const baseSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();

    // 1. New ADR at a different path reusing ADR-020 fails with ADR_ID_COLLISION (not ADR_MUTATION)
    git(dir, 'checkout', '-q', '-b', 'feat/collision', 'develop');
    fs.writeFileSync(path.join(dir, 'PRODUCT.md'), '# New product spec\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'docs/adr/ADR-020-colliding-slug.md'),
      '---\nid: ADR-020\ntitle: Colliding\nstatus: accepted\nscope: product\nticket: "2"\n---\n\n# ADR-020\n',
      'utf8'
    );
    git(dir, 'add', 'PRODUCT.md', 'docs/adr/ADR-020-colliding-slug.md');
    git(dir, 'commit', '-q', '-m', 'feat: colliding ADR-020');
    const colRange = resolveRange({ baseBranch: 'develop', repoRoot: dir });
    const colCs = readChangeSet({ ...colRange, source: 'commit', repoRoot: dir });
    const colDrift = checkSpecDrift({ baseBranch: 'develop', changeSet: colCs, repoRoot: dir });
    assert.equal(colDrift.passed, false);
    assert.ok(colDrift.triggers.some((t) => t.type === 'ADR_ID_COLLISION' && t.conflictsWith === 'docs/adr/ADR-020-base-accepted.md'));
    assert.equal(colDrift.triggers.some((t) => t.type === 'ADR_MUTATION'), false);
    assert.match(colDrift.message, /ADR_ID_COLLISION: ADR-020 already exists on develop as docs\/adr\/ADR-020-base-accepted\.md; renumber this ADR/);

    // 2. Commit-sourced drift reads ADR status from commit, NOT uncommitted disk decision; hand-edited status: accepted fails O6 even on disk
    git(dir, 'checkout', '-q', '-b', 'feat/uncommitted-adr', 'develop');
    fs.writeFileSync(path.join(dir, 'PRODUCT.md'), '# Spec change\n', 'utf8');
    const pendingAdr = createADR({ title: 'Pending Spec Change', scope: 'product', ticket: '3', repoRoot: dir });
    git(dir, 'add', 'PRODUCT.md', pendingAdr.file, 'docs/AUDIT_CHAIN.jsonl');
    git(dir, 'commit', '-q', '-m', 'feat: commit pending ADR');
    const adrAbs = path.join(dir, pendingAdr.file);
    fs.writeFileSync(adrAbs, fs.readFileSync(adrAbs, 'utf8').replace('status: pending_approval', 'status: accepted'), 'utf8');
    assert.equal(checkSpecDrift({ baseBranch: 'develop', repoRoot: dir }).passed, false, 'hand-edited unsigned status: accepted must fail O6');
    assert.equal(decideADR({ adrId: pendingAdr.id, status: 'approve', reviewer: '@human', reason: 'signed on disk', repoRoot: dir }).success, true);
    const cRange = resolveRange({ baseBranch: 'develop', repoRoot: dir });
    const cSet = readChangeSet({ ...cRange, source: 'commit', repoRoot: dir });
    assert.equal(checkSpecDrift({ baseBranch: 'develop', changeSet: cSet, repoRoot: dir }).passed, false, 'commit-sourced drift must ignore uncommitted decideADR');
    assert.equal(checkSpecDrift({ baseBranch: 'develop', repoRoot: dir }).passed, true, 'worktree advisory drift sees uncommitted signed decideADR');

    // 3. checkArchRings({ sha }) reads committed ring inversion even if reverted on disk
    fs.mkdirSync(path.join(dir, 'src/domain'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src/outer'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src/outer/adapter.mjs'), 'export const out = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src/domain/entity.mjs'), "import { out } from '../outer/adapter.mjs';\nexport const e = out;\n", 'utf8');
    git(dir, 'add', 'src');
    git(dir, 'commit', '-q', '-m', 'bad: commit inward ring violation');
    const badRingSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
    fs.writeFileSync(path.join(dir, 'src/domain/entity.mjs'), 'export const e = 1;\n', 'utf8');
    assert.equal(checkArchRings({ repoRoot: dir, sha: badRingSha }).passed, false, 'commit-sourced checkArchRings must catch committed violation');
    assert.equal(checkArchRings({ repoRoot: dir }).passed, true, 'advisory checkArchRings reads clean disk');

    // 4. createADR skips ids already present on origin/develop even when branch branched earlier
    git(dir, 'checkout', '-q', 'develop');
    fs.writeFileSync(path.join(dir, 'PRODUCT.md'), '# Clean\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'docs/adr/ADR-025-on-origin.md'),
      '---\nid: ADR-025\ntitle: Remote\nstatus: accepted\nscope: technical\nticket: "9"\n---\n\n# ADR-025\n',
      'utf8'
    );
    git(dir, 'add', 'docs/adr/ADR-025-on-origin.md', 'PRODUCT.md');
    git(dir, 'commit', '-q', '-m', 'chore: ADR-025 on develop');
    const originDevSha = git(dir, 'rev-parse', 'HEAD').stdout.trim();
    git(dir, 'update-ref', 'refs/remotes/origin/develop', originDevSha);
    git(dir, 'branch', '-f', 'develop', baseSha);
    git(dir, 'checkout', '-f', '-q', '-b', 'feat/behind-origin', baseSha);
    const nextAdr = createADR({ title: 'After Remote ADR', scope: 'technical', ticket: '10', repoRoot: dir });
    assert.match(nextAdr.id, /^ADR-\d{8}-[0-9a-f]{6}$/);
    assert.notEqual(nextAdr.id, 'ADR-025');

    // 5. 160000 gitlink typechanges (status 'T') on AUDIT_CHAIN.jsonl, base ADRs, package.json, and .archlens/policy.json fail closed
    const tcRepo = createTempGitRepo();
    cleanups.push(tcRepo.cleanup);
    fs.mkdirSync(path.join(tcRepo.dir, 'docs/adr'), { recursive: true });
    fs.mkdirSync(path.join(tcRepo.dir, '.archlens'), { recursive: true });
    fs.writeFileSync(path.join(tcRepo.dir, 'docs/AUDIT_CHAIN.jsonl'), '{"index":0}\n', 'utf8');
    fs.writeFileSync(path.join(tcRepo.dir, 'docs/adr/ADR-001-base.md'), '---\nid: ADR-001\nstatus: accepted\n---\n', 'utf8');
    fs.writeFileSync(path.join(tcRepo.dir, 'package.json'), '{"name":"tc","dependencies":{}}\n', 'utf8');
    fs.writeFileSync(path.join(tcRepo.dir, '.archlens/policy.json'), '{"src":"src","levels":[["src/**"]]}\n', 'utf8');
    git(tcRepo.dir, 'add', '-A');
    git(tcRepo.dir, 'commit', '-q', '-m', 'chore: base governance');
    git(tcRepo.dir, 'checkout', '-q', '-b', 'feat/gitlink-tc', 'develop');
    const extOid = 'cafebabe'.repeat(5);
    for (const target of ['docs/AUDIT_CHAIN.jsonl', 'docs/adr/ADR-001-base.md', 'package.json', '.archlens/policy.json']) {
      git(tcRepo.dir, 'rm', '--cached', '-q', target);
      fs.rmSync(path.join(tcRepo.dir, target), { force: true });
      git(tcRepo.dir, 'update-index', '--add', '--cacheinfo', `160000,${extOid},${target}`);
    }
    git(tcRepo.dir, 'commit', '-q', '-m', 'evil: replace governance files with 160000 gitlinks');
    const tcSha = git(tcRepo.dir, 'rev-parse', 'HEAD').stdout.trim();
    const tcCs = readChangeSet({ ...resolveRange({ baseBranch: 'develop', repoRoot: tcRepo.dir }), source: 'commit', repoRoot: tcRepo.dir });
    const tcDrift = checkSpecDrift({ baseBranch: 'develop', changeSet: tcCs, repoRoot: tcRepo.dir });
    assert.equal(tcDrift.passed, false);
    assert.match(tcDrift.message, /cannot be deleted/i);
    assert.ok(tcDrift.triggers.some((t) => t.type === 'ADR_MUTATION' && t.file === 'docs/adr/ADR-001-base.md'));
    const tcArch = checkArchRings({ repoRoot: tcRepo.dir, sha: tcSha });
    assert.equal(tcArch.passed, false);
    assert.ok(tcArch.violations.some((v) => v.type === 'POLICY_PARSE_ERROR'));

    // 6. Commit-sourced ADR_ID_COLLISION, PRODUCT.md ADR_INDEX-only ignore, and OpenAPI CONTRACT_PARSE_ERROR
    const colRepo = createTempGitRepo();
    cleanups.push(colRepo.cleanup);
    fs.mkdirSync(path.join(colRepo.dir, 'docs/adr'), { recursive: true });
    fs.writeFileSync(path.join(colRepo.dir, 'PRODUCT.md'), '# Prod\n<!-- ADR_INDEX_START -->\nold\n<!-- ADR_INDEX_END -->\n', 'utf8');
    fs.writeFileSync(path.join(colRepo.dir, 'docs/adr/ADR-001-orig.md'), '---\nid: ADR-001\nstatus: accepted\nscope: technical\n---\n', 'utf8');
    git(colRepo.dir, 'add', '-A');
    git(colRepo.dir, 'commit', '-q', '-m', 'chore: base');
    git(colRepo.dir, 'checkout', '-q', '-b', 'feat/idx-only', 'develop');
    fs.writeFileSync(path.join(colRepo.dir, 'PRODUCT.md'), '# Prod\n<!-- ADR_INDEX_START -->\nnew index\n<!-- ADR_INDEX_END -->\n', 'utf8');
    git(colRepo.dir, 'add', 'PRODUCT.md');
    git(colRepo.dir, 'commit', '-q', '-m', 'docs: index sync');
    const idxCs = readChangeSet({ ...resolveRange({ baseBranch: 'develop', repoRoot: colRepo.dir }), source: 'commit', repoRoot: colRepo.dir });
    assert.equal(checkSpecDrift({ baseBranch: 'develop', changeSet: idxCs, repoRoot: colRepo.dir }).passed, true);

    fs.writeFileSync(path.join(colRepo.dir, 'docs/adr/ADR-001-dup.md'), '---\nid: ADR-001\nstatus: accepted\nscope: technical\n---\n', 'utf8');
    git(colRepo.dir, 'add', 'docs/adr/ADR-001-dup.md');
    git(colRepo.dir, 'commit', '-q', '-m', 'evil: duplicate ADR id');
    const dupCs = readChangeSet({ ...resolveRange({ baseBranch: 'develop', repoRoot: colRepo.dir }), source: 'commit', repoRoot: colRepo.dir });
    const dupDrift = checkSpecDrift({ baseBranch: 'develop', changeSet: dupCs, repoRoot: colRepo.dir });
    assert.equal(dupDrift.passed, false);
    assert.match(dupDrift.message, /ADR_ID_COLLISION: ADR-001 already exists on develop as docs\/adr\/ADR-001-orig\.md/);
    assert.ok(dupDrift.triggers.some((t) => t.type === 'ADR_ID_COLLISION' && t.conflictsWith === 'docs/adr/ADR-001-orig.md'));

    fs.writeFileSync(path.join(colRepo.dir, 'openapi.json'), '{bad', 'utf8');
    git(colRepo.dir, 'add', 'openapi.json');
    git(colRepo.dir, 'commit', '-q', '-m', 'bad: broken openapi');
    const oaCs = readChangeSet({ ...resolveRange({ baseBranch: 'develop', repoRoot: colRepo.dir }), source: 'commit', repoRoot: colRepo.dir });
    const oaDrift = checkSpecDrift({ baseBranch: 'develop', changeSet: oaCs, repoRoot: colRepo.dir });
    assert.equal(oaDrift.passed, false);
    assert.match(oaDrift.message, /CONTRACT_PARSE_ERROR/);
  });

  it('supports MADR NNNN-slug.md ADRs alongside ADR-NNN, prevents numbering collisions, stamps frontmatter via decideADR, and hashes accepted MADR files', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    fs.mkdirSync(path.join(dir, 'docs/adr'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'docs/adr/0003-event-sourced-orders.md'),
      '# Event-sourced orders\n\nOrder mutations are persisted as immutable domain events.\n',
      'utf8'
    );
    git(dir, 'add', 'docs/adr/0003-event-sourced-orders.md');
    git(dir, 'commit', '-q', '-m', 'docs: add MADR 0003 on develop');

    git(dir, 'checkout', '-q', '-b', 'feat/madr-compat', 'develop');

    // 1. listADRs parses frontmatter-less MADR 0003 as ADR-003 (informational) with heading title
    const initialList = listADRs(dir);
    assert.equal(initialList.length, 1);
    assert.equal(initialList[0].id, 'ADR-003');
    assert.equal(initialList[0].title, 'Event-sourced orders');
    assert.equal(initialList[0].status, 'informational');

    // 2. Adding a new frontmatter-less MADR 0004 without INV-03 triggers is non-blocking
    fs.writeFileSync(
      path.join(dir, 'docs/adr/0004-choose-postgres.md'),
      '# Choose Postgres for read projections\n\nUse Postgres JSONB for query projections.\n',
      'utf8'
    );
    assert.equal(checkSpecDrift({ ticketId: '88', repoRoot: dir }).passed, true);

    // 3. Introducing INV-03 drift (PRODUCT.md) fails until 0004 is approved via decideADR('0004')
    fs.writeFileSync(path.join(dir, 'PRODUCT.md'), '# Product Constitution\n', 'utf8');
    assert.equal(checkSpecDrift({ ticketId: '88', repoRoot: dir }).passed, false);

    const stamped = decideADR({
      adrId: '0004',
      status: 'approve',
      reviewer: '@architect',
      reason: 'Approved domain + storage decision',
      repoRoot: dir
    });
    assert.equal(stamped.success, true);
    assert.equal(stamped.adr.id, 'ADR-004');
    assert.equal(stamped.adr.status, 'accepted');
    assert.equal(checkSpecDrift({ ticketId: '88', repoRoot: dir }).passed, true);

    // 4. createADR allocates a collision-free ADR-YYYYMMDD-<hex6> ID alongside MADR 0003/0004
    const nextAdr = createADR({ title: 'Next Decision', scope: 'technical', ticket: '88', repoRoot: dir });
    assert.match(nextAdr.id, /^ADR-\d{8}-[0-9a-f]{6}$/);
    decideADR({ adrId: nextAdr.id, status: 'approve', reviewer: '@architect', reason: 'ok', repoRoot: dir });

    // 5. computeAlignmentHashes binds accepted 0004-choose-postgres.md into adrHashes
    const hashBefore = computeAlignmentHashes(dir);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'feat: commit stamped MADR 0004 and ADR-005');
    const hashAfter = computeAlignmentHashes(dir);
    assert.notEqual(hashAfter.adrHashes, hashBefore.adrHashes);

    // 6. MADR 'status: proposed' maps to pending_approval and blocks until approved
    fs.writeFileSync(
      path.join(dir, 'docs/adr/0006-proposed-bus.md'),
      '---\nstatus: proposed\n---\n# Proposed Message Bus\n',
      'utf8'
    );
    const propDrift = checkSpecDrift({ ticketId: '88', repoRoot: dir });
    assert.equal(propDrift.passed, false);
    assert.deepEqual(propDrift.blockingADRs, ['ADR-006']);

    // 7. MADR with date-only frontmatter + 'status: draft' in body + $' in reason stamps frontmatter without mutating body or injecting $'
    fs.writeFileSync(
      path.join(dir, 'docs/adr/0007-body-status.md'),
      '---\ndate: 2026-11-19\n---\n# Body Status Guard\n\nBody mentions:\nstatus: keep-this-prose-line\n---\nthematic break\n',
      'utf8'
    );
    const stamped7 = decideADR({
      adrId: 'ADR-0007',
      status: 'approve',
      reviewer: "@sec$'team",
      reason: "Wasn't worth $'s migration risk",
      repoRoot: dir
    });
    assert.equal(stamped7.success, true);
    assert.equal(stamped7.adr.id, 'ADR-007');
    assert.equal(stamped7.adr.status, 'accepted');
    const raw7 = fs.readFileSync(path.join(dir, 'docs/adr/0007-body-status.md'), 'utf8');
    assert.match(raw7, /\nstatus: keep-this-prose-line\n/, 'body status line must not be overwritten');
    assert.equal((raw7.match(/# Body Status Guard/g) || []).length, 1, "$' in reason/reviewer must not duplicate body into frontmatter");
  });

  it('enforces explicit ADR files: trigger coverage, rejects blanket globs, requires architectural scope for policy drift, and honors supersedes: (S2)', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    fs.mkdirSync(path.join(dir, 'docs/adr'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'docs/adr/ADR-001-base.md'),
      '---\nid: ADR-001\ntitle: Original\nstatus: accepted\nscope: architectural\nticket: "1"\n---\n\n# ADR-001\n',
      'utf8'
    );
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'chore: base adr');
    git(dir, 'checkout', '-q', '-b', 'feat/adr-binding', 'develop');

    // Blanket wildcards (including ***, **.*, *.*, **/*.*) and frontmatter injection are rejected by createADR
    for (const badPat of ['**', '*', '***', '**.*', '*.*', '**/*.*', 'PRODUCT.md\nstatus: accepted']) {
      assert.throws(() => createADR({ title: 'Bad Files', scope: 'product', files: [badPat], repoRoot: dir }), /Invalid ADR files entry/i, badPat);
    }

    // An ADR explicitly scoped to docs/specs/a.md does NOT cover a change to PRODUCT.md
    fs.writeFileSync(path.join(dir, 'PRODUCT.md'), '# Updated\n', 'utf8');
    const wrongAdr = createADR({ title: 'Only Spec A', scope: 'product', files: ['docs/specs/a.md'], ticket: '50', repoRoot: dir });
    decideADR({ adrId: wrongAdr.id, status: 'approve', reviewer: '@arch', reason: 'ok', repoRoot: dir });
    const uncovered = checkSpecDrift({ ticketId: '50', repoRoot: dir });
    assert.equal(uncovered.passed, false);
    assert.ok(uncovered.uncoveredTriggers.some((t) => t.file === 'PRODUCT.md'));

    // Adding an accepted ADR covering PRODUCT.md passes; decideADR also validates --files and fills empty files: []
    const rightAdr = createADR({ title: 'Update Product', scope: 'product', ticket: '50', repoRoot: dir });
    assert.ok(rightAdr.files.includes('PRODUCT.md'), 'createADR must auto-populate active trigger files');
    assert.equal(decideADR({ adrId: rightAdr.id, status: 'approve', files: ['**.*'], repoRoot: dir }).success, false);
    decideADR({ adrId: rightAdr.id, status: 'approve', reviewer: '@arch', reason: 'ok', repoRoot: dir });
    assert.equal(checkSpecDrift({ ticketId: '50', repoRoot: dir }).passed, true);

    // Superseding a base accepted ADR requires scope: architectural (technical scope with supersedes: MUST fail)
    const baseAdrPath = path.join(dir, 'docs/adr/ADR-001-base.md');
    fs.writeFileSync(baseAdrPath, fs.readFileSync(baseAdrPath, 'utf8').replace('status: accepted', 'status: superseded'), 'utf8');
    assert.equal(checkSpecDrift({ ticketId: '50', repoRoot: dir }).passed, false);
    const techSup = createADR({ title: 'Tech Supersede', scope: 'technical', supersedes: ['ADR-001'], files: ['PRODUCT.md'], ticket: '50', repoRoot: dir });
    decideADR({ adrId: techSup.id, status: 'approve', reviewer: '@arch', reason: 'wrong scope', repoRoot: dir });
    assert.equal(checkSpecDrift({ ticketId: '50', repoRoot: dir }).passed, false, 'non-architectural supersedes: must not bypass ADR_MUTATION');
    const supAdr = createADR({ title: 'Supersede Base', scope: 'architectural', supersedes: ['ADR-001'], files: ['PRODUCT.md'], ticket: '50', repoRoot: dir });
    decideADR({ adrId: supAdr.id, status: 'approve', reviewer: '@arch', reason: 'superseded', repoRoot: dir });
    assert.equal(checkSpecDrift({ ticketId: '50', repoRoot: dir }).passed, true);
  });

  it('v0.0.5: detects resolutions/pnpm dep drift, OpenAPI apostrophes, deleted CI workflow, blanket **.json rejection, and ignores test fixture schemas', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    fs.mkdirSync(path.join(dir, '.github/workflows'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'tests/fixtures'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', resolutions: { foo: '1.0.0' }, pnpm: { overrides: {} } }, null, 2) + '\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'openapi.yaml'), 'openapi: 3.1.0\ninfo:\n  description: "don\'t break"\npaths:\n  /ping:\n    get:\n      summary: ping\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.github/workflows/sealit-quality-gate.yml'), 'name: Gate\n', 'utf8');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'chore: base');

    git(dir, 'checkout', '-q', '-b', 'feat/drift-v005', 'develop');

    // Adding test fixture .sql must NOT trigger drift; unquoted apostrophe in OpenAPI YAML must pass contract validation (0 contractErrors) when covered by an ADR
    fs.writeFileSync(path.join(dir, 'tests/fixtures/seed.sql'), 'SELECT 1;\n', 'utf8');
    git(dir, 'add', 'tests/fixtures/seed.sql');
    git(dir, 'commit', '-q', '-m', 'test: test fixture sql');
    assert.equal(checkSpecDrift({ baseBranch: 'develop', repoRoot: dir }).passed, true);

    fs.writeFileSync(path.join(dir, 'openapi.yaml'), 'openapi: 3.1.0\ninfo:\n  description: it\'s still safe and don\'t fail\npaths:\n  /ping:\n    get:\n      summary: pong\n', 'utf8');
    git(dir, 'add', 'openapi.yaml');
    git(dir, 'commit', '-q', '-m', 'feat: openapi unquoted apostrophe');
    const apiDrift = checkSpecDrift({ baseBranch: 'develop', repoRoot: dir });
    assert.equal(apiDrift.triggers.some((t) => t.type === 'INVALID_CONTRACT'), false, JSON.stringify(apiDrift));

    // Mutating pnpm.overrides triggers DEPENDENCY_DRIFT and blanket **.json is rejected
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', resolutions: { foo: '2.0.0' }, pnpm: { overrides: { bar: '1.0.0' } } }, null, 2) + '\n', 'utf8');
    git(dir, 'add', 'package.json');
    git(dir, 'commit', '-q', '-m', 'chore: bump resolutions');
    const depDrift = checkSpecDrift({ baseBranch: 'develop', repoRoot: dir });
    assert.equal(depDrift.passed, false);
    assert.ok(depDrift.triggers.some((t) => t.type === 'DEPENDENCY_DRIFT'));
    assert.throws(() => createADR({ title: 'Blanket', scope: 'technical', files: ['**.json'], ticket: '51', repoRoot: dir }), /blanket/i);

    // Deleting CI workflow triggers SPEC_DELETED
    git(dir, 'rm', '-q', '.github/workflows/sealit-quality-gate.yml');
    git(dir, 'commit', '-q', '-m', 'evil: delete ci workflow');
    const delDrift = checkSpecDrift({ baseBranch: 'develop', repoRoot: dir });
    assert.equal(delDrift.passed, false);
    assert.ok(delDrift.triggers.some((t) => t.type === 'SPEC_DELETED' && t.file === '.github/workflows/sealit-quality-gate.yml'));

    // v0.0.6: decideADR preserves multiline YAML files: block lists and cleanly strips continuation items when replacing --files
    fs.mkdirSync(path.join(dir, 'docs/adr'), { recursive: true });
    const mlAdr = path.join(dir, 'docs/adr/ADR-060-multiline.md');
    fs.writeFileSync(
      mlAdr,
      '---\nid: ADR-060\ntitle: Multiline Files\nscope: architectural\nstatus: pending_approval\nticket: "60"\nfiles:\n  - package.json\n  - openapi.yaml\n---\n\n# ADR-060\n',
      'utf8'
    );
    const keepRes = decideADR({ adrId: 'ADR-060', status: 'approve', reviewer: '@arch', reason: 'keep multiline', repoRoot: dir });
    assert.equal(keepRes.success, true, keepRes.error);
    const recAfterKeep = listADRs(dir).find((a) => a.id === 'ADR-060');
    assert.equal(recAfterKeep.status, 'accepted');
    assert.deepEqual(recAfterKeep.files, ['package.json', 'openapi.yaml']);

    const repRes = decideADR({ adrId: 'ADR-060', status: 'approve', reviewer: '@arch', reason: 'replace files', files: ['PRODUCT.md'], repoRoot: dir });
    assert.equal(repRes.success, true, repRes.error);
    const recAfterRep = listADRs(dir).find((a) => a.id === 'ADR-060');
    assert.equal(recAfterRep.status, 'accepted');
    assert.deepEqual(recAfterRep.files, ['PRODUCT.md']);

    // Bug 7a: **/*.json and **/*.yml blanket extension wildcards are rejected
    for (const badGlob of ['**/*.json', '**/*.yml', '**/*.*', '*/*.json']) {
      assert.throws(() => createADR({ title: 'Blanket Glob', scope: 'architectural', files: [badGlob], ticket: '52', repoRoot: dir }), /blanket/i, badGlob);
    }

    // Bug 7b: mutating a base rejected ADR or frontmatter-less base MADR to accepted raises ADR_MUTATION
    const mutRepo = createTempGitRepo();
    cleanups.push(mutRepo.cleanup);
    fs.mkdirSync(path.join(mutRepo.dir, 'docs/adr'), { recursive: true });
    fs.writeFileSync(path.join(mutRepo.dir, 'docs/adr/ADR-010-rejected.md'), '---\nid: ADR-010\ntitle: Rejected\nscope: technical\nstatus: rejected\n---\n# Rejected\n', 'utf8');
    fs.writeFileSync(path.join(mutRepo.dir, 'docs/adr/0011-legacy.md'), '# Legacy MADR without frontmatter\n', 'utf8');
    git(mutRepo.dir, 'add', '-A');
    git(mutRepo.dir, 'commit', '-q', '-m', 'docs: add rejected ADR and legacy MADR on base');

    git(mutRepo.dir, 'checkout', '-q', '-b', 'feat/mutate-rejected', 'develop');
    fs.writeFileSync(path.join(mutRepo.dir, 'docs/adr/ADR-010-rejected.md'), '---\nid: ADR-010\ntitle: Rejected\nscope: technical\nstatus: accepted\nfiles: [PRODUCT.md]\n---\n# Hijacked\n', 'utf8');
    const rejRes = checkSpecDrift({ repoRoot: mutRepo.dir });
    assert.equal(rejRes.passed, false);
    assert.ok(rejRes.triggers.some((t) => t.type === 'ADR_MUTATION' && t.file === 'docs/adr/ADR-010-rejected.md'));

    git(mutRepo.dir, 'checkout', '--', 'docs/adr/ADR-010-rejected.md');
    fs.writeFileSync(path.join(mutRepo.dir, 'docs/adr/0011-legacy.md'), '---\nid: ADR-011\ntitle: Legacy\nscope: technical\nstatus: accepted\nfiles: [PRODUCT.md]\n---\n# Hijacked MADR\n', 'utf8');
    const madrRes = checkSpecDrift({ repoRoot: mutRepo.dir });
    assert.equal(madrRes.passed, false);
    assert.ok(madrRes.triggers.some((t) => t.type === 'ADR_MUTATION' && t.file === 'docs/adr/0011-legacy.md'));

    // Bug 10: package.json dependency key reordering is non-structural; OpenAPI YAML with mid-token # and block scalars validates cleanly
    const oapiRepo = createTempGitRepo();
    cleanups.push(oapiRepo.cleanup);
    fs.writeFileSync(path.join(oapiRepo.dir, 'package.json'), JSON.stringify({ name: 'o', dependencies: { b: '1.0.0', a: '2.0.0' } }, null, 2), 'utf8');
    git(oapiRepo.dir, 'add', 'package.json');
    git(oapiRepo.dir, 'commit', '-q', '-m', 'chore: base package.json');
    git(oapiRepo.dir, 'checkout', '-q', '-b', 'feat/sort-and-oapi', 'develop');
    fs.writeFileSync(path.join(oapiRepo.dir, 'package.json'), JSON.stringify({ name: 'o', dependencies: { a: '2.0.0', b: '1.0.0' } }, null, 2), 'utf8');
    assert.equal(checkSpecDrift({ repoRoot: oapiRepo.dir }).passed, true, 'key reordering in package.json dependencies must not raise DEPENDENCY_DRIFT');

    fs.mkdirSync(path.join(oapiRepo.dir, 'docs'), { recursive: true });
    fs.writeFileSync(
      path.join(oapiRepo.dir, 'docs/openapi.yaml'),
      [
        'openapi: 3.1.0',
        'info:',
        '  title: Demo',
        '  version: 1.0.0',
        '  description: |',
        '    Valid interval [0, 10) with "unbalanced quote in block scalar',
        'paths:',
        '  /items:',
        '    get:',
        '      parameters:',
        '        - name: tag',
        '          schema:',
        '            type: string',
        '            pattern: ^[0-9#]+$',
        '      responses:',
        '        "200":',
        '          description: ok'
      ].join('\n') + '\n',
      'utf8'
    );
    const oapiDrift = checkSpecDrift({ repoRoot: oapiRepo.dir });
    assert.equal(oapiDrift.triggers.some((t) => t.type === 'CONTRACT_PARSE_ERROR'), false, JSON.stringify(oapiDrift.triggers));
    assert.equal(oapiDrift.triggers.some((t) => t.type === 'API_CONTRACT_DRIFT'), true);
  });

  it('H3: first adoption with an empty starter .archlens/policy.json requires no architectural ADR, while non-empty or emptied existing policies trigger ARCHITECTURE_POLICY_DRIFT', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);

    git(dir, 'checkout', '-q', '-b', 'feat/first-adopt', 'develop');
    fs.mkdirSync(path.join(dir, '.agent'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.archlens'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.agent/sealit-config.json'),
      JSON.stringify({ version: '0.1.0', archlens: { enabled: true, policyPath: '.archlens/policy.json' }, modules: [{ name: 'root', path: '.', commands: {}, thresholds: {} }] }, null, 2),
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, '.archlens/policy.json'),
      JSON.stringify({ title: 'demo', src: '.', hierarchical: true, order: [], levels: [], omit: ['node_modules', '.git'] }, null, 2),
      'utf8'
    );
    const emptyRes = checkSpecDrift({ baseBranch: 'develop', repoRoot: dir });
    assert.equal(emptyRes.passed, true, `Empty starter policy on first adoption should not trigger drift: ${JSON.stringify(emptyRes.triggers)}`);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'chore: first adopt with empty policy');
    const commitCs = readChangeSet({ ...resolveRange({ baseBranch: 'develop', repoRoot: dir }), source: 'commit', repoRoot: dir });
    assert.equal(checkSpecDrift({ baseBranch: 'develop', changeSet: commitCs, repoRoot: dir }).passed, true);

    // Non-empty starter policy still requires an architectural ADR
    fs.writeFileSync(
      path.join(dir, '.archlens/policy.json'),
      JSON.stringify({ title: 'demo', src: 'src', hierarchical: true, order: ['core', 'adapters'], levels: [['src/core/**'], ['src/adapters/**']] }, null, 2),
      'utf8'
    );
    const nonEmptyRes = checkSpecDrift({ baseBranch: 'develop', repoRoot: dir });
    assert.equal(nonEmptyRes.passed, false);
    assert.ok(nonEmptyRes.triggers.some((t) => t.type === 'ARCHITECTURE_POLICY_DRIFT'));

    // Commit non-empty policy onto develop, then try emptying it on a branch -> MUST trigger ARCHITECTURE_POLICY_DRIFT!
    git(dir, 'checkout', '-f', '-q', 'develop');
    fs.mkdirSync(path.join(dir, '.agent'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.archlens'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.agent/sealit-config.json'),
      JSON.stringify({ version: '0.1.0', archlens: { enabled: true, policyPath: '.archlens/policy.json' }, modules: [{ name: 'root', path: '.', commands: {}, thresholds: {} }] }, null, 2),
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, '.archlens/policy.json'),
      JSON.stringify({ title: 'demo', src: 'src', hierarchical: true, order: ['core', 'adapters'], levels: [['src/core/**'], ['src/adapters/**']] }, null, 2),
      'utf8'
    );
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'chore: governed base policy');
    git(dir, 'checkout', '-q', '-b', 'feat/weaken-policy', 'develop');
    fs.writeFileSync(
      path.join(dir, '.archlens/policy.json'),
      JSON.stringify({ title: 'demo', src: '.', hierarchical: true, order: [], levels: [] }, null, 2),
      'utf8'
    );
    const weakened = checkSpecDrift({ baseBranch: 'develop', repoRoot: dir });
    assert.equal(weakened.passed, false, 'Weakening an existing non-empty policy to levels:[] must trigger ARCHITECTURE_POLICY_DRIFT');
    assert.ok(weakened.triggers.some((t) => t.type === 'ARCHITECTURE_POLICY_DRIFT'));
  });
});
