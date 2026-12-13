import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readImportChoices, readResult, reconcileWorkspace } from '../web/snapshot.js';
import type { WorkspaceSnapshot } from '../src/shared.js';
import { call, leaseAction, takeover } from '../web/rpc.js';

test('web RPC does not report ambiguous or pending operations as confirmed', async (t) => {
  const error = { code: 'BUSY', message: '连接已被占用' };
  const replies = [
    Response.json({ ok: true, result: {}, error }),
    Response.json({ ok: false, result: {}, error }),
    Response.json({ ok: true, result: {} }, { status: 202 }),
    Response.json({ ok: true }, { status: 206 }),
    Response.json({ ok: true }, { headers: { 'Content-Range': 'bytes 0-20/100' } }),
    Response.json({ ok: false, error: { ...error, message: ' ' } }),
    Response.json({ ok: false, error }),
    Response.json({ ok: true }),
  ];
  const fetch = t.mock.method(globalThis, 'fetch', async () => replies.shift());
  for (let i = 0; i < 6; i++)
    await assert.rejects(call('release'), {
      code: 'INVALID_RESPONSE',
      message: /本机后台返回异常/,
    });
  await assert.rejects(call('release'), error);
  assert.equal(await call('release'), undefined);
  assert.equal(fetch.mock.callCount(), 8);
});

test('ranged errors are inconclusive even on HTTP failures; complete errors remain definitive', async (t) => {
  const error = { code: 'LEASE_INVALID', message: '失效' };
  let forgotten = 0;
  const release = () => leaseAction('release', 'demo', 'old', () => forgotten++);
  for (const status of [200, 400, 409, 500]) {
    let ranged = true;
    const fetch = t.mock.method(globalThis, 'fetch', async () =>
      Response.json(
        { ok: false, error },
        { status, headers: ranged ? { 'Content-Range': 'bytes 0-15/55' } : {} },
      ),
    );
    const before = forgotten;
    await assert.rejects(call('exec'), { code: 'INVALID_RESPONSE' });
    await assert.rejects(release(), { code: 'INVALID_RESPONSE' });
    assert.equal(forgotten, before);
    ranged = false;
    await assert.rejects(release(), error);
    assert.equal(forgotten, before + 1);
    assert.equal(fetch.mock.callCount(), 3);
    fetch.mock.restore();
  }
});

test('redirects cannot authorize another submission or prove a lease was rejected', async (t) => {
  const error = { code: 'LEASE_INVALID', message: 'private-text' };
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ ok: false, error }, { status: 307 }),
  );
  let forgotten = false;
  await assert.rejects(
    leaseAction('release', 'demo', 'old', () => (forgotten = true)),
    {
      code: 'INVALID_RESPONSE',
    },
  );
  assert.equal(forgotten, false);
  assert.equal(fetch.mock.calls[0].arguments[1]?.redirect, 'error');
});

test('terminal controls discard rejected leases immediately but retain busy or uncertain leases', async (t) => {
  const rejected = (code: string) => Response.json({ ok: false, error: { code, message: '拒绝' } });
  const replies = [
    rejected('TERMINAL_BUSY'),
    Response.json(
      { ok: false, error: { code: 'LEASE_INVALID', message: '拒绝' } },
      { status: 206 },
    ),
    Response.json({}),
    Response.json({ ok: true }),
    rejected('LEASE_INVALID'),
    rejected('NOT_CONNECTED'),
    rejected('UNKNOWN_ASSET'),
    Response.json({ ok: true }),
  ];
  const fetch = t.mock.method(globalThis, 'fetch', async () => replies.shift());
  const forgotten: string[][] = [];
  const run = (action: Parameters<typeof leaseAction>[0]) =>
    leaseAction(action, 'demo', 'old', (asset, token) => forgotten.push([asset, token]));
  await assert.rejects(run('release'), { code: 'TERMINAL_BUSY' });
  await assert.rejects(run('confirm'), { code: 'INVALID_RESPONSE' });
  await assert.rejects(run('release'), { code: 'INVALID_RESPONSE' });
  await run('interrupt');
  assert.equal(forgotten.length, 0);
  await assert.rejects(run('release'), { code: 'LEASE_INVALID' });
  await assert.rejects(run('interrupt'), { code: 'NOT_CONNECTED' });
  await assert.rejects(run('renew'), { code: 'UNKNOWN_ASSET' });
  await run('confirm');
  assert.deepEqual(forgotten, Array(4).fill(['demo', 'old']));
  assert.equal(fetch.mock.callCount(), 8);
});

test('new executions require an echoed request ID; history can still read legacy results', () => {
  const result = {
    id: 'existing',
    asset: 'demo',
    command: 'fixture',
    status: 'completed',
    exitCode: 0,
    createdAt: 1,
    outputDropped: false,
    output: 'old',
    cursor: 3,
    truncated: false,
  };
  const expected = { requestId: 'current' };
  for (const requestId of [undefined, 'older', 'current ']) {
    assert.throws(() => readResult({ ...result, requestId }, 'demo', expected), /无效的操作结果/);
  }
  const reply = { ...result, ...expected };
  assert.equal(readResult(reply, 'demo', expected).id, 'existing');
  assert.throws(() => readResult(reply, 'other', expected), /无效的操作结果/);
  assert.equal(readResult(result, 'demo', { id: 'existing' }).output, 'old');
  assert.throws(() => readResult(result, 'demo', { id: 'other' }), /无效的操作结果/);
});

test('page reads reject stalls even at cursor zero but accept cleaned output and EOF', () => {
  const page = {
    id: 'op',
    asset: 'demo',
    command: 'fixture',
    status: 'completed',
    exitCode: 0,
    createdAt: 1,
    outputDropped: false,
    output: '',
    cursor: 0,
    truncated: false,
  };
  const read = (change: Partial<typeof page>, cursor = 0) =>
    readResult({ ...page, ...change }, 'demo', { id: page.id, cursor });
  assert.throws(() => read({ truncated: true }), /输出分页异常/);
  assert.throws(() => read({ output: 'repeat' }), /输出分页异常/);
  assert.throws(() => read({}, 1), /输出分页异常/);
  assert.equal(read({ cursor: 1, truncated: true }).cursor, 1);
  assert.equal(read({}).truncated, false);
});

test('discovery presents each importable session once, not one choice per pane', () => {
  const first = { socket: 'fixture', name: 'demo~logs', pane: '%0' };
  const second = { ...first, socket: 'other' };
  const choices = readImportChoices([
    first,
    { ...first, pane: '%1' },
    { ...first, name: 'not an importable name', pane: '%2' },
    second,
  ]);
  assert.deepEqual(choices, [
    { socket: 'fixture', name: 'demo~logs' },
    { socket: 'other', name: 'demo~logs' },
  ]);
  assert.deepEqual(readImportChoices([]), []);
  for (const invalid of [
    null,
    undefined,
    {},
    [null],
    [first, { ...first, name: {} }],
    [{ ...first, pane: '' }],
    [{ ...first, socket: 'invalid socket' }],
  ])
    assert.throws(() => readImportChoices(invalid), /无法读取已有连接列表/);
});

test('web takeover accepts only a complete envelope with a nonblank token', async (t) => {
  const result = { lease: { token: 'fixture' } };
  const replies = [
    Response.json({ ok: true, result, progress: {} }),
    Response.json({ ok: true, result: { lease: { token: '  ' } } }),
    Response.json({ ok: true, result: { lease: null } }),
    Response.json({ ok: true, result }),
  ];
  t.mock.method(globalThis, 'fetch', async () => replies.shift());
  for (let i = 0; i < 3; i++) await assert.rejects(takeover('demo'), { code: 'INVALID_RESPONSE' });
  assert.equal(await takeover('demo'), 'fixture');
});

test('fresh metadata reuses only unchanged workspace sections, never just a matching revision', () => {
  const state: WorkspaceSnapshot = {
    config: { bastions: [], assets: [], leaseSeconds: 300, maxSshConnections: 1, port: 8766 },
    configRevision: '0'.repeat(64),
    sessions: [
      {
        asset: 'demo',
        ip: '192.0.2.1',
        status: 'ready',
        lease: { owner: 'fixture', kind: 'human', expiresAt: 1 },
      },
    ],
    operations: [
      {
        asset: 'demo',
        id: 'a',
        command: 'fixture',
        createdAt: 1,
        status: 'completed',
        exitCode: 0,
        outputDropped: false,
        steps: ['1', '2'],
      },
    ],
    batches: [],
    portal: {},
    portalCredentials: {},
  };
  const refreshed = structuredClone(state);
  refreshed.configRevision = '1'.repeat(64);
  refreshed.portalCredentials.test = true;
  const shared = reconcileWorkspace(state, refreshed);
  assert.deepEqual(shared, refreshed);
  for (const key of ['config', 'sessions', 'operations'] as const)
    assert.equal(shared[key], state[key]);
  const changed = structuredClone(state);
  changed.config.leaseSeconds++;
  changed.sessions[0].lease!.expiresAt++;
  changed.operations[0].steps!.reverse();
  const updated = reconcileWorkspace(state, changed);
  assert.deepEqual(updated, changed);
  assert.equal(updated.config.assets, state.config.assets);
  assert.equal(updated.config.bastions, state.config.bastions);
  assert.deepEqual(reconcileWorkspace(changed, state), state);
  const rerouted = structuredClone(changed);
  rerouted.config.bastions.push({ id: 'fixture', host: 'example.test', name: 'test' });
  const routes = reconcileWorkspace(updated, rerouted);
  assert.deepEqual(routes, rerouted);
  assert.equal(routes.config.assets, state.config.assets);
  const added = structuredClone(rerouted);
  added.config.assets.push({ name: 'demo', ip: '192.0.2.1', bastion: 'fixture' });
  const inventory = reconcileWorkspace(routes, added);
  assert.deepEqual(inventory, added);
  assert.equal(inventory.config.bastions, routes.config.bastions);
  assert.equal(state.config.assets.length, 0);
});
