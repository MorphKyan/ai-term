import type { FastifyInstance } from 'fastify';
import type { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';

export function registerState(app: FastifyInstance, manager: EventEmitter & { state(): unknown }) {
  const clients = new Set<ServerResponse>();
  const frame = () => `data: ${JSON.stringify(manager.state())}\n\n`;
  let broadcast: NodeJS.Timeout | undefined;
  let keepalive: NodeJS.Timeout | undefined;

  function schedule() {
    if (broadcast) return;
    broadcast = setTimeout(() => {
      broadcast = undefined;
      const message = frame();
      for (const res of clients) {
        if (res.writableLength > 1024 * 1024) res.destroy();
        else res.write(message);
      }
    }, 100);
  }
  function suspend() {
    manager.off('change', schedule);
    clearInterval(keepalive);
    clearTimeout(broadcast);
    broadcast = undefined;
  }

  app.get('/api/state', () => manager.state());
  app.get('/api/events', (_, reply) => {
    const initial = frame();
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
    res.write(initial);
  });

  return () => {
    suspend();
    for (const res of clients) res.end();
    clients.clear();
  };
}
