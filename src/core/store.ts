import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Asset, Config, Binding, Operation } from '../shared.js';
import {
  ToolError,
  accountNamePattern,
  identifierPattern,
  indexAssetIdentities,
  settingLimits,
} from '../shared.js';

export function findAsset(assets: Asset[], nameOrIp: string): Asset {
  const named = assets.find((asset) => asset.name === nameOrIp);
  if (named) return named;
  const matches = assets.filter((asset) => asset.ip === nameOrIp);
  if (matches.length > 1)
    throw new ToolError('AMBIGUOUS_ASSET', '同一 IP 有多条资产记录，请指定资产名。', {
      assets: matches.map((a) => a.name),
    });
  if (!matches.length) throw new ToolError('UNKNOWN_ASSET', '未找到配置的资产。');
  return matches[0];
}

export function requireEnabledAsset(asset: Asset): Asset {
  if (asset.enabled === false)
    throw new ToolError('ASSET_DISABLED', '资产已停用，请在网页左侧打开该资产的连接开关。');
  return asset;
}

const name = z.string().regex(identifierPattern);
const username = z.string().regex(accountNamePattern);
const assetSchema = z.object({
  name,
  ip: z.ipv4(),
  username: username.optional(),
  bastion: name,
  promptPattern: z.string().max(256).optional(),
  enabled: z.boolean().optional(),
});
export const configSchema = z
  .object({
    bastions: z.array(
      z.object({
        id: name,
        name: z.string().min(1),
        host: z.string().regex(/^[A-Za-z0-9_.-]+$/),
        username: username.optional(),
        fingerprint: z
          .string()
          .regex(/^SHA256:[A-Za-z0-9+/]+$/)
          .optional(),
        portalUrl: z
          .string()
          .max(300)
          .regex(/^https?:\/\/[^\s]+$/i)
          .optional(),
      }),
    ),
    assets: z.array(assetSchema),
    maxSshConnections: z.number().int().positive().default(3),
    leaseSeconds: z
      .number()
      .int()
      .min(settingLimits.leaseSeconds.min)
      .max(settingLimits.leaseSeconds.max),
    port: z.number().int().min(settingLimits.port.min).max(settingLimits.port.max),
  })
  .superRefine((c, ctx) => {
    const bastionIds = new Set(c.bastions.map((b) => b.id));
    const { names, connections } = indexAssetIdentities(c.assets);
    if (names.size !== c.assets.length || bastionIds.size !== c.bastions.length)
      ctx.addIssue({ code: 'custom', message: 'Names must be unique.' });
    for (const a of c.assets) {
      if (!bastionIds.has(a.bastion))
        ctx.addIssue({ code: 'custom', message: `Unknown bastion for ${a.name}.` });
      if (a.promptPattern)
        try {
          new RegExp(a.promptPattern);
        } catch {
          ctx.addIssue({ code: 'custom', message: `Invalid prompt pattern for ${a.name}.` });
        }
    }
    for (const b of c.bastions)
      if (b.portalUrl)
        try {
          const url = new URL(b.portalUrl);
          if (url.username || url.password) throw new TypeError();
        } catch {
          ctx.addIssue({ code: 'custom', message: `Invalid portal URL for ${b.id}.` });
        }
    if (connections.size !== c.assets.length)
      ctx.addIssue({
        code: 'custom',
        message: 'Duplicate asset connection identities are not allowed.',
      });
  });
const defaultConfig: Config = {
  port: 8765,
  maxSshConnections: 3,
  leaseSeconds: 300,
  bastions: [],
  assets: [],
};
export class Store {
  readonly configDir: string;
  readonly stateDir: string;
  readonly socketPath: string;
  constructor(base = process.env.BASTION_BRIDGE_HOME) {
    this.configDir = base
      ? path.join(base, 'config')
      : path.join(
          process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'),
          'bastion-bridge',
        );
    this.stateDir = base
      ? path.join(base, 'state')
      : path.join(
          process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local/state'),
          'bastion-bridge',
        );
    for (const dir of [this.configDir, this.stateDir, this.operationDir]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o700);
    }
    this.socketPath = path.join(this.stateDir, 'daemon.sock');
    if (!fs.existsSync(this.configPath)) this.write(this.configPath, defaultConfig);
  }
  get configPath() {
    return path.join(this.configDir, 'config.json');
  }
  get operationDir() {
    return path.join(this.stateDir, 'operations');
  }
  get knownHostsPath() {
    return path.join(this.configDir, 'known_hosts');
  }
  private read<T>(file: string, fallback: T): T {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e: any) {
      if (e.code === 'ENOENT') return fallback;
      throw new ToolError('STORE_INVALID', 'A private state file is invalid; inspect it locally.');
    }
  }
  private write(file: string, value: unknown) {
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, file);
      fs.chmodSync(file, 0o600);
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
  }
  config(): Config {
    return configSchema.parse(this.read(this.configPath, defaultConfig));
  }
  saveConfig(
    value: unknown,
    checkAssets?: (assets: readonly Readonly<Asset>[]) => undefined,
  ): Config {
    const c = configSchema.parse(value);
    // Run the owner's synchronous guard against exactly the rows that will be written.
    checkAssets?.(c.assets);
    this.write(this.configPath, c);
    return c;
  }
  credentials(): Record<string, { password: string }> {
    return this.read(path.join(this.configDir, 'credentials.json'), {});
  }
  password(id: string): string | undefined {
    return this.credentials()[id]?.password;
  }
  savePassword(id: string, password?: string) {
    const c = this.credentials();
    if (password === undefined) delete c[id];
    else c[id] = { password };
    this.write(path.join(this.configDir, 'credentials.json'), c);
  }
  bindings(): Binding[] {
    return this.read(path.join(this.stateDir, 'sessions.json'), []);
  }
  saveBindings(b: Binding[]) {
    this.write(path.join(this.stateDir, 'sessions.json'), b);
  }
  saveOperation(o: Operation) {
    this.write(path.join(this.operationDir, `${o.id}.json`), o);
  }
  operations(): Operation[] {
    const directory = this.operationDir;
    const operations: Operation[] = [];
    for (const name of fs.readdirSync(directory)) {
      if (!/^[a-f0-9-]+\.json$/.test(name)) continue;
      const operation = this.read<Operation | null>(path.join(directory, name), null);
      if (operation !== null) operations.push(operation);
    }
    return operations;
  }
  readOutput(id: string, cursor: number, maxBytes: number, context: { scratch?: Buffer }) {
    let fd: number;
    try {
      fd = fs.openSync(this.outputPath(id), 'r');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        return { output: '', cursor, totalBytes: 0, truncated: false };
      throw error;
    }
    try {
      const totalBytes = fs.fstatSync(fd).size;
      cursor = Math.max(0, Math.min(totalBytes, cursor));
      const length = Math.min(Math.max(1, maxBytes), 1024 * 1024, totalBytes - cursor);
      if (!length) return { output: '', cursor, totalBytes, truncated: false };
      if (!context.scratch || context.scratch.length < length)
        context.scratch = Buffer.alloc(length);
      const buf = context.scratch;
      let bytes = 0;
      while (bytes < length) {
        const read = fs.readSync(fd, buf, bytes, length - bytes, cursor + bytes);
        if (!read) break;
        bytes += read;
      }
      if (cursor + bytes < totalBytes) {
        let end = bytes;
        while (end > 0 && (buf[end - 1] & 0xc0) === 0x80) end--;
        if (end > 0 && buf[end - 1] >= 0xc0) end--;
        if (end > 0) bytes = end;
      }
      cursor += bytes;
      return {
        output: buf.toString('utf8', 0, bytes),
        cursor,
        totalBytes,
        truncated: cursor < totalBytes,
      };
    } finally {
      fs.closeSync(fd);
    }
  }
  outputPath(id: string) {
    if (!/^[a-f0-9-]+$/.test(id)) throw new ToolError('INVALID_OPERATION', 'Invalid operation ID.');
    return path.join(this.operationDir, `${id}.output`);
  }
}
