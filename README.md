# bastion bridge

本机堡垒机会话工具：tmux 保留 SSH，网页负责登录、验证码和终端操作，CLI / MCP 供 Agent 调用。所有终端输入由同一后台进程检查占用令牌。

## 启动与配置

需要 Linux / WSL、Node.js 24+、tmux 3.x、OpenSSH 和 util-linux 的 `flock`。

```bash
npm ci
npm run build
node dist/cli.js start
```

打开 **http://127.0.0.1:8765**。网页仅监听本机，无登录或访问令牌，并校验请求来源。`serve` 前台启动，`stop` 停止后台并保留 SSH；CLI / MCP 也会自动启动后台。启动失败时检查私有状态目录的 `daemon.log`。安装命令入口后可用 `bastion-bridge` 代替 `node dist/cli.js`。

首次启动生成空配置。可在顶部“系统配置”中管理堡垒机和后台设置，在左侧“添加资产”或每项资产右侧“配置”中添加、编辑或删除服务器，修改 IP、账号及所属堡垒机等字段；保存后自动刷新列表。已连接服务器的连接参数可直接保存，供下次连接使用；删除或重命名已连接服务器前须先关闭对应连接，网页端口修改后须重启后台。也可参照 [config.example.json](config.example.json) 在私有配置中填写堡垒机和资产。示例不会自动加载，也不要覆盖已有配置。

左侧每个资产栏中的滑动开关控制该资产的 SSH（含串行登录、复用和导入）和门户 SFTP；顶部「全部资产」可一键启用或停用。网页新建的资产默认停用；旧配置未填写 `enabled` 时保持启用。已连接的 SSH 资产须先关闭会话，再停用；停用会关闭该资产缓存的 SFTP 连接。

| 内容                     | 默认位置                                   |
| ------------------------ | ------------------------------------------ |
| 连接配置                 | `~/.config/bastion-bridge/config.json`     |
| 保存的凭据、SSH 主机记录 | 同目录的 `credentials.json`、`known_hosts` |
| 会话状态、操作结果、日志 | `~/.local/state/bastion-bridge/`           |

网页保存会校验打开编辑器时的配置版本；如果另一窗口先保存，过期提交会被拒绝，重新打开配置后再应用改动。CLI 的 `config --config-file FILE` 仍是完整配置导入；若文件是从某个历史快照编辑而来，用 `bastion-bridge call state` 取得并保留该快照的 `configRevision`，导入时附 `--config-revision REV`。直接调用 `config_save` 时必须携带 `expectedRevision`。

支持 `XDG_CONFIG_HOME`、`XDG_STATE_HOME`；`BASTION_BRIDGE_HOME` 可指定独立目录，其下使用 `config/` 和 `state/`。

真实配置、凭据和运行状态应放在仓库外。私有目录权限为 `700`，配置、凭据、操作文件和 Unix socket 为 `600`。密码和验证码通过网页或私有文件输入，不要放进命令行参数；网页不使用 localStorage 保存凭据。

## 网页使用

1. 在左侧资产栏打开该资产的连接开关，或用顶部「全部资产」一键切换。
2. 在顶部登录门户后点击“连接 / 复用”。新建 SSH 连接自动获取一次性凭据。门户未登录或已过期时，请登录后重试。已有 SSH 连接仍可复用。首次连接须核实 SSH 指纹。
3. 默认只读监控；空闲连接可点击“接管终端”后输入命令。其他人占用时只能旁观或新建 SSH，回到 Shell 提示符后“释放”。在当前 Shell 中执行命令需要先接管；独立子 Shell 可自动申请占用。
4. 多资产可“串行登录”；失败可重试、跳过或取消，成功连接保留。
5. 顶部状态栏单独维护门户会话。点击“门户未登录”填写门户用户名与密码（留空时使用已保存的门户密码），提交短信验证码后即可供 SSH 和 MCP 的 `sftp` 使用；状态栏每 60 秒探测一次，显示待验证码、已登录或已过期。

左侧搜索框可按资产名、IP、账号、堡垒机 ID、占用者或用途查找资产。点“占用中”只看已持有租约的会话。筛选后的“全选”和“串行登录”仅作用于当前可见且已启用的资产。

终端下方展开“最近执行”可查看当前资产最近的脚本、执行方式、行数和退出码。多行脚本通过一次 tmux 提交，终端回显中的换行可能显示为转义字符，展开后可查看保留换行的脚本。交互工具 `send` 和 `key` 不生成命令记录。

“导入已有连接”发现默认 `bastion-bridge` socket 的终端；其他 socket 用 CLI `import`。导入前核实目标资产，导入保留 SSH。“确认终端可复用”仅在已回到配置的 Shell 提示符时恢复待确认终端。

## 同一资产的并行 SSH

在「系统配置」设置「每个资产的 SSH 并行上限」（`maxSshConnections`，正整数，默认 3）。每个已配置资产独立计数。建立中的 SSH、已连接的空闲终端和导入的终端都占名额。调低上限不会断开已有连接；超过上限时仍可复用，关闭到低于上限后才能新建。释放租约只归还输入权，关闭连接才释放名额。

网页点击「新建 SSH」使用已登录的门户会话申请一次性凭据。点连接卡片可切换终端、查看持有者、用途、正在执行的命令和该连接的历史。不同连接有独立的 tmux 会话、Shell 环境、输入令牌和输出游标。终端输出对本机使用者可见，请勿在命令、用途或输出里暴露敏感数据。

| MCP 调用                                               | 效果                               |
| ------------------------------------------------------ | ---------------------------------- |
| `list({"query":"web01"})`                              | 查看每项资产的连接明细和剩余容量   |
| `acquire({"asset":"web01","purpose":"检查服务"})`      | 申请默认连接                       |
| `acquire({"asset":"web01~logs","purpose":"查看日志"})` | 新建或复用名为 logs 的独立连接     |
| `watch({"asset":"web01~logs"})`                        | 只读获取终端快照，不获取令牌或续租 |

标签允许 1–32 个字母、数字、下划线或连字符。使用 `list` 返回的完整连接键（`connections[].asset`）选择连接。默认连接仍支持用唯一 IPv4 申请。新连接返回 `connecting` 时可先用 `list` 查看进度，再以相同连接键申请。连接已占用时返回 `SESSION_BUSY`，达到上限时返回 `SSH_LIMIT_REACHED`。命令、交互输入、续租和释放须使用这条连接的令牌。重启后台恢复终端，但旧令牌失效。

`list` 中 `connectionCount` 为已登记终端数，`runningCount` 为正在执行托管命令的连接数，`occupiedCount` 为有租约的连接数。可用名额为 `maxSshConnections - usedSlots`，最少为 0。交互程序可能有占用但没有托管命令。顶层状态兼容默认连接，其他连接见 `connections`。

## Agent：CLI / MCP

需要保留目录、变量或函数时用 `acquire → exec → release`。CLI 和 MCP 的 `acquire` 均接受配置中的资产名或 IPv4。若同一个 IPv4 对应多个资产，请使用资产名。两种输入都按配置中的资产名复用会话。调用 `exec`、`release` 等租约相关操作时，传入 `acquire` 返回的 `session.asset` 和当前 `lease.token`。

```bash
node dist/cli.js acquire 192.0.2.20 # 假设该地址对应配置中的 example-asset
node dist/cli.js exec example-asset 'cd /path/to/app' --lease LEASE_TOKEN --request-id UNIQUE_ID_1
node dist/cli.js exec example-asset 'pwd' --lease LEASE_TOKEN --request-id UNIQUE_ID_2
node dist/cli.js release example-asset --lease LEASE_TOKEN
```

通过 MCP 调用 `acquire` 时，可传入 `purpose`（最多 200 字符）。网页左侧资产列表会在 IP 和用户名下方显示「用途 · 占用会话」。省略时仅显示占用会话，占用结束后该行消失。

`exec` 在当前远端 Bash 中运行，目录、变量和函数持续保留；可选 `--cwd` 修改当前目录。`release` 保留 SSH 和环境。`subshell-exec` / `subshell-batch` 使用独立子 Shell，可自动申请和释放占用，环境修改不传到下一步。交互程序使用 `send/read/key`；完整 CLI 参数见 `node dist/cli.js --help`。

执行结果包含操作 ID、状态、退出码、输出和字节游标；唯一输出帧确定完成，stdout / stderr 合并返回。默认等待 30 秒，最多 60 秒；返回 `running` 后继续等待，长时间闲置时续期：

```bash
node dist/cli.js wait OPERATION_ID --lease LEASE_TOKEN --wait-ms 30000
node dist/cli.js result OPERATION_ID --cursor NEXT_CURSOR
node dist/cli.js renew example-asset --lease LEASE_TOKEN
```

重试同一请求须保留 `requestId`，只查询原操作；结果游标使用返回值，不能用文本长度代替。结果为 `unknown` 时不要自动重跑。提示符只用于确认终端可复用；占用超时会中断并检查提示符，不能确认时等待网页处理。默认占用 300 秒，可配置 `leaseSeconds`；特殊 Shell 提示符可配置资产的 `promptPattern`。

在 MCP 客户端添加 stdio 服务，绝对路径按实际安装位置填写：

```json
{
  "mcpServers": {
    "bastion-bridge": {
      "command": "node",
      "args": ["/path/to/project/dist/mcp.js"]
    }
  }
}
```

工具：`list`、`watch`、`acquire`、`exec`、`renew`、`release`、`send`、`read`、`key`、`operation_wait`、`operation_read`、`subshell_exec`、`subshell_batch`、`sftp`。需要登录门户或核实指纹时返回状态和网页地址。升级后重启后台及 MCP 客户端刷新接口；后台停止保留 SSH，未完成操作标为未知，旧令牌失效。网络断开或本机重启后需重新登录。

`list` 支持组合筛选。例如 `{"query":"app","enabled":true,"occupied":false}` 查找已启用且未被占用的匹配资产。可搜索名称、IP、账号、堡垒机 ID、占用者和用途。结果包含 SSH 状态、门户状态（`portalStatus`）及占用信息，不含租约令牌。工具错误同时提供 `structuredContent.error`，可根据 `code` 和 `details` 处理。

### Agent 如何选择命令工具

| 任务                         | 调用方式                                                                             |
| ---------------------------- | ------------------------------------------------------------------------------------ |
| 一次执行脚本                 | `subshell_exec` 自动占用并释放，支持资产名或唯一 IPv4                                |
| 保持当前 Shell 状态          | `acquire` 后用 `exec`，结束时 `release`                                              |
| 每一步都需要退出码和独立输出 | `subshell_batch` 支持资产名或唯一 IPv4。每步独立执行并等待，不共享上一步的目录和变量 |
| 交互程序                     | `send` 发送整段输入，配合 `read` 和 `key`                                            |

多行脚本、循环和 heredoc 请放进同一个 `command`，避免逐行调用 MCP。例如一次调用 `subshell_exec`：

```json
{
  "asset": "example-asset",
  "command": "dir=$PWD\nprintf '%s\\n' \"$dir\"\nls -1",
  "requestId": "inspect-001"
}
```

新任务使用新的 `requestId`。返回 `running` 时，将 `id` 作为 `operationId`，连同可用的 `leaseToken` 传给 `operation_wait`。返回 `unknown` 时先核实执行结果，避免重复执行。

### 网页文件面板与自动保存

接管终端后，右侧 SFTP 面板从根目录开始，显示目录数、普通文件数和总项数。窄屏下显示在终端下方。登录门户后，点击目录或输入绝对路径并回车即可切换目录。独立 SSH 连接使用基础资产的 SFTP，文件路径不随终端的 `cd` 改变。

- **上传**将本机文件传到当前目录，遇到同名目标会报错。文件行右侧的 **↓** 通过浏览器下载独立副本，修改下载副本不会回传。
- **点击文件名**会下载到后台所在电脑的私有临时目录并打开编辑器，适合 16 MiB 以内、不含 NUL 字节的文本文件。Linux 默认通过 `xdg-open` 打开带有 `.txt` 后缀的副本，WSL 默认调用 Windows 记事本。后台需要运行在有桌面访问权限的本机用户环境中。
- 要用 VS Code，先停止旧后台，再执行 `BASTION_EDITOR=code node dist/cli.js start`。这个变量指定单个可执行文件名或路径，不带参数。自定义编辑器保留原扩展名。WSL 下使用 Windows 的 `.exe` 时会转换路径。
- 在编辑器中保存原临时文件，内容稳定约一秒后自动覆盖远端，无需确认。请避免多人同时编辑同一文件，后一次保存会覆盖其他修改。面板列出临时路径和同步状态，看到「已同步」再释放。失败时先核对远端并排除故障，再重新保存。
- 关闭编辑器不会停止监听。点击「停止同步」、释放或失去接管、修改目标配置、停止后台会终止监听。切换资产或收起面板会保留仍在接管的监听。编辑副本保留在系统临时目录，确认不再需要后可手动删除，敏感文件请及时清理。

### 门户 SSH 与 SFTP

SSH 使用门户的 `proto=ssh` 接口取得连接地址、端口和一次性凭据。资产只有一个可用账号时可自动选择，多个账号时请在资产配置中指定服务器用户名。旧版 SSH 密码和验证码入口已移除。

`sftp` 通过门户签发的 SFTP 直连通道操作目标机，不占用终端，也不需要 AccessClient。先在网页顶部登录门户（门户密码需单独输入或使用已保存的门户密码，另需短信验证码）；门户会话保存在本机私有目录，过期后状态栏会提示重新登录，工具返回 `PORTAL_LOGIN_REQUIRED`。后台每 60 秒探测一次门户会话，断开后会更新状态栏并关闭缓存的 SFTP 连接。

门户默认使用 `https://<堡垒机地址>/shterm`。若门户证书只签发给域名，或网页入口与管理地址不同，在“系统配置”中把该堡垒机的“门户地址”改为 `https://门户域名/shterm`；地址与证书不匹配时工具返回 `PORTAL_TLS_MISMATCH`。门户域名会自动加入 `NO_PROXY` 直连访问，避免被环境中的 `HTTPS_PROXY` 拦截。

参数：`asset`（配置 IP 或资产名）、`action`（`upload`、`download`、`list`、`stat`、`mkdir`、`remove`、`rename`）、`remotePath`、`localPath`、`newPath`、`account`、`overwrite`。`upload`/`download` 需要两端路径；`list`/`stat` 只读；`mkdir`/`remove`/`rename` 修改远端。默认拒绝覆盖，覆盖需传 `overwrite=true`。账号默认取资产配置的 `username`，门户列出多个账号时用 `account` 指定。

SSH 终端和 SFTP 都通过门户会话取得一次性凭据：终端使用 `proto=ssh` 免去单独的短信验证码，同一资产可以同时建立多条 SSH 连接；SFTP 使用 `proto=sftp` 和本机 OpenSSH 的 `sftp` 子进程连接堡垒机的 SFTP 子系统，直接落在目标机。同一堡垒机和目标 IP 复用一条常驻 `sftp` 会话并串行执行操作，切换账号先等待旧进程退出。`sftp` 参数使用资产名或唯一 IP，不接受 SSH 连接标签，空闲 120 秒后关闭；会话断开或空闲关闭后，下一次操作重新取一次凭据并重连。单条命令失败只返回该次操作的错误，不自动重试。

SFTP 复用终端已确认的主机指纹：连接前用 `ssh-keyscan` 扫描门户返回的主机，与配置中的指纹比对后写入 `known_hosts`；未确认指纹返回 `SFTP_HOST_KEY_UNVERIFIED`，连接期指纹不符返回 `SFTP_HOST_KEY_MISMATCH`。密码只通过 `SSH_ASKPASS` 环境变量传给 OpenSSH，不出现在命令行和批量脚本里。需要本机安装 `openssh-client`。

`remotePath`/`localPath` 不允许包含通配符 `* ? [ ]`（`sftp` 会自行展开），也不允许换行。下载先写入目标目录内的私有临时文件，完成后原子发布。SFTP 上传和重命名在操作前检查远端目标是否存在，同一目标被其他客户端并发写入时仍可能覆盖。进度按开始和完成两个节点上报。会话中途断开时返回 `SFTP_SESSION_LOST`；上传结果未知，需核实远端文件后再重试。

## 代码结构

- `src/core/manager.ts` 管理 tmux 会话、占用和命令回执。
- `src/core/portal-files.ts` 管理门户登录和 SFTP 会话，门户协议和 OpenSSH 进程分别在 `portal.ts` 和 `sftp.ts`。
- `src/server.ts` 提供本机 HTTP 和 Unix socket 服务。CLI 与 MCP 共用 `src/client.ts`，网页终端 WebSocket 在 `src/web-terminal.ts`。
- `web/` 按终端、命令面板、门户对话框和配置表单组织界面。

## 开发与验证

`npm run dev` 启动后台，另一个终端运行 `npm run web:dev`，访问 `http://127.0.0.1:5173`。

```bash
npm ci
npx playwright install chromium
npm run test:unit
npm run verify
```

`npm run verify` 依次运行 ESLint、Prettier 格式检查、TypeScript 类型检查、单元及集成测试、构建与浏览器测试。可用 `npm run format` 统一格式。GitHub Actions 在 push 和 pull request 时执行相同检查。

测试使用临时私有状态目录、模拟堡垒机及独立 tmux socket，不连接真实资产。
