import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { SftpProgress } from './core/sftp.js';
import { Store } from './core/store.js';
import { replyKind, ToolError } from './shared.js';
import { isStreamAction, maxWaitMs } from './actions.js';

// Only the transport can establish absence. A daemon error code is not socket evidence.
class DaemonUnavailable extends ToolError {}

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

function parseFrame<T extends z.infer<typeof streamFrame>>(
  schema: z.ZodType<T>,
  line: string,
  response: http.IncomingMessage,
) {
  const kind = replyKind(response.statusCode, response.headers?.['content-range'] !== undefined);
  if (!kind) return;
  try {
    const frame = schema.parse(JSON.parse(line));
    if (kind === 'ok' || (!('progress' in frame) && !frame.ok)) return frame;
  } catch {
    // Do not let an invalid wire payload escape into an adapter diagnostic.
  }
}

interface StreamOptions {
  signal?: AbortSignal;
  progress?: (value: SftpProgress) => void;
}
export function rpc(
  action: string,
  args: unknown = {},
  owner = 'CLI',
  store = new Store(),
): Promise<any> {
  return post(action, args, owner, store);
}

export function streamRpc(
  action: 'sftp',
  args: unknown,
  owner: string,
  options: StreamOptions = {},
  store = new Store(),
): Promise<unknown> {
  return post(action, args, owner, store, options);
}

// Both transports submit once and settle once. Only the stream accepts progress frames.
function post(
  action: string,
  args: unknown,
  owner: string,
  store: Store,
  mode?: StreamOptions | 'probe',
) {
  const options = mode === 'probe' ? undefined : mode;
  return new Promise<unknown>((resolve, reject) => {
    let settled = false;
    let submitted = false;
    function fail(error: unknown) {
      if (settled) return;
      settled = true;
      reject(error);
    }
    function finish(reply: z.infer<typeof rpcEnvelope>) {
      if (!reply.ok) {
        const { code, message, details } = reply.error;
        return fail(new ToolError(code, message, details));
      }
      settled = true;
      resolve(reply.result);
    }
    function disconnected() {
      if (settled) return;
      if (!options)
        return fail(
          new ToolError('RPC_CONNECTION_LOST', '后台回执连接中断，操作结果未知，请先核对状态。'),
        );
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
        path: options ? '/stream' : '/rpc',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(mode === 'probe' ? { Prefer: 'return=minimal' } : {}),
        },
        signal: options?.signal,
      },
      (res) => {
        submitted = true;
        res.setEncoding('utf8');
        res.on('error', disconnected);
        res.on('aborted', disconnected);
        res.on('close', disconnected);
        if (!options) {
          let text = '';
          if (res.statusCode === 413 && res.headers?.['content-range'] === undefined)
            fail(new ToolError('RPC_REQUEST_TOO_LARGE', '后台请求超过 1 MiB 限制。'));
          res.on('data', (chunk) => {
            if (!settled) text += chunk;
          });
          res.on('end', () => {
            if (settled) return;
            const reply = parseFrame(rpcEnvelope, text, res);
            if (reply) finish(reply);
            else
              fail(
                new ToolError(
                  'INVALID_RPC_RESPONSE',
                  '后台回执格式无效，操作结果未知，请先核对状态。',
                ),
              );
          });
          return;
        }
        res.on('end', disconnected);
        let pending = '';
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
              const message = parseFrame(streamFrame, pending + chunk.slice(offset, newline), res);
              if (!message)
                throw new ToolError('INVALID_STREAM_RESPONSE', '后台操作回执格式无效。');
              pending = '';
              offset = newline + 1;
              if ('progress' in message) {
                options.progress?.(message.progress);
                continue;
              }
              return finish(message);
            }
          } catch (error) {
            fail(error);
            req.destroy();
          }
        });
      },
    );
    req.on('finish', () => {
      submitted = true;
    });
    req.on('error', (error: NodeJS.ErrnoException) => {
      if (options) return fail(error);
      // Only a missing or refused socket can signal daemon startup or shutdown.
      if (!submitted && (error.code === 'ENOENT' || error.code === 'ECONNREFUSED'))
        return fail(new DaemonUnavailable('DAEMON_UNAVAILABLE', '后台未运行。'));
      disconnected();
    });
    req.on('close', disconnected);
    const rpcTimeout =
      action === 'exec' || action === 'operation_wait' ? maxWaitMs + 70_000 : 70_000;
    req.setTimeout(options ? 600_000 : rpcTimeout, () => {
      if (settled) return;
      disconnected();
      req.destroy();
    });
    req.end(JSON.stringify({ action, args, owner }));
  });
}

async function daemonReady(store: Store) {
  try {
    // Older daemons ignore the hint and return their full list as before.
    await post('list', {}, 'CLI', store, 'probe');
    return true;
  } catch (error) {
    if (error instanceof DaemonUnavailable) return false;
    throw error;
  }
}
async function waitForDaemon(store: Store, ready: boolean) {
  for (let i = 0; i < 100; i++) {
    await delay(100);
    if ((await daemonReady(store)) === ready) return true;
  }
  return false;
}

function launchDaemon(store: Store) {
  const source = import.meta.url.endsWith('.ts');
  const entry = fileURLToPath(new URL(source ? './cli.ts' : './cli.js', import.meta.url));
  const log = fs.openSync(path.join(store.stateDir, 'daemon.log'), 'a', 0o600);
  try {
    spawn(process.execPath, [...(source ? ['--import', 'tsx'] : []), entry, 'serve'], {
      detached: true,
      stdio: ['ignore', log, log],
    }).unref();
  } finally {
    fs.closeSync(log);
  }
}

// Keep the readiness probe and subsequent calls on the same local store.
export async function connectDaemon(owner = 'CLI') {
  const store = new Store();
  if (!(await daemonReady(store))) {
    launchDaemon(store);
    if (!(await waitForDaemon(store, true)))
      throw new ToolError(
        'DAEMON_START_FAILED',
        '后台启动失败，请检查本机私有 daemon.log；可能端口已被占用。',
      );
  }
  return (action: string, args: unknown = {}, options?: StreamOptions) =>
    isStreamAction(action)
      ? streamRpc(action, args, owner, options, store)
      : rpc(action, args, owner, store);
}
export async function stopDaemon(store = new Store()) {
  const result = await rpc('shutdown', {}, 'CLI', store);
  if (!(await waitForDaemon(store, false)))
    throw new ToolError('STOP_TIMEOUT', '后台停止尚未完成，请检查本机状态。');
  return result;
}
