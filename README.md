# AIterm

本机堡垒机会话工具。tmux 保留 SSH；Web 提供交互终端和 SFTP；CLI / MCP 供脚本与 Agent 使用。

## 启动

Linux / WSL，Node.js 24、tmux 3.x、OpenSSH、util-linux。

```sh
npm ci
npm run build
node dist/cli.js start
```

打开 [127.0.0.1:8765](http://127.0.0.1:8765)。在网页配置堡垒机与资产、开启该资产，再登录门户。首次连接核对 SSH 指纹；默认只读，接管后才可输入。不要把本机服务暴露到网络。 `serve` 前台运行，`stop` 停后台但保留 SSH。

[配置示例](config.example.json)。真实配置和凭据放在仓库外；`BASTION_BRIDGE_HOME` 可隔离配置与状态。不在命令行传密码或验证码。

## CLI / MCP

```sh
node dist/cli.js --help
node dist/cli.js list --query web --enabled true --occupied false
node dist/cli.js acquire web01 --purpose '核对服务日志'
node dist/cli.js exec web01 'pwd' --lease LEASE_TOKEN
node dist/cli.js release web01 --lease LEASE_TOKEN
```

`list` 不加参数列出全部资产。上例查找匹配 web、已启用且没有任何连接被占用的资产。未占用不代表已连接。

`acquire` 可用 `--purpose` 标注占用用途（最多 200 个字符）。用途会显示在网页上，也能用 `list --query` 搜索，请勿填写敏感信息。

`exec` 和 `operation_wait`（CLI：`wait`）默认等待 5 分钟，最长 10 分钟。用 `waitMs`（CLI：`--wait-ms`）指定毫秒数，0 立即返回。命令完成即返回；等待到期仍在运行时，用原 `id` 继续等待，不要重新执行。MCP 客户端的工具超时应长于等待时间，并预留通信时间。

用 `acquire` 返回的完整连接键和当前令牌。并行 SSH 使用 `web01~logs` 等独立连接键。 `exec` 保留当前 Shell；`subshell-exec` / `subshell-batch` 不共享环境。释放只归还输入权。结果为 `unknown` 时先核实，不自动重跑；查同一请求时保留原 `requestId`。

MCP 使用 stdio：`node /绝对路径/dist/mcp.js`。用 `config --snapshot` 导出配置和版本，编辑其中的 `config` 后用 `config --config-file FILE` 导回，过期快照会被拒绝。可先用 `config --config-file FILE --check` 离线校验裸配置或快照，仅返回资产和堡垒机数量，不写入、不检查当前版本或连接占用。裸配置文件导入是完整替换；直接调 `config_save` 需传 `expectedRevision`。

## 文件

网页接管后打开 SFTP。确认目标目录才开始上传；下载是独立副本。点击「编辑」打开本机编辑器，保存会自动覆盖远端，看到同步完成再释放；不要多人编辑同一远端文件。可用 `BASTION_EDITOR` 指定编辑器。

MCP `sftp` 使用基础资产键或唯一 IPv4，复用门户与已核实的 SSH 指纹。写入默认不覆盖；显式覆盖和删除前请核对目标。传输结果未知时先检查远端。

## 开发

```sh
npx playwright install chromium
npm run verify
```

测试只用合成本地会话。[贡献约定](CONTRIBUTING.md)。
