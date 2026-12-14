import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store, configSchema } from '../src/core/store.js';

test('new stores start empty and preserve existing private configuration', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bastion-bridge-store-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new Store(root);
  assert.deepEqual(store.config().bastions, []);
  assert.deepEqual(store.config().assets, []);
  const example = store.saveConfig(JSON.parse(fs.readFileSync('config.example.json', 'utf8')));
  store.savePassword('qizhi', 'test-only-password');
  const configBefore = fs.readFileSync(store.configPath);
  const credentialsBefore = fs.readFileSync(path.join(store.configDir, 'credentials.json'));
  const reopened = new Store(root);
  assert.deepEqual(reopened.config(), example);
  assert.deepEqual(fs.readFileSync(store.configPath), configBefore);
  assert.deepEqual(
    fs.readFileSync(path.join(store.configDir, 'credentials.json')),
    credentialsBefore,
  );
});

test('private JSON replaces state with mode 0600 and cleans up a failed replacement', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-private-json-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new Store(root);
  const config = store.config();
  const file = store.configPath;
  fs.chmodSync(file, 0o644);
  store.saveConfig(config);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const original = fs.readFileSync(file, 'utf8');
  assert.equal(original, JSON.stringify(config, null, 2) + '\n');

  const failure = new Error('fixture rename failure');
  const rename = fs.renameSync;
  const calls = t.mock.method(fs, 'renameSync', (tmp: string, target: string) => {
    if (target !== file) return rename(tmp, target);
    assert.match(tmp.slice(file.length), /^\.[0-9a-f-]{36}\.tmp$/);
    if (process.platform !== 'win32') assert.equal(fs.statSync(tmp).mode & 0o777, 0o600);
    throw failure;
  });
  assert.throws(() => store.saveConfig({ ...config, port: config.port + 1 }), failure);
  const [tmp] = calls.mock.calls[0].arguments;
  assert.equal(fs.existsSync(tmp), false);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

test('configuration identity matches the editor and reports all conflicts in order', () => {
  const bastion = { id: 'constructor', name: 'Test', host: 'example.test' };
  const asset = { name: 'demo', bastion: bastion.id, ip: '192.0.2.1' };
  const config = {
    bastions: [bastion, { ...bastion, id: 'backup' }],
    assets: [
      asset,
      { ...asset, name: 'second', username: 'other' },
      { ...asset, name: 'third', bastion: 'backup' },
    ],
    port: 8765,
    leaseSeconds: 300,
  };
  assert.ok(configSchema.safeParse(config).success);
  const result = configSchema.safeParse({
    ...config,
    assets: [asset, { ...asset, name: 'copy' }, { ...asset, bastion: 'missing' }],
  });
  assert.ok(!result.success);
  assert.deepEqual(
    result.error.issues.map((issue) => issue.message),
    [
      'Names must be unique.',
      'Unknown bastion for demo.',
      'Duplicate asset connection identities are not allowed.',
    ],
  );
});

test('operation discovery preserves directory order, skips sidecars and fails closed on invalid records', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-operations-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new Store(root);
  const dir = store.operationDir;
  for (const id of ['f', '01', 'ab-c'])
    fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({ id }));
  fs.writeFileSync(path.join(dir, 'b.json'), 'null');
  for (const name of ['f.output', 'f.json.tmp', 'notes.json'])
    fs.writeFileSync(path.join(dir, name), 'not JSON');
  const expected = fs
    .readdirSync(dir)
    .filter((name) => ['f.json', '01.json', 'ab-c.json'].includes(name))
    .map((name) => name.slice(0, -5));
  assert.deepEqual(
    store.operations().map((o) => o.id),
    expected,
  );
  fs.writeFileSync(path.join(dir, 'b.json'), '{');
  assert.throws(() => store.operations(), { code: 'STORE_INVALID' });
});

test('output removed at open is empty, while other read failures stay visible', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-output-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new Store(root);
  const file = store.outputPath('a');
  fs.writeFileSync(file, 'fixture');
  const open = fs.openSync;
  let denied = false;
  t.mock.method(fs, 'openSync', (path: string, flags: string) => {
    if (path === file) {
      if (denied) throw Object.assign(new Error('unavailable'), { code: 'EACCES' });
      fs.unlinkSync(file);
    }
    return open(path, flags);
  });
  assert.deepEqual(store.readOutput('a', 0, 16, {}), {
    output: '',
    cursor: 0,
    totalBytes: 0,
    truncated: false,
  });
  denied = true;
  assert.throws(() => store.readOutput('a', 0, 16, {}), { code: 'EACCES' });
});
