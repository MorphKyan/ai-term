import type { ActionArgs, SftpArgs } from '../actions.js';
import { ToolError, type Asset, type Bastion, type Config } from '../shared.js';
import { PortalSession, portalBaseUrl } from './portal.js';
import { KeyedQueue } from './queue.js';
import { SftpClient, assertBatchPath, type SftpOptions } from './sftp.js';
import { Store, findAsset, requireEnabledAsset } from './store.js';
import { scanHost, saveTrustedKeys } from './tmux.js';

// Only the web panel's initial listing may omit the destination.
export type PortalFileArgs =
  SftpArgs | (Omit<SftpArgs, 'remotePath'> & { action: 'list'; remotePath?: never });

function requiredPath(value: string | undefined, name: string) {
  if (!value) throw new ToolError('INVALID_ARGUMENT', `缺少 ${name}。`);
  assertBatchPath(value, name);
  return value;
}

function instanceKey(asset: Asset) {
  return asset.bastion + ':' + asset.ip;
}

// A handful of direct checks cost less than indexing a whole inventory.
// Larger updates share an index only during this synchronous reconciliation.
function indexForChecks<T>(rows: T[], key: (row: T) => string, checks: number) {
  if (checks <= 8) return;
  const index = new Map<string, T>();
  for (const row of rows) index.set(key(row), row);
  return index;
}

export class PortalFiles {
  private readonly closing = new Map<string, Promise<void>>();
  private retire(key: string, client: SftpClient) {
    this.clients.delete(key);
    const stopped = client.shutdown();
    this.closing.set(key, stopped);
    void stopped.then(() => {
      if (this.closing.get(key) === stopped) this.closing.delete(key);
    });
  }
  private readonly portals = new Map<string, PortalSession>();
  private readonly clients = new Map<
    string,
    { asset: Asset; bastion: Bastion; account: string; client: SftpClient }
  >();
  private readonly portalQueue = new KeyedQueue();
  private readonly assetQueue = new KeyedQueue();
  private closed = false;

  constructor(
    private readonly store: Store,
    private readonly scan: typeof scanHost,
  ) {}

  private portal(bastion: Bastion) {
    let session = this.portals.get(bastion.id);
    if (!session) {
      session = new PortalSession(this.store, bastion);
      this.portals.set(bastion.id, session);
    }
    return session;
  }

  private withPortal<T>(
    id: string,
    task: (portal: PortalSession, bastion: Bastion, config: Config) => Promise<T>,
  ) {
    return this.portalQueue.run(id, async () => {
      if (this.closed) throw new ToolError('DAEMON_STOPPED', '后台已停止。');
      const config = this.store.config();
      const bastion = config.bastions.find((item) => item.id === id);
      if (!bastion) throw new ToolError('UNKNOWN_BASTION', '未找到配置的堡垒机。');
      return task(this.portal(bastion), bastion, config);
    });
  }

  state(bastions: Bastion[]) {
    return Object.fromEntries(
      bastions.map((bastion) => [bastion.id, this.portal(bastion).state()]),
    );
  }

  async probe() {
    await Promise.allSettled(
      this.store.config().bastions.map(({ id }) =>
        this.withPortal(id, async (portal) => {
          try {
            await portal.probe();
          } finally {
            if (portal.state().status !== 'logged_in') this.closeClients(id);
          }
        }),
      ),
    );
  }

  login({ bastion, username, password, remember }: ActionArgs<'portal_login'>) {
    return this.withPortal(bastion, async (portal) => {
      const key = `portal:${bastion}`;
      const supplied = password?.trim() ? password : undefined;
      const secret = supplied ?? this.store.password(key);
      if (!secret) throw new ToolError('PORTAL_PASSWORD_REQUIRED', '请填写门户密码。');
      this.closeClients(bastion);
      const state = await portal.login(username, secret);
      if (this.portals.get(bastion) === portal) {
        if (remember && supplied) this.store.savePassword(key, supplied);
        else if (remember === false) this.store.savePassword(key);
      }
      return state;
    });
  }

  submitCode({ bastion, code }: ActionArgs<'portal_code'>) {
    return this.withPortal(bastion, (portal) => portal.submitCode(code));
  }

  logout({ bastion }: ActionArgs<'portal_logout'>) {
    return this.withPortal(bastion, async (portal) => {
      this.closeClients(bastion);
      return portal.logout();
    });
  }

  private closeClients(bastion?: string) {
    for (const [name, entry] of this.clients) {
      if (bastion && entry.bastion.id !== bastion) continue;
      this.retire(name, entry.client);
    }
  }

  configure(config: Config) {
    const gateways = indexForChecks(
      config.bastions,
      (b) => b.id,
      this.portals.size + this.clients.size,
    );
    for (const [id, portal] of this.portals) {
      const bastion = gateways ? gateways.get(id) : config.bastions.find((item) => item.id === id);
      if (bastion && portalBaseUrl(bastion) === portal.state().url) continue;
      portal.close();
      this.portals.delete(id);
    }
    const assets = indexForChecks(config.assets, (a) => a.name, this.clients.size);
    for (const [name, entry] of this.clients) {
      if (this.sameConnection(config, entry.asset, entry.bastion, assets, gateways)) continue;
      this.retire(name, entry.client);
    }
  }

  private sameConnection(
    config: Config,
    asset: Asset,
    bastion: Bastion,
    assets?: Map<string, Asset>,
    gateways?: Map<string, Bastion>,
  ) {
    const current = assets
      ? assets.get(asset.name)
      : config.assets.find((item) => item.name === asset.name);
    const gateway = gateways
      ? gateways.get(bastion.id)
      : config.bastions.find((item) => item.id === bastion.id);
    return (
      current?.ip === asset.ip &&
      current.enabled !== false &&
      current.username === asset.username &&
      current.bastion === bastion.id &&
      gateway?.host === bastion.host &&
      gateway.fingerprint === bastion.fingerprint &&
      portalBaseUrl(gateway) === portalBaseUrl(bastion)
    );
  }

  private async selectDevice(portal: PortalSession, asset: Asset, requested?: string) {
    const device = (await portal.devices()).find((item) => item.ip === asset.ip);
    if (!device) throw new ToolError('PORTAL_ASSET_NOT_FOUND', '门户中未找到该资产的访问入口。');
    const supports = (account: string) =>
      !device.accounts.length || device.accounts.includes(account);
    if (requested && !supports(requested))
      throw new ToolError('PORTAL_ACCOUNT_INVALID', `门户中该资产没有账号 ${requested}。`);
    const account =
      requested ??
      (asset.username && supports(asset.username) ? asset.username : undefined) ??
      (device.accounts.length === 1 ? device.accounts[0] : undefined);
    if (!account)
      throw new ToolError(
        'PORTAL_ACCOUNT_REQUIRED',
        device.accounts.length
          ? `请指定登录账号：${device.accounts.join('、')}`
          : '请先在资产配置中填写登录账号。',
      );
    return { device, account };
  }

  requireLogin(id: string) {
    return this.withPortal(id, async (portal) => portal.requireLogin());
  }

  async sshTarget(asset: Asset, bastion: Bastion) {
    return this.withPortal(bastion.id, async (portal, _gateway, config) => {
      const current = requireEnabledAsset(findAsset(config.assets, asset.name));
      if (current.ip !== asset.ip || current.bastion !== bastion.id)
        throw new ToolError('CONFIG_CHANGED', '资产配置已更改，请重新发起 SSH 连接。');
      const { device, account } = await this.selectDevice(portal, current);
      return portal.sshTarget(device.id, account, current.ip);
    });
  }

  private async connect(
    portal: PortalSession,
    bastion: Bastion,
    asset: Asset,
    requested?: string,
    signal?: AbortSignal,
  ) {
    try {
      signal?.throwIfAborted();
      const { device, account } = await this.selectDevice(portal, asset, requested);

      const key = instanceKey(asset);
      const existing = this.clients.get(key);
      if (
        existing?.client.alive &&
        existing.account === account &&
        this.sameConnection(this.store.config(), existing.asset, existing.bastion)
      )
        return existing;
      if (existing) this.retire(key, existing.client);
      await this.closing.get(key);

      signal?.throwIfAborted();
      if (!bastion.fingerprint)
        throw new ToolError('SFTP_HOST_KEY_UNVERIFIED', '请先在网页核实堡垒机 SSH 主机指纹。');
      const target = await portal.sftpTarget(device.id, account, asset.ip);
      signal?.throwIfAborted();
      const scan = await this.scan(target.host, target.port).catch(() => {
        throw new ToolError('SFTP_CONNECT_FAILED', '无法读取堡垒机的 SSH 主机密钥，请检查网络。');
      });
      signal?.throwIfAborted();
      const index = scan.fingerprints.indexOf(bastion.fingerprint);
      if (index < 0)
        throw new ToolError('SFTP_HOST_KEY_MISMATCH', 'SFTP 主机密钥与已确认的堡垒机指纹不一致。');
      if (this.closed) throw new ToolError('DAEMON_STOPPED', '后台已停止。');
      if (!this.sameConnection(this.store.config(), asset, bastion))
        throw new ToolError('CONFIG_CHANGED', '资产或堡垒机配置已更改，请重新发起 SFTP 操作。');
      const knownHosts = this.store.knownHostsPath;
      saveTrustedKeys(knownHosts, target.host, target.port, scan.keys.trim().split('\n')[index]);
      const client = new SftpClient({ ...target, knownHosts, stateDir: this.store.stateDir });
      const entry = { asset, bastion, account, client };
      this.clients.set(key, entry);
      return entry;
    } catch (error) {
      if (portal.state().status !== 'logged_in') this.closeClients(bastion.id);
      throw error;
    }
  }

  async run(args: PortalFileArgs, options: SftpOptions) {
    const { action, overwrite = false } = args;
    const explicit =
      action === 'list' && args.remotePath === undefined
        ? undefined
        : requiredPath(args.remotePath, 'remotePath');
    const localPath =
      action === 'upload' || action === 'download'
        ? requiredPath(args.localPath, 'localPath')
        : undefined;
    const newPath = action === 'rename' ? requiredPath(args.newPath, 'newPath') : undefined;
    const initial = requireEnabledAsset(findAsset(this.store.config().assets, args.asset));
    const { name, bastion } = initial;
    const key = instanceKey(initial);
    const started = Date.now();
    return this.assetQueue.run(key, async () => {
      options.signal?.throwIfAborted();
      const { client, account } = await this.withPortal(bastion, (portal, gateway, config) => {
        const asset = requireEnabledAsset(findAsset(config.assets, args.asset));
        if (asset.name !== name || instanceKey(asset) !== key)
          throw new ToolError('CONFIG_CHANGED', '资产配置已更改，请重新发起 SFTP 操作。');
        return this.connect(portal, gateway, asset, args.account, options.signal);
      });
      options.signal?.throwIfAborted();
      const remotePath = explicit ?? (await client.home(options));
      const result = await this.perform(
        client,
        action,
        remotePath,
        localPath,
        newPath,
        overwrite,
        options,
      );
      return {
        asset: name,
        account,
        action,
        localPath,
        remotePath,
        newPath,
        elapsedMs: Date.now() - started,
        ...result,
      };
    });
  }

  private async perform(
    client: SftpClient,
    action: SftpArgs['action'],
    remote: string,
    local: string | undefined,
    destination: string | undefined,
    overwrite: boolean,
    options: SftpOptions,
  ) {
    switch (action) {
      case 'upload':
        return { bytes: await client.upload(local!, remote, overwrite, options) };
      case 'download':
        return { bytes: await client.download(remote, local!, overwrite, options) };
      case 'list':
        return { entries: await client.list(remote, options) };
      case 'stat':
        return { entry: await client.stat(remote, options) };
      case 'mkdir':
        await client.mkdir(remote, options);
        return { created: true };
      case 'remove':
        await client.remove(remote, options);
        return { removed: true };
      case 'rename':
        await client.rename(remote, destination!, overwrite, options);
        return { renamed: true };
    }
  }

  close() {
    this.closed = true;
    this.closeClients();
    for (const portal of this.portals.values()) portal.close();
    this.portals.clear();
  }
}
