import { dequal } from 'dequal/lite';
import * as z from 'zod/mini';
import {
  batchStatuses,
  connectionPattern,
  executionModes,
  identifierPattern,
  leaseKinds,
  operationStatuses,
  portalStatuses,
  sessionStatuses,
  settingLimits,
  type Batch,
  type Binding,
  type Config,
  type Operation,
  type OperationResult,
  type PortalState,
  type SessionView,
} from '../src/shared';

type Snapshot = {
  config: Config;
  configRevision: string;
  sessions: SessionView[];
  batches: Batch[];
  operations: Operation[];
  portal: Record<string, PortalState>;
  portalCredentials: Record<string, boolean>;
};

export const assetIp = z.ipv4();
const text = z.string();
const name = text.check(z.regex(identifierPattern));
const connection = text.check(z.regex(connectionPattern));
const optionalText = z.optional(text);
const integer = z.int();
const config = z.object({
  bastions: z.array(
    z.object({
      id: name,
      name: text,
      host: text,
      port: z.optional(integer),
      username: optionalText,
      fingerprint: optionalText,
      portalUrl: optionalText,
    }),
  ),
  assets: z.array(
    z.object({
      name,
      ip: assetIp,
      bastion: name,
      username: optionalText,
      promptPattern: optionalText,
      enabled: z.optional(z.boolean()),
    }),
  ),
  leaseSeconds: integer.check(
    z.gte(settingLimits.leaseSeconds.min),
    z.lte(settingLimits.leaseSeconds.max),
  ),
  maxSshConnections: integer.check(z.positive()),
  port: integer.check(z.gte(settingLimits.port.min), z.lte(settingLimits.port.max)),
});
const session = z.object({
  asset: connection,
  ip: assetIp,
  status: z.enum(sessionStatuses),
  message: optionalText,
  connectedUsername: optionalText,
  lease: z.optional(
    z.object({
      owner: text,
      purpose: optionalText,
      kind: z.enum(leaseKinds),
      expiresAt: z.number(),
    }),
  ),
  activeOperation: optionalText,
  command: optionalText,
  connected: z.optional(z.boolean()),
  fingerprint: optionalText,
});
export type ImportChoice = Pick<Binding, 'socket' | 'name'>;
const nonempty = text.check(z.minLength(1));
const discovered = z.array(z.object({ socket: name, name: nonempty, pane: nonempty }));

export function readImportChoices(value: unknown): ImportChoice[] {
  const parsed = discovered.safeParse(value);
  if (!parsed.success) throw new Error('无法读取已有连接列表，请重试。');
  // Discovery lists panes, but import addresses a session by socket and name.
  const choices = new Map<string, ImportChoice>();
  for (const { socket, name } of parsed.data) {
    if (connectionPattern.test(name)) choices.set(socket + ':' + name, { socket, name });
  }
  return [...choices.values()];
}

const pendingExecution = z.object({ status: text, session });

export function pendingConnection(value: unknown, asset: string) {
  if (!value || typeof value !== 'object' || 'id' in value) return;
  const parsed = pendingExecution.safeParse(value);
  if (!parsed.success) return;
  const { session, status } = parsed.data;
  if (session.asset === asset && session.status === status && status !== 'ready')
    return session.status;
}

const operation = z.object({
  id: text,
  asset: connection,
  command: text,
  cwd: optionalText,
  status: z.enum(operationStatuses),
  exitCode: z.nullable(integer),
  createdAt: z.number(),
  finishedAt: z.optional(z.number()),
  requestId: optionalText,
  outputDropped: z.boolean(),
  message: optionalText,
  kind: z.optional(z.literal('batch')),
  executionMode: z.optional(z.enum(executionModes)),
  steps: z.optional(z.array(text)),
});
// RPC results reach the command panel independently of the event stream.
const operationResult = z.extend(operation, {
  id: text.check(z.minLength(1)),
  output: text,
  cursor: integer.check(z.nonnegative()),
  totalBytes: z.optional(integer.check(z.nonnegative())),
  truncated: z.boolean(),
  leaseToken: optionalText,
}) satisfies z.ZodMiniType<OperationResult>;

// A new execution has no operation ID yet. Match the request before trusting its result.
export function readResult(
  value: unknown,
  asset: string,
  expected: { id: string; cursor?: number } | { requestId: string },
): OperationResult {
  const parsed = operationResult.safeParse(value);
  if (
    !parsed.success ||
    parsed.data.asset !== asset ||
    ('id' in expected
      ? parsed.data.id !== expected.id
      : parsed.data.requestId !== expected.requestId)
  ) {
    throw new Error('收到无效的操作结果，已保留之前的内容。');
  }
  const { totalBytes, cursor, truncated, output } = parsed.data;
  const start = 'id' in expected ? expected.cursor : undefined;
  // Cursors count raw bytes. Cleaning can erase a whole page; only EOF may stay put.
  if (
    (totalBytes !== undefined && (cursor > totalBytes || truncated !== cursor < totalBytes)) ||
    (start !== undefined && (cursor < start || (cursor === start && (output !== '' || truncated))))
  ) {
    throw new Error('输出分页异常，已保留当前内容。请重试读取，无需重新执行命令。');
  }
  return parsed.data;
}

const batch = z.object({
  id: text,
  assets: z.array(connection),
  index: integer.check(z.nonnegative()),
  status: z.enum(batchStatuses),
  results: z.array(z.object({ asset: connection, outcome: text })),
});
const portalState = z.object({
  url: text,
  username: optionalText,
  message: optionalText,
  status: z.enum(portalStatuses),
});
export function isPortalState(value: unknown): value is PortalState {
  return portalState.safeParse(value).success;
}
const snapshot = z.object({
  config,
  configRevision: text.check(z.regex(/^[0-9a-f]{64}$/)),
  sessions: z.array(session),
  operations: z.array(operation),
  batches: z.array(batch),
  portal: z.record(name, portalState),
  portalCredentials: z.record(name, z.boolean()),
}) satisfies z.ZodMiniType<Snapshot>;
export type { Snapshot };
export function parseSnapshot(value: unknown): Snapshot | undefined {
  const parsed = snapshot.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

// Scalar settings and gateway edits must not invalidate the sorted inventory.
function reconcileConfig(current: Config, next: Config) {
  const assets = dequal(current.assets, next.assets) ? current.assets : next.assets;
  const bastions = dequal(current.bastions, next.bastions) ? current.bastions : next.bastions;
  const merged = { ...next, assets, bastions };
  return assets === current.assets && bastions === current.bastions && dequal(current, merged)
    ? current
    : merged;
}

// Keep validated metadata stable across unrelated events. A revision alone says
// nothing about sessions, and even the config must match before we reuse it.
export function reconcileWorkspace(current: Snapshot | undefined, next: Snapshot) {
  if (!current) return next;
  return {
    ...next,
    config: reconcileConfig(current.config, next.config),
    sessions: dequal(current.sessions, next.sessions) ? current.sessions : next.sessions,
    operations: dequal(current.operations, next.operations) ? current.operations : next.operations,
  };
}
