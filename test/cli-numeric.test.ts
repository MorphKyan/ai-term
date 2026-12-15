import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('CLI validates decimal options before initializing daemon state', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'bridge-numbers-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function failure(...args: string[]) {
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
      env: { ...process.env, BASTION_BRIDGE_HOME: root },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(child.status, 1, child.stderr);
    assert.equal(child.stdout, '');
    assert.deepEqual(readdirSync(root), []);
    return JSON.parse(child.stderr).error;
  }

  for (const [command, flag, value] of [
    ['wait', '--wait-ms', '600001'],
    ['exec', '--wait-ms', '600001'],
    ['subshell-exec', '--wait-ms', '60001'],
    ['subshell-batch', '--wait-ms', '60001'],
    ['wait', '--wait-ms', ''],
    ['subshell-exec', '--wait-ms', 'NaN'],
    ['read', '--cursor', '-1'],
    ['result', '--cursor', '9007199254740992'],
    ['result', '--cursor', '1.5'],
    ['result', '--cursor', '0x10'],
  ]) {
    const error = failure(command, 'fixture', flag + '=' + value);
    assert.equal(error.code, 'INVALID_REQUEST');
    assert.ok(error.message.includes(flag));
  }
  // Valid bounds reach the next local check without starting a daemon.
  for (const wait of ['0', '600000']) {
    assert.equal(failure('exec', 'fixture', 'true', '--wait-ms', wait).code, 'LEASE_REQUIRED');
  }
  assert.equal(
    failure('result', 'fixture', '--cursor', 'bad', '--cursor', '0').code,
    'INVALID_REQUEST',
  );
});
