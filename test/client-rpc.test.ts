import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { test, type TestContext } from 'node:test';
import { rpc, stopDaemon } from '../src/client.js';
import type { Store } from '../src/core/store.js';
import { publicError, ToolError } from '../src/shared.js';

function fixture(t: TestContext) {
  const response = Object.assign(new EventEmitter(), { statusCode: 200, setEncoding() {} });
  const request = Object.assign(new EventEmitter(), {
    setTimeout(_ms: number, expire: () => void) {
      request.once('timeout', expire);
    },
    destroy: t.mock.fn(),
    end: t.mock.fn(),
  });
  const send = t.mock.method(
    http,
    'request',
    (_options: unknown, receive: (res: typeof response) => void) => {
      request.once('reply', () => receive(response));
      return request;
    },
  );
  t.after(() => {
    assert.equal(send.mock.callCount(), 1);
    assert.equal(request.end.mock.callCount(), 1);
  });
  const result = rpc('list', {}, 'CLI', { socketPath: 'mock' } as Store);
  return { response, request, result };
}

function safeError(code: string) {
  return (e: unknown) =>
    e instanceof ToolError &&
    e.code === code &&
    !e.message.includes('private-text') &&
    e.details === undefined;
}

test('RPC accepts split replies with null result and ignores late timeout', async (t) => {
  const { request, response, result } = fixture(t);
  request.emit('reply');
  response.emit('data', '{"ok":true,');
  response.emit('data', '"result":null}');
  response.emit('end');
  response.emit('close');
  request.emit('timeout');
  assert.equal(await result, null);
  assert.equal(request.destroy.mock.callCount(), 0);
});

test('RPC passes through daemon error details', async (t) => {
  const { request, response, result } = fixture(t);
  request.emit('reply');
  const error = { code: 'NOT_READY', message: 'Not ready', details: { count: 1 } };
  response.emit('data', JSON.stringify({ ok: false, error }));
  response.emit('end');
  await assert.rejects(result, error);
});

for (const [kind, body] of Object.entries({
  empty: '',
  syntax: 'private-text',
  null: 'null',
  missing: '{"ok":true}',
  flag: '{"ok":1,"result":true}',
  ambiguous: '{"ok":true,"result":0,"error":{}}',
  error: '{"ok":false,"error":{"code":1,"message":"private-text"}}',
})) {
  test('RPC rejects malformed ' + kind + ' without echoing response', async (t) => {
    const { request, response, result } = fixture(t);
    request.emit('reply');
    response.emit('data', body);
    response.emit('end');
    await assert.rejects(result, safeError('INVALID_RPC_RESPONSE'));
  });
}

test('RPC preserves unavailable classification for startup probe', async (t) => {
  const { request, result } = fixture(t);
  request.emit('error', Object.assign(new Error('private-text'), { code: 'ENOENT' }));
  await assert.rejects(result, safeError('DAEMON_UNAVAILABLE'));
});

test('RPC does not classify a lost submitted request as a startup failure', async (t) => {
  const { request, result } = fixture(t);
  request.emit('finish');
  request.emit('error', new Error('private-text'));
  await assert.rejects(result, safeError('RPC_CONNECTION_LOST'));
});

for (const event of ['close', 'error', 'aborted']) {
  test(
    'RPC rejects response ' + event + ' before end even with a complete JSON body',
    async (t) => {
      const { request, response, result } = fixture(t);
      request.emit('reply');
      response.emit('data', '{"ok":true,"result":0}');
      response.emit(event, new Error('private-text'));
      response.emit('end');
      await assert.rejects(result, safeError('RPC_CONNECTION_LOST'));
    },
  );
}

test('RPC timeout settles before destruction even without a socket error', async (t) => {
  const { request, result } = fixture(t);
  request.emit('timeout');
  request.emit('close');
  await assert.rejects(result, safeError('RPC_CONNECTION_LOST'));
  assert.equal(request.destroy.mock.callCount(), 1);
});

test('RPC identifies the daemon empty HTTP 413 response', async (t) => {
  const { request, response, result } = fixture(t);
  Object.assign(response, { statusCode: 413 });
  request.emit('reply');
  response.emit('end');
  await assert.rejects(result, { code: 'RPC_REQUEST_TOO_LARGE', message: /1 MiB/ });
});

test('RPC preserves unavailable classification for refused socket', async (t) => {
  const { request, result } = fixture(t);
  request.emit('error', Object.assign(new Error('private-text'), { code: 'ECONNREFUSED' }));
  await assert.rejects(result, safeError('DAEMON_UNAVAILABLE'));
});

test('RPC rejects request close before response without waiting for timeout', async (t) => {
  const { request, result } = fixture(t);
  request.emit('finish');
  request.emit('close');
  request.emit('timeout');
  await assert.rejects(result, safeError('RPC_CONNECTION_LOST'));
  assert.equal(request.destroy.mock.callCount(), 0);
});

for (const statusCode of [206, 302, 400, 503]) {
  test('RPC rejects a success envelope on HTTP ' + statusCode, async (t) => {
    const { request, response, result } = fixture(t);
    response.statusCode = statusCode;
    request.emit('reply');
    response.emit('data', '{"ok":true,"result":"private-text"}');
    response.emit('end');
    await assert.rejects(result, safeError('INVALID_RPC_RESPONSE'));
  });
}

test('RPC retains a structured daemon error on HTTP 400', async (t) => {
  const { request, response, result } = fixture(t);
  response.statusCode = 400;
  request.emit('reply');
  const error = { code: 'INVALID_REQUEST', message: 'Malformed input' };
  response.emit('data', JSON.stringify({ ok: false, error }));
  response.emit('end');
  await assert.rejects(result, error);
});

test('adapter errors expose only the tool contract or a safe fallback', () => {
  const expected = { code: 'NOT_READY', message: 'Not ready', details: { count: 1 } };
  const tool = new ToolError(expected.code, expected.message, expected.details);
  const report = (cause: unknown) => publicError(cause, 'FALLBACK', 'Try again');
  assert.deepEqual(report(Object.assign(tool, { internal: 'private-text' })), expected);
  for (const cause of [new Error('private-text'), { ...expected, message: 'private-text' }, null]) {
    assert.deepEqual(report(cause), { code: 'FALLBACK', message: 'Try again' });
  }
});

for (const statusCode of [200, 206, 400, 409, 413]) {
  test('RPC never trusts a partial error on HTTP ' + statusCode, async (t) => {
    const { request, response, result } = fixture(t);
    Object.assign(response, {
      statusCode,
      headers: statusCode === 206 ? {} : { 'content-range': 'bytes 0-20/100' },
    });
    request.emit('reply');
    response.emit('data', '{"ok":false,"error":{"code":"PRIVATE","message":"private-text"}}');
    response.emit('end');
    await assert.rejects(result, safeError('INVALID_RPC_RESPONSE'));
  });
}

test('a typed daemon error does not prove the socket closed after shutdown', async (t) => {
  const actions: [string, string | undefined][] = [];
  const error = { code: 'DAEMON_UNAVAILABLE', message: 'typed error' };
  t.mock.method(
    http,
    'request',
    (options: { headers: { Prefer?: string } }, receive: (response: EventEmitter) => void) =>
      Object.assign(new EventEmitter(), {
        setTimeout() {},
        end(body: string) {
          const { action } = JSON.parse(body);
          actions.push([action, options.headers.Prefer]);
          const response = Object.assign(new EventEmitter(), { statusCode: 200, setEncoding() {} });
          receive(response);
          response.emit(
            'data',
            JSON.stringify(action === 'shutdown' ? { ok: true, result: {} } : { ok: false, error }),
          );
          response.emit('end');
        },
      }),
  );
  await assert.rejects(stopDaemon({ socketPath: 'mock' } as Store), error);
  assert.deepEqual(actions, [
    ['shutdown', undefined],
    ['list', 'return=minimal'],
  ]);
});
