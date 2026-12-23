import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertNoSymlinkAncestors,
  fileExists,
  globSegmentToRegex,
  normalizeTicketId,
  parseCommandArgv,
  parseEnvFile,
  parseTicketId,
  readFileSafe,
  resolveInsideRepo,
  resolveWindowsNodeBin,
  runConfiguredCommand,
  sameShaPrefix,
  stableJson,
  withFileLock,
  writeFileAtomic
} from '../../.agent/scripts/lib/io.mjs';

const cleanups = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()();
});

function makeTmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sealit-io-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('Ring 0: lib/io.mjs — Safe I/O, Lockfile, .env & Shell-Free Command Execution', () => {
  it('handles fileExists, readFileSafe, ticket IDs, and sameShaPrefix edge cases', () => {
    const dir = makeTmpDir();
    const f = path.join(dir, 'sample.txt');
    assert.equal(fileExists(f), false);
    assert.equal(readFileSafe(f), null);
    fs.writeFileSync(f, 'hello', 'utf8');
    assert.equal(fileExists(f), true);
    assert.equal(readFileSafe(f), 'hello');

    assert.equal(normalizeTicketId(null), null);
    assert.equal(normalizeTicketId(''), null);
    assert.equal(normalizeTicketId('N/A'), null);
    assert.equal(normalizeTicketId('#N/A'), null);
    assert.equal(normalizeTicketId('  #42  '), '42');
    assert.equal(normalizeTicketId('L-21'), 'L-21');

    assert.equal(parseTicketId(null), null);
    assert.equal(parseTicketId('#42'), 42);
    assert.equal(parseTicketId('L-21'), 'L-21');

    assert.equal(sameShaPrefix('HEAD', '1234567'), false);
    assert.equal(sameShaPrefix('123456', '1234567890'), false);
    assert.equal(sameShaPrefix('abcdef1', 'abcdef1234567890'), true);
    assert.equal(sameShaPrefix('abcdef1234567890', 'abcdef1'), true);
    assert.equal(sameShaPrefix('abcdef1', '9999999'), false);
  });

  it('blocks path traversal and symlink escapes in assertNoSymlinkAncestors & resolveInsideRepo', () => {
    const dir = makeTmpDir();
    const outside = makeTmpDir();

    assert.equal(resolveInsideRepo(dir, 'nested/file.txt'), path.join(dir, 'nested/file.txt'));
    assert.throws(() => resolveInsideRepo(dir, ''), (e) => e.code === 'OUTSIDE_REPO_PATH');
    assert.throws(() => resolveInsideRepo(dir, '../escape.txt'), (e) => e.code === 'OUTSIDE_REPO_PATH');
    assert.throws(() => assertNoSymlinkAncestors(dir, path.join(outside, 'x')), (e) => e.code === 'OUTSIDE_REPO_PATH');

    const linkDir = path.join(dir, 'sym');
    fs.symlinkSync(outside, linkDir);
    assert.throws(() => resolveInsideRepo(dir, 'sym/file.txt'), (e) => e.code === 'OUTSIDE_REPO_PATH');
    assert.throws(() => assertNoSymlinkAncestors(dir, linkDir), (e) => e.code === 'OUTSIDE_REPO_PATH');
  });

  it('writes atomically, preserves modes, replaces symlinks, and enforces lockfile exclusivity + stale reclaim', () => {
    const dir = makeTmpDir();
    const outside = makeTmpDir();
    const outFile = path.join(outside, 'target.txt');
    fs.writeFileSync(outFile, 'original', 'utf8');

    const target = path.join(dir, 'sub/secret.key');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.symlinkSync(outFile, target);

    writeFileAtomic(target, 'new-secret', 0o600);
    assert.equal(fs.lstatSync(target).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(target, 'utf8'), 'new-secret');
    assert.equal(fs.readFileSync(outFile, 'utf8'), 'original');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(target).mode & 0o777, 0o600);
    }

    // Buffer write
    writeFileAtomic(target, Buffer.from('buf-data'), 0o644);
    assert.equal(fs.readFileSync(target, 'utf8'), 'buf-data');

    // Lockfile normal acquire + release
    const lockPath = path.join(dir, 'locks/test.lock');
    const val = withFileLock(lockPath, () => {
      assert.equal(fileExists(lockPath), true);
      return 123;
    });
    assert.equal(val, 123);
    assert.equal(fileExists(lockPath), false);

    // Reclaims dead-PID stale lock automatically
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, createdAt: Date.now() }), 'utf8');
    assert.equal(withFileLock(lockPath, () => 'reclaimed'), 'reclaimed');

    // Reclaims corrupted stale lock by mtime
    fs.writeFileSync(lockPath, 'not-json', 'utf8');
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, oldTime, oldTime);
    assert.equal(withFileLock(lockPath, () => 'reclaimed-corrupt', { staleMs: 1000 }), 'reclaimed-corrupt');

    // Live lock times out cleanly with FILE_LOCK_TIMEOUT even when older than staleMs (Bug 13: no live-holder eviction)
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() - 120_000 }), 'utf8');
    assert.throws(
      () => withFileLock(lockPath, () => 'never', { timeoutMs: 40, staleMs: 1000 }),
      (e) => e.code === 'FILE_LOCK_TIMEOUT'
    );
    fs.unlinkSync(lockPath);

    // Dead-PID .reclaim lock is reclaimed immediately without waiting 5000ms (Bug 13)
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, createdAt: Date.now() }), 'utf8');
    fs.writeFileSync(`${lockPath}.reclaim`, '99999999', 'utf8');
    assert.equal(withFileLock(lockPath, () => 'reclaimed-dead-reclaim', { timeoutMs: 300 }), 'reclaimed-dead-reclaim');
  });

  it('parses .env files accurately (quotes, export prefix, inline comments, CRLF)', () => {
    const dir = makeTmpDir();
    assert.deepEqual(parseEnvFile(dir), {});

    fs.writeFileSync(
      path.join(dir, '.env'),
      [
        '# leading comment',
        'INVALID_LINE_NO_EQ',
        'export FOO="bar baz"',
        "SINGLE='hello # not comment'",
        'PLAIN=value # trailing comment',
        'EMPTY_VAL=',
        '=missing_key'
      ].join('\r\n'),
      'utf8'
    );

    assert.deepEqual(parseEnvFile(dir), {
      FOO: 'bar baz',
      SINGLE: 'hello # not comment',
      PLAIN: 'value',
      EMPTY_VAL: ''
    });
  });

  it('parses shell-free argv commands, rejects shell operators, and strips nested test env vars', () => {
    assert.deepEqual(parseCommandArgv(['node', '-e', '1']), { file: 'node', args: ['-e', '1'] });
    assert.deepEqual(parseCommandArgv('C:\\hostedtoolcache\\windows\\node\\node.exe tests\\app.test.mjs', { platform: 'win32' }), {
      file: 'C:\\hostedtoolcache\\windows\\node\\node.exe',
      args: ['tests\\app.test.mjs']
    });
    assert.deepEqual(parseCommandArgv('node -e "hello \\"world\\"" \'a b\' foo\\ bar', { platform: 'linux' }), {
      file: 'node',
      args: ['-e', 'hello "world"', 'a b', 'foo bar']
    });

    for (const bad of [
      '',
      '   ',
      [],
      ['  '],
      'echo a; rm -rf /',
      'echo a | cat',
      'echo a && echo b',
      'echo a > out.txt',
      'echo `whoami`',
      'echo $(whoami)',
      'echo "hi $(whoami)"',
      'echo "hi `whoami`"',
      'echo "unterminated',
      "echo 'unterminated",
      'sh -c "echo hi"',
      '/bin/bash -lc "true"',
      'zsh -c "true"',
      'cmd.exe /c dir',
      'powershell -Command ls',
      'env FOO=1 sh -c "true"',
      'env -u FOO sh -c "true"',
      'env -iu FOO sh -c "true"',
      'env -C /tmp bash -c "true"',
      'env env bash -c "true"',
      'env env env env env env env env sh -c "true"',
      'env -S "sh -c true"',
      'env -iS "sh -c true"',
      'nohup sh -c "true"',
      'timeout 5 sh -c "true"',
      'timeout -- 5 sh -c "true"',
      ['C:\\Windows\\System32\\cmd.exe', '/c', 'dir'],
      'C:/Windows/System32/cmd.exe /c dir',
      ['/usr/bin/env', 'bash', '-c', 'true'],
      ['node', 'bad\narg'],
      'node -e "a\nb"'
    ]) {
      assert.throws(() => parseCommandArgv(bad), `Expected parseCommandArgv to reject: ${JSON.stringify(bad)}`);
    }

    // Windows .cmd shim resolution maps node_modules/.bin/* and npm to direct node execution
    const winDir = makeTmpDir();
    fs.mkdirSync(path.join(winDir, 'node_modules/.bin'), { recursive: true });
    fs.mkdirSync(path.join(winDir, 'node_modules/vitest'), { recursive: true });
    const fakeEntry = path.join(winDir, 'node_modules/vitest/vitest.mjs');
    fs.writeFileSync(fakeEntry, 'export {};\n', 'utf8');
    fs.writeFileSync(path.join(winDir, 'node_modules/.bin/vitest.cmd'), '@"%dp0%\\..\\vitest\\vitest.mjs" %*\r\n', 'utf8');
    const resolvedBin = resolveWindowsNodeBin('./node_modules/.bin/vitest', ['run'], winDir, 'win32');
    assert.equal(resolvedBin.file, process.execPath);
    assert.equal(resolvedBin.args[0], fakeEntry);
    assert.equal(resolvedBin.args[1], 'run');
    assert.deepEqual(resolveWindowsNodeBin('plain-bin', ['--ok'], winDir, 'win32'), { file: 'plain-bin', args: ['--ok'] });
    const fakeNpm = path.join(winDir, 'npm-cli.js');
    fs.writeFileSync(fakeNpm, 'export {};\n', 'utf8');
    const prevNpmExec = process.env.npm_execpath;
    process.env.npm_execpath = fakeNpm;
    try {
      const resolvedNpm = resolveWindowsNodeBin('npm', ['test'], winDir, 'win32');
      assert.equal(resolvedNpm.file, process.execPath);
      assert.deepEqual(resolvedNpm.args, [fakeNpm, 'test']);
      process.env.npm_execpath = fakeEntry;
      assert.deepEqual(resolveWindowsNodeBin('npm', ['test'], winDir, 'win32', path.join(winDir, 'node.exe')), { file: 'npm', args: ['test'] });
      // pnpm.cjs must NOT match npm_execpath; bundled node_modules/npm/bin/npm-cli.js beside execPath resolves when npm_execpath is unset
      const fakePnpm = path.join(winDir, 'pnpm.cjs');
      fs.writeFileSync(fakePnpm, 'export {};\n', 'utf8');
      process.env.npm_execpath = fakePnpm;
      const bundledNpm = path.join(winDir, 'node_modules/npm/bin/npm-cli.js');
      fs.mkdirSync(path.dirname(bundledNpm), { recursive: true });
      fs.writeFileSync(bundledNpm, 'export {};\n', 'utf8');
      const winNode = path.join(winDir, 'node.exe');
      const fallbackNpm = resolveWindowsNodeBin('npm', ['test'], winDir, 'win32', winNode);
      assert.equal(fallbackNpm.file, winNode);
      assert.deepEqual(fallbackNpm.args, [bundledNpm, 'test']);
      delete process.env.npm_execpath;
      assert.deepEqual(resolveWindowsNodeBin('npm', ['run', 'lint'], winDir, 'win32', winNode), { file: winNode, args: [bundledNpm, 'run', 'lint'] });
    } finally {
      if (prevNpmExec === undefined) delete process.env.npm_execpath;
      else process.env.npm_execpath = prevNpmExec;
    }

    // withFileLock preserves ownership token if another holder replaces the lockfile and rejects symlink locks
    const lockDir = makeTmpDir();
    const lockFile = path.join(lockDir, 'owner.lock');
    withFileLock(lockFile, () => {
      fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, token: 'other-holder', createdAt: Date.now() }), 'utf8');
    });
    assert.equal(fs.existsSync(lockFile), true, 'lock held by another token must not be unlinked by previous holder');
    fs.unlinkSync(lockFile);

    const out = runConfiguredCommand([process.execPath, '-e', 'process.stdout.write(JSON.stringify({ ctx: process.env.NODE_TEST_CONTEXT || null }))'], {
      encoding: 'utf8'
    });
    assert.deepEqual(JSON.parse(out), { ctx: null });

    // Bug 1: env -- KEY=VAL sh and env -uFOOa sh must both be rejected by INV-04
    assert.throws(() => runConfiguredCommand(['env', '--', 'FOO=1', 'sh', '-c', 'id']), /Refusing shell interpreter/);
    assert.throws(() => runConfiguredCommand(['env', '-uFOOa', 'sh', '-c', 'id']), /Refusing shell interpreter/);
    assert.throws(() => runConfiguredCommand(['env', '-iu', 'FOO', 'sh', '-c', 'id']), /Refusing shell interpreter/);
    assert.throws(() => runConfiguredCommand(['env', '-iS', 'sh -c id']), /Refusing 'env -S'/);
    assert.throws(() => runConfiguredCommand(['env', '-uS', 'sh', '-c', 'id']), /Refusing shell interpreter/);
    assert.throws(() => runConfiguredCommand(['env', '-', 'sh', '-c', 'id']), /Refusing shell interpreter/);
    assert.throws(() => runConfiguredCommand(['env', '--ignore-signal', 'sh', '-c', 'id']), /Refusing shell interpreter/);
  });

  it('serializes stableJson deterministically and converts glob segments to regexes', () => {
    assert.equal(stableJson({ b: 2, a: [1, { d: 4, c: 3 }] }), stableJson({ a: [1, { c: 3, d: 4 }], b: 2 }));
    assert.equal(stableJson(undefined), 'null');
    assert.equal(new RegExp(`^${globSegmentToRegex('src/**/*.mjs')}$`).test('src/a/b/c.mjs'), true);
    assert.equal(new RegExp(`^${globSegmentToRegex('src/*.mjs')}$`).test('src/a/b.mjs'), false);
    assert.equal(new RegExp(`^${globSegmentToRegex('foo?.txt')}$`).test('foo1.txt'), true);
    assert.equal(new RegExp(`^${globSegmentToRegex('foo?.txt')}$`).test('fo.txt'), false);
    assert.equal(new RegExp(`^${globSegmentToRegex('a+b(1).js')}$`).test('a+b(1).js'), true);
  });
});
