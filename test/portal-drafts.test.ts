import assert from 'node:assert/strict';
import { test } from 'node:test';
import { portalDraftKey } from '../web/portal-dialog.tsx';

const bastion = { id: 'demo', name: 'Demo', host: 'portal.example.test', username: 'tester' };
const portal = {
  status: 'logged_out',
  url: 'https://portal.example.test',
  username: 'tester',
} as const;
const key = portalDraftKey(bastion, portal);

test('a refreshed portal draft survives unrelated label and message updates', () => {
  assert.equal(portalDraftKey(bastion, { ...portal, username: undefined }), key);
  assert.equal(
    portalDraftKey({ ...bastion, name: 'Renamed' }, { ...portal, message: 'Refresh' }),
    key,
  );
});
test('a changed portal destination or account requires a fresh login form', () => {
  for (const update of [
    { id: 'another' },
    { host: 'other.example.test' },
    { portalUrl: 'https://other.example.test' },
    { username: 'another' },
  ]) {
    assert.notEqual(portalDraftKey({ ...bastion, ...update }, portal), key);
  }
  for (const update of [{ url: 'https://other.example.test' }, { username: 'another' }]) {
    assert.notEqual(portalDraftKey(bastion, { ...portal, ...update }), key);
  }
});
