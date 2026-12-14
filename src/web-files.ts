import type { FastifyInstance } from 'fastify';
import { promisify } from 'node:util';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm, readFile, writeFile, lstat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { actions } from './actions.js';
import { assetOf, isRemoteFilePath, ToolError } from './shared.js';
import type { Manager } from './core/manager.js';

async function openEditor(file: string) {
  const editor =
    process.env.BASTION_EDITOR || (process.env.WSL_DISTRO_NAME ? 'notepad.exe' : 'xdg-open');
  const filename =
    process.env.WSL_DISTRO_NAME && /\.exe$/i.test(editor)
      ? (await promisify(execFile)('wslpath', ['-w', file])).stdout.trimEnd()
      : file;
  const child = spawn(editor, [filename], { stdio: 'ignore', detached: true });
  try {
    await once(child, 'spawn');
  } catch {
    throw new ToolError('EDITOR', '无法启动本机编辑器，请设置 BASTION_EDITOR。');
  }
  child.unref();
  return child;
}
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const request = actions.renew
  .extend({ action: z.literal('list'), remotePath: z.undefined().optional() })
  .or(
    actions.renew.extend({
      action: z.enum(['list', 'upload', 'download', 'edit', 'status', 'stop']),
      remotePath: actions.sftp.shape.remotePath,
    }),
  );
export function registerFiles(
  app: FastifyInstance,
  manager: Manager,
  errorResult: (e: unknown) => unknown,
) {
  const edits = new Map<
    string,
    { token: string; remotePath: string; file: string; status: string; stop: () => void }
  >();
  const pending = new Set<string>();
  const shutdown = new AbortController();
  app.addContentTypeParser('application/octet-stream', (_req, stream, done) => done(null, stream));
  app.post('/api/files', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    let dir = '';
    let retained = false;
    let detach = () => {};
    try {
      const { asset, leaseToken, action, remotePath } = request.parse(
        JSON.parse(decodeURIComponent(String(req.headers['x-file-request']))),
      );
      const target = manager.webFileTarget(asset, leaseToken);
      if (action === 'status')
        return [...edits.values()]
          .filter((e) => e.token === leaseToken)
          .map(({ remotePath, status, file }) => ({ remotePath, status, file }));
      const key = JSON.stringify([leaseToken, remotePath]);
      if (action === 'stop') {
        edits.get(key)?.stop();
        return { ok: true };
      }
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, shutdown.signal]);
      const cancel = () => controller.abort();
      reply.raw.once('close', cancel);
      const check = () => {
        signal.throwIfAborted();
        if (manager.webFileTarget(asset, leaseToken) !== target)
          throw new ToolError('CONFIG_CHANGED', '资产配置已更改，请重新打开。');
      };
      const guard = () => {
        try {
          check();
        } catch {
          cancel();
        }
      };
      manager.on('change', guard);
      const timer = setInterval(guard, 1000);
      detach = () => {
        clearInterval(timer);
        manager.off('change', guard);
      };
      if (remotePath === undefined) {
        check();
        const result = await manager.sftp({ asset: assetOf(asset), action: 'list' }, { signal });
        check();
        return { remotePath: result.remotePath, entries: result.entries };
      }
      let account: string | undefined;
      const run = async (
        op: 'list' | 'upload' | 'download',
        localPath?: string,
        overwrite = false,
      ) => {
        check();
        const result = await manager.sftp(
          actions.sftp.parse({
            asset: assetOf(asset),
            action: op,
            account,
            remotePath,
            localPath,
            overwrite,
          }),
          { signal },
        );
        check();
        account = result.account;
        return result;
      };
      if (action === 'list') return (await run('list')).entries;
      if (!isRemoteFilePath(remotePath)) throw new ToolError('PATH', '文件路径无效。');
      if (action === 'edit' && (pending.has(key) || edits.has(key)))
        throw new ToolError('OPEN', '文件已打开。');
      if (action === 'edit') pending.add(key);
      try {
        dir = await mkdtemp(path.join(tmpdir(), 'bridge-'));
        const name = path.basename(remotePath);
        const file = path.join(
          dir,
          action === 'edit' ? 'edit-' + name + (process.env.BASTION_EDITOR ? '' : '.txt') : 'data',
        );
        if (action === 'upload') {
          if (req.headers['content-type'] !== 'application/octet-stream')
            throw new ToolError('BODY', '缺少文件内容。');
          await pipeline(
            req.body as NodeJS.ReadableStream,
            createWriteStream(file, { mode: 0o600 }),
            { signal },
          );
          await run('upload', file);
          return { ok: true };
        }
        await run('download', file);
        if (action === 'download') {
          reply
            .header(
              'Content-Disposition',
              "attachment; filename*=UTF-8''" + encodeURIComponent(name),
            )
            .type('application/octet-stream');
          const stream = createReadStream(file);
          const cleanupDir = dir;
          stream.once(
            'close',
            () => void rm(cleanupDir, { recursive: true, force: true }).catch(() => {}),
          );
          dir = '';
          return reply.send(stream);
        }
        const read = async () => {
          const stat = await lstat(file);
          if (!stat.isFile() || stat.size > 16 * 1024 * 1024)
            throw new ToolError('EDIT_SIZE', '仅支持编辑 16 MiB 以内的普通文本文件。');
          const data = await readFile(file);
          if (data.includes(0)) throw new ToolError('BINARY', '二进制文件请使用下载。');
          return data;
        };
        let saved = digest(await read());
        check();
        const child = await openEditor(file);
        check();
        let busy = false;
        let candidate = '';
        let failedVersion = '';
        const snapshot = path.join(dir, 'snapshot');
        const edit = { token: leaseToken, remotePath, file, status: '监听中', stop: cancel };
        const tick = async () => {
          if (busy || signal.aborted) return;
          busy = true;
          try {
            check();
            const data = await read();
            const hash = digest(data);
            const version = hash + ':' + (await lstat(file, { bigint: true })).mtimeNs;
            if (version === failedVersion) return;
            failedVersion = '';
            if (hash === saved) {
              candidate = '';
              if (edit.status === '待同步') edit.status = '监听中';
              return;
            }
            if (candidate !== hash) {
              candidate = hash;
              edit.status = '待同步';
              return;
            }
            edit.status = '上传中';
            await writeFile(snapshot, data, { mode: 0o600 });
            failedVersion = version;
            await run('upload', snapshot, true);
            failedVersion = '';
            saved = hash;
            candidate = '';
            edit.status = '已同步 ' + new Date().toLocaleTimeString();
          } catch (e) {
            edit.status =
              '同步失败，修复后重新保存。' +
              (e instanceof ToolError ? e.message : '请检查本地文件');
            candidate = '';
          } finally {
            busy = false;
          }
        };
        const watcher = setInterval(() => void tick(), 600);
        child.once('exit', (code) => {
          if (code) edit.status = '编辑器退出异常，请检查本地路径';
        });
        reply.raw.off('close', cancel);
        retained = true;
        edits.set(key, edit);
        signal.addEventListener(
          'abort',
          () => {
            clearInterval(watcher);
            detach();
            edits.delete(key);
            void rm(snapshot, { force: true }).catch(() => {});
          },
          { once: true },
        );
        return { file };
      } finally {
        if (action === 'edit') pending.delete(key);
      }
    } catch (e) {
      return reply.code(400).send(errorResult(e));
    } finally {
      if (!retained) {
        detach();
        if (dir) await rm(dir, { recursive: true, force: true });
      }
    }
  });
  return () => shutdown.abort();
}
