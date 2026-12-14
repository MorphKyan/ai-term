import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { registerFiles } from '../src/web-files.js';
import type { Manager } from '../src/core/manager.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { localShell, eventually } from './helpers.js';
import { startServer } from '../src/server.js';

test('web transfers and editor saves require the current human lease', async (t) => {
  const shell = await localShell('demo', 18769);
  const server = await startServer(shell.store);
  const { manager } = server;
  const old = process.env.BASTION_EDITOR;
  process.env.BASTION_EDITOR = '/bin/true';
  let file = '';
  t.after(async () => {
    if (old === undefined) delete process.env.BASTION_EDITOR;
    else process.env.BASTION_EDITOR = old;
    await server.close();
    await shell.cleanup();
    if (file) fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });
  await manager.importSession('demo', shell.socket, 'fixture');
  const { lease } = await manager.takeover('demo', 'test');
  let remote = Buffer.from('start');
  let writes = 0;
  t.mock.method(manager, 'sftp', async (args) => {
    assert.equal(args.asset, 'demo');
    if (args.action === 'download') fs.writeFileSync(args.localPath, remote);
    if (args.action === 'upload') {
      if (writes) assert.equal(args.overwrite, true);
      writes++;
      remote = fs.readFileSync(args.localPath);
    }
    return { entries: [] };
  });
  const send = (action: string, body?: Buffer) =>
    fetch('http://127.0.0.1:18769/api/files', {
      method: 'POST',
      headers: {
        'x-file-request': encodeURIComponent(
          JSON.stringify({
            asset: 'demo',
            leaseToken: lease.token,
            action,
            remotePath: '/示例.txt',
          }),
        ),
        ...(body ? { 'Content-Type': 'application/octet-stream' } : {}),
      },
      body,
    });
  assert.deepEqual(await (await send('list')).json(), []);
  const data = Buffer.alloc(1100000, 65);
  assert.equal((await send('upload', data)).status, 200);
  assert.deepEqual(Buffer.from(await (await send('download')).arrayBuffer()), data);
  file = (await (await send('edit')).json()).file;
  assert.ok(file);
  fs.writeFileSync(file + '.new', 'changed');
  fs.renameSync(file + '.new', file);
  await eventually(
    () => remote.toString(),
    (s) => s === 'changed',
  );
  assert.equal(writes, 2);
  await manager.release('demo', lease.token);
  fs.writeFileSync(file, 'stale');
  await delay(1400);
  assert.equal(writes, 2);
  assert.equal((await send('list')).status, 400);
});

test('only a guarded web list can request the login directory without an explicit path', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const leaseToken = randomUUID();
  let reads = 0;
  const manager = Object.assign(new EventEmitter(), {
    webFileTarget(asset: string, token: string) {
      assert.equal(asset, 'demo~work');
      assert.equal(token, leaseToken);
      return 'mock';
    },
    async sftp(args: { asset: string; action: string; remotePath?: string }) {
      assert.equal(args.asset, 'demo');
      assert.equal(args.action, 'list');
      reads++;
      return { remotePath: args.remotePath ?? '/srv/app', entries: [] };
    },
  });
  registerFiles(app, manager as unknown as Manager, () => ({ ok: false }));
  const send = (action: string, remotePath?: string, token = leaseToken) =>
    app.inject({
      method: 'POST',
      url: '/api/files',
      headers: {
        'x-file-request': encodeURIComponent(
          JSON.stringify({ action, remotePath, asset: 'demo~work', leaseToken: token }),
        ),
      },
    });
  assert.deepEqual((await send('list')).json(), { remotePath: '/srv/app', entries: [] });
  assert.deepEqual((await send('list', '/')).json(), []);
  assert.equal((await send('list', undefined, randomUUID())).statusCode, 400);
  assert.equal((await send('list', 'relative')).statusCode, 400);
  assert.equal((await send('upload')).statusCode, 400);
  assert.equal(reads, 2);
});
