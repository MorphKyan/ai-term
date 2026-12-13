import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
function run(root: string, ...args: string[]) {
  return promisify(execFile)(
    process.execPath,
    ['--import', 'tsx', '--import', './test/cli-list-fixture.ts', 'src/cli.ts', ...args],
    {
      env: { ...process.env, BASTION_BRIDGE_HOME: root },
      timeout: 10000,
    },
  );
}

test('CLI list forwards combined filters including explicit false', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'bridge-list-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { stdout } = await run(
    root,
    'list',
    '--query',
    '  web logs  ',
    '--enabled',
    'true',
    '--occupied=false',
  );
  assert.deepEqual(JSON.parse(stdout), {
    action: 'list',
    owner: 'CLI',
    args: { query: 'web logs', enabled: true, occupied: false },
  });
  assert.deepEqual(JSON.parse((await run(root, 'list')).stdout).args, {});
});

test('CLI rejects misplaced or malformed list filters before initializing state', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'bridge-list-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const args of [
    ['list', '--query', 'x'.repeat(201)],
    ['list', '--occupied', 'no'],
    ['list', 'web'],
    ['acquire', 'web', '--enabled=false'],
  ]) {
    await assert.rejects(
      run(root, ...args),
      (e: Error & { stderr: string }) => JSON.parse(e.stderr).error.code === 'INVALID_REQUEST',
    );
    assert.deepEqual(readdirSync(root), []);
  }
});
