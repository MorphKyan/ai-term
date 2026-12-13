import { EventEmitter } from 'node:events';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  Asset,
  Config,
  Binding,
  SessionView,
  SessionStatus,
  Lease,
  Operation,
  OperationResult,
  Batch,
  ExecutionMode,
} from '../shared.js';
import {
  ToolError,
  acceptsTerminalText,
  terminalVisible,
  identifierPattern,
  sessionMatcher,
  assetOf,
  connectionPattern,
  emptySessionGroup,
  countSession,
  batchActive,
} from '../shared.js';
import { ZodError } from 'zod';
import { Store, findAsset, requireEnabledAsset } from './store.js';
import { PortalFiles } from './portal-files.js';
import { KeyedQueue } from './queue.js';
import type { ActionArgs, SftpArgs } from '../actions.js';
import type { SftpOptions } from './sftp.js';
import { Tmux, type Terminal, type TerminalBridge, scanHost, saveTrustedKeys } from './tmux.js';
import { CommandFrame, makeCommand, cleanOutput, shellQuote, OutputCleaner } from './framing.js';
import { Redactor, redact, snapshotRedactor } from './redactor.js';

const MAX_OUTPUT = 64 * 1024 * 1024;
const TMUX_SOCKET = 'bastion-bridge';

type BatchArgs = ActionArgs<'subshell_batch'>;
type Job = {
  operation: Operation;
  frame: CommandFrame;
  redactor: Redactor;
  cleaner: OutputCleaner;
  bytes: number;
  token: string;
  autoLease: boolean;
  ending: boolean;
};
type Session = {
  asset: string;
  status: SessionStatus;
  message?: string;
  binding?: Binding;
  lease?: Lease;
  connectedUsername?: string;
  bridge?: TerminalBridge;
  activeJob?: Job;
  output: string;
  cursor: number;
  fingerprint?: string;
  sshHost?: string;
  sshPort?: number;
  portalAuthFile?: string;
  extraSecrets: string[];
  inspectTimer?: NodeJS.Timeout;
  loginTimer?: NodeJS.Timeout;
  inspectRunning?: boolean;
  redactor: Redactor;
};
type StoredOperation = Operation & { signature?: string; owner?: string };

function publicOperation({ signature: _signature, owner: _owner, ...operation }: StoredOperation) {
  return operation;
}

export class Manager extends EventEmitter {
  readonly sessions = new Map<string, Session>();
  private readonly operationIndex = new Map<string, StoredOperation>();
  readonly operations: ReadonlyMap<string, StoredOperation> = this.operationIndex;
  private requests?: Map<string, StoredOperation | Map<string, StoredOperation>>;
  private readonly recentIds: string[] = [];
  private commandBatches = new Map<string, { token: string; autoLease: boolean }>();
  private readonly batches: Batch[] = [];
  private readonly queue = new KeyedQueue();
  private knownSecrets = new Set<string>();
  private readonly portalFiles: PortalFiles;
  private timer: NodeJS.Timeout;
  private portalTimer: NodeJS.Timeout;
  private disposed = false;
  readonly runningPort: number;
  constructor(
    readonly store: Store,
    readonly terminal: Terminal = new Tmux(),
    private readonly hostScanner: typeof scanHost = scanHost,
  ) {
    super();
    this.runningPort = store.config().port;
    this.portalFiles = new PortalFiles(store, hostScanner);
    for (const c of Object.values(store.credentials())) this.knownSecrets.add(c.password);
    for (const o of store.operations()) {
      if (o.status === 'running') {
        o.status = 'unknown';
        o.message = '后台重启，执行结果需要人工确认；不会自动重新执行。';
        store.saveOperation(o);
      }
      this.recordOperation(o);
    }
    this.timer = setInterval(() => void this.expire(), 1000);
    this.timer.unref();
    this.portalTimer = setInterval(() => {
      void this.portalFiles
        .probe()
        .then(() => this.change())
        .catch(() => {});
    }, 60_000);
    this.portalTimer.unref();
  }
  // Reserve synchronously before portal I/O so different keys cannot race past the cap.
  private reserve(key: string) {
    const name = assetOf(key);
    const limit = this.store.config().maxSshConnections;
    const connections: string[] = [];
    for (const s of this.sessions.values()) {
      if (!s.binding && s.status !== 'connecting') continue;
      if (s.asset !== key && assetOf(s.asset) === name) connections.push(s.asset);
    }
    if (connections.length >= limit)
      throw new ToolError(
        'SSH_LIMIT_REACHED',
        '已达到该资产的 SSH 并行上限，请复用或关闭空闲连接。',
        { limit, connections },
      );
    return this.newSession(key);
  }
  private newSession(asset: string): Session {
    const previous = this.sessions.get(asset);
    if (previous?.inspectTimer) clearTimeout(previous.inspectTimer);
    if (previous?.loginTimer) clearTimeout(previous.loginTimer);
    this.removePortalAuth(previous);
    const s: Session = {
      asset,
      status: 'connecting',
      output: '',
      cursor: 0,
      extraSecrets: [],
      redactor: null!,
    };
    s.redactor = new Redactor(() => this.secrets(s));
    this.sessions.set(asset, s);
    return s;
  }
  private secrets(s: Session) {
    return [
      ...Object.values(this.store.credentials()).map((c) => c.password),
      ...this.knownSecrets,
      ...s.extraSecrets,
    ];
  }
  private safe(s: Session, text: string) {
    return redact(text, this.secrets(s));
  }
  private change(s?: Session, ip?: string) {
    this.emit('change', s ? this.view(s, ip) : undefined);
  }
  private view(s: Session, ip = this.asset(s.asset).ip): SessionView {
    const { token: _token, ...lease } = s.lease ?? ({} as Lease);
    return {
      asset: s.asset,
      ip,
      status: s.status,
      message: s.message,
      connectedUsername: s.connectedUsername,
      lease: s.lease ? lease : undefined,
      activeOperation: s.activeJob?.operation.id,
      command: s.activeJob?.operation.command.slice(0, 240),
      connected: Boolean(s.binding),
      fingerprint: s.fingerprint,
    };
  }
  private siblings() {
    const extra = new Map<string, Session[]>();
    for (const s of this.sessions.values()) {
      const base = assetOf(s.asset);
      if (base === s.asset || s.status === 'disconnected') continue;
      const group = extra.get(base) ?? [];
      group.push(s);
      extra.set(base, group);
    }
    return extra;
  }
  private appendAsset(rows: SessionView[], { name, ip }: Asset, siblings?: Session[]) {
    const primary = this.sessions.get(name);
    rows.push(primary ? this.view(primary, ip) : { asset: name, ip, status: 'disconnected' });
    if (siblings) for (const sibling of siblings) rows.push(this.view(sibling, ip));
  }
  list(assets = this.store.config().assets): SessionView[] {
    const extra = this.siblings();
    const rows: SessionView[] = [];
    for (const asset of assets) this.appendAsset(rows, asset, extra.get(asset.name));
    return rows;
  }
  private listAssets({ query = '', enabled, occupied }: ActionArgs<'list'>) {
    const { assets, bastions, maxSshConnections } = this.store.config();
    const portals = this.portalFiles.state(bastions);
    const extra = this.siblings();
    const search = sessionMatcher(query);
    const listed = [];
    for (const asset of assets) {
      if (enabled !== undefined && (asset.enabled !== false) !== enabled) continue;
      const { rows, stats } = emptySessionGroup();
      this.appendAsset(rows, asset, extra.get(asset.name));
      for (const row of rows) countSession(stats, row);
      if (occupied !== undefined && Boolean(stats.occupiedCount) !== occupied) continue;
      if (!rows.some(search.forAsset(asset))) continue;
      const primary = rows[0];
      // Only the primary can be a disconnected placeholder.
      if (primary.status === 'disconnected') rows.shift();
      listed.push({
        ...primary,
        ...stats,
        maxSshConnections,
        connections: rows,
        enabled: asset.enabled !== false,
        bastion: asset.bastion,
        username: asset.username,
        portalStatus: portals[asset.bastion].status,
      });
    }
    return listed;
  }
  private resolveConnection(key: string) {
    if (key.includes('~')) {
      this.asset(key);
      return key;
    }
    return findAsset(this.store.config().assets, key).name;
  }
  private asset(name: string, config?: Config): Asset {
    if (!connectionPattern.test(name))
      throw new ToolError('INVALID_CONNECTION', '连接键格式无效。');
    const base = assetOf(name);
    const a = (config ?? this.store.config()).assets.find((a) => a.name === base);
    if (!a) throw new ToolError('UNKNOWN_ASSET', '未找到配置的资产。');
    return a;
  }
  private session(name: string): Session {
    this.asset(name);
    return this.registeredSession(name);
  }
  private registeredSession(name: string): Session {
    const s = this.sessions.get(name);
    if (!s) throw new ToolError('NOT_CONNECTED', '会话尚未建立。');
    return s;
  }
  private saveBindings() {
    const bindings: Binding[] = [];
    for (const s of this.sessions.values()) if (s.binding) bindings.push(s.binding);
    this.store.saveBindings(bindings);
  }
  private setStatus(s: Session, status: SessionStatus, message?: string) {
    s.status = status;
    s.message = message;
    this.change(s);
    this.advanceBatches();
  }
  private async connectBridge(s: Session) {
    if (!s.binding) return;
    s.bridge?.close();
    const bridge = this.terminal.bridge(s.binding);
    s.bridge = bridge;
    bridge.on('data', (text: string) => {
      if (this.disposed || this.sessions.get(s.asset) !== s || s.bridge !== bridge) return;
      s.activeJob?.frame.push(text);
      if (terminalVisible(s.status)) {
        const safe = s.redactor.push(text);
        if (safe) {
          s.output += safe;
          s.cursor += safe.length;
          if (s.output.length > 256 * 1024) s.output = s.output.slice(-256 * 1024);
          this.emit('output', s.asset, safe);
        }
      }
      this.scheduleInspect(s);
    });
    bridge.on('lost', () => {
      if (this.disposed || this.sessions.get(s.asset) !== s || s.bridge !== bridge) return;
      s.bridge = undefined;
      bridge.close();
      if (s.activeJob) this.endAbnormally(s, 'unknown', '终端输出连接中断，不能确认结果。');
      s.lease = undefined;
      this.setStatus(s, 'needs_attention', '终端输出连接中断，请确认或重连。');
    });
    let timeout: NodeJS.Timeout;
    try {
      await Promise.race([
        bridge.ready,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(new ToolError('BRIDGE_TIMEOUT', '终端输出通道未就绪。')),
            3000,
          );
        }),
      ]);
    } catch (error) {
      if (s.bridge === bridge) s.bridge = undefined;
      bridge.close();
      throw error;
    } finally {
      clearTimeout(timeout!);
    }
  }
  private scheduleInspect(s: Session) {
    if (this.disposed || this.sessions.get(s.asset) !== s || s.inspectTimer) return;
    s.inspectTimer = setTimeout(() => {
      s.inspectTimer = undefined;
      const binding = s.binding;
      const bridge = s.bridge;
      void this.inspect(s).catch(() => {
        if (
          !this.disposed &&
          this.sessions.get(s.asset) === s &&
          s.binding === binding &&
          s.bridge === bridge
        )
          this.setStatus(s, 'disconnected', 'SSH 会话已断开。');
      });
    }, 100);
  }
  private armLoginTimeout(s: Session) {
    if (s.loginTimer) clearTimeout(s.loginTimer);
    s.loginTimer = setTimeout(() => {
      if (!this.disposed && this.sessions.get(s.asset) === s && s.status === 'connecting')
        this.setStatus(
          s,
          'needs_attention',
          '未能确认 Shell 提示符，请检查门户会话和资产配置后重连。',
        );
    }, 30000);
    s.loginTimer.unref();
  }
  async restore() {
    for (const b of this.store.bindings()) {
      if (
        !connectionPattern.test(b.asset) ||
        !this.store.config().assets.some((a) => a.name === assetOf(b.asset) && a.enabled !== false)
      )
        continue;
      const s = this.newSession(b.asset);
      s.binding = b;
      const wrapper = path.join(this.store.stateDir, `portal-ssh-${b.asset}.sh`);
      if (fs.existsSync(wrapper)) s.portalAuthFile = wrapper;
      if (!(await this.terminal.exists(b))) {
        s.binding = undefined;
        s.status = 'disconnected';
        continue;
      }
      try {
        await this.connectBridge(s);
        const screen = await this.terminal.capture(b);
        if (this.isIdle(s, screen)) {
          s.status = 'ready';
          s.connectedUsername = this.promptUser(screen);
        } else {
          s.status = 'needs_attention';
          s.message = '后台重启，终端状态需要确认。';
        }
      } catch {
        s.status = 'needs_attention';
        s.message = '终端通道需要重新连接。';
      }
    }
    this.saveBindings();
    void this.portalFiles.probe().then(() => this.change());
  }
  private promptUser(screen: string) {
    const line = screen.trimEnd().split('\n').at(-1)!;
    return line.match(/^\[([^@\]]+)@/u)?.[1] ?? line.match(/^([^@\s]+)@/)?.[1];
  }
  private isIdle(s: Session, screen: string): boolean {
    const a = this.asset(s.asset);
    const tail = screen.trimEnd().split('\n').at(-1) ?? '';
    const prompt = a.promptPattern
      ? new RegExp(a.promptPattern).test(tail)
      : /^(?:\[[^\]\n]+@[^\]\n]+\][#$]|[^\s]+@[^\s]+:[^\n]*[#$])\s*$/.test(tail);
    return prompt && (!a.username || this.promptUser(screen) === a.username);
  }
  async ensure(name: string): Promise<SessionView> {
    return this.queue.run(name, async () => {
      const a = requireEnabledAsset(this.asset(name));
      let s = this.sessions.get(name);
      if (s?.binding && (await this.terminal.exists(s.binding))) {
        if (s.status === 'target_closed') {
          await this.terminal.key(s.binding, 'Enter');
          s.status = 'connecting';
          this.armLoginTimeout(s);
          this.scheduleInspect(s);
        }
        return this.view(s);
      }
      if (s?.binding) {
        s.bridge?.close();
        s.binding = undefined;
        this.endAbnormally(s, 'unknown', '原终端已断开，执行结果未知。');
        s.lease = undefined;
        this.setStatus(s, 'disconnected');
        this.saveBindings();
      }
      s = this.reserve(name);
      this.change(s);
      const bastion = this.store.config().bastions.find((b) => b.id === a.bastion)!;
      try {
        const target = await this.portalFiles.sshTarget(a, bastion);
        const { host, port } = target;
        s.sshHost = host;
        s.sshPort = port;
        const scan = await this.hostScanner(host, port);
        const match = bastion.fingerprint ? scan.fingerprints.indexOf(bastion.fingerprint) : -1;
        if (match === -1) {
          s.fingerprint = scan.fingerprints[0];
          this.setStatus(s, 'needs_host_verification', '请在网页核实并确认 SSH 主机指纹。');
          return this.view(s);
        }
        saveTrustedKeys(
          this.store.knownHostsPath,
          host,
          port,
          scan.keys.trim().split('\n')[match] + '\n',
        );
        const command = this.portalSshCommand(s, target);
        s.binding = await this.terminal.create(TMUX_SOCKET, name, command);
        this.saveBindings();
        await this.connectBridge(s);
        this.armLoginTimeout(s);
        this.scheduleInspect(s);
        this.change(s);
      } catch (e) {
        if (!s.binding) this.removePortalAuth(s);
        this.setStatus(s, 'error', e instanceof ToolError ? e.message : '建立连接失败。');
      }
      return this.view(s);
    });
  }
  private removePortalAuth(s?: Session) {
    if (!s?.portalAuthFile) return;
    try {
      fs.unlinkSync(s.portalAuthFile);
    } catch {}
    s.portalAuthFile = undefined;
  }
  private ensureSshAskpass() {
    const file = path.join(this.store.stateDir, 'portal-ssh-askpass.sh');
    const script = '#!/bin/sh\nprintf \'%s\\n\' "$BASTION_BRIDGE_SSH_PASSWORD"\n';
    let current = '';
    try {
      current = fs.readFileSync(file, 'utf8');
    } catch {}
    if (current !== script) fs.writeFileSync(file, script, { mode: 0o700 });
    fs.chmodSync(file, 0o700);
    return file;
  }
  private portalSshCommand(
    s: Session,
    target: { host: string; port: number; username: string; password: string },
  ) {
    // tmux cannot pass an environment without exposing it in the command line,
    // so the one-time portal password lives in a private 0700 wrapper file.
    const askpass = this.ensureSshAskpass();
    const wrapper = path.join(this.store.stateDir, `portal-ssh-${s.asset}.sh`);
    const script = [
      '#!/bin/sh',
      `export SSH_ASKPASS=${shellQuote(askpass)}`,
      'export SSH_ASKPASS_REQUIRE=force',
      `export BASTION_BRIDGE_SSH_PASSWORD=${shellQuote(target.password)}`,
      'export LC_ALL=C.UTF-8',
      `exec ${this.sshArgs(target.host, target.port, target.username).map(shellQuote).join(' ')}`,
      '',
    ].join('\n');
    fs.writeFileSync(wrapper, script, { mode: 0o700 });
    fs.chmodSync(wrapper, 0o700);
    s.portalAuthFile = wrapper;
    s.extraSecrets.push(target.password);
    return 'exec ' + shellQuote(wrapper);
  }
  private sshArgs(host: string, port: number, username: string) {
    return [
      'ssh',
      '-tt',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'UpdateHostKeys=no',
      '-o',
      'GlobalKnownHostsFile=/dev/null',
      '-o',
      `UserKnownHostsFile=${this.store.knownHostsPath}`,
      '-o',
      'ConnectTimeout=15',
      '-o',
      'ServerAliveInterval=30',
      '-o',
      'ServerAliveCountMax=3',
      '-o',
      'PubkeyAuthentication=no',
      '-o',
      'PreferredAuthentications=password',
      '-o',
      'NumberOfPasswordPrompts=1',
      '-o',
      'LogLevel=ERROR',
      '-p',
      String(port),
      '--',
      `${username}@${host}`,
    ];
  }
  private async inspect(s: Session) {
    if (
      this.disposed ||
      this.sessions.get(s.asset) !== s ||
      !s.binding ||
      s.inspectRunning ||
      s.status === 'needs_attention' ||
      s.status === 'recovering'
    )
      return;
    s.inspectRunning = true;
    const job = s.activeJob;
    const binding = s.binding;
    const bridge = s.bridge;
    try {
      const screen = await this.terminal.capture(binding);
      if (
        this.disposed ||
        this.sessions.get(s.asset) !== s ||
        s.binding !== binding ||
        s.bridge !== bridge ||
        s.activeJob !== job
      )
        return;
      const tail = screen.trimEnd();
      if (/会话已结束。按下 ENTER/.test(tail.split('\n').at(-1)!)) {
        if (job) this.endAbnormally(s, 'unknown', '目标连接已结束，未收到命令结束帧。');
        s.lease = undefined;
        this.setStatus(s, 'target_closed', '目标连接已结束，堡垒机认证连接仍可复用。');
        return;
      }
      if (s.status === 'ready' || job) return;
      const a = this.asset(s.asset);
      const promptUser = this.promptUser(tail);
      if (/Password:\s*$/i.test(tail) || /请选择(?:目标资产|登录账号)[：:]\s*$/.test(tail)) {
        this.setStatus(s, 'error', 'SSH 未能直连资产，请检查门户会话和资产账号后重连。');
      } else if (promptUser && /[#$]$/.test(tail) && a.username && promptUser !== a.username) {
        this.setStatus(s, 'needs_attention', '实际登录用户名与资产配置不符，请人工检查。');
      } else if (this.isIdle(s, screen)) {
        const lastConnection = [...screen.matchAll(/Connecting to ([^@\s]+)@([\d.]+)/g)].at(-1);
        if (lastConnection && lastConnection[2] !== a.ip) {
          this.setStatus(s, 'needs_attention', '实际连接 IP 与配置不符。');
          return;
        }
        s.connectedUsername = promptUser;
        this.setStatus(s, 'ready');
      } else if (
        /Permission denied|Host key verification failed|Connection refused|Connection timed out/i.test(
          tail,
        )
      )
        this.setStatus(s, 'error', 'SSH 登录失败，请在网页检查门户会话、指纹或网络。');
    } finally {
      s.inspectRunning = false;
    }
  }
  async verifyHost(name: string, fingerprint: string) {
    const a = requireEnabledAsset(this.asset(name));
    const c = this.store.config();
    const b = c.bastions.find((b) => b.id === a.bastion)!;
    const s = this.sessions.get(name);
    if (
      s?.status !== 'needs_host_verification' ||
      !s.sshHost ||
      !s.sshPort ||
      s.fingerprint !== fingerprint
    )
      throw new ToolError('HOST_KEY_CHANGED', '请重新连接并核实 SSH 指纹。');
    const scan = await this.hostScanner(s.sshHost, s.sshPort);
    if (!scan.fingerprints.includes(fingerprint))
      throw new ToolError('HOST_KEY_CHANGED', '主机指纹与本次确认值不符。');
    const current = this.store.config();
    requireEnabledAsset(findAsset(current.assets, a.name));
    const gateway = current.bastions.find((item) => item.id === b.id);
    if (!gateway || gateway.host !== b.host || gateway.portalUrl !== b.portalUrl)
      throw new ToolError('CONFIG_CHANGED', '堡垒机配置已更改，请重新核实指纹。');
    gateway.fingerprint = fingerprint;
    this.portalFiles.configure(this.store.saveConfig(current));
    return this.ensure(name);
  }
  async importSession(name: string, socket: string, tmuxName: string) {
    if (!identifierPattern.test(socket) || !connectionPattern.test(tmuxName))
      throw new ToolError('INVALID_SESSION', 'Invalid tmux session or socket name.');
    return this.queue.run('$registry', () =>
      this.queue.run(name, async () => {
        requireEnabledAsset(this.asset(name));
        if (this.sessions.get(name)?.binding)
          throw new ToolError('ALREADY_CONNECTED', '资产已有登记连接，请先关闭。');
        const b = (await this.terminal.list(socket)).find((b) => b.name === tmuxName);
        if (!b) throw new ToolError('NOT_FOUND', '找不到对应 tmux 会话。');
        for (const { binding } of this.sessions.values())
          if (binding?.socket === b.socket && binding?.pane === b.pane)
            throw new ToolError('ALREADY_REGISTERED', '该终端已登记。');
        requireEnabledAsset(this.asset(name));
        const screen = await this.terminal.capture(b);
        requireEnabledAsset(this.asset(name));
        const s = this.reserve(name);
        const lastConnection = [...screen.matchAll(/Connecting to ([^@\s]+)@([\d.]+)/g)].at(-1);
        if (
          !this.isIdle(s, screen) ||
          (lastConnection && lastConnection[2] !== this.asset(name).ip)
        ) {
          this.sessions.delete(name);
          throw new ToolError('IMPORT_MISMATCH', '终端未就绪或与配置的 IP、用户名不符。');
        }
        try {
          s.binding = await this.terminal.rename({ ...b, asset: name }, name);
        } catch (e) {
          this.sessions.delete(name);
          throw e;
        }
        s.connectedUsername = this.promptUser(screen);
        s.status = 'ready';
        await this.connectBridge(s);
        this.saveBindings();
        this.change(s);
        return this.view(s);
      }),
    );
  }
  private checkLease(
    s: Session,
    token: string,
    kind?: Lease['kind'],
    touch = true,
    config?: Config,
  ) {
    if (
      !s.lease ||
      s.lease.token !== token ||
      s.lease.expiresAt <= Date.now() ||
      (kind && s.lease.kind !== kind)
    )
      throw new ToolError('LEASE_INVALID', '占用凭证已失效，请重新申请。');
    if (touch) s.lease.expiresAt = Date.now() + (config ?? this.store.config()).leaseSeconds * 1000;
    return s.lease;
  }
  private grant(s: Session, owner: string, kind: Lease['kind'], purpose?: string): Lease {
    const lease: Lease = {
      token: randomUUID(),
      owner: owner.slice(0, 100),
      purpose: purpose || undefined,
      kind,
      expiresAt: Date.now() + this.store.config().leaseSeconds * 1000,
    };
    s.lease = lease;
    this.change(s);
    return lease;
  }
  private pendingSession(s: Session) {
    return { status: s.status, session: this.view(s), webUrl: this.webUrl(s.asset) };
  }
  async acquire(name: string, owner: string, purpose?: string) {
    await this.ensure(name);
    return this.queue.run(name, async () => {
      const s = this.session(name);
      if (s.status !== 'ready') return this.pendingSession(s);
      if (s.lease) throw new ToolError('SESSION_BUSY', '会话正在被使用。', this.view(s).lease);
      if (
        s.activeJob ||
        !(await this.terminal.capture(s.binding!).then((x) => this.isIdle(s, x)))
      ) {
        this.setStatus(s, 'needs_attention', '终端尚有未完成操作。');
        throw new ToolError('TERMINAL_BUSY', '终端未回到命令提示符。');
      }
      return {
        status: 'acquired',
        lease: this.grant(s, owner, 'agent', purpose),
        session: this.view(s),
      };
    });
  }
  private touchSession(name: string, token: string, kind?: Lease['kind']) {
    const config = this.store.config();
    const { ip } = this.asset(name, config);
    const s = this.registeredSession(name);
    const lease = this.checkLease(s, token, kind, true, config);
    return { s, lease, ip };
  }
  renew(name: string, token: string, kind?: Lease['kind']) {
    const { s, lease, ip } = this.touchSession(name, token, kind);
    this.change(s, ip);
    return { ...lease };
  }
  async release(name: string, token: string) {
    return this.queue.run(name, async () => {
      const s = this.session(name);
      this.checkLease(s, token);
      if (s.activeJob || !s.binding || !this.isIdle(s, await this.terminal.capture(s.binding)))
        throw new ToolError('TERMINAL_BUSY', '请先结束操作，或中断后再释放。');
      s.lease = undefined;
      this.change(s);
      return { released: true };
    });
  }
  async takeover(name: string, owner: string, previousToken?: string) {
    return this.queue.run(name, async () => {
      const s = this.session(name);
      if (s.lease && !previousToken)
        throw new ToolError('SESSION_BUSY', '该连接已被占用，请旁观或新建连接。');
      if (s.lease) this.checkLease(s, previousToken!, undefined, false);
      if (!s.binding || !terminalVisible(s.status))
        throw new ToolError('NOT_READY', '该会话尚未进入可操作终端。');
      if (!s.bridge) await this.connectBridge(s);
      return { lease: this.grant(s, owner, 'human'), session: this.view(s) };
    });
  }
  async send(name: string, token: string, text: string, submit = false) {
    if (text === '\x03' && !submit) return this.key(name, token, 'Ctrl-C');
    if (Buffer.byteLength(text) > 128 * 1024)
      throw new ToolError('INPUT_TOO_LARGE', '单次输入不能超过 128 KiB。');
    return this.queue.run(name, async () => {
      const s = this.session(name);
      const lease = this.checkLease(s, token);
      if (!s.binding || !acceptsTerminalText(s.status))
        throw new ToolError('NOT_READY', '终端当前不可输入。');
      if (s.activeJob && lease.kind !== 'human')
        throw new ToolError('OPERATION_RUNNING', '请等待或中断当前命令。');
      await this.terminal.send(s.binding, text, {
        submit,
        bracketedPaste: lease.kind === 'agent' && submit && text.includes('\n'),
      });
      this.scheduleInspect(s);
      return { accepted: true };
    });
  }
  async key(name: string, token: string, key: string) {
    return this.queue.run(name, async () => {
      const s = this.session(name);
      const lease = this.checkLease(s, token);
      if (s.activeJob && lease.kind !== 'human' && key !== 'Ctrl-C')
        throw new ToolError('OPERATION_RUNNING', '当前命令运行中，只允许中断。');
      await this.terminal.key(s.binding!, key);
      if (key === 'Ctrl-C') await this.recover(s);
      return { accepted: true };
    });
  }
  async resize(name: string, token: string, cols: number, rows: number) {
    return this.queue.run(name, async () => {
      const s = this.session(name);
      this.checkLease(s, token, 'human');
      await this.terminal.resize(
        s.binding!,
        Math.max(20, Math.min(500, cols)),
        Math.max(5, Math.min(200, rows)),
      );
      return { resized: true };
    });
  }
  async snapshot(name: string, observeVisibility?: (visible: boolean) => void): Promise<string> {
    const s = this.session(name);
    const visible = terminalVisible(s.status);
    // Observe the validated session before capture yields, not via a second inventory read.
    observeVisibility?.(visible);
    if (!s.binding || !visible) return s.message ?? '等待连接';
    const binding = s.binding;
    const screen = await this.terminal.capture(binding);
    if (this.sessions.get(name) !== s || s.binding !== binding || !terminalVisible(s.status))
      throw new ToolError('NOT_CONNECTED', '连接已变更。');
    return this.safe(s, screen);
  }
  read(name: string, token: string, cursor?: number) {
    const { s, ip } = this.touchSession(name, token);
    const base = s.cursor - s.output.length;
    const requested = cursor ?? base;
    return {
      output: cleanOutput(s.output.slice(Math.max(0, requested - base))),
      cursor: s.cursor,
      gap: requested < base,
      session: this.view(s, ip),
    };
  }
  async confirm(name: string, token?: string) {
    return this.queue.run(name, async () => {
      const s = this.session(name);
      if (s.lease) this.checkLease(s, token ?? '', undefined, false);
      if (!s.binding || !this.isIdle(s, await this.terminal.capture(s.binding)))
        throw new ToolError('TERMINAL_BUSY', '请先让终端返回配置用户名的命令提示符。');
      if (s.activeJob) this.endAbnormally(s, 'unknown', '人工确认终端可用，但此前结果无法确认。');
      if (!s.bridge) await this.connectBridge(s);
      s.lease = undefined;
      this.setStatus(s, 'ready');
      return this.view(s);
    });
  }
  private append(job: Job, text: string) {
    if (text) job.bytes = this.appendOutput(job.operation, Buffer.from(text), job.bytes);
  }
  private appendOutput(
    operation: Operation,
    buffer: Buffer,
    bytes: number,
    length = buffer.length,
  ) {
    const size = Math.min(MAX_OUTPUT - bytes, length);
    if (size) {
      const output = size === buffer.length ? buffer : buffer.subarray(0, size);
      fs.appendFileSync(this.store.outputPath(operation.id), output, {
        mode: 0o600,
      });
    }
    if (size < length) operation.outputDropped = true;
    return bytes + size;
  }
  private endAbnormally(
    s: Session,
    status: 'interrupted' | 'unknown',
    message: string,
    expectedJob?: Job,
  ) {
    const job = s.activeJob;
    if (!job || (expectedJob && job !== expectedJob)) return;
    job.frame.flush();
    this.append(job, job.cleaner.push(job.redactor.flush()));
    job.operation.status = status;
    job.operation.message = message;
    job.operation.finishedAt = Date.now();
    this.store.saveOperation(job.operation);
    s.activeJob = undefined;
    this.emit('operation', job.operation.id);
    this.change(s);
  }
  private async finish(s: Session, job: Job, code: number) {
    await this.queue.run(s.asset, async () => {
      if (s.activeJob !== job || job.ending) return;
      job.ending = true;
      this.append(job, job.cleaner.push(job.redactor.flush()));
      const idle = await this.waitForPrompt(s, 10, 50);
      if (s.activeJob !== job || this.disposed) return;
      job.operation.status = 'completed';
      job.operation.exitCode = code;
      job.operation.finishedAt = Date.now();
      this.store.saveOperation(job.operation);
      s.activeJob = undefined;
      if (s.lease?.token === job.token) {
        if (idle && job.autoLease) s.lease = undefined;
        if (!idle) this.setStatus(s, 'needs_attention', '命令结束，但终端提示符未确认。');
      }
      this.emit('operation', job.operation.id);
      this.change(s);
    });
  }
  private operationDraft(
    s: Session,
    args: ActionArgs<'subshell_exec'> | BatchArgs,
    owner: string,
    executionMode: ExecutionMode,
    signature: string,
  ): StoredOperation {
    const batch = 'commands' in args;
    return {
      id: randomUUID(),
      executionMode,
      asset: args.asset,
      command: this.safe(s, batch ? args.commands.join('\n') : args.command),
      cwd: args.cwd,
      ...(batch ? { kind: 'batch', steps: [] } : {}),
      status: 'running',
      exitCode: null,
      createdAt: Date.now(),
      requestId: args.requestId,
      outputDropped: false,
      signature,
      owner,
    };
  }
  private recordOperation(operation: StoredOperation) {
    const { id } = operation;
    // Like Map.set, replacing a restored record must not move it to the front.
    if (!this.operationIndex.has(id)) {
      this.recentIds.unshift(id);
      if (this.recentIds.length > 100) this.recentIds.pop();
      this.indexRequest(operation);
    } else {
      // The replacement can change the first matching request in insertion order.
      this.requests = undefined;
    }
    this.operationIndex.set(id, operation);
  }
  private indexRequest(operation: StoredOperation) {
    const { asset, requestId } = operation;
    if (!this.requests || !requestId) return;
    // Most IDs occur once. Only cross-connection reuse needs a second map.
    const existing = this.requests.get(requestId);
    if (!existing) this.requests.set(requestId, operation);
    else if (existing instanceof Map) {
      if (!existing.has(asset)) existing.set(asset, operation);
    } else if (existing.asset !== asset) {
      this.requests.set(
        requestId,
        new Map([
          [existing.asset, existing],
          [asset, operation],
        ]),
      );
    }
  }
  private findRequest(
    { asset, requestId }: { asset: string; requestId?: string },
    signature: string,
    mode: ExecutionMode,
  ) {
    if (!requestId) return;
    if (!this.requests) {
      this.requests = new Map();
      for (const operation of this.operations.values()) this.indexRequest(operation);
    }
    const entry = this.requests.get(requestId);
    const operation = entry instanceof Map ? entry.get(asset) : entry;
    if (!operation || operation.asset !== asset) return;
    if (operation.signature !== signature || operation.executionMode !== mode)
      throw new ToolError('REQUEST_CONFLICT', '同一请求标识对应不同命令。');
    return operation;
  }
  private operationToken(s: Session, owner: string, token?: string, touchLease = true) {
    if (token) return this.checkLease(s, token, undefined, touchLease).token;
    if (s.lease) throw new ToolError('SESSION_BUSY', '会话正在被使用。', this.view(s).lease);
    return this.grant(s, owner, 'agent').token;
  }
  async execute(
    args: ActionArgs<'subshell_exec'>,
    owner: string,
    executionMode: ExecutionMode = 'session',
    touchLease = true,
  ) {
    if (executionMode === 'session' || args.leaseToken) {
      if (!args.leaseToken)
        throw new ToolError('LEASE_REQUIRED', '请先 acquire 并传入 leaseToken。');
      this.checkLease(this.session(args.asset), args.leaseToken, undefined, touchLease);
    }
    const signature = createHash('sha256')
      .update(JSON.stringify([args.asset, args.command, args.cwd ?? null]))
      .digest('hex');
    const findExisting = () => {
      const old = this.findRequest(args, signature, executionMode);
      if (!old) return;
      const s = this.sessions.get(args.asset);
      const job = s?.activeJob;
      const token =
        old.owner === owner && job?.operation.id === old.id && s?.lease?.token === job.token
          ? job.token
          : undefined;
      return { id: old.id, token: args.leaseToken ?? token };
    };
    const existing = findExisting();
    if (existing) return this.wait(existing.id, args.waitMs ?? 30000, existing.token, touchLease);
    await this.ensure(args.asset);
    const created = await this.queue.run(args.asset, async () => {
      const s = this.session(args.asset);
      // Repeat deduplication under the session lock, including concurrent retries.
      const existing = findExisting();
      if (existing) return existing;
      if (s.status !== 'ready') return { pending: this.pendingSession(s) };
      const token = this.operationToken(s, owner, args.leaseToken, touchLease);
      if (s.activeJob) throw new ToolError('OPERATION_RUNNING', '会话已有命令运行中。');
      if (!this.isIdle(s, await this.terminal.capture(s.binding!))) {
        if (!args.leaseToken) s.lease = undefined;
        this.setStatus(s, 'needs_attention', '终端尚有未完成操作。');
        throw new ToolError('TERMINAL_BUSY', '终端未就绪。');
      }
      // Capture yields; expiry or takeover must not authorize a stale write.
      this.checkLease(s, token, undefined, false);
      const operation = this.operationDraft(s, args, owner, executionMode, signature);
      const { id } = operation;
      const framing = makeCommand(args.command, args.cwd, executionMode);
      const job: Job = {
        operation,
        token,
        autoLease: !args.leaseToken,
        bytes: 0,
        redactor: new Redactor(() => this.secrets(s)),
        cleaner: new OutputCleaner(),
        ending: false,
        frame: null!,
      };
      job.frame = new CommandFrame(
        framing.begin,
        framing.end,
        (text) => this.append(job, job.cleaner.push(job.redactor.push(text))),
        (code) => {
          void this.finish(s, job, code).catch(() => {
            if (s.activeJob !== job) return;
            this.endAbnormally(s, 'unknown', '无法确认命令结束状态。', job);
            if (s.lease?.token === job.token) this.setStatus(s, 'needs_attention');
          });
        },
      );
      this.recordOperation(operation);
      this.store.saveOperation(operation);
      fs.writeFileSync(this.store.outputPath(id), '', { mode: 0o600 });
      s.activeJob = job;
      this.change(s);
      try {
        await this.terminal.send(s.binding!, framing.line, {
          submit: true,
          bracketedPaste: true,
        });
      } catch {
        this.endAbnormally(s, 'unknown', '发送结果无法确认，不会自动重试。', job);
        if (s.lease?.token === job.token) this.setStatus(s, 'needs_attention');
      }
      return { id, token };
    });
    if ('pending' in created) return created.pending;
    return this.wait(created.id!, args.waitMs ?? 30000, created.token, touchLease);
  }
  private operation(id: string) {
    const operation = this.operations.get(id);
    if (!operation) throw new ToolError('UNKNOWN_OPERATION', '找不到操作记录。');
    return operation;
  }
  result(id: string, cursor = 0, maxBytes = 65536): OperationResult {
    return this.readResult(id, cursor, maxBytes);
  }
  private readResult(
    id: string,
    cursor: number,
    maxBytes: number,
    context: { scratch?: Buffer; redact?: (text: string) => string } = {},
  ): OperationResult {
    const o = this.operation(id);
    const file = this.store.outputPath(id);
    let output = '';
    let total = 0;
    let bytes = 0;
    if (fs.existsSync(file)) {
      const fd = fs.openSync(file, 'r');
      try {
        total = fs.fstatSync(fd).size;
        cursor = Math.max(0, Math.min(total, cursor));
        const length = Math.min(Math.max(1, Math.min(maxBytes, 1024 * 1024)), total - cursor);
        if (length) {
          if (!context.scratch || context.scratch.length < length)
            context.scratch = Buffer.alloc(length);
          const buf = context.scratch;
          while (bytes < length) {
            const read = fs.readSync(fd, buf, bytes, length - bytes, cursor + bytes);
            if (!read) break;
            bytes += read;
          }
          if (cursor + bytes < total) {
            let end = bytes;
            while (end > 0 && (buf[end - 1] & 0xc0) === 0x80) end--;
            if (end > 0 && buf[end - 1] >= 0xc0) end--;
            if (end > 0) bytes = end;
          }
          output = buf.toString('utf8', 0, bytes);
        }
      } finally {
        fs.closeSync(fd);
      }
    }
    // A batch is one synchronous read. Neither buffer nor secrets survive this request.
    context.redact ??= snapshotRedactor(
      Object.values(this.store.credentials()).map((c) => c.password),
    );
    const result: OperationResult = {
      ...publicOperation(o),
      output: cleanOutput(context.redact(output)),
      cursor: cursor + bytes,
      totalBytes: total,
      truncated: cursor + bytes < total,
    };
    if (o.kind === 'batch') {
      const steps = o.steps ?? [];
      const perStep = Math.max(16, Math.floor(65536 / Math.max(1, steps.length)));
      result.results = steps.map((step) => this.readResult(step, 0, perStep, context));
    }
    return result;
  }
  async wait(
    id: string,
    waitMs: number,
    token?: string,
    touchLease = true,
  ): Promise<OperationResult> {
    const operation = this.operation(id);
    const s = this.sessions.get(operation.asset);
    const active = () => s?.activeJob?.operation.id === id || this.commandBatches.has(id);
    waitMs = Math.max(0, Math.min(60000, waitMs));
    if (
      token &&
      s &&
      (s.activeJob?.operation.id === id || this.commandBatches.get(id)?.token === token)
    )
      this.checkLease(s, token, undefined, touchLease);
    if (operation.status === 'running' && waitMs)
      await new Promise<void>((resolve) => {
        let heartbeat: NodeJS.Timeout | undefined;
        if (touchLease && token && s) {
          const period = Math.max(
            1000,
            Math.min(10000, (this.store.config().leaseSeconds * 1000) / 3),
          );
          heartbeat = setInterval(() => {
            if (!active()) return;
            try {
              this.checkLease(s, token);
            } catch {
              clearInterval(heartbeat);
            }
          }, period);
        }
        const done = (finished: string) => {
          if (finished !== id) return;
          clearTimeout(timer);
          clearInterval(heartbeat);
          this.off('operation', done);
          resolve();
        };
        const timer = setTimeout(done, waitMs, id);
        this.on('operation', done);
      });
    const result = this.result(id);
    if (active() && token && s?.lease?.token === token) result.leaseToken = token;
    return result;
  }
  async executeSubshellBatch(args: BatchArgs, owner: string) {
    if (args.leaseToken)
      this.checkLease(this.session(args.asset), args.leaseToken, undefined, false);
    if (!args.commands.length || args.commands.length > 100)
      throw new ToolError('INVALID_BATCH', '批量命令数量须为 1–100。');
    const signature = createHash('sha256')
      .update(JSON.stringify([args.asset, args.commands, args.cwd, args.stopOnError !== false]))
      .digest('hex');
    await this.ensure(args.asset);
    const created = await this.queue.run(args.asset, async () => {
      const old = this.findRequest(args, signature, 'subshell');
      if (old) {
        return {
          id: old.id,
          token:
            args.leaseToken ??
            (old.owner === owner ? this.commandBatches.get(old.id)?.token : undefined),
          existing: true,
        };
      }
      const s = this.session(args.asset);
      if (s.status !== 'ready') return { pending: this.pendingSession(s) };
      const token = this.operationToken(s, owner, args.leaseToken);
      if (s.activeJob || !this.isIdle(s, await this.terminal.capture(s.binding!))) {
        if (!args.leaseToken) s.lease = undefined;
        throw new ToolError('TERMINAL_BUSY', '终端未就绪。');
      }
      this.checkLease(s, token, undefined, false);
      const operation = this.operationDraft(s, args, owner, 'subshell', signature);
      this.recordOperation(operation);
      this.commandBatches.set(operation.id, { token, autoLease: !args.leaseToken });
      this.store.saveOperation(operation);
      fs.writeFileSync(this.store.outputPath(operation.id), '', { mode: 0o600 });
      this.change(s);
      return { id: operation.id, token, existing: false };
    });
    if ('pending' in created) return created.pending;
    if (!created.existing) void this.runCommandBatch(created.id!, args, owner);
    return this.wait(created.id!, args.waitMs ?? 30000, created.token);
  }
  private async runCommandBatch(id: string, args: BatchArgs, owner: string) {
    const operation = this.operations.get(id)!;
    const group = this.commandBatches.get(id)!;
    const s = this.session(args.asset);
    try {
      let failed = 0;
      let bytes = 0;
      let chunk: Buffer | undefined;
      for (let i = 0; i < args.commands.length; i++) {
        if (this.disposed) return;
        this.checkLease(s, group.token, undefined, false);
        const outcome = await this.execute(
          {
            asset: args.asset,
            command: args.commands[i],
            cwd: args.cwd,
            leaseToken: group.token,
            requestId: `${id}:${i}`,
            waitMs: 0,
          },
          owner,
          'subshell',
          false,
        );
        if (!outcome || !('id' in outcome))
          throw new ToolError('NOT_READY', '会话不可用，后续命令未执行。');
        let child = outcome;
        operation.steps!.push(child.id);
        this.store.saveOperation(operation);
        this.change(s);
        while (child.status === 'running') {
          if (this.disposed) return;
          this.checkLease(s, group.token, undefined, false);
          child = await this.wait(child.id, 1000);
        }
        const header = `\n[${i + 1}/${args.commands.length}] ${this.safe(s, args.commands[i])}\n`;
        bytes = this.appendOutput(operation, Buffer.from(header), bytes);
        const fd = fs.openSync(this.store.outputPath(child.id), 'r');
        try {
          // The append is synchronous; reuse one scratch buffer only within this batch.
          chunk ??= Buffer.alloc(65536);
          let read;
          while ((read = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0)
            bytes = this.appendOutput(operation, chunk, bytes, read);
        } finally {
          fs.closeSync(fd);
        }
        if (child.outputDropped) operation.outputDropped = true;
        if (child.status !== 'completed') {
          operation.status = child.status;
          operation.message = '当前步骤未正常结束，后续命令未执行。';
          break;
        }
        if (child.exitCode !== 0) failed ||= child.exitCode ?? 1;
        operation.exitCode = failed;
        if (failed && args.stopOnError !== false) {
          operation.message = '遇到非零退出码，后续命令未执行。';
          break;
        }
      }
      if (operation.status === 'running') operation.status = 'completed';
    } catch {
      operation.status = 'unknown';
      operation.message = '占用失效或执行状态不能确认；后续命令未执行，不会自动重试。';
    } finally {
      if (!this.disposed) {
        operation.finishedAt = Date.now();
        this.store.saveOperation(operation);
        if (group.autoLease && s.lease?.token === group.token) {
          try {
            await this.release(args.asset, group.token);
          } catch {}
        }
        this.commandBatches.delete(id);
        this.emit('operation', id);
        this.change(s);
      }
    }
  }
  private async waitForPrompt(s: Session, attempts: number, interval: number) {
    for (let i = 0; i < attempts; i++) {
      if (s.binding && this.isIdle(s, await this.terminal.capture(s.binding))) return true;
      await delay(interval);
    }
    return false;
  }
  private async recover(s: Session) {
    this.setStatus(s, 'recovering', '正在确认中断结果。');
    const idle = await this.waitForPrompt(s, 30, 100);
    if (s.activeJob)
      this.endAbnormally(
        s,
        idle ? 'interrupted' : 'unknown',
        idle ? '命令已中断并返回提示符。' : '中断结果无法确认。',
      );
    this.setStatus(
      s,
      idle ? 'ready' : 'needs_attention',
      idle ? undefined : '不能确认远端命令已停止，请人工处理。',
    );
  }
  async expire() {
    for (const s of this.sessions.values()) {
      const expired = s.lease;
      if (!expired || expired.expiresAt > Date.now()) continue;
      await this.queue.run(s.asset, async () => {
        if (s.lease?.token !== expired.token || s.lease.expiresAt > Date.now()) return;
        s.lease = undefined;
        if (!s.binding) return;
        try {
          await this.terminal.key(s.binding, 'Ctrl-C');
          await this.recover(s);
        } catch {
          this.endAbnormally(s, 'unknown', '占用超时，连接状态无法确认。');
          this.setStatus(s, 'needs_attention', '占用超时，无法确认中断结果。');
        }
      });
    }
  }
  async close(name: string) {
    return this.queue.run(name, async () => {
      const s = this.session(name);
      if (s.lease) throw new ToolError('SESSION_BUSY', '请先释放该连接的租约。');
      if (s.inspectTimer) clearTimeout(s.inspectTimer);
      if (s.loginTimer) clearTimeout(s.loginTimer);
      s.inspectTimer = undefined;
      s.loginTimer = undefined;
      if (s.binding) {
        try {
          await this.terminal.close(s.binding);
        } catch (e) {
          if (await this.terminal.exists(s.binding)) {
            this.setStatus(s, 'needs_attention', '关闭失败，该终端仍在运行。');
            throw e;
          }
        }
      }
      s.bridge?.close();
      s.bridge = undefined;
      this.endAbnormally(s, 'unknown', '连接被人工关闭。');
      s.binding = undefined;
      s.lease = undefined;
      this.removePortalAuth(s);
      this.setStatus(s, 'disconnected');
      if (assetOf(name) !== name) this.sessions.delete(name);
      this.saveBindings();
      return this.view(s);
    });
  }
  async startBatch(assets: string[]) {
    if (this.batches.some(batchActive)) throw new ToolError('BATCH_BUSY', '已有批量登录任务。');
    // Walk configuration order once, regardless of duplicate or stale selections.
    const requested = new Set(assets);
    const selected: string[] = [];
    for (const asset of this.store.config().assets)
      if (requested.has(asset.name)) selected.push(requireEnabledAsset(asset).name);
    if (!selected.length) throw new ToolError('EMPTY_BATCH', '请先选择资产。');
    const b: Batch = {
      id: randomUUID(),
      assets: selected,
      index: 0,
      status: 'running',
      results: [],
    };
    // Only the latest batch can run; keep its predecessor for the report.
    if (this.batches.length === 2) this.batches.shift();
    this.batches.push(b);
    this.advanceBatches();
    return b;
  }
  private batchAdvancing = false;
  private batchActionPending = false;
  private advanceBatches() {
    const b = this.batches.at(-1);
    if (!b || b.status !== 'running' || this.batchAdvancing || this.batchActionPending) return;
    this.batchAdvancing = true;
    queueMicrotask(async () => {
      let index = b.index;
      try {
        while (b.status === 'running' && !this.batchActionPending && b.index < b.assets.length) {
          index = b.index;
          const name = b.assets[b.index];
          const configured = this.store.config().assets.find((a) => a.name === name);
          if (!configured || configured.enabled === false) {
            b.results.push({ asset: name, outcome: '资产已移除或停用，已跳过' });
            b.index++;
            continue;
          }
          let s = this.sessions.get(name);
          if (!s || s.status === 'disconnected' || s.status === 'target_closed') {
            await this.ensure(name);
            s = this.sessions.get(name);
          }
          if (b.status !== 'running' || this.batchActionPending) break;
          if (b.index !== index) continue;
          if (s?.status === 'ready') {
            b.results.push({
              asset: name,
              outcome: s.lease ? '复用已有连接（占用中）' : '已连接',
            });
            b.index++;
            continue;
          }
          if (s && ['error', 'needs_attention', 'needs_host_verification'].includes(s.status))
            b.status = 'paused';
          break;
        }
        if (b.index === b.assets.length) b.status = 'completed';
      } catch {
        if (b.status === 'running' && b.index === index) b.status = 'paused';
      } finally {
        // A cancelled or skipped attempt may finish after its successor was queued.
        this.batchAdvancing = false;
        if (this.batches.at(-1) !== b || b.index !== index) this.advanceBatches();
        this.change();
      }
    });
  }
  async batchAction(id: string, action: 'retry' | 'skip' | 'cancel', expectedIndex?: number) {
    const b = this.batches.at(-1);
    if (!b || b.id !== id || !batchActive(b) || b.index >= b.assets.length)
      throw new ToolError('UNKNOWN_BATCH', '批量登录任务不可操作。');
    if (this.batchActionPending) throw new ToolError('BATCH_BUSY', '正在处理上一项批量登录操作。');
    if (
      (expectedIndex !== undefined && expectedIndex !== b.index) ||
      (action === 'retry' && b.status !== 'paused')
    )
      throw new ToolError('BATCH_CHANGED', '批量登录进度已变化，请确认当前资产后再操作。');

    const asset = b.assets[b.index];
    const s = this.sessions.get(asset);
    // Closing a session also schedules batch advancement. Commit the action first.
    this.batchActionPending = true;
    try {
      if (s && s.status !== 'ready' && !(action === 'retry' && s.status === 'connecting'))
        await this.close(asset);
      if (action === 'skip') {
        b.results.push({ asset, outcome: '已跳过' });
        b.index++;
      }
      b.status = action === 'cancel' ? 'cancelled' : 'running';
    } catch (error) {
      b.status = 'paused';
      this.change();
      throw error;
    } finally {
      this.batchActionPending = false;
    }
    this.advanceBatches();
    this.change();
    return b;
  }
  private configRevision(config: Config) {
    return createHash('sha256').update(JSON.stringify(config)).digest('hex');
  }
  private checkActiveAssets(assets: readonly Readonly<Asset>[]): undefined {
    let byName: Map<string, Readonly<Asset>> | undefined;
    for (const s of this.sessions.values()) {
      if (!s.binding && s.status !== 'connecting') continue;
      if (!byName) {
        byName = new Map();
        for (const asset of assets) byName.set(asset.name, asset);
      }
      const asset = byName.get(assetOf(s.asset));
      if (!asset)
        throw new ToolError('CONFIG_IN_USE', '删除或重命名已连接资产前，请先关闭对应连接。');
      if (asset.enabled === false)
        throw new ToolError('CONFIG_IN_USE', '请先关闭当前连接，再停用该资产。');
    }
  }
  saveConfig(value: unknown, expectedRevision?: string): Config {
    // Compare and write synchronously in the single config-owning daemon.
    if (
      expectedRevision !== undefined &&
      expectedRevision !== this.configRevision(this.store.config())
    )
      throw new ToolError(
        'CONFIG_CONFLICT',
        '配置在编辑期间发生变化，未保存。请重新打开配置后重试。',
      );
    let config;
    try {
      config = this.store.saveConfig(value, (assets) => this.checkActiveAssets(assets));
    } catch (error) {
      if (!(error instanceof ZodError)) throw error;
      throw new ToolError(
        'INVALID_CONFIG',
        '配置无效：' +
          error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('；'),
      );
    }
    this.portalFiles.configure(config);
    this.change();
    return config;
  }
  webUrl(asset?: string) {
    return `http://127.0.0.1:${this.runningPort}${asset ? '/?asset=' + encodeURIComponent(asset) : ''}`;
  }
  webFileTarget(name: string, token: string) {
    // Re-read on every guard, but never mix asset and gateway from different file versions.
    const config = this.store.config();
    const asset = this.asset(name, config);
    this.checkLease(this.registeredSession(name), token, 'human', false);
    return JSON.stringify([asset, config.bastions.find((b) => b.id === asset.bastion)]);
  }
  async sftp(args: SftpArgs, options: SftpOptions = {}) {
    try {
      return await this.portalFiles.run(args, options);
    } finally {
      this.change();
    }
  }
  state() {
    const config = this.store.config();
    const credentials = this.store.credentials();
    return {
      config,
      configRevision: this.configRevision(config),
      sessions: this.list(config.assets),
      batches: this.batches.slice(),
      portalCredentials: Object.fromEntries(
        config.bastions.map((b) => [b.id, Boolean(credentials[`portal:${b.id}`]?.password)]),
      ),
      webUrl: this.webUrl(),
      portal: this.portalFiles.state(config.bastions),
      operations: this.recentIds.map((id) => publicOperation(this.operations.get(id)!)),
    };
  }
  async call(action: string, args: any = {}, owner = 'Agent'): Promise<unknown> {
    switch (action) {
      case 'state':
        return this.state();
      case 'config_save':
        return this.saveConfig(args.config, args.expectedRevision);
      case 'portal_login':
      case 'portal_code':
      case 'portal_logout':
        try {
          if (action === 'portal_login') return await this.portalFiles.login(args);
          if (action === 'portal_code') return await this.portalFiles.submitCode(args);
          return await this.portalFiles.logout(args);
        } finally {
          this.change();
        }
      case 'list':
        return this.listAssets(args);
      case 'connect':
        return this.ensure(args.asset);
      case 'reconnect':
        await this.portalFiles.requireLogin(requireEnabledAsset(this.asset(args.asset)).bastion);
        if (this.sessions.has(args.asset)) await this.close(args.asset);
        return this.ensure(args.asset);
      case 'import':
        return this.importSession(args.asset, args.socket, args.name);
      case 'discover':
        return this.terminal.list(TMUX_SOCKET);
      case 'verify_host':
        return this.verifyHost(args.asset, args.fingerprint);
      case 'acquire':
        return this.acquire(this.resolveConnection(args.asset), owner, args.purpose);
      case 'renew':
        return this.renew(args.asset, args.leaseToken);
      case 'release':
        return this.release(args.asset, args.leaseToken);
      case 'takeover':
        return this.takeover(args.asset, owner);
      case 'send':
        return this.send(args.asset, args.leaseToken, args.text, args.submit);
      case 'key':
        return this.key(args.asset, args.leaseToken, args.key);
      case 'watch': {
        const s = this.session(args.asset);
        const { binding, status } = s;
        const screen = await this.snapshot(args.asset);
        if (
          this.sessions.get(args.asset) !== s ||
          s.binding !== binding ||
          terminalVisible(s.status) !== terminalVisible(status)
        )
          throw new ToolError('NOT_CONNECTED', '连接已变更。');
        return { session: this.view(s), output: cleanOutput(screen).trimEnd().slice(-32768) };
      }
      case 'read':
        return this.read(args.asset, args.leaseToken, args.cursor);
      case 'resize':
        return this.resize(args.asset, args.leaseToken, args.cols, args.rows);
      case 'confirm':
        return this.confirm(args.asset, args.leaseToken);
      case 'close':
        return this.close(args.asset);
      case 'exec':
        return this.execute(args, owner);
      case 'subshell_exec':
      case 'subshell_batch': {
        const asset = this.resolveConnection(args.asset);
        const resolved = { ...args, asset };
        return action === 'subshell_exec'
          ? this.execute(resolved, owner, 'subshell')
          : this.executeSubshellBatch(resolved, owner);
      }
      case 'operation_wait':
        return this.wait(args.operationId, args.waitMs ?? 30000, args.leaseToken);
      case 'operation_read':
        return this.result(args.operationId, args.cursor, args.maxBytes);
      case 'batch_start':
        return this.startBatch(args.assets);
      case 'batch_action':
        return this.batchAction(args.id, args.action, args.expectedIndex);
      default:
        throw new ToolError('UNKNOWN_ACTION', '未知工具调用。');
    }
  }
  dispose() {
    this.disposed = true;
    clearInterval(this.timer);
    clearInterval(this.portalTimer);
    for (const s of this.sessions.values()) {
      if (s.inspectTimer) clearTimeout(s.inspectTimer);
      if (s.loginTimer) clearTimeout(s.loginTimer);
      this.endAbnormally(s, 'unknown', '后台停止，SSH 保留；操作结果需重新确认。');
      s.lease = undefined;
      s.bridge?.close();
    }
    for (const id of this.commandBatches.keys()) {
      const o = this.operations.get(id)!;
      o.status = 'unknown';
      o.message = '后台停止，后续批量命令未执行。';
      this.store.saveOperation(o);
      this.emit('operation', id);
    }
    this.commandBatches.clear();
    this.portalFiles.close();
  }
}
