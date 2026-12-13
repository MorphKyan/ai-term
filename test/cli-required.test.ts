import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('CLI checks file arguments before reading files or starting a daemon', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'bridge-required-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const missing = path.join(root, 'missing.json');
  for (const [required, ...args] of [
    [
      '--commands-file 只能指定一次',
      'subshell-batch',
      'fixture',
      '--commands-file',
      missing,
      '--commands-file=extra',
    ],
    ['--args-file 只能指定一次', 'call', 'list', '--args-file=extra', '--args-file', missing],
    ['--config-file 只能指定一次', 'config', '--config-file', missing, '--config-file=extra'],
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
      timeout: 30000,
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
    ['--cwd 不能为空', 'exec', 'fixture', 'true', '--cwd=', ...lease],
    ['--cwd 只能指定一次', 'subshell-exec', 'fixture', 'true', '--cwd=/trailing', '--cwd', '/tmp'],
    ['--cwd 仅用于', 'send', 'fixture', 'true', '--submit', '--cwd=/trailing', ...lease],
    ['--lease 仅用于', 'watch', 'fixture', ...lease],
    ['--lease 仅用于', 'takeover', 'fixture', ...lease],
    ['--lease 仅用于', 'result', 'fixture', ...lease],
    ['LEASE_REQUIRED', 'key', 'fixture', 'unsupported'],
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

test('CLI checks batch requests offline without echoing commands or starting a daemon', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'bridge-batch-check-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'batch.json');
  function check(commands: unknown, ...args: string[]) {
    writeFileSync(file, JSON.stringify(commands));
    const child = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        'src/cli.ts',
        'subshell-batch',
        'fixture',
        '--commands-file',
        file,
        '--check',
        ...args,
      ],
      { env: { ...process.env, BASTION_BRIDGE_HOME: root }, encoding: 'utf8', timeout: 10000 },
    );
    assert.deepEqual(readdirSync(root), ['batch.json']);
    assert.doesNotMatch(child.stdout + child.stderr, /fixture-content|batch\.json/);
    return child;
  }
  const emptyDir = check(['true'], '--cwd=');
  assert.equal(emptyDir.status, 1);
  assert.match(JSON.parse(emptyDir.stderr).error.message, /--cwd 不能为空/);
  const valid = check(['true', 'fixture-content'], '--wait-ms', '0', '--cwd', '/fixture dir');
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(valid.stderr, '');
  assert.deepEqual(JSON.parse(valid.stdout), { valid: true, commands: 2 });
  const invalid = check(['true', 'fixture-content\0']);
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, '');
  assert.match(JSON.parse(invalid.stderr).error.message, /第 2 条/);
  const duplicate = check(['true'], '--request-id=fixture-content', '--request-id', 'second');
  assert.equal(duplicate.status, 1);
  assert.match(JSON.parse(duplicate.stderr).error.message, /--request-id 只能指定一次/);
  const badRequest = check(['true'], '--request-id=');
  assert.equal(badRequest.status, 1);
  assert.equal(JSON.parse(badRequest.stderr).error.code, 'INVALID_REQUEST');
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

test('CLI checks bare configs and snapshots offline without writing state or revealing values', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'bridge-check-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'fixture.json');
  const asset = { name: 'private-name', ip: '192.0.2.1', bastion: 'demo' };
  const config = {
    port: 8765,
    leaseSeconds: 300,
    assets: [asset],
    bastions: [{ id: 'demo', name: 'Demo', host: '192.0.2.2' }],
  };
  function check(input: unknown, ...args: string[]) {
    writeFileSync(file, JSON.stringify(input));
    const child = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'src/cli.ts', ...args, '--check'],
      {
        env: { ...process.env, BASTION_BRIDGE_HOME: root },
        encoding: 'utf8',
        timeout: 10000,
      },
    );
    assert.deepEqual(readdirSync(root), ['fixture.json']);
    assert.doesNotMatch(child.stdout + child.stderr, /private-name|192\.0\.2|fixture\.json/);
    return child;
  }
  const args = ['config', '--config-file', file];
  const revision = 'a'.repeat(64);
  const snapshot = { config, configRevision: revision };
  for (const input of [config, snapshot]) {
    const child = check(input, ...args);
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), { valid: true, assets: 1, bastions: 1 });
  }
  const other = 'b'.repeat(64);
  for (const flags of [
    ['--config-revision', other, '--config-revision', revision],
    ['--config-revision=' + other, '--config-revision=' + revision],
    ['--config-revision', revision, '--config-revision=' + other],
  ]) {
    const child = check(snapshot, ...args, ...flags);
    assert.equal(child.status, 1);
    assert.equal(child.stdout, '');
    assert.equal(JSON.parse(child.stderr).error.code, 'INVALID_REQUEST');
    assert.match(child.stderr, /--config-revision 只能指定一次/);
    assert.doesNotMatch(child.stderr, /[a-f0-9]{64}/);
  }
  const malformed = check(snapshot, ...args, '--config-revision', 'invalid');
  assert.equal(JSON.parse(malformed.stderr).error.code, 'INVALID_REQUEST');
  const broken = check({ config, configRevision: 42 }, ...args);
  assert.equal(JSON.parse(broken.stderr).error.code, 'INVALID_CONFIG');
  const mismatch = check(snapshot, ...args, '--config-revision', other);
  assert.equal(mismatch.status, 1);
  assert.equal(JSON.parse(mismatch.stderr).error.code, 'CONFIG_CONFLICT');
  for (const invalid of [
    { ...asset, ip: 'invalid' },
    { ...asset, bastion: 'missing' },
  ]) {
    const child = check({ ...config, assets: [invalid] }, ...args);
    assert.equal(child.status, 1);
    assert.equal(child.stdout, '');
    assert.equal(JSON.parse(child.stderr).error.code, 'INVALID_CONFIG');
    if (invalid.ip === 'invalid') assert.match(child.stderr, /assets\.0\.ip/);
  }
  for (const misplaced of [
    ['config'],
    ['status', '--config-file', file],
    [...args, '--snapshot'],
  ]) {
    const child = check(config, ...misplaced);
    assert.equal(child.status, 1);
    assert.equal(JSON.parse(child.stderr).error.code, 'INVALID_REQUEST');
  }
});
