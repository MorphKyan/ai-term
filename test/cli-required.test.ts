import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('CLI checks batch and call arguments before reading files or starting a daemon', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'bridge-required-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const missing = path.join(root, 'missing.json');
  for (const [required, ...args] of [
    ['ASSET', 'subshell-batch', '--commands-file', missing],
    ['ASSET', 'subshell-batch', '  ', '--commands-file', missing],
    ['--commands-file', 'subshell-batch', 'fixture'],
    ['--commands-file', 'subshell-batch', 'fixture', '--commands-file='],
    ['无法读取', 'subshell-batch', 'fixture', '--commands-file', missing],
    ['仅接受一个 ASSET', 'subshell-batch', 'fixture', 'extra', '--commands-file', missing],
    ['ACTION', 'call'],
    ['ACTION', 'call', '--args-file', missing],
    ['ACTION', 'call', '  ', '--args-file', missing],
  ]) {
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
      env: { ...process.env, BASTION_BRIDGE_HOME: root },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(child.status, 1, child.stderr);
    assert.equal(child.stdout, '');
    assert.deepEqual(readdirSync(root), []);
    const { error } = JSON.parse(child.stderr);
    assert.equal(error.code, 'INVALID_REQUEST');
    assert.ok(error.message.includes(required), child.stderr);
    assert.doesNotMatch(child.stderr, /missing\.json|extra/);
  }
});

test('CLI rejects invalid execution inputs locally and checks the required lease first', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'bridge-exec-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lease = ['--lease', '00000000-0000-4000-8000-000000000001'];
  for (const [expected, ...args] of [
    ['LEASE_REQUIRED', 'exec'],
    ['LEASE_REQUIRED', 'exec', 'fixture', 'echo', 'trailing'],
    ['COMMAND', 'exec', 'fixture', 'echo', 'trailing', ...lease],
    ['COMMAND', 'subshell-exec', 'fixture', 'echo', 'trailing'],
    ['TEXT', 'send', 'fixture', 'echo', 'trailing', '--submit', ...lease],
    ['ASSET', 'exec', ...lease],
    ['ASSET', 'exec', '192.0.2.1', 'true', ...lease],
    ['COMMAND', 'exec', 'fixture~logs', ...lease],
    ['COMMAND', 'exec', 'fixture', '', ...lease],
    ['ASSET', 'subshell-exec'],
    ['ASSET', 'subshell-exec', 'bad~key~extra', 'true'],
    ['COMMAND', 'subshell-exec', '192.0.2.1'],
    ['COMMAND', 'subshell-exec', 'fixture', ''],
  ]) {
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
      env: { ...process.env, BASTION_BRIDGE_HOME: root },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(child.status, 1, child.stderr);
    assert.equal(child.stdout, '');
    assert.deepEqual(readdirSync(root), []);
    const { error } = JSON.parse(child.stderr);
    if (expected === 'LEASE_REQUIRED') assert.equal(error.code, expected);
    else {
      assert.equal(error.code, 'INVALID_REQUEST');
      assert.ok(error.message.includes(expected), child.stderr);
      assert.doesNotMatch(child.stderr, /trailing/);
    }
  }
});

test('CLI identifies invalid batch entries without echoing content or starting a daemon', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'bridge-batch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'batch.json');
  for (const [commands, expected] of [
    ['["fixture-content",]', '--commands-file 不是有效的 JSON'],
    [[], 'JSON 数组'],
    [Array(101).fill('fixture-content'), 'JSON 数组'],
    [['true', 'fixture-content\0'], '第 2 条'],
    [[{ command: 'fixture-content' }], '第 1 条'],
  ] as const) {
    writeFileSync(file, typeof commands === 'string' ? commands : JSON.stringify(commands));
    const child = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'src/cli.ts', 'subshell-batch', 'fixture', '--commands-file', file],
      { env: { ...process.env, BASTION_BRIDGE_HOME: root }, encoding: 'utf8', timeout: 10000 },
    );
    assert.equal(child.status, 1, child.stderr);
    assert.equal(child.stdout, '');
    assert.deepEqual(readdirSync(root), ['batch.json']);
    const { error } = JSON.parse(child.stderr);
    assert.equal(error.code, 'INVALID_REQUEST');
    assert.ok(error.message.includes(expected), child.stderr);
    assert.doesNotMatch(child.stderr, /fixture-content/);
  }
});

test('CLI distinguishes config import mistakes from exports without starting a daemon', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'bridge-config-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'fixture.json');
  writeFileSync(file, '{"name":"fixture-content",}');
  for (const [code, message, ...args] of [
    ['INVALID_REQUEST', '--config-file FILE', file],
    ['INVALID_REQUEST', '--config-file FILE', '--config-file='],
    ['INVALID_REQUEST', '--config-file FILE', '--config-file', '  '],
    ['INVALID_REQUEST', '无法读取', '--config-file', path.join(root, 'missing.json')],
    ['INVALID_CONFIG', 'JSON', '--config-file', file],
  ]) {
    const child = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'src/cli.ts', 'config', ...args],
      { env: { ...process.env, BASTION_BRIDGE_HOME: root }, encoding: 'utf8', timeout: 10000 },
    );
    assert.equal(child.status, 1, child.stderr);
    assert.equal(child.stdout, '');
    assert.deepEqual(readdirSync(root), ['fixture.json']);
    const { error } = JSON.parse(child.stderr);
    assert.equal(error.code, code);
    assert.ok(error.message.includes(message), child.stderr);
    assert.doesNotMatch(child.stderr, /fixture-content|fixture\.json|missing\.json/);
  }
});

test('CLI call never silently drops a supplied argument file or reveals its contents', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'bridge-call-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'fixture.json');
  for (const [message, content, ...args] of [
    ['--args-file FILE', '{}', file],
    ['--args-file FILE', '{}', '--args-file='],
    ['无法读取', '{}', '--args-file', path.join(root, 'missing.json')],
    ['不是有效的 JSON', '{"fixture-content":}', '--args-file', file],
    ['JSON 对象', '["fixture-content"]', '--args-file', file],
    ['JSON 对象', 'null', '--args-file', file],
  ]) {
    writeFileSync(file, content);
    const child = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'src/cli.ts', 'call', 'list', ...args],
      {
        env: { ...process.env, BASTION_BRIDGE_HOME: root },
        encoding: 'utf8',
        timeout: 10000,
      },
    );
    assert.equal(child.status, 1, child.stderr);
    assert.equal(child.stdout, '');
    assert.deepEqual(readdirSync(root), ['fixture.json']);
    const { error } = JSON.parse(child.stderr);
    assert.equal(error.code, 'INVALID_REQUEST');
    assert.ok(error.message.includes(message), child.stderr);
    assert.doesNotMatch(child.stderr, /fixture-content|missing\.json/);
  }
});
