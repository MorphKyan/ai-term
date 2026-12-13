import assert from 'node:assert/strict';
import { test } from 'node:test';
import { call } from '../web/rpc.js';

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
