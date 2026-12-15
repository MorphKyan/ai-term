import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { setImmediate } from 'node:timers/promises';
import { registerWebTerminal } from '../src/web-terminal.js';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { parseSnapshot } from '../web/snapshot.js';
import type { Operation } from '../src/shared.js';
import { Manager } from '../src/core/manager.js';
import { Redactor } from '../src/core/redactor.js';
import { Store } from '../src/core/store.js';

function fixture(t: TestContext, saved: Operation[] = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-snapshots-'));
  const store = new Store(root);
  store.operations = () => saved;
  const manager = new Manager(store);
  t.after(() => {
    manager.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { store, manager };
}

test('daemon snapshots parse in the browser without retaining server-only fields', (t) => {
  const { manager } = fixture(t, [operation(1)]);
  const { webUrl, ...workspace } = manager.state();
  assert.deepEqual(
    parseSnapshot(JSON.parse(JSON.stringify({ ...workspace, webUrl }))),
    JSON.parse(JSON.stringify(workspace)),
  );
  for (const configRevision of ['', 'a'.repeat(63), 'Z'.repeat(64)])
    assert.equal(parseSnapshot({ ...workspace, configRevision }), undefined);
});

async function terminalFixture(t: TestContext) {
  const { manager, store } = fixture(t);
  store.saveConfig({
    ...store.config(),
    assets: [{ name: 'demo', ip: '192.0.2.1', bastion: 'test' }],
    bastions: [{ id: 'test', name: 'Test', host: 'example.test' }],
  });
  const asset = 'demo~logs';
  manager.sessions.set(asset, {
    asset,
    status: 'ready',
    output: '',
    cursor: 0,
    extraSecrets: [],
    binding: { asset, socket: 'mock', name: 'mock', pane: '%0' },
    redactor: new Redactor(() => []),
  });
  const first = Promise.withResolvers<string>();
  const capture = t.mock.method(manager.terminal, 'capture', async () => 'fresh screen');
  capture.mock.mockImplementationOnce(() => first.promise);
  const list = t.mock.method(manager, 'list');
  const app = Fastify();
  await app.register(websocket);
  registerWebTerminal(app, manager);
  await app.ready();
  const frames: string[] = [];
  const socket = await app.injectWS('/terminal/' + asset);
  t.after(async () => {
    socket.terminate();
    await app.close();
  });
  socket.on('message', (data) => frames.push(JSON.parse(String(data)).text));
  const session = manager.sessions.get(asset)!;
  return { manager, asset, session, first, capture, list, frames, socket };
}

test(
  'streamed output wins over a delayed reset and gets one catch-up after the burst',
  { timeout: 5000 },
  async (t) => {
    const { manager, asset, first, capture, frames, socket } = await terminalFixture(t);
    manager.emit('output', asset, 'fresh tail');
    first.resolve('stale screen');
    await setImmediate();
    assert.deepEqual(frames, ['fresh tail']);
    const caughtUp = Promise.withResolvers<void>();
    socket.on('message', (data) => {
      if (JSON.parse(String(data)).type === 'snapshot') caughtUp.resolve();
    });
    for (let i = 0; i < 128; i++) manager.emit('output', asset, String(i));
    await caughtUp.promise;
    assert.deepEqual(frames, [
      'fresh tail',
      ...Array.from({ length: 128 }, (_, i) => String(i)),
      'fresh screen',
    ]);
    assert.equal(capture.mock.callCount(), 2);
  },
);

test(
  'watch never combines a now hidden target with previously visible output',
  { timeout: 5000 },
  async (t) => {
    const { manager, asset, session, capture, first } = await terminalFixture(t);
    const deferred = Promise.withResolvers<string>();
    capture.mock.mockImplementationOnce(() => deferred.promise);
    const watch = manager.call('watch', { asset });
    session.status = 'target_closed';
    first.resolve('superseded');
    deferred.resolve('private old screen');
    await assert.rejects(watch, { code: 'NOT_CONNECTED' });
  },
);

test(
  'terminal observes one connection and discards superseded captures',
  { timeout: 5000 },
  async (t) => {
    const { manager, asset, session, first, capture, list, frames } = await terminalFixture(t);
    manager.emit('change', { asset, status: 'ready' });
    session.status = 'disconnected';
    manager.emit('change', { asset, status: session.status });
    await setImmediate();
    first.resolve('old screen');
    await setImmediate();
    assert.deepEqual(frames, ['等待连接']);
    assert.equal(capture.mock.callCount(), 1);
    assert.equal(list.mock.callCount(), 0);

    session.status = 'ready';
    const stale = manager.snapshot(asset);
    session.binding = { ...session.binding!, pane: '%1' };
    await assert.rejects(stale, { code: 'NOT_CONNECTED' });
  },
);

test('renew and cursor reads use one fresh config and keep public views token-free', (t) => {
  const { store, manager } = fixture(t);
  const asset = { name: 'demo', ip: '192.0.2.1', bastion: 'test' };
  const config = store.saveConfig({
    ...store.config(),
    bastions: [{ id: 'test', name: 'Demo', host: 'example.test' }],
    assets: [asset],
    leaseSeconds: 120,
  });
  const lease = {
    owner: 'test',
    token: 'fixture',
    kind: 'human' as const,
    expiresAt: Date.now() + 10000,
  };
  const key = 'demo~second';
  manager.sessions.set(key, {
    asset: key,
    status: 'ready',
    lease,
    output: 'hello',
    cursor: 9,
    extraSecrets: [],
    redactor: new Redactor(() => []),
  });
  const reads = t.mock.method(store, 'config');
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const events = t.mock.fn();
  manager.on('change', events);
  assert.equal(manager.renew(key, lease.token, 'human').expiresAt, now + 120000);
  const event = events.mock.calls[0].arguments[0];
  assert.equal(event.ip, asset.ip);
  assert.ok(!('token' in event.lease));
  store.saveConfig({ ...config, assets: [{ ...asset, ip: '192.0.2.2' }], leaseSeconds: 300 });
  const { output, session } = manager.read(key, lease.token, 6);
  assert.equal(output, 'llo');
  assert.equal(session.ip, '192.0.2.2');
  assert.equal(session.lease?.expiresAt, now + 300000);
  assert.ok(!('token' in session.lease!));
  assert.equal(reads.mock.callCount(), 2);
  assert.throws(() => manager.renew(key, lease.token, 'agent'), { code: 'LEASE_INVALID' });
  lease.expiresAt = now;
  assert.throws(() => manager.read(key, lease.token), { code: 'LEASE_INVALID' });
  assert.equal(events.mock.callCount(), 1);
});

test('list keeps disconnected primary metadata but only includes live siblings in order', async (t) => {
  const { store, manager } = fixture(t);
  store.saveConfig({
    ...store.config(),
    bastions: [{ id: 'test', name: 'Demo', host: 'example.test' }],
    assets: [{ name: 'demo', ip: '192.0.2.1', bastion: 'test' }],
  });
  for (const asset of ['demo~first', 'demo~gone', 'demo', 'demo~last']) {
    manager.sessions.set(asset, {
      asset,
      status: asset === 'demo' || asset === 'demo~gone' ? 'disconnected' : 'connecting',
      lease:
        asset === 'demo'
          ? { owner: 'fixture', kind: 'human', token: 'private', expiresAt: Date.now() + 60000 }
          : undefined,
      output: '',
      cursor: 0,
      extraSecrets: [],
      redactor: new Redactor(() => []),
    });
  }
  const list = await manager.call('list', { occupied: true, query: 'last' });
  assert.partialDeepStrictEqual(list, [
    {
      asset: 'demo',
      status: 'disconnected',
      occupiedCount: 1,
      usedSlots: 2,
      connections: [{ asset: 'demo~first' }, { asset: 'demo~last' }],
    },
  ]);
  assert.ok(!JSON.stringify(list).includes('private'));
  assert.deepEqual(await manager.call('list', { query: 'gone' }), []);
  assert.deepEqual(await manager.call('list', { occupied: false }), []);
});

test('each file guard sees one fresh asset and gateway snapshot without renewing a lease', (t) => {
  const { manager, store } = fixture(t);
  const asset = { name: 'demo', ip: '192.0.2.1', bastion: 'test' };
  const bastion = { id: 'test', name: 'Test', host: 'example.test' };
  const config = store.saveConfig({ ...store.config(), assets: [asset], bastions: [bastion] });
  const key = 'demo~logs';
  const expiresAt = Date.now() + 10000;
  const lease = { owner: 'test', token: 'fixture', expiresAt, kind: 'human' as const };
  manager.sessions.set(key, {
    asset: key,
    status: 'ready',
    lease,
    output: '',
    cursor: 0,
    extraSecrets: [],
    redactor: new Redactor(() => []),
  });
  const reads = t.mock.method(store, 'config');
  const target = () => JSON.parse(manager.webFileTarget(key, lease.token));
  assert.deepEqual(target(), [asset, bastion]);
  const changed = { ...bastion, host: 'new.example.test' };
  store.saveConfig({ ...config, bastions: [changed] });
  assert.deepEqual(target(), [asset, changed]);
  assert.equal(lease.expiresAt, expiresAt);
  assert.equal(reads.mock.callCount(), 2);
  assert.throws(() => manager.webFileTarget(key, 'old'), { code: 'LEASE_INVALID' });
  assert.throws(() => manager.webFileTarget('demo', lease.token), { code: 'NOT_CONNECTED' });
  assert.throws(() => manager.webFileTarget('unknown', lease.token), { code: 'UNKNOWN_ASSET' });
});

test('batch selection follows configuration order and rejects a disabled match before starting', async (t) => {
  const { store, manager } = fixture(t);
  store.saveConfig({
    ...store.config(),
    bastions: [{ id: 'test', name: 'Test', host: 'example.test' }],
    assets: ['B', 'b', 'off', 'constructor'].map((name, i) => ({
      name,
      ip: '192.0.2.' + (i + 1),
      bastion: 'test',
      enabled: name !== 'off',
    })),
  });
  const ensure = t.mock.method(manager, 'ensure', async () => {
    throw new Error('mock');
  });
  await assert.rejects(manager.startBatch(['missing']), { code: 'EMPTY_BATCH' });
  await assert.rejects(manager.startBatch(['B', 'off']), { code: 'ASSET_DISABLED' });
  assert.equal(ensure.mock.callCount(), 0);
  const batch = await manager.startBatch(['constructor', 'missing', 'b', 'b']);
  assert.deepEqual(batch.assets, ['b', 'constructor']);
  assert.equal(ensure.mock.calls[0].arguments[0], 'b');
});

test('a late failure cannot pause the next login batch or a skipped target', async (t) => {
  const { store, manager } = fixture(t);
  store.saveConfig({
    ...store.config(),
    bastions: [{ id: 'test', name: 'Test', host: 'example.test' }],
    assets: ['a', 'b'].map((name, i) => ({
      name,
      ip: '192.0.2.' + (i + 1),
      bastion: 'test',
      enabled: true,
    })),
  });
  manager.sessions.set('b', {
    asset: 'b',
    status: 'ready',
    output: '',
    cursor: 0,
    extraSecrets: [],
    redactor: new Redactor(() => []),
  });
  for (const action of ['cancel', 'skip'] as const) {
    const pending = Promise.withResolvers<never>();
    const ensure = t.mock.method(manager, 'ensure', () => pending.promise);
    const first = await manager.startBatch(['a', 'b']);
    await assert.rejects(manager.startBatch(['b']), { code: 'BATCH_BUSY' });
    await manager.batchAction(first.id, action, 0);
    const current = action === 'cancel' ? await manager.startBatch(['b']) : first;
    pending.reject(new Error('previous connection failed'));
    await setImmediate();
    assert.equal(current.status, 'completed');
    assert.equal(current.results.at(-1)?.asset, 'b');
    assert.equal(ensure.mock.callCount(), 1);
    assert.ok(manager.state().batches.length <= 2);
    await assert.rejects(manager.batchAction(first.id, 'retry'), { code: 'UNKNOWN_BATCH' });
    ensure.mock.restore();
  }
});

test('config guards respect revision priority and persist only normalized, valid input', (t) => {
  const { store, manager } = fixture(t);
  const { config, configRevision } = manager.state();
  const invalid = { ...config, port: 0 };
  assert.throws(() => manager.saveConfig(invalid, 'stale'), { code: 'CONFIG_CONFLICT' });
  assert.throws(() => manager.saveConfig(invalid, configRevision), {
    code: 'INVALID_CONFIG',
    message: /port:/,
  });
  assert.deepEqual(store.config(), config);
  const updated = manager.saveConfig(
    { ...config, port: 8766, maxSshConnections: undefined, unknown: true },
    configRevision,
  );
  assert.deepEqual(updated, { ...config, port: 8766, maxSshConnections: 3 });
  assert.deepEqual(store.config(), updated);
  assert.throws(() => manager.saveConfig(config, configRevision), { code: 'CONFIG_CONFLICT' });
  assert.deepEqual(store.config(), updated);
});

test('import checks the binding first and lists only occupied siblings in reservation order', async (t) => {
  const { store, manager } = fixture(t);
  store.saveConfig({
    ...store.config(),
    maxSshConnections: 1,
    bastions: [{ id: 'test', name: 'Test', host: 'example.test' }],
    assets: [{ name: 'demo', ip: '192.0.2.1', bastion: 'test' }],
  });
  const binding = { asset: 'demo', socket: 'mock', name: 'mock', pane: '%1' };
  for (const asset of ['demo', 'demo~idle', 'demo~pending', 'demo2', 'demo~new'])
    manager.sessions.set(asset, {
      asset,
      status: asset === 'demo~idle' ? 'disconnected' : 'connecting',
      binding: asset === 'demo' ? binding : undefined,
      output: '',
      cursor: 0,
      extraSecrets: [],
      redactor: new Redactor(() => []),
    });
  const list = t.mock.method(manager.terminal, 'list', async () => [binding]);
  const capture = t.mock.method(manager.terminal, 'capture', async () => '');
  const attempt = () => manager.importSession('demo~new', 'mock', 'mock');
  await assert.rejects(attempt(), { code: 'ALREADY_REGISTERED' });
  assert.equal(capture.mock.callCount(), 0);
  list.mock.mockImplementation(async () => [{ ...binding, pane: '%2' }]);
  await assert.rejects(attempt(), {
    code: 'SSH_LIMIT_REACHED',
    details: { limit: 1, connections: ['demo', 'demo~pending'] },
  });
  assert.equal(capture.mock.callCount(), 1);
});

test('a connecting sibling blocks removal and disablement but a disconnected one does not', (t) => {
  const { store, manager } = fixture(t);
  const asset = { name: 'constructor', ip: '192.0.2.1', bastion: 'test' };
  const config = store.saveConfig({
    ...store.config(),
    bastions: [{ id: 'test', name: 'Test', host: 'example.test' }],
    assets: [asset],
  });
  const sibling = 'constructor~log';
  manager.sessions.set(sibling, {
    asset: sibling,
    status: 'connecting',
    output: '',
    cursor: 0,
    extraSecrets: [],
    redactor: new Redactor(() => []),
  });
  for (const assets of [[], [{ ...asset, enabled: false }]]) {
    assert.throws(() => manager.saveConfig({ ...config, assets }), { code: 'CONFIG_IN_USE' });
    assert.deepEqual(store.config(), config);
  }
  manager.sessions.get(sibling)!.status = 'disconnected';
  assert.deepEqual(manager.saveConfig({ ...config, assets: [] }).assets, []);
});

function operation(n: number) {
  return {
    id: n.toString(16),
    asset: 'demo',
    command: 'fixture',
    createdAt: n,
    status: 'completed' as const,
    exitCode: 0,
    outputDropped: false,
    signature: 'private',
    owner: 'private',
  };
}

test('snapshot keeps map insertion order, live metadata and only the latest 100 public rows', (t) => {
  const saved = Array.from({ length: 105 }, (_, i) => operation(i));
  saved.push({ ...operation(101), command: 'replacement' }, { ...operation(1), command: 'older' });
  const { manager } = fixture(t, saved);
  const recent = manager.state().operations;
  assert.deepEqual(
    recent.map((o) => o.id),
    Array.from({ length: 100 }, (_, i) => (104 - i).toString(16)),
  );
  assert.equal(recent[3].command, 'replacement');
  assert.ok(recent.every((o) => !('owner' in o) && !('signature' in o)));
  manager.operations.get('68')!.status = 'interrupted';
  assert.equal(manager.state().operations[0].status, 'interrupted');
  const older = manager.result('1');
  assert.equal(older.command, 'older');
  assert.ok(!('owner' in older) && !('signature' in older));
});

test('request recovery uses the first surviving exact match across all stored operations', async (t) => {
  const args = { asset: 'demo', command: 'fixture', requestId: 'Case' };
  const signature = (asset: string) =>
    createHash('sha256')
      .update(JSON.stringify([asset, args.command, null]))
      .digest('hex');
  const first = {
    ...operation(1),
    ...args,
    signature: signature(args.asset),
    executionMode: 'subshell' as const,
  };
  const { manager } = fixture(t, [
    { ...first, requestId: 'replaced' },
    { ...first, id: '2', signature: 'conflict' },
    { ...first, id: '3', asset: 'demo~other', signature: 'conflict' },
    { ...first, id: '4', asset: 'demo~second', signature: signature('demo~second') },
    { ...first, id: '5', asset: 'demo~second', signature: 'conflict' },
    ...Array.from({ length: 110 }, (_, i) => operation(i + 6)),
    first,
  ]);
  const retry = (overrides = {}) =>
    manager.execute({ ...args, ...overrides }, 'new caller', 'subshell');
  assert.ok(!manager.state().operations.some((o) => o.id === first.id));
  const result = await retry();
  assert.ok('id' in result && result.id === first.id && !result.leaseToken);
  const second = await retry({ asset: 'demo~second' });
  assert.ok('id' in second && second.id === '4' && !second.leaseToken);
  await assert.rejects(retry({ asset: 'demo~SECOND' }), { code: 'UNKNOWN_ASSET' });
  await assert.rejects(retry({ command: 'different' }), { code: 'REQUEST_CONFLICT' });
  await assert.rejects(retry({ asset: 'demo~other' }), { code: 'REQUEST_CONFLICT' });
  for (const requestId of ['case', 'replaced'])
    await assert.rejects(retry({ requestId }), { code: 'UNKNOWN_ASSET' });
});

test('batch output never carries a preceding step tail into a short or empty step', async (t) => {
  const outputs = ['x'.repeat(65530) + '中文🌍', '', '短'];
  const steps = outputs.map((_, i) => operation(i + 1));
  const { store, manager } = fixture(t, steps);
  store.saveConfig({
    ...store.config(),
    bastions: [{ id: 'test', name: 'Test', host: 'example.test' }],
    assets: [{ name: 'demo', ip: '192.0.2.1', bastion: 'test' }],
  });
  steps.forEach(({ id }, i) => fs.writeFileSync(store.outputPath(id), outputs[i]));
  const asset = 'demo';
  const lease = {
    token: 'mock',
    owner: 'test',
    kind: 'agent' as const,
    expiresAt: Date.now() + 60000,
  };
  manager.sessions.set(asset, {
    asset,
    status: 'ready',
    output: '',
    cursor: 0,
    extraSecrets: [],
    lease,
    binding: { asset, socket: 'mock', name: 'mock', pane: '%1' },
    redactor: new Redactor(() => []),
  });
  t.mock.method(manager.terminal, 'exists', async () => true);
  t.mock.method(manager.terminal, 'capture', async () => 'test@fixture:~$');
  let next = 0;
  t.mock.method(manager, 'execute', async () => steps[next++]);
  const commands = ['one', 'two', 'three'];
  const result = await manager.executeSubshellBatch(
    { asset, commands, leaseToken: lease.token },
    'test',
  );
  assert.ok('id' in result && result.status === 'completed');
  assert.equal(result.outputDropped, false);
  assert.equal(
    fs.readFileSync(store.outputPath(result.id), 'utf8'),
    outputs.map((text, i) => '\n[' + (i + 1) + '/3] ' + commands[i] + '\n' + text).join(''),
  );
});

test('a batch read shares one redaction snapshot but later reads use the latest values', (t) => {
  const batch = { ...operation(1), kind: 'batch' as const, steps: ['2', '3'] };
  const { store, manager } = fixture(t, [batch, operation(2), operation(3)]);
  for (const id of [batch.id, ...batch.steps])
    fs.writeFileSync(store.outputPath(id), 'fixture-A fixture-B');
  let reads = 0;
  let password = 'fixture-A';
  store.credentials = () => {
    reads++;
    return { test: { password } };
  };
  for (const expected of ['[REDACTED] fixture-B', 'fixture-A [REDACTED]']) {
    const result = manager.result('1');
    assert.equal(result.output, expected);
    assert.ok(result.results?.every((o) => !('owner' in o) && !('signature' in o)));
    assert.deepEqual(
      result.results?.map((r) => r.output),
      [expected, expected],
    );
    password = 'fixture-B';
  }
  assert.equal(reads, 2);
});

test('history fills a page across short reads before decoding and masking it', (t) => {
  const { store, manager } = fixture(t, [operation(1)]);
  const text = '🌏中fixture尾';
  fs.writeFileSync(store.outputPath('1'), text);
  store.credentials = () => ({ test: { password: 'fixture' } });
  const read = fs.readSync;
  t.mock.method(
    fs,
    'readSync',
    (fd: number, buf: Buffer, offset: number, _length: number, position: number) =>
      read(fd, buf, offset, 1, position),
  );
  const result = manager.result('1', 0, 16);
  assert.deepEqual([result.output, result.cursor, result.truncated], ['🌏中[REDACTED]', 14, true]);
  assert.equal(manager.result('1', result.cursor).output, '尾');
});

test('batch history honors actual read lengths without exposing the previous step', (t) => {
  const batch = { ...operation(1), kind: 'batch' as const, steps: ['2', '3', '4'] };
  const { store, manager } = fixture(t, [batch, operation(2), operation(3), operation(4)]);
  fs.writeFileSync(store.outputPath('2'), 'previous-step');
  fs.writeFileSync(store.outputPath('3'), 'current');
  fs.writeFileSync(store.outputPath('4'), '');
  store.credentials = () => ({});
  const read = fs.readSync;
  t.mock.method(
    fs,
    'readSync',
    (fd: number, buf: Buffer, offset: number, length: number, position: number) =>
      offset === 3 ? 0 : read(fd, buf, offset, length === 7 ? 3 : length, position),
  );
  const result = manager.result(batch.id);
  assert.deepEqual(
    result.results?.map((r) => [r.output, r.cursor, r.totalBytes, r.truncated]),
    [
      ['previous-step', 13, 13, false],
      ['cur', 3, 7, true],
      ['', 0, 0, false],
    ],
  );
  assert.equal(manager.result('3', 3).output, 'rent');
});

test('read-only waits observe the requested completion or timeout without lease timers', async (t) => {
  const { manager, store } = fixture(t, [operation(1)]);
  const op = manager.operations.get('1')!;
  op.status = 'running';
  const config = t.mock.method(store, 'config');
  const waiting = manager.wait('1', 1000);
  manager.emit('operation', '2');
  assert.equal(manager.listenerCount('operation'), 1);
  op.status = 'completed';
  manager.emit('operation', '1');
  assert.equal((await waiting).status, 'completed');
  assert.equal(manager.listenerCount('operation'), 0);
  op.status = 'running';
  assert.equal((await manager.wait('1', 5)).status, 'running');
  assert.equal(manager.listenerCount('operation'), 0);
  await assert.rejects(manager.wait('2', 5), { code: 'UNKNOWN_OPERATION' });
  assert.equal(config.mock.callCount(), 0);
});

test('exec retries and operation_wait return the same running job after 5 or up to 10 minutes', async (t) => {
  const args = { asset: 'demo', command: 'fixture', requestId: 'retry', leaseToken: 'token' };
  const signature = createHash('sha256')
    .update(JSON.stringify([args.asset, args.command, null]))
    .digest('hex');
  const { manager, store } = fixture(t, [
    { ...operation(1), requestId: args.requestId, signature, executionMode: 'session' },
  ]);
  store.saveConfig({
    ...store.config(),
    bastions: [{ id: 'test', name: 'Test', host: 'example.test' }],
    assets: [{ name: 'demo', ip: '192.0.2.1', bastion: 'test' }],
  });
  manager.sessions.set(args.asset, {
    asset: args.asset,
    status: 'ready',
    output: '',
    cursor: 0,
    extraSecrets: [],
    lease: { token: args.leaseToken, owner: 'test', kind: 'agent', expiresAt: Date.now() + 60000 },
    redactor: new Redactor(() => []),
  });
  manager.operations.get('1')!.status = 'running';
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [action, input] of [
    ['exec', args],
    ['operation_wait', { operationId: '1' }],
  ] as const) {
    for (const waitMs of [undefined, 600000, 0]) {
      const pending = manager.call(action, { ...input, waitMs });
      if (waitMs !== 0) {
        t.mock.timers.tick((waitMs ?? 300000) - 1);
        assert.equal(manager.listenerCount('operation'), 1);
        t.mock.timers.tick(1);
      }
      assert.equal(manager.listenerCount('operation'), 0);
      assert.partialDeepStrictEqual(await pending, { id: '1', status: 'running' });
    }
  }
});
