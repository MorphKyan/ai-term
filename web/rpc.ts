import { ToolError } from '../src/shared';

function invalidResponse() {
  return new ToolError('INVALID_RESPONSE', '本机后台返回异常。请检查后台是否仍在运行。');
}

export async function call(action: string, args: unknown = {}, signal?: AbortSignal): Promise<any> {
  let response: Response;
  try {
    response = await fetch('/api/rpc', {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, args, owner: '网页用户' }),
    });
  } catch {
    throw new ToolError('SERVICE_UNREACHABLE', '无法连接本机后台。请确认后台正常后再操作。');
  }
  const result: unknown = await response.json().catch(() => undefined);
  if (result && typeof result === 'object' && 'ok' in result) {
    if (result.ok === true && response.status === 200 && !('error' in result))
      return 'result' in result ? result.result : undefined;
    if (result.ok === false && !('result' in result) && 'error' in result) {
      const error = result.error;
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        typeof error.code === 'string' &&
        error.code.trim() &&
        'message' in error &&
        typeof error.message === 'string' &&
        error.message.trim()
      )
        throw new ToolError(error.code, error.message);
    }
  }
  throw invalidResponse();
}

export async function takeover(asset: string): Promise<string> {
  const result: unknown = await call('takeover', { asset });
  if (result && typeof result === 'object' && 'lease' in result) {
    const { lease } = result;
    if (lease && typeof lease === 'object' && 'token' in lease) {
      const { token } = lease;
      if (typeof token === 'string' && token.trim()) return token;
    }
  }
  throw invalidResponse();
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
