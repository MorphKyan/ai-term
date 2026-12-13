export const identifierPattern = /^[A-Za-z0-9_-]{1,64}$/;
// '~' cannot occur in an asset name, so the default connection remains backwards compatible.
export const connectionPattern = /^[A-Za-z0-9_-]{1,64}(?:~[A-Za-z0-9_-]{1,32})?$/;
export function assetOf(key: string) {
  const separator = key.indexOf('~');
  return separator === -1 ? key : key.slice(0, separator);
}

export const configRevisionPattern = /^[0-9a-f]{64}$/;
export const portalCodePattern = /^[A-Za-z0-9-]{3,32}$/;
export const accountNamePattern = /^[A-Za-z0-9_.@-]+$/;

export function isBasename(name: unknown): name is string {
  return (
    typeof name === 'string' && name !== '' && name !== '.' && name !== '..' && !/[/\0]/.test(name)
  );
}

// An edit or transfer names one file. Never silently normalize a different target.
export function isRemoteFilePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.startsWith('/') &&
    value.slice(1).split('/').every(isBasename)
  );
}

// Ranged, provisional and redirect replies cannot confirm a local operation.
export function replyKind(status: number | undefined, ranged: boolean) {
  if (!status || ranged) return;
  if (status === 200) return 'ok';
  if (status >= 400 && status < 600) return 'error';
}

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

export function assetIdentity({ bastion, ip, username }: Asset) {
  return `${bastion}:${ip}:${username ?? ''}`;
}

export function indexAssetIdentities(assets: Asset[], exceptIndex?: number) {
  const names = new Set<string>();
  const connections = new Map<string, Asset>();
  assets.forEach((asset, index) => {
    if (index === exceptIndex) return;
    names.add(asset.name);
    const key = assetIdentity(asset);
    if (!connections.has(key)) connections.set(key, asset);
  });
  return { names, connections };
}

export const settingLimits = {
  leaseSeconds: { min: 10, max: 86400 },
  maxSshConnections: { min: 1 },
  port: { min: 1024, max: 65535 },
} as const;

export interface Config {
  bastions: Bastion[];
  assets: Asset[];
  leaseSeconds: number;
  maxSshConnections: number;
  port: number;
}
export const sessionStatuses = [
  'connecting',
  'needs_host_verification',
  'ready',
  'recovering',
  'needs_attention',
  'target_closed',
  'disconnected',
  'error',
] as const;
export type SessionStatus = (typeof sessionStatuses)[number];
export function acceptsTerminalText(status?: SessionStatus) {
  return status === 'ready' || status === 'needs_attention';
}
export function terminalVisible(status?: SessionStatus) {
  return acceptsTerminalText(status) || status === 'recovering';
}
export const portalStatuses = ['logged_out', 'awaiting_code', 'logged_in', 'expired'] as const;
export interface PortalState {
  url: string;
  username?: string;
  status: (typeof portalStatuses)[number];
  message?: string;
}
export const leaseKinds = ['agent', 'human'] as const;
export interface Lease {
  token: string;
  owner: string;
  purpose?: string;
  kind: (typeof leaseKinds)[number];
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
const anySession = () => true;
function contains(value: string | undefined, term: string) {
  return value?.toLowerCase().includes(term) ?? false;
}

// Prepare the shared search once per inventory; preserve case for exact shell labels.
export function sessionMatcher(query: string) {
  const term = query.trim();
  const folded = term.toLowerCase();
  const matchesRow = (session: SessionView) =>
    contains(session.asset, folded) ||
    contains(session.command, folded) ||
    contains(session.connectedUsername, folded) ||
    contains(session.lease?.owner, folded) ||
    contains(session.lease?.purpose, folded);

  function forAsset(asset: Asset) {
    // A hit on shared metadata applies to all siblings.
    if (
      !folded ||
      contains(asset.name, folded) ||
      contains(asset.ip, folded) ||
      contains(asset.bastion, folded) ||
      contains(asset.username, folded)
    )
      return anySession;
    return matchesRow;
  }
  return { term, folded, forAsset };
}

export function emptySessionGroup() {
  return {
    rows: [] as SessionView[],
    stats: { connectionCount: 0, runningCount: 0, occupiedCount: 0, usedSlots: 0 },
  };
}
export function countSession(
  stats: ReturnType<typeof emptySessionGroup>['stats'],
  session: SessionView,
) {
  if (session.connected) stats.connectionCount++;
  if (session.activeOperation) stats.runningCount++;
  if (session.lease) stats.occupiedCount++;
  if (session.connected || session.status === 'connecting') stats.usedSlots++;
}
export function groupSessions(sessions: readonly SessionView[]) {
  const groups = new Map<string, ReturnType<typeof emptySessionGroup>>();
  for (const session of sessions) {
    const name = assetOf(session.asset);
    let group = groups.get(name);
    if (!group) {
      group = emptySessionGroup();
      groups.set(name, group);
    }
    const { rows, stats } = group;
    rows.push(session);
    countSession(stats, session);
  }
  return groups;
}
export interface Binding {
  asset: string;
  socket: string;
  name: string;
  pane: string;
}
export const operationStatuses = ['running', 'completed', 'interrupted', 'unknown'] as const;
export type OperationStatus = (typeof operationStatuses)[number];
export const executionModes = ['session', 'subshell'] as const;
export type ExecutionMode = (typeof executionModes)[number];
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
export const batchStatuses = ['running', 'paused', 'completed', 'cancelled'] as const;
export interface Batch {
  id: string;
  assets: string[];
  index: number;
  status: (typeof batchStatuses)[number];
  results: { asset: string; outcome: string }[];
}

export interface WorkspaceSnapshot {
  config: Config;
  configRevision: string;
  sessions: SessionView[];
  batches: Batch[];
  operations: Operation[];
  portal: Record<string, PortalState>;
  portalCredentials: Record<string, boolean>;
}

export function batchActive(batch: Batch) {
  return batch.status === 'running' || batch.status === 'paused';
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
