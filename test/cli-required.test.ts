import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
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
