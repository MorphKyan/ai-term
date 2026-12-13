import type { SessionView } from '../src/shared';
import { labels } from './status-labels';

export function commandBlocker(
  session: Pick<SessionView, 'status' | 'lease'> | undefined,
  hasToken: boolean,
  subshell: boolean,
) {
  if (session?.lease && !hasToken) return '当前连接被占用，请等待释放或切换到空闲连接。';
  const status = session?.status ?? 'disconnected';
  if (status === 'disconnected' || status === 'error' || status === 'target_closed')
    return `${labels[status]}，请先连接或复用 SSH。`;
  if (status === 'needs_host_verification') return '请先核实 SSH 主机指纹。';
  if (status !== 'ready') return `${labels[status]}，连接就绪后才能执行命令。`;
  if (!subshell && !hasToken) return '请先接管终端取得占用，再执行命令。';
}

export type CommandDraft = { command: string; cwd: string; subshell: boolean };

export function rememberDraft(
  drafts: Map<string, CommandDraft>,
  draftKey: string,
  next: CommandDraft,
) {
  drafts.delete(draftKey);
  if (!next.command && !next.cwd && !next.subshell) return;
  drafts.set(draftKey, next);
  if (drafts.size > 30) drafts.delete(drafts.keys().next().value!);
}
