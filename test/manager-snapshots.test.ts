import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Manager } from '../src/core/manager.js';
import { Redactor } from '../src/core/redactor.js';
import { Store } from '../src/core/store.js';

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-snapshots-'));
  const store = new Store(root);
  const manager = new Manager(store);
  t.after(() => {
    manager.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { store, manager };
}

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
