import type { Batch, OperationStatus, SessionStatus, SessionView } from '../src/shared';

export const labels: Record<SessionStatus | OperationStatus | Batch['status'], string> = {
  connecting: '连接中',
  needs_host_verification: '核实主机',
  ready: '已连接',
  recovering: '中断确认中',
  needs_attention: '待人工处理',
  target_closed: '目标连接结束',
  disconnected: '未连接',
  error: '连接失败',
  running: '执行中',
  completed: '已完成',
  interrupted: '已中断',
  unknown: '结果未知',
  paused: '已暂停',
  cancelled: '已取消',
};

export function accountLabel(session: SessionView | undefined, configured?: string) {
  if (session?.connected)
    return session.connectedUsername ? '当前账号：' + session.connectedUsername : '当前账号未确认';
  return configured ? '配置账号：' + configured : '门户自动选择';
}
