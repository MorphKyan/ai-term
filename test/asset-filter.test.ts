import assert from 'node:assert/strict';
import test from 'node:test';
import { matchingSession } from '../web/asset-filter.js';
import type { SessionView } from '../src/shared.js';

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
