import * as z from 'zod/mini';
import { replyKind, ToolError } from '../src/shared';

const nonblank = z.string().check(z.regex(/\S/));
const envelope = z.strictObject({
  ok: z.boolean(),
  result: z.optional(z.unknown()),
  error: z.optional(z.object({ code: nonblank, message: nonblank })),
});
const acquired = z.object({ lease: z.object({ token: nonblank }) });

export async function localRequest(path: string, init?: RequestInit) {
  const response = await fetch(path, { ...init, redirect: 'error' });
  return { response, kind: replyKind(response.status, response.headers.has('content-range')) };
}

function invalidResponse() {
  return new ToolError('INVALID_RESPONSE', '本机后台返回异常。请检查后台是否仍在运行。');
}

export async function call(
  action: string,
  args: unknown = {},
  signal?: AbortSignal,
): Promise<unknown> {
  let receipt;
  try {
    receipt = await localRequest('/api/rpc', {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, args, owner: '网页用户' }),
    });
  } catch {
    throw new ToolError('SERVICE_UNREACHABLE', '无法连接本机后台。请确认后台正常后再操作。');
  }
  const { response, kind } = receipt;
  if (!kind) throw invalidResponse();
  const reply = envelope.safeParse(await response.json().catch(() => undefined));
  if (!reply.success) throw invalidResponse();
  const { ok, result, error } = reply.data;
  if (ok && !error && kind === 'ok') return result;
  if (!ok && error && !('result' in reply.data)) throw new ToolError(error.code, error.message);
  throw invalidResponse();
}

export async function takeover(asset: string): Promise<string> {
  const result = acquired.safeParse(await call('takeover', { asset }));
  if (!result.success) throw invalidResponse();
  return result.data.lease.token;
}

export async function leaseAction(
  action: 'renew' | 'release' | 'confirm' | 'interrupt',
  asset: string,
  leaseToken: string | undefined,
  forget: (asset: string, token: string) => void,
) {
  try {
    if (action === 'interrupt') await call('key', { asset, leaseToken, key: 'Ctrl-C' });
    else await call(action, { asset, leaseToken });
  } catch (error) {
    if (
      leaseToken &&
      error instanceof ToolError &&
      ['LEASE_INVALID', 'NOT_CONNECTED', 'UNKNOWN_ASSET'].includes(error.code)
    )
      forget(asset, leaseToken);
    throw error;
  }
  if (leaseToken && (action === 'release' || action === 'confirm')) forget(asset, leaseToken);
}
