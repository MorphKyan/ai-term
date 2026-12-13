import assert from 'node:assert/strict';
import test from 'node:test';
import { accountLabel } from '../web/status-labels.js';
import {
  initialFilters,
  inventoryOrder,
  matchingSession,
  selectInventory,
} from '../web/asset-filter.js';
import { groupSessions, type SessionView } from '../src/shared.js';

test('connected search opens the matching live sibling and never combines sessions', () => {
  const asset = { name: 'demo', ip: '192.0.2.1', bastion: 'fixture' };
  const offline: SessionView = { asset: 'demo~offline', ip: asset.ip, status: 'disconnected' };
  const live: SessionView = { asset: 'demo~live', ip: asset.ip, status: 'ready', connected: true };
  const rows = [offline, live];
  const filters = { connectedOnly: true, runningOnly: false, occupiedOnly: false, query: '' };
  assert.equal(matchingSession(asset, rows, filters), live);
  assert.equal(matchingSession(asset, rows, { ...filters, query: 'offline' }), undefined);
  assert.equal(
    matchingSession(asset, rows, { ...filters, connectedOnly: false, query: 'offline' }),
    offline,
  );
  assert.equal(matchingSession(asset, [{ ...live, connected: false }], filters), undefined);
});

test('exact labeled targets beat running prefix matches only when eligible', () => {
  const asset = { name: 'demo', ip: '192.0.2.1', bastion: 'fixture' };
  const target: SessionView = { asset: 'demo~log', ip: asset.ip, status: 'ready', connected: true };
  const running = { ...target, asset: 'demo~logs', activeOperation: 'job' };
  const rows = [running, target];
  const filters = {
    connectedOnly: true,
    runningOnly: false,
    occupiedOnly: false,
    query: ' demo~LOG ',
  };
  assert.equal(matchingSession(asset, rows, filters), target);
  assert.equal(matchingSession(asset, rows, { ...filters, runningOnly: true }), running);
  assert.equal(matchingSession(asset, rows, { ...filters, query: 'demo' }), running);
  const uppercase = { ...running, asset: 'demo~LOG' };
  assert.equal(
    matchingSession(asset, [uppercase, target], { ...filters, query: 'demo~log' }),
    target,
  );
});

test('exact short labels beat busy prefix matches without changing asset-wide searches', () => {
  const asset = { name: 'demo', ip: '192.0.2.1', bastion: 'fixture' };
  const target: SessionView = { asset: 'demo~log', ip: asset.ip, status: 'ready', connected: true };
  const running = { ...target, asset: 'demo~logs', activeOperation: 'job' };
  const rows = [running, target];
  const filters = { connectedOnly: true, runningOnly: false, occupiedOnly: false };
  for (const query of ['log', ' ~LOG ']) {
    assert.equal(matchingSession(asset, rows, { ...filters, query }), target);
    assert.equal(matchingSession(asset, rows, { ...filters, query, runningOnly: true }), running);
  }
  const sameName = { ...target, asset: 'demo~demo' };
  assert.equal(matchingSession(asset, [running, sameName], { ...filters, query: 'DEMO' }), running);
  assert.equal(matchingSession(asset, rows, { ...filters, query: 'lo' }), running);
});

test('a live account match beats a busy partial match but not an explicit shell label', () => {
  const asset = { name: 'demo', ip: '192.0.2.1', bastion: 'fixture', username: 'reader' };
  const busy: SessionView = {
    asset: 'demo',
    ip: asset.ip,
    status: 'ready',
    connected: true,
    connectedUsername: 'reader2',
    activeOperation: 'job',
  };
  const exact = {
    ...busy,
    asset: 'demo~logs',
    activeOperation: undefined,
    connectedUsername: 'reader',
  };
  const filters = {
    connectedOnly: false,
    runningOnly: false,
    occupiedOnly: false,
    query: ' reader ',
  };
  assert.equal(matchingSession(asset, [busy, exact], filters), exact);
  assert.equal(matchingSession(asset, [busy, exact], { ...filters, runningOnly: true }), busy);
  const labeled = { ...busy, asset: 'demo~reader' };
  assert.equal(matchingSession(asset, [labeled, exact], filters), labeled);
  assert.equal(matchingSession(asset, [busy, { ...exact, connected: false }], filters), busy);
});

test('a case-insensitive asset prefix preserves exact shell label casing', () => {
  const asset = { name: 'demo', ip: '192.0.2.1', bastion: 'fixture' };
  const log: SessionView = { asset: 'demo~log', ip: asset.ip, status: 'ready', connected: true };
  const upper = { ...log, asset: 'demo~LOG', activeOperation: 'job' };
  const filters = {
    connectedOnly: true,
    runningOnly: false,
    occupiedOnly: false,
    query: 'DEMO~log',
  };
  assert.equal(matchingSession(asset, [upper, log], filters), log);
  assert.equal(matchingSession(asset, [log, upper], { ...filters, query: 'Demo~LOG' }), upper);
  assert.equal(matchingSession(asset, [upper, log], { ...filters, runningOnly: true }), upper);
});

test('an exact lease owner or purpose beats busy substring hits within eligible shells', () => {
  const asset = { name: 'demo', ip: '192.0.2.1', bastion: 'fixture' };
  const target: SessionView = {
    asset: 'demo~idle',
    ip: asset.ip,
    status: 'ready',
    connected: true,
    lease: { owner: 'ops', purpose: 'audit', kind: 'agent', expiresAt: 1 },
  };
  const busy = {
    ...target,
    asset: 'demo~busy',
    activeOperation: 'job',
    lease: { ...target.lease!, owner: 'ops2', purpose: 'audit logs' },
  };
  for (const query of [' OPS ', 'audit']) {
    const filters = { connectedOnly: true, runningOnly: false, occupiedOnly: true, query };
    const rows = [busy, target];
    assert.equal(matchingSession(asset, rows, filters), target);
    assert.equal(matchingSession(asset, rows, { ...filters, runningOnly: true }), busy);
    const tied = { ...busy, lease: target.lease };
    assert.equal(matchingSession(asset, [target, tied], filters), tied);
    const account = { ...busy, connectedUsername: query.trim() };
    assert.equal(matchingSession(asset, [target, account], filters), account);
  }
});

test('a folded label keeps snapshot order unless the exact spelling appears later', () => {
  const asset = { name: 'demo', ip: '192.0.2.1', bastion: 'fixture' };
  const first: SessionView = { asset: 'demo~Log', ip: asset.ip, status: 'ready', connected: true };
  const busy = { ...first, asset: 'demo~LOG', activeOperation: 'job' };
  const exact = { ...first, asset: 'demo~log' };
  const filters = { ...initialFilters, query: 'DEMO~log' };
  assert.equal(matchingSession(asset, [first, busy], filters), first);
  assert.equal(matchingSession(asset, [first, busy, exact], filters), exact);
  assert.equal(
    matchingSession(asset, [first, busy, exact], { ...filters, runningOnly: true }),
    busy,
  );
});

test('only a live observed account is presented as the current identity', () => {
  const row: SessionView = { asset: 'demo', ip: '192.0.2.1', status: 'ready', connected: true };
  assert.equal(accountLabel(row, 'configured'), '当前账号未确认');
  assert.equal(accountLabel({ ...row, connectedUsername: 'live' }, 'configured'), '当前账号：live');
  const closed: SessionView = {
    ...row,
    status: 'disconnected',
    connected: false,
    connectedUsername: 'old',
  };
  assert.equal(accountLabel(closed, 'configured'), '配置账号：configured');
  assert.equal(accountLabel(closed), '门户自动选择');
  assert.equal(accountLabel(undefined, 'configured'), '配置账号：configured');
});

test('inventory keeps config indices, natural order and independent enabled batch order', () => {
  const base = { ip: '192.0.2.1', bastion: 'fixture' };
  const assets = ['host10', 'host3', 'host2', 'hidden'].map((name) => ({
    ...base,
    name,
    enabled: name !== 'host3',
  }));
  const groups = groupSessions([
    { asset: 'host2~log', ip: base.ip, status: 'ready', connected: true },
  ]);
  const favorites = new Set(['host2', 'host3', 'host10']);
  const filters = { ...initialFilters, favoriteOnly: true };
  const order = inventoryOrder(assets, true);
  const sorted = selectInventory(order, groups, filters, favorites);
  assert.deepEqual(
    sorted.visibleAssets.map(({ index }) => index),
    [2, 1, 0],
  );
  assert.deepEqual(sorted.enabledNames, ['host2', 'host10']);
  assert.equal(sorted.visibleAssets[0].s.asset, 'host2~log');
  assert.equal(sorted.visibleAssets[2].s.status, 'disconnected');
  const narrowed = selectInventory(order, groups, { ...filters, query: 'host1' }, favorites);
  assert.deepEqual(narrowed.enabledNames, ['host10']);
  assert.equal(narrowed.visibleAssets[0].index, 0);
  const original = selectInventory(inventoryOrder(assets, false), groups, filters, favorites);
  assert.deepEqual(original.enabledNames, ['host10', 'host2']);
});
