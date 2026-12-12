import { z } from 'zod';
import { connectionPattern, identifierPattern } from '../src/shared';
import type { Batch, Config, Operation, PortalState, SessionView } from '../src/shared';

type Snapshot = {
  config: Config;
  configRevision: string;
  sessions: SessionView[];
  batches: Batch[];
  operations: Operation[];
  portal: Record<string, PortalState>;
  portalCredentials: Record<string, boolean>;
};

const text = z.string();
const name = text.regex(identifierPattern);
const connection = text.regex(connectionPattern);
const optionalText = text.optional();
const integer = z.number().int();
const config = z.object({
  bastions: z.array(
    z.object({
      id: name,
      name: text,
      host: text,
      port: integer.optional(),
      username: optionalText,
      fingerprint: optionalText,
      portalUrl: optionalText,
    }),
  ),
  assets: z.array(
    z.object({
      name,
      ip: z.ipv4(),
      bastion: name,
      username: optionalText,
      promptPattern: optionalText,
      enabled: z.boolean().optional(),
    }),
  ),
  leaseSeconds: integer.min(10).max(86400),
  maxSshConnections: integer.positive(),
  port: integer.min(1024).max(65535),
});
const session = z.object({
  asset: connection,
  ip: z.ipv4(),
  status: z.enum([
    'connecting',
    'needs_host_verification',
    'ready',
    'recovering',
    'needs_attention',
    'target_closed',
    'disconnected',
    'error',
  ]),
  message: optionalText,
  connectedUsername: optionalText,
  lease: z
    .object({
      owner: text,
      purpose: optionalText,
      kind: z.enum(['agent', 'human']),
      expiresAt: z.number(),
    })
    .optional(),
  activeOperation: optionalText,
  command: optionalText,
  connected: z.boolean().optional(),
  fingerprint: optionalText,
});
const operation = z.object({
  id: text,
  asset: connection,
  command: text,
  cwd: optionalText,
  status: z.enum(['running', 'completed', 'interrupted', 'unknown']),
  exitCode: integer.nullable(),
  createdAt: z.number(),
  finishedAt: z.number().optional(),
  requestId: optionalText,
  outputDropped: z.boolean(),
  message: optionalText,
  kind: z.literal('batch').optional(),
  executionMode: z.enum(['session', 'subshell']).optional(),
  steps: z.array(text).optional(),
});
const batch = z.object({
  id: text,
  assets: z.array(connection),
  index: integer.nonnegative(),
  status: z.enum(['running', 'paused', 'completed', 'cancelled']),
  results: z.array(z.object({ asset: connection, outcome: text })),
});
const portalState = z.object({
  url: text,
  username: optionalText,
  message: optionalText,
  status: z.enum(['logged_out', 'awaiting_code', 'logged_in', 'expired']),
});
const snapshot = z.object({
  config,
  configRevision: text.regex(/^[0-9a-f]{64}$/),
  sessions: z.array(session),
  operations: z.array(operation),
  batches: z.array(batch),
  portal: z.record(name, portalState),
  portalCredentials: z.record(name, z.boolean()),
}) satisfies z.ZodType<Snapshot>;
export type { Snapshot };
export function parseSnapshot(value: unknown): Snapshot | undefined {
  const parsed = snapshot.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
