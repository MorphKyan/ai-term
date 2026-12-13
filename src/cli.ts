#!/usr/bin/env node
import { parseArgs } from 'node:util';
import fs from 'node:fs';
import { rpc, ensureDaemon, stopDaemon, streamRpc } from './client.js';
import { startServer } from './server.js';
import { actions, isStreamAction } from './actions.js';
import { controlKeys } from './core/tmux.js';
import { configSchema } from './core/store.js';
import { publicError, ToolError } from './shared.js';

const help = `bastion bridge — 本机堡垒机会话工具
  bastion-bridge serve                         前台运行（停止后 SSH 保留）
  bastion-bridge start | stop | status
  bastion-bridge exec ASSET 'COMMAND' --lease TOKEN [--cwd DIR] [--request-id ID] [--wait-ms 30000]
  bastion-bridge subshell-exec ASSET 'COMMAND' [--cwd DIR] [--lease TOKEN] [--request-id ID]
  bastion-bridge subshell-batch ASSET --commands-file FILE [--cwd DIR] [--lease TOKEN] [--request-id ID] [--check]
  bastion-bridge list [--query TEXT] [--enabled true|false] [--occupied true|false]
  bastion-bridge acquire ASSET_NAME_OR_IPV4_OR_NAME~LABEL [--purpose TEXT]
  bastion-bridge watch ASSET[~LABEL]
  bastion-bridge connect | reconnect | takeover | close ASSET
  bastion-bridge confirm ASSET [--lease TOKEN]
  bastion-bridge release | renew ASSET --lease TOKEN
  bastion-bridge send ASSET 'TEXT' --lease TOKEN [--submit]
  bastion-bridge key ASSET KEY --lease TOKEN
    KEY: ${controlKeys.join(', ')}
  bastion-bridge read ASSET --lease TOKEN [--cursor N]
  bastion-bridge wait OPERATION [--lease TOKEN] [--wait-ms 30000]
  bastion-bridge result OPERATION [--cursor N]
  bastion-bridge import ASSET --socket TMUX_SOCKET --name TMUX_SESSION
  bastion-bridge config [--snapshot | --config-file FILE [--config-revision REV] [--check]]
  bastion-bridge call ACTION [--args-file FILE]

subshell-batch --check 仅离线校验请求和命令数组格式，不连接、不执行、不检查 Bash 语法。
config --check 仅离线校验配置文件，不保存、不检查在线版本或连接占用。
--purpose 用途会显示在网页上，最多 200 个字符，请勿填写敏感信息。
list 可组合筛选：--query 搜索资产、IP、账号、堡垒机 ID、占用者或用途；--occupied 表示存在租约。
--wait-ms 为 0 至 60000 的十进制整数（0 立即返回）；--cursor 为非负十进制安全整数。
输出均为 JSON。密码/验证码只能由私有文件读取，不提供命令行明文参数。
默认流程：acquire → exec（当前 Bash 环境持续保留）→ release（保留 SSH 和环境）。
高级操作：subshell-exec/subshell-batch 使用独立子 Shell，可自动申请和释放占用。
BASTION_BRIDGE_HOME 可指定独立配置/状态目录；默认使用 XDG 目录。`;

function readJsonFile(
  option: '--args-file' | '--config-file' | '--commands-file',
  file: string,
): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new ToolError(
        option === '--config-file' ? 'INVALID_CONFIG' : 'INVALID_REQUEST',
        `${option} 不是有效的 JSON，请检查文件格式。`,
      );
    throw new ToolError('INVALID_REQUEST', `无法读取 ${option}，请检查文件路径和读取权限。`);
  }
}

function numericOption(name: 'wait-ms' | 'cursor', values: string[] | undefined) {
  const schema =
    name === 'wait-ms' ? actions.operation_wait.shape.waitMs : actions.operation_read.shape.cursor;
  let result: number | undefined;
  for (const raw of values ?? []) {
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !schema.safeParse(value).success)
      throw new ToolError(
        'INVALID_REQUEST',
        name === 'wait-ms'
          ? '--wait-ms 必须是 0 至 60000 的十进制整数。'
          : '--cursor 必须是非负十进制安全整数。',
      );
    result = value;
  }
  return result;
}

function listFlag(name: 'enabled' | 'occupied', value: string | undefined) {
  if (value === undefined) return undefined;
  if (value === 'true' || value === 'false') return value === 'true';
  throw new ToolError('INVALID_REQUEST', `--${name} 只接受 true 或 false。`);
}

const executionActions = new Map<string, 'exec' | 'subshell_exec' | 'subshell_batch'>([
  ['exec', 'exec'],
  ['subshell-exec', 'subshell_exec'],
  ['subshell-batch', 'subshell_batch'],
]);

const sessionCommands = [
  'watch',
  'connect',
  'reconnect',
  'takeover',
  'release',
  'renew',
  'close',
  'confirm',
  'send',
  'key',
  'read',
  'import',
] as const;

async function main() {
  const {
    positionals: p,
    values: v,
    tokens,
  } = parseArgs({
    allowPositionals: true,
    tokens: true,
    options: {
      help: { type: 'boolean' },
      purpose: { type: 'string' },
      query: { type: 'string' },
      enabled: { type: 'string' },
      occupied: { type: 'string' },
      cwd: { type: 'string' },
      lease: { type: 'string' },
      'request-id': { type: 'string' },
      'wait-ms': { type: 'string', multiple: true },
      cursor: { type: 'string', multiple: true },
      socket: { type: 'string' },
      name: { type: 'string' },
      'config-file': { type: 'string' },
      'config-revision': { type: 'string' },
      check: { type: 'boolean' },
      snapshot: { type: 'boolean' },
      'args-file': { type: 'string' },
      'commands-file': { type: 'string' },
      submit: { type: 'boolean' },
    },
  });
  const command = p[0];
  if (!command || v.help) {
    process.stdout.write(help + '\n');
    return;
  }
  const seen = new Set<string>();
  for (const token of tokens) {
    // parseArgs silently overwrites scalar values. Numeric arrays are checked separately.
    if (token.kind !== 'option' || token.value === undefined || Array.isArray(v[token.name]))
      continue;
    if (seen.has(token.name))
      throw new ToolError('INVALID_REQUEST', `--${token.name} 只能指定一次。`);
    seen.add(token.name);
  }
  const execution = executionActions.get(command);
  if (
    v.check &&
    execution !== 'subshell_batch' &&
    (command !== 'config' || !v['config-file']?.trim())
  )
    throw new ToolError(
      'INVALID_REQUEST',
      '--check 仅用于 config --config-file FILE 或 subshell-batch ASSET --commands-file FILE。',
    );
  function onlyFor(options: (keyof typeof v)[], ...commands: string[]) {
    if (commands.includes(command)) return;
    const misplaced = options.find((name) => v[name] !== undefined);
    if (misplaced)
      throw new ToolError('INVALID_REQUEST', `--${misplaced} 仅用于 ${commands.join('、')}。`);
  }
  const executionCommands = [...executionActions.keys()];
  onlyFor(['cwd', 'request-id'], ...executionCommands);
  onlyFor(['wait-ms'], 'wait', ...executionCommands);
  onlyFor(
    ['lease'],
    'confirm',
    'renew',
    'release',
    'send',
    'key',
    'read',
    'wait',
    ...executionCommands,
  );
  onlyFor(['cursor'], 'read', 'result');
  onlyFor(['query', 'enabled', 'occupied'], 'list');
  onlyFor(['purpose'], 'acquire');
  onlyFor(['snapshot', 'config-file', 'config-revision'], 'config');
  onlyFor(['commands-file'], 'subshell-batch');
  onlyFor(['args-file'], 'call');
  onlyFor(['socket', 'name'], 'import');
  onlyFor(['submit'], 'send');
  if (v.cwd === '')
    throw new ToolError('INVALID_REQUEST', '--cwd 不能为空。要使用当前目录，请省略 --cwd。');
  const waitMs = numericOption('wait-ms', v['wait-ms']);
  const cursor = numericOption('cursor', v.cursor);
  if (p.length > 1 && ['serve', 'stop', 'start', 'status'].includes(command))
    throw new ToolError('INVALID_REQUEST', `${command} 不接受额外参数。`);
  if (command === 'serve') {
    const server = await startServer();
    process.stdout.write(`bastion bridge: ${server.manager.webUrl()}\n`);
    process.on('SIGINT', () => void server.close());
    process.on('SIGTERM', () => void server.close());
    return;
  }
  if (command === 'stop') {
    process.stdout.write(JSON.stringify(await stopDaemon()) + '\n');
    return;
  }
  const session = sessionCommands.find((name) => name === command);
  const asset = p[1];
  const leaseToken = v.lease;
  let action: string;
  let args: any = {};
  if (command === 'start' || command === 'status') action = 'state';
  else if (command === 'list') {
    if (p.length > 1) throw new ToolError('INVALID_REQUEST', '请使用 list --query TEXT 搜索资产。');
    const parsed = actions.list.safeParse({
      query: v.query,
      enabled: listFlag('enabled', v.enabled),
      occupied: listFlag('occupied', v.occupied),
    });
    if (!parsed.success) throw new ToolError('INVALID_REQUEST', '--query 不能超过 200 个字符。');
    action = 'list';
    args = parsed.data;
  } else if (execution) {
    if (execution === 'exec' && !leaseToken)
      throw new ToolError('LEASE_REQUIRED', '请先 acquire 并传入 --lease TOKEN。');
    let input: { command: string } | { commands: unknown };
    if (execution === 'subshell_batch') {
      if (!asset?.trim()) throw new ToolError('INVALID_REQUEST', 'subshell-batch 需要指定 ASSET。');
      if (p.length > 2)
        throw new ToolError(
          'INVALID_REQUEST',
          'subshell-batch 仅接受一个 ASSET，请用 --commands-file FILE 指定命令文件。',
        );
      const commandsFile = v['commands-file'];
      if (!commandsFile?.trim())
        throw new ToolError('INVALID_REQUEST', 'subshell-batch 需要指定 --commands-file FILE。');
      input = { commands: readJsonFile('--commands-file', commandsFile) };
    } else input = { command: p[2] };
    const parsed = actions[execution].safeParse({
      asset,
      ...input,
      cwd: v.cwd,
      leaseToken,
      requestId: v['request-id'],
      waitMs,
    });
    if (!parsed.success) {
      const [field, index] = parsed.error.issues[0]?.path ?? [];
      if (field === 'commands')
        throw new ToolError(
          'INVALID_REQUEST',
          typeof index === 'number'
            ? `--commands-file 第 ${index + 1} 条命令无效，请提供 1 至 65536 个字符且不含空字符的字符串。`
            : '--commands-file 必须是包含 1 至 100 条命令的 JSON 数组。',
        );
      if (field === 'asset' || field === 'command')
        throw new ToolError('INVALID_REQUEST', `${command} 需要有效的 ${field.toUpperCase()}。`);
      throw new ToolError('INVALID_REQUEST', `${command} 参数无效，请使用 --help 检查。`);
    }
    if (v.check) {
      if (!('commands' in parsed.data)) throw new ToolError('INVALID_REQUEST', '缺少命令数组。');
      process.stdout.write(
        JSON.stringify({ valid: true, commands: parsed.data.commands.length }) + '\n',
      );
      return;
    }
    action = execution;
    args = parsed.data;
  } else if (command === 'acquire') {
    if (p.length > 2)
      throw new ToolError(
        'INVALID_REQUEST',
        'acquire 仅接受一个资产，请用引号包住完整的 --purpose 用途。',
      );
    const parsed = actions.acquire.safeParse({ asset, purpose: v.purpose });
    if (!parsed.success && parsed.error.issues[0]?.path[0] === 'asset')
      throw new ToolError('INVALID_REQUEST', 'acquire 需要资产名、IPv4 或资产名~标签。');
    if (!parsed.success || parsed.data.purpose === '')
      throw new ToolError('INVALID_REQUEST', '--purpose 不能为空或超过 200 个字符。');
    action = 'acquire';
    args = parsed.data;
  } else if (session) {
    if (session === 'key' && !leaseToken)
      throw new ToolError('LEASE_REQUIRED', '请先 acquire 并传入 --lease TOKEN。');
    const field = session === 'key' ? 'KEY' : session === 'send' ? 'TEXT' : undefined;
    if (p.length !== (field ? 3 : 2))
      throw new ToolError(
        'INVALID_REQUEST',
        field
          ? `${command} 需要一个 ASSET 和一个 ${field}，请用引号包住完整内容。`
          : `${command} 需要且仅接受一个有效的 ASSET（资产名或资产名~标签）。`,
      );
    if (session === 'key' && !controlKeys.includes(p[2]))
      throw new ToolError('INVALID_KEY', `可用的 KEY：${controlKeys.join('、')}。`);
    // The shared action schema selects and validates this command's fields.
    const parsed = actions[session].safeParse({
      asset,
      leaseToken,
      cursor,
      key: p[2],
      text: p[2],
      submit: v.submit,
      socket: v.socket,
      name: v.name,
    });
    if (!parsed.success) {
      const invalid = parsed.error.issues[0]?.path[0];
      if (invalid === 'leaseToken') {
        if (!leaseToken)
          throw new ToolError(
            'LEASE_REQUIRED',
            '请通过 --lease TOKEN 传入当前连接的 lease.token。',
          );
        throw new ToolError('INVALID_REQUEST', '--lease 格式无效，请使用完整的 lease.token。');
      }
      if (invalid === 'socket' || invalid === 'name')
        throw new ToolError('INVALID_REQUEST', `import 需要有效的 --${invalid}。`);
      throw new ToolError(
        'INVALID_REQUEST',
        `${command} 需要有效的 ${invalid === 'text' ? 'TEXT' : 'ASSET'}。`,
      );
    }
    action = session;
    args = parsed.data;
  } else if (command === 'wait' || command === 'result') {
    const operationId = p[1];
    if (p.length !== 2 || !actions.operation_read.shape.operationId.safeParse(operationId).success)
      throw new ToolError('INVALID_REQUEST', `${command} 需要且仅接受一个有效的 OPERATION ID。`);
    if (command === 'wait') {
      if (!actions.operation_wait.shape.leaseToken.safeParse(leaseToken).success)
        throw new ToolError('INVALID_REQUEST', '--lease 格式无效，请使用完整的 lease.token。');
      action = 'operation_wait';
      args = { operationId, waitMs, leaseToken };
    } else {
      action = 'operation_read';
      args = { operationId, cursor };
    }
  } else if (command === 'config') {
    if (p.length > 1 || (v['config-file'] !== undefined && !v['config-file'].trim()))
      throw new ToolError(
        'INVALID_REQUEST',
        '导入配置请使用 config --config-file FILE，文件路径不能为空。',
      );
    if (v.snapshot && v['config-file'])
      throw new ToolError('INVALID_REQUEST', '--snapshot 仅用于导出配置。');
    const revisionSchema = actions.config_save.shape.expectedRevision;
    const revision = v['config-revision'];
    if (
      revision !== undefined &&
      (!v['config-file'] || !revisionSchema.safeParse(revision).success)
    )
      throw new ToolError(
        'INVALID_REQUEST',
        '--config-revision 必须随 --config-file 提供有效版本。',
      );
    action = v['config-file'] ? 'config_save' : 'state';
    if (v['config-file']) {
      const source = readJsonFile('--config-file', v['config-file']);
      if (source && typeof source === 'object' && 'configRevision' in source) {
        if (!('config' in source) || !revisionSchema.safeParse(source.configRevision).success)
          throw new ToolError('INVALID_CONFIG', '配置快照缺少有效的配置或版本。');
        if (revision !== undefined && revision !== source.configRevision)
          throw new ToolError('CONFIG_CONFLICT', '指定版本与配置快照不符，未导入。');
        args = { config: source.config, expectedRevision: source.configRevision };
      } else args = { config: source, expectedRevision: revision };
      if (v.check) {
        const parsed = configSchema.safeParse(args.config);
        if (!parsed.success) {
          const field = parsed.error.issues[0]?.path.join('.');
          throw new ToolError(
            'INVALID_CONFIG',
            field
              ? `配置字段无效：${field}。`
              : '配置无效，请检查名称和连接是否重复、堡垒机引用、门户地址及提示符正则。',
          );
        }
        const { assets, bastions } = parsed.data;
        process.stdout.write(
          JSON.stringify({ valid: true, assets: assets.length, bastions: bastions.length }) + '\n',
        );
        return;
      }
    }
  } else if (command === 'call') {
    if (!p[1]?.trim()) throw new ToolError('INVALID_REQUEST', 'call 需要指定 ACTION。');
    action = p[1];
    const file = v['args-file'];
    if (p.length > 2 || (file !== undefined && !file.trim()))
      throw new ToolError('INVALID_REQUEST', '请使用 call ACTION --args-file FILE 指定参数文件。');
    if (file !== undefined) {
      args = readJsonFile('--args-file', file);
      if (!args || typeof args !== 'object' || Array.isArray(args))
        throw new ToolError('INVALID_REQUEST', '--args-file 必须是 JSON 对象。');
    }
  } else throw new ToolError('UNKNOWN_COMMAND', '未知命令，使用 --help 查看。');
  if (p.length > 3 && execution)
    throw new ToolError(
      'INVALID_REQUEST',
      `${command} 的 COMMAND 必须是单个参数，请用引号包住完整内容。`,
    );
  await ensureDaemon();
  if (command === 'config' && v['config-file']) {
    // Without a revision, this command explicitly imports a full replacement, not a patch.
    args.expectedRevision ??= (await rpc('state', {})).configRevision;
  }
  const result = isStreamAction(action)
    ? await streamRpc(action, args, 'CLI')
    : await rpc(action, args);
  if (command === 'start') process.stdout.write(JSON.stringify({ webUrl: result.webUrl }) + '\n');
  else if (command === 'config' && !v['config-file']) {
    const { config, configRevision } = result;
    process.stdout.write(
      JSON.stringify(v.snapshot ? { config, configRevision } : config, null, 2) + '\n',
    );
  } else process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}
main().catch((e) => {
  const error = publicError(e, 'CLI_ERROR', '参数、私有文件或本机配置无效，请使用 --help 检查。');
  process.stderr.write(JSON.stringify({ error }) + '\n');
  process.exitCode = 1;
});
