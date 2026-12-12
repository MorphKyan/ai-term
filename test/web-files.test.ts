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
