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
