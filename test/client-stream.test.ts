import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { test, type TestContext } from 'node:test';
import { streamRpc } from '../src/client.js';
import type { Store } from '../src/core/store.js';
import { ToolError } from '../src/shared.js';

const progress = { phase: 'download', transferredBytes: 3, totalBytes: null };
const update = JSON.stringify({ progress }) + '\n';

function fixture(t: TestContext, statusCode = 200, abortOnProgress?: AbortController) {
  const response = Object.assign(new EventEmitter(), { statusCode, setEncoding() {} });
  const request = Object.assign(new EventEmitter(), {
    setTimeout(_ms: number, expire: () => void) {
      request.once('timeout', expire);
    },
    destroy: t.mock.fn(),
    end() {},
  });
  t.mock.method(http, 'request', (_options: unknown, receive: (res: typeof response) => void) => {
    receive(response);
    return request;
  });
  const seen: unknown[] = [];
  const result = streamRpc(
    'sftp',
    {},
    'CLI',
    {
      signal: abortOnProgress?.signal,
      progress: (p) => {
        seen.push(p);
        abortOnProgress?.abort();
      },
    },
    { socketPath: 'mock' } as Store,
  );
  return { response, request, seen, result };
}

test('SFTP reports split progress once and ignores data after success', async (t) => {
  const { response, request, seen, result } = fixture(t);
  response.emit('data', update.slice(0, 10));
  response.emit('data', update.slice(10) + '{"ok":true,"result":0}\n' + update);
  response.emit('data', update + 'bad\n');
  response.emit('end');
  request.emit('timeout');
  assert.equal(await result, 0);
  assert.deepEqual(seen, [progress]);
  assert.equal(request.destroy.mock.callCount(), 0);
});

test('SFTP preserves daemon errors and stops progress at the first error', async (t) => {
  const { response, seen, result } = fixture(t, 400);
  const error = { code: 'SFTP_NOT_FOUND', message: 'missing', details: { count: 1 } };
  response.emit('data', JSON.stringify({ ok: false, error }) + '\n' + update);
  response.emit('data', update);
  response.emit('end');
  await assert.rejects(result, error);
  assert.deepEqual(seen, []);
});

for (const [kind, data] of Object.entries({
  syntax: 'private-text\n',
  progress: '{"progress":{"phase":"private-text"}}\n',
  success: '{"ok":true}\n',
  error: '{"ok":false,"error":{}}\n',
  emptyCode: '{"ok":false,"error":{"code":"","message":"private-text"}}\n',
  ambiguous: JSON.stringify({ progress, ok: true, result: 1 }) + '\n',
})) {
  test('SFTP rejects invalid ' + kind + ' without echoing the body', async (t) => {
    const { response, seen, result } = fixture(t);
    response.emit('data', data);
    response.emit('data', update);
    response.emit('end');
    await assert.rejects(
      result,
      (err) =>
        err instanceof ToolError &&
        err.code === 'INVALID_STREAM_RESPONSE' &&
        !err.message.includes('private-text') &&
        err.details === undefined,
    );
    assert.deepEqual(seen, []);
  });
}

for (const [kind, first] of [
  ['success', ''],
  ['progress', update],
]) {
  test('SFTP refuses ' + kind + ' on partial HTTP responses', async (t) => {
    const { response, seen, result } = fixture(t, 206);
    response.emit('data', first + '{"ok":true,"result":"private-text"}\n');
    response.emit('end');
    await assert.rejects(result, { code: 'INVALID_STREAM_RESPONSE' });
    assert.deepEqual(seen, []);
  });
}

test('SFTP requires a complete terminal frame', async (t) => {
  const { response, result } = fixture(t);
  response.emit('data', update + '{"ok":true,"result":"private-text"');
  response.emit('end');
  await assert.rejects(result, { code: 'STREAM_CONNECTION_LOST', message: '操作回执连接中断。' });
});

test('SFTP timeout stops progress even if request destruction produces no error', async (t) => {
  const { response, request, result, seen } = fixture(t);
  request.emit('timeout');
  response.emit('data', update + '{"ok":true,"result":1}\n');
  response.emit('end');
  await assert.rejects(result, { code: 'STREAM_CONNECTION_LOST' });
  assert.deepEqual(seen, []);
  assert.equal(request.destroy.mock.callCount(), 1);
});

test('SFTP interrupted response does not expose transport details', async (t) => {
  const { response, result, seen } = fixture(t);
  response.emit('error', new Error('private-text'));
  response.emit('data', update);
  response.emit('end');
  await assert.rejects(result, { code: 'STREAM_CONNECTION_LOST', message: '操作回执连接中断。' });
  assert.deepEqual(seen, []);
});

test('stream framing handles fragmented unicode and several messages in one chunk', async (t) => {
  const { response, result, seen } = fixture(t);
  const payload = { name: '测试🔍', text: 'first\nsecond' };
  const terminal = JSON.stringify({ ok: true, result: payload }) + '\r\n';
  response.emit('data', update + update + terminal.slice(0, 3));
  for (let i = 3; i < terminal.length; i++) response.emit('data', terminal[i]);
  response.emit('close');
  assert.deepEqual(await result, payload);
  assert.deepEqual(seen, [progress, progress]);
});

for (const event of ['aborted', 'close']) {
  test('an early stream ' + event + ' cannot be followed by success', async (t) => {
    const { response, result, seen } = fixture(t);
    response.emit('data', update + '{"ok":true');
    response.emit(event);
    response.emit('data', ',"result":1}\n');
    await assert.rejects(result, { code: 'STREAM_CONNECTION_LOST' });
    assert.deepEqual(seen, [progress]);
  });
}

for (const buffered of [true, false]) {
  test(`progress cancellation stops ${buffered ? 'buffered' : 'split'} replies`, async (t) => {
    const controller = new AbortController();
    const { response, request, result, seen } = fixture(t, 200, controller);
    const remaining = update + '{"ok":true,"result":0}\n';
    response.emit('data', buffered ? update + remaining : update);
    if (!buffered) {
      const abort = new Error('The operation was aborted', { cause: controller.signal.reason });
      request.emit('error', Object.assign(abort, { name: 'AbortError', code: 'ABORT_ERR' }));
      response.emit('data', remaining);
    }
    response.emit('end');
    response.emit('close');
    await assert.rejects(result, {
      name: 'AbortError',
      code: 'ABORT_ERR',
      cause: controller.signal.reason,
    });
    assert.deepEqual(seen, [progress]);
  });
}

for (const status of [200, 206, 400, 409]) {
  test('SFTP never trusts partial error frames on HTTP ' + status, async (t) => {
    const { response, seen, result } = fixture(t, status);
    if (status !== 206) Object.assign(response, { headers: { 'content-range': 'bytes 0-20/100' } });
    response.emit(
      'data',
      '{"ok":false,"error":{"code":"PRIVATE","message":"private-text"}}\n' + update,
    );
    response.emit('end');
    await assert.rejects(result, {
      code: 'INVALID_STREAM_RESPONSE',
      message: '后台操作回执格式无效。',
    });
    assert.deepEqual(seen, []);
  });
}
