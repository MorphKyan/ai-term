import assert from 'node:assert/strict';
import { test } from 'node:test';
import { call, leaseAction } from '../web/rpc.js';

test('web RPC does not report ambiguous or pending operations as confirmed', async (t) => {
  const error = { code: 'BUSY', message: '连接已被占用' };
  const replies = [
    Response.json({ ok: true, result: {}, error }),
    Response.json({ ok: false, result: {}, error }),
    Response.json({ ok: true, result: {} }, { status: 202 }),
    Response.json({ ok: false, error: { ...error, message: ' ' } }),
    Response.json({ ok: false, error }),
    Response.json({ ok: true }),
  ];
  const fetch = t.mock.method(globalThis, 'fetch', async () => replies.shift());
  for (let i = 0; i < 4; i++)
    await assert.rejects(call('release'), {
      code: 'INVALID_RESPONSE',
      message: /本机后台返回异常/,
    });
  await assert.rejects(call('release'), error);
  assert.equal(await call('release'), undefined);
  assert.equal(fetch.mock.callCount(), 6);
});

test('terminal controls discard rejected leases immediately but retain busy or uncertain leases', async (t) => {
  const rejected = (code: string) => Response.json({ ok: false, error: { code, message: '拒绝' } });
  const replies = [
    rejected('TERMINAL_BUSY'),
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
  await run('interrupt');
  assert.equal(forgotten.length, 0);
  await assert.rejects(run('release'), { code: 'LEASE_INVALID' });
  await assert.rejects(run('interrupt'), { code: 'NOT_CONNECTED' });
  await assert.rejects(run('renew'), { code: 'UNKNOWN_ASSET' });
  await run('confirm');
  assert.deepEqual(forgotten, Array(4).fill(['demo', 'old']));
  assert.equal(fetch.mock.callCount(), 7);
});
