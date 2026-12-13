import assert from 'node:assert/strict';
import { test } from 'node:test';
import { portalDraftKey, portalReply } from '../web/portal-dialog.tsx';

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

test('delayed login, code and logout replies cannot dismiss a replacement portal', async () => {
  for (const account of ['other', portal.username, undefined]) {
    const active = { current: key };
    const pending = Promise.withResolvers<typeof portal>();
    const reply = portalReply(active, bastion, portal, account, pending.promise);
    active.current = portalDraftKey({ ...bastion, host: 'changed.example.test' }, portal);
    pending.resolve(portal);
    assert.equal(await reply, undefined);
    assert.equal(
      await portalReply(active, bastion, portal, account, Promise.reject(new Error('stale'))),
      undefined,
    );
  }
});

test('same-target account transitions keep login and logout results and errors', async () => {
  const original = { ...portal, username: 'previous' };
  for (const username of ['next', undefined]) {
    const active = { current: portalDraftKey(bastion, { ...portal, username }) };
    assert.equal(
      await portalReply(active, bastion, original, username, Promise.resolve(portal)),
      portal,
    );
    await assert.rejects(
      portalReply(active, bastion, original, username, Promise.reject(new Error('visible'))),
      /visible/,
    );
    active.current = portalDraftKey(bastion, { ...portal, username: 'unrelated' });
    assert.equal(
      await portalReply(active, bastion, original, username, Promise.resolve(portal)),
      undefined,
    );
  }
});
