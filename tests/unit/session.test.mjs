import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTempGitRepo, git } from '../helpers/test-harness.mjs';
import { computeContentTreeSha, resolveRange } from '../../.agent/scripts/lib/git.mjs';
import {
  computeKernelDigest,
  computeTreeHash,
  readActiveSession,
  readGateCache,
  readSessionStore,
  writeActiveSession,
  writeGateCache
} from '../../.agent/scripts/lib/session.mjs';

const cleanups = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()();
});

describe('Ring 1: lib/session.mjs', () => {
  it('computeKernelDigest deterministically hashes sorted .mjs files and changes on any script edit (S3)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-kdigest-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'engine.mjs'), 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'lib/a.mjs'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'ignored\n', 'utf8');

    const d1 = computeKernelDigest(dir);
    assert.match(d1, /^[a-f0-9]{64}$/);
    assert.equal(computeKernelDigest(dir), d1);

    // Non-JS files do not change kernel digest
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'changed\n', 'utf8');
    assert.equal(computeKernelDigest(dir), d1);

    // Editing a nested .mjs file invalidates the digest immediately
    fs.writeFileSync(path.join(dir, 'lib/a.mjs'), 'export const a = 2;\n', 'utf8');
    const d2 = computeKernelDigest(dir);
    assert.notEqual(d2, d1);

    // Missing directory returns valid empty sha256 digest without throwing
    const emptyDigest = computeKernelDigest(path.join(dir, 'missing'));
    assert.match(emptyDigest, /^[a-f0-9]{64}$/);
    assert.notEqual(emptyDigest, d2);
  });

  it('readSessionStore, readActiveSession, and writeActiveSession handle empty, legacy, multi-session, and corrupt stores', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);
    git(dir, 'checkout', '-q', '-b', 'feat/s1', 'develop');

    assert.deepEqual(readSessionStore(dir), { activeSessionId: null, sessions: {} });
    assert.equal(readActiveSession(dir), null);

    // Empty file returns empty store
    fs.mkdirSync(path.join(dir, '.agent'), { recursive: true });
    const sessPath = path.join(dir, '.agent/.sealit-session.json');
    fs.writeFileSync(sessPath, '   \n', 'utf8');
    assert.deepEqual(readSessionStore(dir), { activeSessionId: null, sessions: {} });

    // Non-session JSON object falls back cleanly
    fs.writeFileSync(sessPath, '{"unrelated":true}\n', 'utf8');
    assert.deepEqual(readSessionStore(dir), { activeSessionId: null, sessions: {} });

    // Legacy single-session format normalizes ticket ID
    fs.writeFileSync(sessPath, JSON.stringify({ issueId: '#21', branch: 'feat/s1', active: true }), 'utf8');
    const legacy = readSessionStore(dir);
    assert.equal(legacy.activeSessionId, '21');
    assert.equal(readActiveSession(dir, 'feat/s1')?.issueId, '#21');

    // Multi-session write prefers activeSessionId on same branch and falls back to last active
    writeActiveSession(dir, (store) => {
      store.activeSessionId = '30';
      store.sessions = {
        '21': { issueId: '21', branch: 'feat/s1', active: true },
        '30': { issueId: '30', branch: 'feat/s1', active: true },
        '40': { issueId: '40', branch: 'feat/other', active: false }
      };
      return store;
    });
    assert.equal(readActiveSession(dir, 'feat/s1')?.issueId, '30');
    writeActiveSession(dir, (store) => { store.activeSessionId = '999'; return store; });
    assert.equal(readActiveSession(dir, 'feat/s1')?.issueId, '30');
    assert.equal(readActiveSession(dir, 'feat/other'), null);

    // Corrupt JSON throws SESSION_CORRUPT
    fs.writeFileSync(sessPath, '{not-json', 'utf8');
    assert.throws(() => readSessionStore(dir), (err) => err.code === 'SESSION_CORRUPT');
  });

  it('computeTreeHash incorporates kernelDigest and modulePolicy canonically, reuses precomputed git state, and writeGateCache locks safely', () => {
    const { dir, cleanup } = createTempGitRepo();
    cleanups.push(cleanup);
    const kDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-khash-'));
    cleanups.push(() => fs.rmSync(kDir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(kDir, 'sealit-engine.mjs'), 'export const v = 1;\n', 'utf8');

    git(dir, 'checkout', '-q', '-b', 'feat/cache-key', 'develop');
    fs.writeFileSync(path.join(dir, 'a.mjs'), 'export const a = 1;\n', 'utf8');
    git(dir, 'add', 'a.mjs');
    git(dir, 'commit', '-q', '-m', 'feat: add a');

    const polA = { commands: { test: 'npm test', lint: null }, thresholds: { diffCoverage: 85, mutationScore: 52 } };
    const polSameReordered = { thresholds: { mutationScore: 52, diffCoverage: 85 }, commands: { lint: null, test: 'npm test' } };
    const polRaised = { commands: { test: 'npm test', lint: null }, thresholds: { diffCoverage: 90, mutationScore: 52 } };

    const h1 = computeTreeHash({ repoRoot: dir, modulePath: '.', checkType: 'gate', baseBranch: 'develop', modulePolicy: polA, kernelDir: kDir });
    const hReordered = computeTreeHash({ repoRoot: dir, modulePath: '.', checkType: 'gate', baseBranch: 'develop', modulePolicy: polSameReordered, kernelDir: kDir });
    const hRaised = computeTreeHash({ repoRoot: dir, modulePath: '.', checkType: 'gate', baseBranch: 'develop', modulePolicy: polRaised, kernelDir: kDir });

    assert.equal(h1.cacheable, true);
    assert.equal(h1.hash, hReordered.hash, 'policy key ordering must be canonical');
    assert.notEqual(h1.hash, hRaised.hash, 'changing effective policy threshold must invalidate gate cache');

    // Precomputed { range, treeSha, cleanTree } produces byte-identical hash without re-spawning git
    const range = resolveRange({ baseBranch: 'develop', head: 'HEAD', repoRoot: dir });
    const treeSha = computeContentTreeSha(range.headSha, dir);
    const hPre = computeTreeHash({
      repoRoot: dir,
      modulePath: '.',
      checkType: 'gate',
      baseBranch: 'develop',
      modulePolicy: polA,
      kernelDir: kDir,
      precomputed: { range, treeSha, cleanTree: true }
    });
    assert.equal(hPre.cacheable, true);
    assert.equal(hPre.hash, h1.hash);

    // Mutating engine code in kernelDir invalidates computeTreeHash (S3)
    fs.writeFileSync(path.join(kDir, 'sealit-engine.mjs'), 'export const v = 2;\n', 'utf8');
    const hEngineChanged = computeTreeHash({ repoRoot: dir, modulePath: '.', checkType: 'gate', baseBranch: 'develop', modulePolicy: polA, kernelDir: kDir });
    assert.notEqual(hEngineChanged.hash, h1.hash);

    // Gate cache read/write + corrupt recovery + empty hash guard
    assert.equal(readGateCache(dir, 'root', ''), null);
    assert.equal(readGateCache(dir, 'root', h1.hash), null);
    writeGateCache(dir, 'root', '', { passed: true });
    writeGateCache(dir, 'root', h1.hash, { passed: true, diffCoveragePct: 92 });
    const cached = readGateCache(dir, 'root', h1.hash);
    assert.equal(cached.passed, true);
    assert.equal(cached.diffCoveragePct, 92);
    assert.ok(cached.cachedAt);

    const cacheFile = path.join(dir, '.agent/.cache/gate-cache.json');
    fs.writeFileSync(cacheFile, '{corrupt', 'utf8');
    assert.equal(readGateCache(dir, 'root', h1.hash), null);
    writeGateCache(dir, 'root', hRaised.hash, { passed: true, diffCoveragePct: 95 });
    assert.equal(readGateCache(dir, 'root', hRaised.hash)?.diffCoveragePct, 95);

    // Gate cache evicts oldest entries beyond 200-entry cap
    const bigCache = {};
    for (let i = 0; i < 205; i++) bigCache[`root:h${i}`] = { passed: true, cachedAt: new Date(1700000000000 + i * 1000).toISOString() };
    fs.writeFileSync(cacheFile, JSON.stringify({ entries: bigCache }), 'utf8');
    writeGateCache(dir, 'root', 'newest-hash', { passed: true });
    const pruned = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    assert.equal(Object.keys(pruned.entries).length, 200);
    assert.equal(Boolean(pruned.entries['root:newest-hash']), true);
    assert.equal(Boolean(pruned.entries['root:h0']), false);
  });

  it('v0.4.0: computeTreeHash reuses identical hash across audit-only receipt commits and protected-branch merge commits while runGate rejects git-tracked gate-cache.json', async () => {
    const { runGate } = await import('../../.agent/scripts/lib/measure.mjs');
    const { dir, cleanup } = createTempGitRepo({ withDevelop: true });
    cleanups.push(cleanup);

    fs.mkdirSync(path.join(dir, '.agent'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.agent/sealit-config.json'),
      JSON.stringify({
        version: '0.1.0',
        archlens: { enabled: false, policyPath: '.archlens/policy.json' },
        modules: [{ name: 'root', path: '.', commands: {}, thresholds: { diffCoverage: null, mutationScore: null } }],
        exemptions: []
      }, null, 2) + '\n',
      'utf8'
    );
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'chore: baseline');
    git(dir, 'branch', '-f', 'main', 'develop');

    const pol = { commands: { test: 'npm test' }, thresholds: { diffCoverage: 85, mutationScore: 80 } };
    git(dir, 'checkout', '-q', '-b', 'feat/tree-reuse', 'develop');
    fs.writeFileSync(path.join(dir, 'app.mjs'), 'export const x = 1;\n', 'utf8');
    git(dir, 'add', 'app.mjs');
    git(dir, 'commit', '-qm', 'feat: add app');
    const hBeforeReceipt = computeTreeHash({ repoRoot: dir, modulePath: '.', checkType: 'gate', baseBranch: 'develop', modulePolicy: pol });
    assert.equal(hBeforeReceipt.cacheable, true);

    // 1. Audit-only receipt commit changes headSha, NOT content tree -> computeTreeHash MUST match!
    fs.mkdirSync(path.join(dir, 'docs/audit/records/2027/01'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'docs/audit/records/2027/01/20270101T000000000Z-receipt-11223344.json'), '{"ok":true}\n', 'utf8');
    git(dir, 'add', 'docs/audit/records');
    git(dir, 'commit', '-qm', 'chore(audit): seal receipt');
    const hAfterReceipt = computeTreeHash({ repoRoot: dir, modulePath: '.', checkType: 'gate', baseBranch: 'develop', modulePolicy: pol });
    assert.equal(hAfterReceipt.hash, hBeforeReceipt.hash, 'Audit-only receipt commit must preserve computeTreeHash');

    // 2. Merging feat/tree-reuse -> develop and opening develop -> main PR (or merging into main) preserves (baseTreeSha, treeSha) -> computeTreeHash MUST match!
    git(dir, 'checkout', '-q', 'develop');
    git(dir, 'merge', '--no-ff', '-qm', 'Merge feat/tree-reuse', 'feat/tree-reuse');
    const hOnDevelop = computeTreeHash({ repoRoot: dir, modulePath: '.', checkType: 'gate', baseBranch: 'main', modulePolicy: pol });
    assert.equal(hOnDevelop.hash, hBeforeReceipt.hash, 'develop push against main with identical trees must reuse computeTreeHash');

    git(dir, 'checkout', '-q', 'main');
    git(dir, 'merge', '--no-ff', '-qm', 'Release to main', 'develop');
    const hOnMain = computeTreeHash({ repoRoot: dir, modulePath: '.', checkType: 'gate', modulePolicy: pol });
    assert.equal(hOnMain.hash, hBeforeReceipt.hash, 'main merge commit with identical base/head content trees must reuse computeTreeHash');

    // 3. Changing source content invalidates immediately
    git(dir, 'checkout', '-q', '-b', 'feat/changed', 'main');
    fs.writeFileSync(path.join(dir, 'app.mjs'), 'export const x = 2;\n', 'utf8');
    git(dir, 'add', 'app.mjs');
    git(dir, 'commit', '-qm', 'feat: edit app');
    const hEdited = computeTreeHash({ repoRoot: dir, modulePath: '.', checkType: 'gate', baseBranch: 'main', modulePolicy: pol });
    assert.notEqual(hEdited.hash, hBeforeReceipt.hash);

    // 4. Security: git-tracked .agent/.cache/gate-cache.json is ignored by readGateCache and rejected fail-closed by runGate!
    writeGateCache(dir, 'root', hEdited.hash, { passed: true, diffCoveragePct: 100, mutationPct: 100 });
    assert.equal(readGateCache(dir, 'root', hEdited.hash)?.passed, true);
    git(dir, 'add', '-f', '.agent/.cache/gate-cache.json');
    git(dir, 'commit', '-qm', 'evil: commit poisoned gate-cache.json');
    assert.equal(readGateCache(dir, 'root', hEdited.hash), null, 'Git-tracked gate-cache.json must never be trusted');
    const poisonedGate = runGate(dir, { baseBranch: 'main' });
    assert.equal(poisonedGate.passed, false);
    assert.match(poisonedGate.reason || '', /gate-cache\.json/i);

    // BLK-06a: Symlinked .agent/.cache/gate-cache.json is also rejected fail-closed!
    git(dir, 'rm', '-q', '-f', '.agent/.cache/gate-cache.json');
    git(dir, 'commit', '-qm', 'chore: remove tracked cache');
    const extCache = path.join(os.tmpdir(), `sealit-ext-cache-${process.pid}.json`);
    cleanups.push(() => fs.rmSync(extCache, { force: true }));
    fs.writeFileSync(extCache, JSON.stringify({ entries: { [`root:${hEdited.hash}`]: { passed: true } } }), 'utf8');
    fs.mkdirSync(path.join(dir, '.agent/.cache'), { recursive: true });
    fs.symlinkSync(extCache, path.join(dir, '.agent/.cache/gate-cache.json'));
    assert.equal(readGateCache(dir, 'root', hEdited.hash), null, 'Symlinked gate-cache.json must be rejected');

    // readEffectiveRepoLevel monotonic & fail-closed boundaries
    const { isTrackedGateCache, readEffectiveRepoLevel } = await import('../../.agent/scripts/lib/session.mjs');
    assert.equal(isTrackedGateCache(dir), false);

    // Non-git Level 0 repo (sealit-check.yml without config) -> 0; without either -> 3
    const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-nongit-lvl-'));
    cleanups.push(() => fs.rmSync(nonGit, { recursive: true, force: true }));
    assert.equal(readEffectiveRepoLevel(nonGit), 3);
    fs.mkdirSync(path.join(nonGit, '.github/workflows'), { recursive: true });
    fs.writeFileSync(path.join(nonGit, '.github/workflows/sealit-check.yml'), 'name: Check\n', 'utf8');
    assert.equal(readEffectiveRepoLevel(nonGit), 0);

    // Malformed JSON or out-of-range level in config fails closed as Level 3
    fs.mkdirSync(path.join(nonGit, '.agent'), { recursive: true });
    fs.writeFileSync(path.join(nonGit, '.agent/sealit-config.json'), '{corrupt', 'utf8');
    assert.equal(readEffectiveRepoLevel(nonGit), 3);
    fs.writeFileSync(path.join(nonGit, '.agent/sealit-config.json'), '{"level":99}', 'utf8');
    assert.equal(readEffectiveRepoLevel(nonGit), 3);
    fs.writeFileSync(path.join(nonGit, '.agent/sealit-config.json'), '{"level":1}', 'utf8');
    assert.equal(readEffectiveRepoLevel(nonGit), 1);

    // Git Level 0 repo returns 0; monotonic base=2 + worktree=1 returns 2
    const l0Git = createTempGitRepo({ withDevelop: false });
    cleanups.push(l0Git.cleanup);
    fs.mkdirSync(path.join(l0Git.dir, '.github/workflows'), { recursive: true });
    fs.writeFileSync(path.join(l0Git.dir, '.github/workflows/sealit-check.yml'), 'name: Check\n', 'utf8');
    git(l0Git.dir, 'add', '-A');
    git(l0Git.dir, 'commit', '-qm', 'chore: l0');
    assert.equal(readEffectiveRepoLevel(l0Git.dir), 0);
    fs.mkdirSync(path.join(l0Git.dir, '.agent'), { recursive: true });
    fs.writeFileSync(path.join(l0Git.dir, '.agent/sealit-config.json'), '{"level":2}\n', 'utf8');
    git(l0Git.dir, 'add', '-A');
    git(l0Git.dir, 'commit', '-qm', 'chore: l2');
    git(l0Git.dir, 'checkout', '-q', '-b', 'feat/try-down');
    fs.writeFileSync(path.join(l0Git.dir, '.agent/sealit-config.json'), '{"level":1}\n', 'utf8');
    assert.equal(readEffectiveRepoLevel(l0Git.dir, { baseBranch: 'main' }), 2);
  });
});
