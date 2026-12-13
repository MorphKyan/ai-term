import type { FastifyInstance } from 'fastify';
import type { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';

export function registerState(app: FastifyInstance, manager: EventEmitter & { state(): unknown }) {
  const clients = new Set<ServerResponse>();
  function snapshot() {
    try {
      return JSON.stringify(manager.state());
    } catch {
      // A bad config or failed read must not escape the broadcast timer.
      return undefined;
    }
  }
  const unavailable = { error: '暂时无法读取工作区状态。' };
  let broadcast: NodeJS.Timeout | undefined;
  let keepalive: NodeJS.Timeout | undefined;

  function schedule() {
    if (broadcast) return;
    broadcast = setTimeout(() => {
      broadcast = undefined;
      let message: string | undefined;
      for (const res of clients) {
        if (res.writableLength > 1024 * 1024) {
          res.destroy();
          continue;
        }
        if (!message) {
          const state = snapshot();
          if (!state) return stop();
          message = `data: ${state}\n\n`;
        }
        res.write(message);
      }
    }, 100);
  }
  function suspend() {
    manager.off('change', schedule);
    clearInterval(keepalive);
    clearTimeout(broadcast);
    broadcast = undefined;
  }

  app.get('/api/state', (_, reply) => {
    const state = snapshot();
    if (!state) return reply.code(500).send(unavailable);
    return reply.type('application/json; charset=utf-8').send(state);
  });
  app.get('/api/events', (_, reply) => {
    const initial = snapshot();
    if (!initial) return reply.code(500).send(unavailable);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    if (!clients.size) {
      manager.on('change', schedule);
      keepalive = setInterval(() => {
        for (const client of clients) client.write(':keepalive\n\n');
      }, 15000).unref();
    }
    clients.add(res);
    res.once('close', () => {
      if (clients.delete(res) && !clients.size) suspend();
    });
    res.write(`data: ${initial}\n\n`);
  });

  function stop() {
    suspend();
    for (const res of clients) res.end();
    clients.clear();
  }
  return stop;
}
