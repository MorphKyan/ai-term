import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { get } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { createInterface } from 'node:readline';
import Fastify from 'fastify';
import { registerState } from '../src/web-state.js';

test(
  'workspace events coalesce only while subscribed and resume with a fresh snapshot',
  { timeout: 5000 },
  async (t) => {
    let reads = 0;
    let revision = 0;
    const manager = Object.assign(new EventEmitter(), {
      state: () => {
        reads++;
        return { revision };
      },
    });
    const app = Fastify();
    const stop = registerState(app, manager);
    t.after(async () => {
      stop();
      await app.close();
    });
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    async function subscribe() {
      const request = get(url + '/api/events');
      const [res] = await once(request, 'response');
      assert.equal(res.headers['content-type'], 'text/event-stream');
      const lines = createInterface({ input: res })[Symbol.asyncIterator]();
      return {
        async snapshot() {
          const line = await lines.next();
          assert.equal(line.value, 'data: ' + JSON.stringify({ revision }));
          assert.equal((await lines.next()).value, '');
        },
        close: () => res.destroy(),
      };
    }
    const change = () => {
      revision++;
      manager.emit('change');
    };
    change();
    assert.equal(manager.listenerCount('change'), 0);
    assert.equal(reads, 0);
    const a = await subscribe();
    const b = await subscribe();
    await Promise.all([a.snapshot(), b.snapshot()]);
    assert.equal(manager.listenerCount('change'), 1);
    for (let i = 0; i < 100; i++) change();
    await Promise.all([a.snapshot(), b.snapshot()]);
    assert.equal(reads, 3);
    const disconnected = once(manager, 'removeListener');
    a.close();
    b.close();
    await disconnected;
    assert.equal(manager.listenerCount('change'), 0);
    change();
    const c = await subscribe();
    await c.snapshot();
    assert.equal(reads, 4);
    assert.deepEqual((await app.inject('/api/state')).json(), { revision });
    change();
    stop();
    assert.equal(manager.listenerCount('change'), 0);
    await delay(150);
    assert.equal(reads, 5);
  },
);

test(
  'a failed snapshot retires subscribers without leaking details or blocking fresh reads',
  { timeout: 5000 },
  async (t) => {
    let broken = false;
    const manager = Object.assign(new EventEmitter(), {
      state() {
        if (broken) throw new Error('private fixture error');
        return { revision: 42 };
      },
    });
    const app = Fastify();
    const stop = registerState(app, manager);
    t.after(async () => {
      stop();
      await app.close();
    });
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    async function subscribe() {
      const [res] = await once(get(url + '/api/events'), 'response');
      const [frame] = await once(res, 'data');
      assert.equal(String(frame), 'data: {"revision":42}\n\n');
      return res;
    }
    const clients = await Promise.all([subscribe(), subscribe()]);
    const closed = Promise.all(clients.map((client) => once(client, 'end')));
    broken = true;
    manager.emit('change');
    await closed;
    assert.equal(manager.listenerCount('change'), 0);
    for (const path of ['/api/state', '/api/events']) {
      const response = await app.inject(path);
      assert.equal(response.statusCode, 500);
      assert.doesNotMatch(response.body, /private/);
    }
    broken = false;
    assert.deepEqual((await app.inject('/api/state')).json(), { revision: 42 });
    (await subscribe()).destroy();
  },
);
