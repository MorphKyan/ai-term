export const editPollMs = 2000;

// A cached label is not evidence of a clean edit after a failed poll, a
// suspended tab or a stalled request. Only recognized, recent states are safe.
export function stopEditWarning(
  path: string,
  status: string,
  checkedAt: number | undefined,
  now: number,
) {
  const stale = checkedAt === undefined || now - checkedAt >= 2 * editPollMs;
  if (!stale && (status === '监听中' || status.startsWith('已同步 '))) return;
  return (stale ? '当前同步状态未确认。' : '') + `停止 ${path} 的同步？未同步的修改可能丢失。`;
}
