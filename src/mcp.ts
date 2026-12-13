#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { randomUUID } from 'node:crypto';
import { actions, type Action, isStreamAction } from './actions.js';
import { ensureDaemon, rpc, streamRpc } from './client.js';
import { publicError } from './shared.js';
import type { SftpProgress } from './core/sftp.js';

const server = new McpServer(
  { name: 'bastion-bridge', version: '0.1.0' },
  {
    instructions:
      '多行脚本放入一个 command 一次提交，避免逐行调用。单次用 subshell_exec，需要逐步结果才用 subshell_batch。需要保留 Shell 状态时用 acquire → exec → release。运行中用 operation_wait，传 operationId=id 和可用的 leaseToken。状态 unknown 时先核实结果，勿自动重试。门户登录和 SSH 指纹确认由用户在网页完成。',
  },
);
const owner = `Agent ${randomUUID().slice(0, 8)}`;
function register(
  action: Action,
  effect: 'observe' | 'repeatable' | 'change' | 'destructive',
  description: string,
) {
  server.registerTool(
    action,
    {
      description,
      inputSchema: actions[action].shape,
      annotations: {
        readOnlyHint: effect === 'observe',
        destructiveHint: effect === 'destructive',
        idempotentHint: effect === 'observe' || effect === 'repeatable',
      },
    },
    async (args: unknown, extra: RequestHandlerExtra<ServerRequest, ServerNotification>) => {
      try {
        await ensureDaemon();
        const token = extra._meta?.progressToken;
        const progress =
          token === undefined
            ? undefined
            : (value: SftpProgress) => {
                void extra
                  .sendNotification({
                    method: 'notifications/progress',
                    params: {
                      progressToken: token,
                      progress: value.transferredBytes,
                      total: value.totalBytes ?? undefined,
                      message: JSON.stringify(value),
                    },
                  })
                  .catch(() => {});
              };
        const result = isStreamAction(action)
          ? await streamRpc(action, args, owner, { signal: extra.signal, progress })
          : await rpc(action, args, owner);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result) }],
          structuredContent: { result },
        };
      } catch (e) {
        const error = publicError(e, 'TOOL_ERROR', '调用失败，请检查本机状态。');
        return {
          isError: true,
          structuredContent: { error },
          content: [{ type: 'text' as const, text: JSON.stringify(error) }],
        };
      }
    },
  );
}

register(
  'list',
  'observe',
  '按资产查看 SSH 数量、上限、运行数和 connections 中每条连接的命令、用途与占用者。',
);
register('watch', 'observe', '只读查看指定 SSH 连接的终端快照，无需租约，不会续期或抢占。');
register(
  'subshell_exec',
  'destructive',
  '一次执行整段多行脚本，独立 Bash 自动占用和释放。传已有 leaseToken 时保留租约。',
);
register(
  'subshell_batch',
  'destructive',
  '需要逐步结果时使用。每步独立 Shell，逐步等待。整段脚本用 subshell_exec。',
);
register(
  'acquire',
  'change',
  '用资产名复用默认 SSH，用 资产名~标签 新建或复用独立 SSH。成功后用 session.asset 和 lease.token 调用 exec 或交互工具。未就绪时查看 session.message 和 webUrl。',
);
register(
  'exec',
  'destructive',
  '在已占用的 Bash 中一次执行多行脚本，保留目录、变量和函数。cwd 改变当前目录。完成后仍需 release。',
);
register(
  'operation_wait',
  'repeatable',
  '等待运行中任务，传 leaseToken 可续期。不会重新执行命令。',
);
register(
  'operation_read',
  'observe',
  '按 id 分页读取命令结果。truncated 为真时传回 cursor 继续读取。',
);
register('renew', 'repeatable', '延长租约，长时间暂停前调用。expiresAt 为 Unix 毫秒时间戳。');
register('release', 'change', '返回 Shell 提示符后释放租约。SSH、目录和环境保留给下一位使用者。');
register(
  'send',
  'destructive',
  '交互输入整段放在 text，submit=true 追加回车。脚本用 exec，勿逐行 send。',
);
register('read', 'repeatable', '读取终端增量输出。下次传回 cursor，命令结果请用 operation_read。');
register('key', 'destructive', '向终端发送控制键，如 Enter、Tab、Ctrl-C。中断后请确认任务状态。');
register(
  'sftp',
  'destructive',
  '通过门户操作文件，无需租约。使用绝对路径，不支持通配符。传输需 localPath，重命名需 newPath，覆盖需 overwrite=true。',
);

server.connect(new StdioServerTransport()).catch(() => {
  process.stderr.write('MCP initialization failed.\n');
  process.exitCode = 1;
});
