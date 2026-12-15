import { z } from 'zod';
import {
  accountNamePattern,
  commandLimit,
  commandCwdLimit,
  identifierPattern,
  connectionPattern,
  configRevisionPattern,
  portalCodePattern,
} from './shared.js';

const identifier = z.string().regex(identifierPattern);
const asset = z.string().regex(connectionPattern).describe('连接键，如 web 或 web~logs');
const assetNameOrIpv4 = z
  .union([asset, z.ipv4()])
  .describe('资产名、唯一 IPv4 或 资产名~标签（独立 SSH）');
const token = z.string().uuid().describe('acquire 返回的 lease.token 或运行中的 leaseToken');
const cursor = z.number().int().min(0).optional();
const operationId = z.string().uuid().describe('执行结果的 id');
export const defaultWaitMs = 300_000;
export const maxWaitMs = 600_000;
export const subshellWaitMs = { default: 30_000, max: 60_000 };
const waitSchema = (fallback: number, max: number) =>
  z
    .number()
    .int()
    .min(0)
    .max(max)
    .optional()
    .describe(`等待毫秒数，默认 ${fallback}，最大 ${max}，0 立即返回`);
const waitMs = waitSchema(defaultWaitMs, maxWaitMs);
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
};
const subshell = {
  ...execution,
  waitMs: waitSchema(subshellWaitMs.default, subshellWaitMs.max),
  asset: assetNameOrIpv4,
  leaseToken: token.optional(),
};
export const actions = {
  state: z.object({}),
  config_save: z.object({
    config: z.unknown(),
    expectedRevision: z.string().regex(configRevisionPattern),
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
  read: z.object({ ...lease, cursor }),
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
    waitMs,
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
    cursor,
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
