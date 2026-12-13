import test from 'node:test';
import assert from 'node:assert/strict';
import { assetOf, groupSessions, sessionMatcher } from '../src/shared.js';
import { actions } from '../src/actions.js';
import { configSchema } from '../src/core/store.js';

test('legacy configuration defaults to three slots and rejects invalid limits', () => {
  const config = { assets: [], bastions: [], port: 8765, leaseSeconds: 300 };
  assert.equal(configSchema.parse(config).maxSshConnections, 3);
  for (const maxSshConnections of [0, -1, 1.5, '3', null])
    assert.equal(configSchema.safeParse({ ...config, maxSshConnections }).success, false);
  assert.equal(configSchema.parse({ ...config, maxSshConnections: 1 }).maxSshConnections, 1);
});

test('SSH keys stay distinct from asset, SFTP and filesystem identifiers', () => {
  assert.equal(assetOf('web~logs'), 'web');
  for (const asset of ['web', 'web~logs', 'web~1', 'web-worker~test_run'])
    assert.ok(actions.acquire.safeParse({ asset }).success);
  for (const asset of ['web~', 'web~../bad', 'web~~1', 'web~a~b', 'web~' + 'x'.repeat(33)])
    assert.ok(!actions.acquire.safeParse({ asset }).success);
  assert.ok(
    !actions.sftp.safeParse({ asset: 'web~logs', action: 'list', remotePath: '/' }).success,
  );
});

test('grouping separates running jobs, leased terminals and pending slots', () => {
  const row = { asset: 'db', ip: '192.0.2.1', status: 'ready' as const, connected: true };
  const groups = groupSessions([
    row,
    {
      ...row,
      asset: 'db~logs',
      activeOperation: 'job',
      lease: { kind: 'agent', owner: 'agent', expiresAt: 1 },
    },
    { ...row, asset: 'db~new', status: 'connecting', connected: false },
    { ...row, asset: 'db~failed', status: 'error', connected: false },
    { ...row, asset: 'db2' },
  ]);
  assert.equal(groups.size, 2);
  assert.deepEqual(
    groups.get('db')!.rows.map(({ asset }) => asset),
    ['db', 'db~logs', 'db~new', 'db~failed'],
  );
  assert.deepEqual(groups.get('db')!.stats, {
    connectionCount: 2,
    occupiedCount: 1,
    runningCount: 1,
    usedSlots: 3,
  });
});

test('saved server names cannot collide or contain a connection label', () => {
  const asset = { name: 'demo', bastion: 'local', ip: '192.0.2.1' };
  const accepts = (name: string) =>
    configSchema.safeParse({
      bastions: [{ id: 'local', name: 'Local', host: 'localhost' }],
      assets: [asset, { ...asset, name, ip: '192.0.2.2' }],
      port: 8765,
      leaseSeconds: 300,
    }).success;
  assert.ok(accepts('stage_2-' + 'x'.repeat(56)));
  for (const name of ['demo', 'web~logs', 'x'.repeat(65)]) assert.ok(!accepts(name));
});

test('one slot per connection even during transitions, with independent sibling counts', () => {
  const row = { asset: 'constructor', ip: '192.0.2.1', status: 'connecting' as const };
  const groups = groupSessions([
    { ...row, connected: true, activeOperation: '' },
    { ...row, asset: 'other', status: 'disconnected' },
    { ...row, asset: 'constructor~log' },
  ]);
  assert.deepEqual(groups.get('constructor')!.stats, {
    connectionCount: 1,
    runningCount: 0,
    occupiedCount: 0,
    usedSlots: 2,
  });
  assert.equal(groups.get('other')!.stats.usedSlots, 0);
});

test('inventory queries share configured fields but isolate per-session metadata', () => {
  const asset = { name: 'db', ip: '192.0.2.1', bastion: 'Local', username: 'default' };
  const base = { asset: 'db', ip: asset.ip, status: 'ready' as const };
  const rows = [
    base,
    { ...base, asset: 'db~logs', connectedUsername: 'viewer' },
    { ...base, asset: 'db~job', command: 'fixture text' },
  ];
  for (const query of ['  ', ' DB ', '192.0.', 'local', 'FAULT'])
    assert.deepEqual(rows.filter(sessionMatcher(query).forAsset(asset)), rows);
  for (const query of ['~logs', ' VIEWER '])
    assert.deepEqual(rows.filter(sessionMatcher(query).forAsset(asset)), [rows[1]]);
  assert.deepEqual(rows.filter(sessionMatcher('Text').forAsset(asset)), [rows[2]]);
  assert.deepEqual(rows.filter(sessionMatcher('unrelated').forAsset(asset)), []);
  const shared = sessionMatcher(' Viewer ');
  assert.deepEqual(rows.filter(shared.forAsset({ ...asset, username: 'viewer' })), rows);
  assert.deepEqual(rows.filter(shared.forAsset(asset)), [rows[1]]);
});
