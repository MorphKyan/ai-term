import { actions } from '../src/actions.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Store } from '../src/core/store.js';
import { Manager } from '../src/core/manager.js';
import type { Binding } from '../src/shared.js';
import type { Terminal, TerminalBridge } from '../src/core/tmux.js';
import { eventually } from './helpers.js';
import { PortalFiles } from '../src/core/portal-files.js';
class FakeBridge extends EventEmitter implements TerminalBridge {
  ready = Promise.resolve();
  close() {}
}
class Gateway implements Terminal {
  screens = new Map<string, string>();
  bridges = new Map<string, FakeBridge>();
  inputs: { name: string; text: string }[] = [];
  ignoreInterrupt = false;
  initialScreen = '[tester@local ~]$';
  update(b: Binding, text: string) {
    this.screens.set(b.name, text);
    this.bridges.get(b.name)?.emit('data', text + '\r\n');
  }
  async create(socket: string, name: string) {
    const b = { asset: name, socket, name, pane: name };
    this.screens.set(name, this.initialScreen);
    return b;
  }
  async exists(b: Binding) {
    return this.screens.has(b.name);
  }
  async capture(b: Binding) {
    return this.screens.get(b.name)!;
  }
  async send(b: Binding, text: string) {
    this.inputs.push({ name: b.name, text });
    this.update(b, '[tester@local ~]$ ' + text);
  }
  async key(b: Binding) {
    if (!this.ignoreInterrupt) this.update(b, '[tester@local ~]$');
  }
  async resize() {}
  async close(b: Binding) {
    this.screens.delete(b.name);
  }
  async rename(b: Binding, name: string) {
    return { ...b, name };
  }
  async list() {
    return [];
  }
  bridge(b: Binding) {
    const bridge = new FakeBridge();
    this.bridges.set(b.name, bridge);
    return bridge;
  }
}
async function fixture(t: any, loggedIn = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bastion-bridge-login-'));
  const store = new Store(root);
  const gateway = new Gateway();
  const c = store.config();
  c.bastions = [
    {
      id: 'qizhi',
      name: 'Test bastion',
      host: '127.0.0.1',
      fingerprint: 'SHA256:testkey',
    },
  ];
  c.assets = [
    { name: 'one', ip: '127.0.0.1', username: 'tester', bastion: 'qizhi' },
    { name: 'two', ip: '127.0.0.2', username: 'tester', bastion: 'qizhi' },
  ];
  store.saveConfig(c);
  store.savePassword('qizhi', 'test-only-password');
  const manager = new Manager(store, gateway, async () => ({
    fingerprints: ['SHA256:testkey'],
    keys: '127.0.0.1 ssh-rsa TESTKEY\n',
  }));
  t.after(() => {
    manager.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  function login() {
    t.mock.method(PortalFiles.prototype, 'sshTarget', async () => ({
      host: '127.0.0.1',
      port: 22,
      username: 'tester',
      password: crypto.randomUUID(),
    }));
  }
  if (loggedIn) login();
  return { manager, store, gateway, login };
}
test('logged-out portal never falls back to a stored SSH password', async (t) => {
  const f = await fixture(t, false);
  const session = await f.manager.ensure('one');
  assert.equal(session.status, 'error');
  assert.match(session.message!, /门户/);
  assert.equal(f.gateway.screens.size, 0);
  assert.deepEqual(f.gateway.inputs, []);
});
test('serial login resumes after portal login and reuses an existing session', async (t) => {
  const f = await fixture(t, false);
  const batch = await f.manager.startBatch(['one', 'two']);
  await eventually(
    () => batch.status,
    (s) => s === 'paused',
  );
  f.login();
  await f.manager.batchAction(batch.id, 'retry');
  await eventually(
    () => batch.status,
    (s) => s === 'completed',
  );
  assert.equal(batch.results.length, 2);
  t.mock.restoreAll();
  await assert.rejects(f.manager.call('reconnect', { asset: 'one' }), {
    code: 'PORTAL_LOGIN_REQUIRED',
  });
  assert.equal(f.gateway.screens.has('one'), true);
  assert.equal((await f.manager.ensure('one')).status, 'ready');
  assert.deepEqual(f.gateway.inputs, []);
});
test('unexpected interactive prompt receives no terminal input', async (t) => {
  const f = await fixture(t);
  f.gateway.initialScreen = 'Password:';
  await f.manager.ensure('one');
  await eventually(
    () => f.manager.list()[0].status,
    (s) => s === 'error',
  );
  assert.deepEqual(f.gateway.inputs, []);
});

test(
  'failed interruption blocks reuse instead of letting another owner in',
  { timeout: 8000 },
  async (t) => {
    const f = await fixture(t);
    await f.manager.ensure('one');
    await eventually(
      () => f.manager.list()[0].status,
      (s) => s === 'ready',
    );
    const lease = await f.manager.acquire('one', 'test');
    await f.manager.send('one', lease.lease!.token, 'ignores-interrupt', true);
    f.gateway.ignoreInterrupt = true;
    f.manager.sessions.get('one')!.lease!.expiresAt = Date.now() - 1;
    await f.manager.expire();
    assert.equal(f.manager.list()[0].status, 'needs_attention');
    assert.equal((await f.manager.acquire('one', 'next')).status, 'needs_attention');
  },
);
test('disabled asset rejects SSH and SFTP before touching the gateway', async (t) => {
  const f = await fixture(t);
  const config = f.store.config();
  config.assets[0].enabled = false;
  f.manager.saveConfig(config);
  assert.equal(new Store(path.dirname(f.store.configDir)).config().assets[0]?.enabled, false);
  const disabled = { code: 'ASSET_DISABLED' };
  await assert.rejects(() => f.manager.ensure('one'), disabled);
  await assert.rejects(() => f.manager.acquire('one', 'tester'), disabled);
  await assert.rejects(() => f.manager.importSession('one', 'example', 'example'), disabled);
  await assert.rejects(() => f.manager.verifyHost('one', 'SHA256:testkey'), disabled);
  await assert.rejects(() => f.manager.startBatch(['one', 'two']), disabled);
  await assert.rejects(
    () => f.manager.sftp({ asset: '127.0.0.1', action: 'list', remotePath: '/' }),
    disabled,
  );
  assert.equal(f.gateway.screens.size, 0);
  assert.equal(f.gateway.inputs.length, 0);

  config.assets[0].enabled = true;
  f.manager.saveConfig(config);
  await f.manager.ensure('one');
  config.assets[0].enabled = false;
  assert.throws(() => f.manager.saveConfig(config), { code: 'CONFIG_IN_USE' });
  assert.equal(f.store.config().assets[0].enabled, true);
  await f.manager.close('one');
  f.manager.saveConfig(config);
  await assert.rejects(() => f.manager.ensure('one'), disabled);
});

test('serial login skips an asset disabled while waiting for an earlier asset', async (t) => {
  const f = await fixture(t);
  f.gateway.initialScreen = 'Connecting';
  const batch = await f.manager.startBatch(['one', 'two']);
  await eventually(
    () => f.manager.list()[0].status,
    (s) => s === 'connecting' && f.gateway.bridges.has('one'),
  );
  const config = f.store.config();
  config.assets[1].enabled = false;
  f.manager.saveConfig(config);
  f.gateway.update(f.manager.sessions.get('one')!.binding!, '[tester@local ~]$');
  await eventually(
    () => batch.status,
    (s) => s === 'completed',
  );
  assert.deepEqual(
    batch.results.map(({ asset }) => asset),
    ['one', 'two'],
  );
  assert.match(batch.results[1].outcome, /停用.*跳过/);
  assert.equal(f.gateway.screens.has('two'), false);
});

test('concurrent SSH requests reserve slots before login and reuse them without exceeding the cap', async (t) => {
  const { manager, store, gateway } = await fixture(t);
  const keys = ['one', 'one~a', 'one~b', 'one~c'];
  const results = await Promise.allSettled(keys.map((key) => manager.ensure(key)));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 3);
  assert.equal((results[3] as PromiseRejectedResult).reason.code, 'SSH_LIMIT_REACHED');
  assert.equal(gateway.screens.size, 3);
  assert.equal(store.bindings().length, 3);
  await manager.ensure('two');
  assert.equal(gateway.screens.size, 4);
  await manager.ensure('one~a');
  assert.equal(gateway.screens.size, 4);
  await manager.close('one~b');
  await manager.ensure('one~c');
  const config = store.config();
  config.maxSshConnections = 1;
  manager.saveConfig(config);
  await manager.ensure('one~c');
  await assert.rejects(manager.ensure('one~b'), { code: 'SSH_LIMIT_REACHED' });
  await manager.close('one');
  config.assets[0].enabled = false;
  assert.throws(() => manager.saveConfig(config), { code: 'CONFIG_IN_USE' });
});
test('a failed portal login does not consume an SSH slot', async (t) => {
  const { manager, store, login } = await fixture(t, false);
  manager.saveConfig({ ...store.config(), maxSshConnections: 1 });
  assert.equal((await manager.ensure('one~failed')).status, 'error');
  login();
  await manager.ensure('one');
  assert.equal(store.bindings().length, 1);
});

test('concurrent and stale batch actions cannot skip the next login', async (t) => {
  const { manager } = await fixture(t, false);
  const batch = await manager.startBatch(['one', 'two']);
  await eventually(
    () => batch.status,
    (s) => s === 'paused',
  );
  const skip = actions.batch_action.parse({ id: batch.id, action: 'skip', expectedIndex: 0 });
  const first = manager.call('batch_action', skip);
  await assert.rejects(manager.call('batch_action', skip), { code: 'BATCH_BUSY' });
  await first;
  await eventually(
    () => batch.status,
    (s) => s === 'paused',
  );
  for (const action of ['skip', 'retry', 'cancel']) {
    await assert.rejects(manager.call('batch_action', { ...skip, action }), {
      code: 'BATCH_CHANGED',
    });
  }
  assert.equal(batch.index, 1);
  assert.equal(batch.status, 'paused');
  assert.deepEqual(batch.results, [{ asset: 'one', outcome: '已跳过' }]);
  await manager.call('batch_action', { ...skip, expectedIndex: 1, action: 'cancel' });
  assert.equal(batch.status, 'cancelled');
});

test('failed close does not record a skip or block a later batch action', async (t) => {
  const { manager } = await fixture(t, false);
  const batch = await manager.startBatch(['one']);
  await eventually(
    () => batch.status,
    (s) => s === 'paused',
  );
  t.mock.method(
    manager,
    'close',
    async () => {
      throw new Error('close failed');
    },
    { times: 1 },
  );
  await assert.rejects(manager.batchAction(batch.id, 'skip'), /close failed/);
  assert.deepEqual(batch.results, []);
  assert.equal(batch.index, 0);
  await manager.batchAction(batch.id, 'skip');
  await eventually(
    () => batch.status,
    (s) => s === 'completed',
  );
  assert.equal(batch.results.length, 1);
});

test('skipping a connecting login does not reconnect the skipped asset', async (t) => {
  const { manager, gateway } = await fixture(t);
  gateway.initialScreen = 'Connecting';
  const batch = await manager.startBatch(['one', 'two']);
  await eventually(() => gateway.bridges.has('one'), Boolean);
  gateway.initialScreen = '[tester@local ~]$';
  await manager.call('batch_action', { id: batch.id, action: 'skip', expectedIndex: 0 });
  await eventually(
    () => batch.status,
    (s) => s === 'completed',
  );
  assert.equal(gateway.screens.has('one'), false);
  assert.deepEqual(batch.results, [
    { asset: 'one', outcome: '已跳过' },
    { asset: 'two', outcome: '已连接' },
  ]);
});

test('a skip finishing during the queued batch pass still advances the next asset', async (t) => {
  const { manager } = await fixture(t, false);
  const failed = await manager.ensure('one');
  await manager.ensure('two');
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.method(manager, 'close', async () => ({ ...failed, status: 'disconnected' }));
  const starting = manager.startBatch(['one', 'two']);
  const { id } = manager.state().batches[0];
  await manager.batchAction(id, 'skip', 0);
  const batch = await starting;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(batch.index, 1);
  assert.equal(batch.status, 'paused');
  assert.deepEqual(batch.results, [{ asset: 'one', outcome: '已跳过' }]);
});
