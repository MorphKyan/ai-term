// Echo the CLI's RPC envelope in a child process without opening any sockets.
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { mock } from 'node:test';

mock.method(http, 'request', (_options: unknown, receive: (response: EventEmitter) => void) => {
  const response = Object.assign(new EventEmitter(), { statusCode: 200, setEncoding() {} });
  return Object.assign(new EventEmitter(), {
    setTimeout() {},
    end(body: string) {
      receive(response);
      response.emit('data', JSON.stringify({ ok: true, result: JSON.parse(body) }));
      response.emit('end');
    },
  });
});
