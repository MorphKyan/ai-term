export const identifierPattern = /^[A-Za-z0-9_-]{1,64}$/;
// '~' cannot occur in an asset name, so the default connection remains backwards compatible.
export const connectionPattern = /^[A-Za-z0-9_-]{1,64}(?:~[A-Za-z0-9_-]{1,32})?$/;
export function assetOf(key: string) {
  return key.split('~', 1)[0];
}

export const portalCodePattern = /^[A-Za-z0-9-]{3,32}$/;
export const accountNamePattern = /^[A-Za-z0-9_.@-]+$/;

// RPC string limits count UTF-16 code units, not bytes.
export const commandLimit = 65536;
export const commandCwdLimit = 4096;

export interface Bastion {
  id: string;
  name: string;
  host: string;
  port?: number;
  username?: string;
  fingerprint?: string;
  portalUrl?: string;
}
export interface Asset {
  name: string;
  ip: string;
  username?: string;
  bastion: string;
  promptPattern?: string;
  enabled?: boolean;
}
export interface Config {
  bastions: Bastion[];
  assets: Asset[];
  leaseSeconds: number;
  maxSshConnections: number;
  port: number;
}
export type SessionStatus =
  | 'connecting'
  | 'needs_host_verification'
  | 'ready'
  | 'recovering'
  | 'needs_attention'
  | 'target_closed'
  | 'disconnected'
  | 'error';
export interface PortalState {
  url: string;
  username?: string;
  status: 'logged_out' | 'awaiting_code' | 'logged_in' | 'expired';
  message?: string;
}
export interface Lease {
  token: string;
  owner: string;
  purpose?: string;
  kind: 'agent' | 'human';
  expiresAt: number;
}
export interface SessionView {
  asset: string;
  ip: string;
  status: SessionStatus;
  message?: string;
  connectedUsername?: string;
  lease?: Omit<Lease, 'token'>;
  activeOperation?: string;
  command?: string;
  connected?: boolean;
  fingerprint?: string;
}
export function matchesAsset(asset: Asset, session: SessionView, query: string) {
  const term = query.trim().toLowerCase();
  return (
    !term ||
    [
      asset.name,
      asset.ip,
      asset.bastion,
      asset.username,
      session.asset,
      session.command,
      session.connectedUsername,
      session.lease?.owner,
      session.lease?.purpose,
    ].some((value) => value?.toLowerCase().includes(term))
  );
}

export function connectionStats(connections: SessionView[]) {
  return {
    connectionCount: connections.filter((c) => c.connected).length,
    runningCount: connections.filter((c) => c.activeOperation).length,
    occupiedCount: connections.filter((c) => c.lease).length,
    usedSlots: connections.filter((c) => c.connected || c.status === 'connecting').length,
  };
}
export function groupSessions(sessions: SessionView[]) {
  const groups = new Map<string, SessionView[]>();
  for (const session of sessions) {
    const name = assetOf(session.asset);
    const group = groups.get(name) ?? [];
    group.push(session);
    groups.set(name, group);
  }
  return groups;
}
export interface Binding {
  asset: string;
  socket: string;
  name: string;
  pane: string;
}
export type OperationStatus = 'running' | 'completed' | 'interrupted' | 'unknown';
export type ExecutionMode = 'session' | 'subshell';
export interface Operation {
  executionMode?: ExecutionMode;
  id: string;
  asset: string;
  command: string;
  cwd?: string;
  status: OperationStatus;
  exitCode: number | null;
  createdAt: number;
  finishedAt?: number;
  requestId?: string;
  outputDropped: boolean;
  message?: string;
  kind?: 'batch';
  steps?: string[];
}
export interface OperationResult extends Operation {
  output: string;
  truncated: boolean;
  cursor: number;
  totalBytes?: number;
  leaseToken?: string;
  results?: OperationResult[];
}
export interface Batch {
  id: string;
  assets: string[];
  index: number;
  status: 'running' | 'paused' | 'completed' | 'cancelled';
  results: { asset: string; outcome: string }[];
}
export class ToolError extends Error {
  constructor(
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

// Only intentional tool errors may expose details across an adapter boundary.
export function publicError(cause: unknown, code: string, message: string) {
  return cause instanceof ToolError
    ? { code: cause.code, message: cause.message, details: cause.details }
    : { code, message };
}
