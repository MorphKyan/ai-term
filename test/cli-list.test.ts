import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from 'node:fs';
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

test('CLI acquire forwards an optional trimmed purpose for the selected connection', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'bridge-acquire-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { stdout } = await run(root, 'acquire', 'web~logs', '--purpose', '  核对 日志  ');
  assert.deepEqual(JSON.parse(stdout), {
    action: 'acquire',
    owner: 'CLI',
    args: { asset: 'web~logs', purpose: '核对 日志' },
  });
  assert.deepEqual(JSON.parse((await run(root, 'acquire', '192.0.2.1')).stdout).args, {
    asset: '192.0.2.1',
  });
});

test('CLI rejects ambiguous or invalid acquire purposes before initializing state', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'bridge-purpose-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const args of [
    ['acquire', 'web', '--purpose', '  '],
    ['acquire', 'web', '--purpose', 'x'.repeat(201)],
    ['acquire', 'web', '--purpose', 'check', 'logs'],
    ['watch', 'web', '--purpose', 'check'],
  ]) {
    await assert.rejects(run(root, ...args), (e: Error & { stderr: string }) => {
      const { error } = JSON.parse(e.stderr);
      assert.equal(error.code, 'INVALID_REQUEST');
      assert.match(error.message, /--purpose/);
      assert.doesNotMatch(e.stderr, /check|logs|xxx/);
      return true;
    });
    assert.deepEqual(readdirSync(root), []);
  }
});

test('CLI session actions require one unambiguous connection before daemon startup', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'bridge-target-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const args of [
    ['close', 'web', 'trailing'],
    ['takeover', 'web~logs', 'trailing'],
    ['connect'],
    ['watch', 'bad~key~extra'],
  ]) {
    await assert.rejects(run(root, ...args), (e: Error & { stderr: string }) => {
      const { error } = JSON.parse(e.stderr);
      assert.equal(error.code, 'INVALID_REQUEST');
      assert.match(error.message, /ASSET/);
      assert.doesNotMatch(e.stderr, /trailing|bad~key/);
      return true;
    });
    assert.deepEqual(readdirSync(root), []);
  }
  const { stdout } = await run(root, 'close', 'web~logs');
  assert.deepEqual(JSON.parse(stdout), {
    action: 'close',
    owner: 'CLI',
    args: { asset: 'web~logs' },
  });
});

test('CLI key sends one supported control key or rejects the whole request locally', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'bridge-key-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const leaseToken = '00000000-0000-4000-8000-000000000001';
  for (const [code, ...keys] of [
    ['INVALID_REQUEST', 'Ctrl-C', 'trailing'],
    ['INVALID_REQUEST'],
    ['INVALID_KEY', 'constructor'],
    ['INVALID_KEY', 'Enter Tab'],
  ]) {
    await assert.rejects(
      run(root, 'key', 'web~logs', ...keys, '--lease', leaseToken),
      (e: Error & { stderr: string }) => {
        const { error } = JSON.parse(e.stderr);
        assert.equal(error.code, code);
        assert.match(error.message, /KEY/);
        assert.doesNotMatch(e.stderr, /trailing|constructor|Enter Tab|00000000/);
        return true;
      },
    );
    assert.deepEqual(readdirSync(root), []);
  }
  const { stdout } = await run(root, 'key', 'web~logs', 'Enter', '--lease', leaseToken);
  assert.deepEqual(JSON.parse(stdout), {
    action: 'key',
    owner: 'CLI',
    args: { asset: 'web~logs', key: 'Enter', leaseToken },
  });
});

test('CLI renew and release require one valid lease before reaching the daemon', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'bridge-lease-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const leaseToken = '00000000-0000-4000-8000-000000000001';
  for (const action of ['renew', 'release']) {
    for (const [code, ...args] of [
      ['LEASE_REQUIRED'],
      ['INVALID_REQUEST', '--lease=malformed'],
      ['INVALID_REQUEST', '--lease=malformed', '--lease', leaseToken],
    ]) {
      await assert.rejects(
        run(root, action, 'web~logs', ...args),
        (e: Error & { stderr: string }) => {
          const { error } = JSON.parse(e.stderr);
          assert.equal(error.code, code);
          assert.match(error.message, /--lease/);
          assert.doesNotMatch(e.stderr, /malformed|00000000/);
          return true;
        },
      );
      assert.deepEqual(readdirSync(root), []);
    }
  }
  for (const action of ['renew', 'release']) {
    const { stdout } = await run(root, action, 'web~logs', '--lease', leaseToken);
    assert.deepEqual(JSON.parse(stdout), {
      action,
      owner: 'CLI',
      args: { asset: 'web~logs', leaseToken },
    });
  }
});

test('CLI result and wait reject ambiguous operation IDs and ignored options locally', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'bridge-operation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const operationId = '00000000-0000-4000-8000-000000000001';
  const other = '00000000-0000-4000-8000-000000000002';
  for (const args of [
    ['result', operationId, other],
    ['wait', operationId, other],
    ['wait'],
    ['result', 'invalid-id'],
    ['wait', operationId, '--cursor', '1'],
    ['wait', operationId, '--lease', 'invalid-id'],
    ['wait', operationId, '--lease='],
    ['result', operationId, '--wait-ms', '0'],
    ['result', operationId, '--lease', other],
  ]) {
    await assert.rejects(run(root, ...args), (e: Error & { stderr: string }) => {
      assert.equal(JSON.parse(e.stderr).error.code, 'INVALID_REQUEST');
      assert.doesNotMatch(e.stderr, /00000000|invalid-id/);
      return true;
    });
    assert.deepEqual(readdirSync(root), []);
  }
  for (const command of ['result', 'wait']) {
    assert.deepEqual(JSON.parse((await run(root, command, operationId)).stdout), {
      action: command === 'result' ? 'operation_read' : 'operation_wait',
      owner: 'CLI',
      args: { operationId },
    });
  }
  assert.deepEqual(JSON.parse((await run(root, 'result', operationId, '--cursor', '42')).stdout), {
    action: 'operation_read',
    owner: 'CLI',
    args: { operationId, cursor: 42 },
  });
  assert.deepEqual(
    JSON.parse((await run(root, 'wait', operationId, '--wait-ms', '0', '--lease', other)).stdout),
    {
      action: 'operation_wait',
      owner: 'CLI',
      args: { operationId, waitMs: 0, leaseToken: other },
    },
  );
});

test('CLI execution modes agree on request identity, directory and wait options', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'bridge-execution-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const leaseToken = '00000000-0000-4000-8000-000000000001';
  const requestId = ' Exact-Request ';
  const cwd = '/fixture dir';
  const file = path.join(root, 'input.json');
  await assert.rejects(
    run(root, 'list', '--request-id', requestId),
    (e: Error & { stderr: string }) => {
      assert.match(e.stderr, /--request-id/);
      assert.doesNotMatch(e.stderr, /Exact-Request/);
      return true;
    },
  );
  assert.deepEqual(readdirSync(root), []);
  writeFileSync(file, JSON.stringify(['fixture']));
  const options = ['--request-id', requestId, '--cwd', cwd, '--lease', leaseToken, '--wait-ms=0'];
  const expected = { asset: 'demo', leaseToken, cwd, requestId, waitMs: 0 };
  for (const action of ['exec', 'subshell_exec', 'subshell_batch']) {
    const batch = action === 'subshell_batch';
    const input = batch ? ['--commands-file', file] : ['fixture'];
    const command = action.replace('_', '-');
    const { stdout } = await run(root, command, 'demo', ...input, ...options);
    assert.deepEqual(JSON.parse(stdout), {
      action,
      owner: 'CLI',
      args: { ...expected, ...(batch ? { commands: ['fixture'] } : { command: 'fixture' }) },
    });
  }
});

test('CLI rejects repeated scalar flags before a later value can conceal an earlier one', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'bridge-duplicates-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [option, value, ...args] of [
    ['query', 'other', 'list'],
    ['enabled', 'false', 'list'],
    ['occupied', 'true', 'list'],
    ['purpose', 'other', 'acquire', 'fixture'],
    ['name', 'other', 'import', 'fixture', '--socket', 'mock'],
    ['socket', 'other', 'import', 'fixture', '--name', 'mock'],
  ]) {
    await assert.rejects(
      run(root, ...args, '--' + option + '=first-value', '--' + option, value),
      (e: Error & { stderr: string }) => {
        const { error } = JSON.parse(e.stderr);
        assert.equal(error.code, 'INVALID_REQUEST');
        assert.equal(error.message, `--${option} 只能指定一次。`);
        assert.doesNotMatch(e.stderr, /first-value|other/);
        return true;
      },
    );
  }
  assert.deepEqual(readdirSync(root), []);
});

test('CLI never silently drops options meant for another command', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'bridge-misplaced-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [flag, ...args] of [
    ['--config-file=fixture-value', 'list'],
    ['--config-revision=fixture-value', 'status'],
    ['--args-file=fixture-value', 'config'],
    ['--commands-file=fixture-value', 'call', 'list'],
    ['--snapshot', 'list'],
    ['--submit', 'status'],
    ['--socket=fixture-value', 'list'],
    ['--name=fixture-value', 'config'],
    ['--lease=fixture-value', 'watch', 'fixture'],
    ['--cursor=3', 'list'],
    ['--wait-ms=0', 'status'],
  ]) {
    await assert.rejects(run(root, ...args, flag), (e: Error & { stderr: string }) => {
      const { error } = JSON.parse(e.stderr);
      assert.equal(error.code, 'INVALID_REQUEST');
      assert.ok(error.message.includes(flag.split('=')[0]));
      assert.doesNotMatch(e.stderr, /fixture-value/);
      return true;
    });
  }
  assert.deepEqual(readdirSync(root), []);
});

test('CLI rejects surplus targets or missing request fields before contacting a daemon', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'bridge-shape-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lease = ['--lease', '00000000-0000-4000-8000-000000000001'];
  for (const [code, ...args] of [
    ['INVALID_REQUEST', 'status', 'trailing'],
    ['INVALID_REQUEST', 'read', 'web', 'trailing', ...lease],
    ['INVALID_REQUEST', 'send', 'web', ...lease],
    ['INVALID_REQUEST', 'import', 'web', '--socket', 'fixture'],
    ['INVALID_REQUEST', 'confirm', 'web', '--lease', 'bad-value'],
    ['LEASE_REQUIRED', 'read', 'web'],
    ['LEASE_REQUIRED', 'send', 'web', 'fixture'],
  ]) {
    await assert.rejects(run(root, ...args), (e: Error & { stderr: string }) => {
      assert.equal(JSON.parse(e.stderr).error.code, code);
      assert.doesNotMatch(e.stderr, /trailing|00000000|bad-value/);
      return true;
    });
    assert.deepEqual(readdirSync(root), []);
  }
});
