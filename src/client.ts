import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { SftpProgress } from './core/sftp.js';
import { Store } from './core/store.js';
import { ToolError } from './shared.js';

const rpcEnvelope = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), result: z.unknown().nonoptional() }),
  z.strictObject({
    ok: z.literal(false),
    error: z.object({
      code: z.string().min(1),
      message: z.string(),
      details: z.unknown().optional(),
    }),
  }),
]);

export function rpc(
  action: string,
  args: unknown = {},
  owner = 'CLI',
  store = new Store(),
): Promise<any> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let submitted = false;
    function fail(error: ToolError) {
      if (settled) return;
      settled = true;
      reject(error);
    }
    function disconnected() {
      fail(new ToolError('RPC_CONNECTION_LOST', '后台回执连接中断，操作结果未知，请先核对状态。'));
    }
    const req = http.request(
      {
        socketPath: store.socketPath,
        path: '/rpc',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      },
      (res) => {
        submitted = true;
        let text = '';
        res.setEncoding('utf8');
        res.on('error', disconnected);
        res.on('aborted', disconnected);
        res.on('close', disconnected);
        if (res.statusCode === 413)
          fail(new ToolError('RPC_REQUEST_TOO_LARGE', '后台请求超过 1 MiB 限制。'));
        res.on('data', (chunk) => {
          if (!settled) text += chunk;
        });
        res.on('end', () => {
          if (settled) return;
          try {
            const reply = rpcEnvelope.parse(JSON.parse(text));
            // The local daemon only returns complete successful RPC results on HTTP 200.
            if (reply.ok && res.statusCode !== 200) throw new Error('Unexpected RPC status');
            if (!reply.ok) {
              const { code, message, details } = reply.error;
              return fail(new ToolError(code, message, details));
            }
            settled = true;
            resolve(reply.result);
          } catch {
            fail(
              new ToolError(
                'INVALID_RPC_RESPONSE',
                '后台回执格式无效，操作结果未知，请先核对状态。',
              ),
            );
          }
        });
      },
    );
    req.on('finish', () => {
      submitted = true;
    });
    req.on('error', (error: NodeJS.ErrnoException) => {
      // Only a missing or refused socket can signal daemon startup or shutdown.
      if (!submitted && (error.code === 'ENOENT' || error.code === 'ECONNREFUSED'))
        return fail(new ToolError('DAEMON_UNAVAILABLE', '后台未运行。'));
      disconnected();
    });
    req.on('close', disconnected);
    req.setTimeout(70000, () => {
      if (settled) return;
      disconnected();
      req.destroy();
    });
    req.end(JSON.stringify({ action, args, owner }));
  });
}
const byteCount = z.int().nonnegative();
const streamFrame = z.union([
  z.strictObject({
    progress: z.object({
      phase: z.enum(['upload', 'download']),
      transferredBytes: byteCount,
      totalBytes: byteCount.nullable(),
    }),
  }),
  rpcEnvelope,
]);

function parseFrame(line: string, statusCode: number | undefined) {
  try {
    const frame = streamFrame.parse(JSON.parse(line));
    if (statusCode !== 200 && ('progress' in frame || frame.ok))
      throw new Error('Unexpected stream status');
    return frame;
  } catch {
    throw new ToolError('INVALID_STREAM_RESPONSE', '后台操作回执格式无效。');
  }
}

interface StreamOptions {
  signal?: AbortSignal;
  progress?: (value: SftpProgress) => void;
}
export function streamRpc(
  action: 'sftp',
  args: unknown,
  owner: string,
  options: StreamOptions = {},
  store = new Store(),
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let settled = false;
    function fail(error: unknown) {
      if (settled) return;
      settled = true;
      reject(error);
    }
    function disconnected() {
      if (settled) return;
      // A fully buffered response can close without HTTP emitting the request's AbortError.
      if (options.signal?.aborted)
        return fail(
          Object.assign(new Error('The operation was aborted', { cause: options.signal.reason }), {
            name: 'AbortError',
            code: 'ABORT_ERR',
          }),
        );
      fail(new ToolError('STREAM_CONNECTION_LOST', '操作回执连接中断。'));
    }
    const req = http.request(
      {
        socketPath: store.socketPath,
        path: '/stream',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: options.signal,
      },
      (res) => {
        let pending = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          if (settled) return;
          try {
            // Only the new chunk can contain a delimiter we have not seen yet.
            let offset = 0;
            // A progress handler may cancel while more frames are already buffered.
            while (!settled && !options.signal?.aborted && offset < chunk.length) {
              const newline = chunk.indexOf('\n', offset);
              if (newline === -1) {
                pending += chunk.slice(offset);
                return;
              }
              const message = parseFrame(pending + chunk.slice(offset, newline), res.statusCode);
              pending = '';
              offset = newline + 1;
              if ('progress' in message) {
                options.progress?.(message.progress);
                continue;
              }
              if (!message.ok) {
                const { code, message: text, details } = message.error;
                return fail(new ToolError(code, text, details));
              }
              settled = true;
              return resolve(message.result);
            }
          } catch (error) {
            fail(error);
            req.destroy();
          }
        });
        res.on('error', disconnected);
        res.on('aborted', disconnected);
        res.on('close', disconnected);
        res.on('end', disconnected);
      },
    );
    req.on('error', fail);
    req.on('close', disconnected);
    req.setTimeout(600_000, () => {
      if (settled) return;
      disconnected();
      req.destroy();
    });
    req.end(JSON.stringify({ action, args, owner }));
  });
}
export async function ensureDaemon() {
  const store = new Store();
  try {
    await rpc('list', {}, 'CLI', store);
    return;
  } catch (e) {
    if (!(e instanceof ToolError) || e.code !== 'DAEMON_UNAVAILABLE') throw e;
  }
  const source = import.meta.url.endsWith('.ts');
  const entry = fileURLToPath(new URL(source ? './cli.ts' : './cli.js', import.meta.url));
  const log = fs.openSync(path.join(store.stateDir, 'daemon.log'), 'a', 0o600);
  const child = spawn(process.execPath, [...(source ? ['--import', 'tsx'] : []), entry, 'serve'], {
    detached: true,
    stdio: ['ignore', log, log],
  });
  child.unref();
  fs.closeSync(log);
  for (let i = 0; i < 100; i++) {
    await delay(100);
    try {
      await rpc('list', {}, 'CLI', store);
      return;
    } catch {}
  }
  throw new ToolError(
    'DAEMON_START_FAILED',
    '后台启动失败，请检查本机私有 daemon.log；可能端口已被占用。',
  );
}
export async function stopDaemon(store = new Store()) {
  const result = await rpc('shutdown', {}, 'CLI', store);
  for (let i = 0; i < 100; i++) {
    await delay(100);
    try {
      await rpc('list', {}, 'CLI', store);
    } catch (e) {
      if (e instanceof ToolError && e.code === 'DAEMON_UNAVAILABLE') return result;
      throw e;
    }
  }
  throw new ToolError('STOP_TIMEOUT', '后台停止尚未完成，请检查本机状态。');
}
