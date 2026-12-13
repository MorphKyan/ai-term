import { z } from 'zod';
import {
  accountNamePattern,
  commandLimit,
  commandCwdLimit,
  identifierPattern,
  connectionPattern,
  portalCodePattern,
} from './shared.js';

const identifier = z.string().regex(identifierPattern);
const asset = z.string().regex(connectionPattern).describe('连接键，如 web 或 web~logs');
const assetNameOrIpv4 = z
  .union([asset, z.ipv4()])
  .describe('资产名、唯一 IPv4 或 资产名~标签（独立 SSH）');
const token = z.string().uuid().describe('acquire 返回的 lease.token 或运行中的 leaseToken');
const operationId = z.string().uuid().describe('执行结果的 id');
const waitMs = z
  .number()
  .int()
  .min(0)
  .max(60000)
  .optional()
  .describe('等待毫秒数，默认 30000，0 立即返回');
const requestId = z
  .string()
  .min(1)
  .max(200)
  .optional()
  .describe('每次新命令用新 ID，同一请求重试时复用');
const lease = { asset, leaseToken: token };
const filePath = z
  .string()
  .max(4096)
  .regex(/^\/(?!$)[^\x00]*$/)
  .refine((value) => !value.endsWith('/'));
const remoteFilePath = z
  .string()
  .max(4096)
  .regex(/^\/[^\x00]*$/)
  .refine((value) => value === '/' || !value.endsWith('/'));
const command = z
  .string()
  .min(1)
  .max(commandLimit)
  .regex(/^[^\x00]*$/)
  .describe('完整 Bash 脚本，保留换行和 heredoc，一次提交');
const execution = {
  asset,
  cwd: z
    .string()
    .max(commandCwdLimit)
    .regex(/^[^\x00]*$/)
    .optional(),
  requestId,
  waitMs,
};
const subshell = { ...execution, asset: assetNameOrIpv4, leaseToken: token.optional() };
export const actions = {
  state: z.object({}),
  config_save: z.object({
    config: z.unknown(),
    expectedRevision: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  list: z.object({
    query: z
      .string()
      .trim()
      .max(200)
      .optional()
      .describe('按名称、IP、账号、堡垒机 ID、占用者或用途搜索'),
    enabled: z.boolean().optional(),
    occupied: z.boolean().optional().describe('是否已有租约'),
  }),
  discover: z.object({}),
  connect: z.object({ asset }),
  reconnect: z.object({ asset }),
  import: z.object({ asset, socket: identifier, name: asset }),
  verify_host: z.object({ asset, fingerprint: z.string().max(100) }),
  acquire: z.object({
    asset: assetNameOrIpv4,
    purpose: z.string().trim().max(200).optional().describe('网页展示的任务用途，请勿填写敏感信息'),
  }),
  renew: z.object(lease),
  release: z.object(lease),
  takeover: z.object({ asset }),
  send: z.object({
    ...lease,
    text: z.string().max(128 * 1024),
    submit: z.boolean().optional(),
  }),
  key: z.object({ ...lease, key: z.string().max(20) }),
  read: z.object({ ...lease, cursor: z.number().int().min(0).optional() }),
  resize: z.object({
    ...lease,
    cols: z.number().int().min(20).max(500),
    rows: z.number().int().min(5).max(200),
  }),
  confirm: z.object({ asset, leaseToken: token.optional() }),
  watch: z.object({ asset }),
  close: z.object({ asset }),
  exec: z.object({
    ...execution,
    command,
    leaseToken: token,
  }),
  subshell_exec: z.object({ ...subshell, command }),
  subshell_batch: z.object({
    ...subshell,
    commands: z.array(command).min(1).max(100),
    stopOnError: z.boolean().optional().describe('默认遇非零退出码停止'),
  }),
  portal_login: z.object({
    bastion: identifier,
    username: z.string().trim().min(1).max(200),
    password: z.string().max(4096).optional(),
    remember: z.boolean().optional(),
  }),
  portal_code: z.object({ bastion: identifier, code: z.string().regex(portalCodePattern) }),
  portal_logout: z.object({ bastion: identifier }),
  sftp: z.object({
    asset: z.union([identifier, z.ipv4()]),
    action: z.enum(['upload', 'download', 'list', 'stat', 'mkdir', 'remove', 'rename']),
    localPath: filePath.optional(),
    remotePath: remoteFilePath,
    newPath: remoteFilePath.optional(),
    account: z.string().regex(accountNamePattern).max(100).optional(),
    overwrite: z.boolean().optional(),
  }),
  operation_wait: z.object({ operationId, waitMs, leaseToken: token.optional() }),
  operation_read: z.object({
    operationId,
    cursor: z.number().int().min(0).optional(),
    maxBytes: z
      .number()
      .int()
      .min(16)
      .max(1024 * 1024)
      .optional(),
  }),
  batch_start: z.object({ assets: z.array(identifier).min(1) }),
  batch_action: z.object({
    id: token,
    action: z.enum(['retry', 'skip', 'cancel']),
    expectedIndex: z.number().int().nonnegative().optional(),
  }),
} as const;
export type Action = keyof typeof actions;
export type ActionArgs<A extends Action> = z.infer<(typeof actions)[A]>;
export function isStreamAction(action: unknown): action is 'sftp' {
  return action === 'sftp';
}

export type SftpArgs = ActionArgs<'sftp'>;
export const agentActions = {
  list: '按资产查看 SSH 数量、上限、运行数和 connections 中每条连接的命令、用途与占用者。',
  watch: '只读查看指定 SSH 连接的终端快照，无需租约，不会续期或抢占。',
  subshell_exec: '一次执行整段多行脚本，独立 Bash 自动占用和释放。传已有 leaseToken 时保留租约。',
  subshell_batch: '需要逐步结果时使用。每步独立 Shell，逐步等待。整段脚本用 subshell_exec。',
  acquire:
    '用资产名复用默认 SSH，用 资产名~标签 新建或复用独立 SSH。成功后用 session.asset 和 lease.token 调用 exec 或交互工具。未就绪时查看 session.message 和 webUrl。',
  exec: '在已占用的 Bash 中一次执行多行脚本，保留目录、变量和函数。cwd 改变当前目录。完成后仍需 release。',
  operation_wait: '等待运行中任务，传 leaseToken 可续期。不会重新执行命令。',
  operation_read: '按 id 分页读取命令结果。truncated 为真时传回 cursor 继续读取。',
  renew: '延长租约，长时间暂停前调用。expiresAt 为 Unix 毫秒时间戳。',
  release: '返回 Shell 提示符后释放租约。SSH、目录和环境保留给下一位使用者。',
  send: '交互输入整段放在 text，submit=true 追加回车。脚本用 exec，勿逐行 send。',
  read: '读取终端增量输出。下次传回 cursor，命令结果请用 operation_read。',
  key: '向终端发送控制键，如 Enter、Tab、Ctrl-C。中断后请确认任务状态。',
  sftp: '通过门户操作文件，无需租约。使用绝对路径，不支持通配符。传输需 localPath，重命名需 newPath，覆盖需 overwrite=true。',
} satisfies Partial<Record<Action, string>>;
