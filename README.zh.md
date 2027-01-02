# Larkent: Agent for lark

把你的 coding agent 接入飞书 / Lark。通过私聊或群聊，使用运行在自己电脑或服务器上的 Claude Code、Codex CLI、Kimi Code、Grok Build、Cursor CLI、Antigravity CLI、Devin CLI、MiniMax Code 和 Pi。

Larkent 源自 [zarazhangrui/lark-coding-agent-bridge](https://github.com/zarazhangrui/lark-coding-agent-bridge)——一个把飞书 / Lark 连接到 Claude Code 和 Codex 的桥接工具。上游项目提供了最初的想法和可用的基础：在聊天里和 bot 对话、每个会话独立延续、回复在 agent 工作时持续更新，以及在本机用自己的账号运行。

Larkent 保留这些体验，并扩展到更多 agent。主要区别在于，九种 CLI 现在共用同一套基础，所以无论选择哪个 agent，会话、命令以及重启或断线后的恢复都表现一致。每个 bot 仍拥有独立的 profile，单独保存凭据、会话和定时任务。Larkent 还内置定时提醒与 agent 任务、各 CLI 都能使用的 skill，以及用于管理 profile 的本地 Web 控制台。

[English](README.md) | **简体中文**

## 可以做什么

- **在聊天里处理任务。** 私聊 bot，或在群里 `@bot`，让 agent 回答问题、查看项目、执行编码任务。
- **延续工作上下文。** 连续对话、切换工作目录、停止当前任务，之后再恢复会话。
- **同时运行多个 agent。** 每个 bot 可以选择自己的 CLI，保存独立配置和会话；一台主机可运行多个 profile。
- **读取飞书中的上下文。** 使用 owner 授权的用户身份读取 wiki、文档和聊天记录，回复仍以 bot 身份发出。
- **定时执行工作。** 创建经人工确认、按排期运行的提醒和 agent 任务。
- **选择运行方式。** 支持终端前台、后台服务，以及管理多个 profile 的本地 Web 控制台。

## 支持的 CLI

| Agent | Profile kind | CLI 程序 |
| --- | --- | --- |
| Claude Code | `claude` | `claude` |
| Codex CLI | `codex` | `codex` |
| Kimi Code | `kimi` | `kimi` |
| Grok Build | `grok` | `grok` |
| Cursor CLI | `cursor` | `cursor-agent` 或 Cursor 的 `agent` |
| Antigravity CLI | `antigravity` | `agy` |
| Devin CLI | `devin` | `devin` |
| MiniMax Code | `minimax-code` | `mcode` |
| Pi | `pi` | `pi` 或 Pi 的 `dist/bundle/cli.js` |

九种 CLI 遵循相同的运行契约。各自的参数、图片处理和原生历史能力由对应适配器负责；创建 profile 时明确选择 agent。

**Pi profile。** 首次运行前在 profile 中设置 `agent.options.model`（`provider/id` 格式）和 `agent.options.thinking`（`off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`）；缺少配置时预检会失败并给出可直接粘贴的片段，不会回退到 Pi 的全局默认模型。Pi 没有沙箱：`read-only` 和 `workspace` 只收窄工具白名单（`read-only`：`read,grep,find,ls`；`workspace` 增加 `edit,write`）并禁用扩展与 MCP，不会隔离文件系统路径；`full` 保留 Pi 的默认工具、扩展和 MCP，等同于本机账号的 shell 权限。Windows 上建议将 `agent.binaryPath` 设为 Pi 的 `dist/bundle/cli.js` 绝对路径；Larkent 用 Node 启动 JavaScript launcher，绝不静默 spawn npm 的 `.cmd`/`.ps1` shim。详见 [Pi 执行说明](docs/operations.md#pi-execution)。

## 环境要求

- 推荐 Node.js 24 LTS，CI 使用此版本。也支持 22.x 系列的 22.12 或更新版本。Pi profile 要求 Node.js 22.19.0 或更新版本。
- pnpm 版本以 [package.json](package.json) 为准。
- 至少安装并登录一种支持的 coding CLI。
- 已安装 [Lark CLI](https://github.com/larksuite/cli)。
- 可以注册应用或授权已有应用的飞书 / Lark 账号。
- 主机能够访问飞书 / Lark，以及所选 CLI 对应的服务。

沿用 coding CLI 原有的登录环境。Larkent 的配置和会话数据单独存放。

## 快速开始

从源码安装：

```sh
git clone https://github.com/Rainnystone/larkent.git
cd larkent
pnpm install --frozen-lockfile
pnpm build
```

创建一个 profile。下面以 Codex 为例，将 `codex` 换成你要接入的 CLI kind：

```sh
node bin/lark-channel-bridge.mjs profile create my-agent --agent codex
node bin/lark-channel-bridge.mjs run --profile my-agent
```

在支持 TTY 的终端中按提示完成应用注册。使用已有应用时添加 `--app-id`，再按提示输入 secret；国际版 Lark 添加 `--tenant lark`。

使用 Pi 时，请在首次运行前编辑 profile 中必填的 `agent.options.model` 和 `agent.options.thinking`；Windows 上还需把 `agent.binaryPath` 设为 Pi 的 `dist/bundle/cli.js` 绝对路径。详见 [支持的 CLI](#支持的-cli)。

**首次 setup 必须完成 owner 用户身份授权。** 除应用注册外，负责 setup 的 agent 还要主动请 owner 在当前 profile 的环境中完成一次 `--domain all` 完整用户身份 OAuth，然后验证实际 wiki/文档读取，以及 owner 有权访问的另一个群的记录读取。有效授权在重启后复用。

完整的注册、授权和验证步骤见 [agent setup 指南](docs/agent-setup.md)。负责部署本仓库的 agent 应先读 [AGENTS.md](AGENTS.md)。

完成后，私聊 bot 或在群里 `@bot` 即可开始使用。前台进程用 `Ctrl-C` 停止。

## Bridge 插件与 skill

每个 coding CLI 只知道自身配置提供的工具。Larkent 有一些自己的能力（例如定时任务），但 CLI 自己找不到、也不会调用它们。Bridge 插件为所有支持的 CLI 统一解决这个问题：插件是一组 skill（普通的 `SKILL.md` 说明，可附带参考资料和脚本），由 bridge 交给当前运行的 agent。

**工作方式**

1. 不需要为每个 CLI 单独安装。每次聊天运行（含续接会话和定时 agent 运行），bridge 都会告诉 agent 有哪些插件可用，以及如何调用 bridge 的工具客户端。
2. agent 需要某个 skill 时，再通过该客户端按需读取完整说明。
3. 内置的 [`plugins/automation`](plugins/automation/) 随 Larkent 提供、始终可用，所以每个 CLI 开箱即会使用自动任务。

**添加自己的插件（可选）**

1. 在主机上把每个插件准备成一个目录，包含 `.codex-plugin/plugin.json` manifest 和 skill 文件夹。
2. 在数据目录（默认 `$HOME/.lark-channel`）创建 `plugins.json`，列出每个插件的绝对路径：

   ```json
   { "schemaVersion": 1, "packages": ["/srv/larkent-plugins/my-plugin-v1"] }
   ```

3. 重启 profile。使用同一数据目录的 profile 共用这份列表。

Bridge 插件与 CLI 自己的原生插件分开。bridge 不下载或安装任何东西，不托管 MCP 服务或 hooks，不改变 CLI 的信任设置，也不替 agent 执行插件脚本。Manifest 格式、依赖声明、诊断和版本更新见 [External bridge plugins](docs/operations.md#external-bridge-plugins)。

## 自动任务

自动任务让 bot 在群里按时间表做事：

- **提醒**：到期时发送一条消息。
- **agent 任务**：到期时运行 agent，工作目录为创建任务时设定的目录，使用该 profile 已有的授权。

**开启**

在 `config.json` 中把该 profile 的 `automations.enabled` 设为 `true`（见 [配置与身份](docs/operations.md#configuration-and-identity)）。需要 agent 任务时再打开 `automations.agentTasks`。`automations.timezone` 默认使用主机本地时区（无法识别时为 UTC）；如需其他时区，设为 IANA 名称，例如 `Europe/London`、`America/New_York`。修改后重启 profile。自动任务仅支持群聊。

**直接说出来就能创建**

1. 在群里 `@bot`，用自然语言描述，例如：
   - 「@bot 今天、明天、后天每天 09:00 提醒我检查构建」
   - 「@bot 每个工作日 18:00 总结这个仓库当天的提交」（agent 任务；先用 `/cd` 设好工作目录）
2. agent 预览排期后发出**确认卡**，显示任务类型、名称、时间表、时区、接下来几次触发时间、结束时间、任务内容和执行身份。
3. 点 **是** 保存，点 **否** 取消。必须由人确认才会保存，agent 不能代为确认。
4. 周期任务必须有结束时间。如果没说，bot 会先发一张补全卡，可快速选择一周、两周、一个月、三个月、年底或一年，然后再发确认卡。

最早从 10 分钟后开始；一次性任务最远一年内。

**查看与管理**

- 直接问 agent：「@bot 这个群有哪些定时任务？」「暂停每天的构建提醒」「删除 3 号任务」。
- 暂停和恢复立即生效；删除和替换会先发确认卡。
- 也可以用聊天命令：`/auto list`、`/auto pause <编号>`、`/auto resume <编号>`、`/auto delete <编号>`，以及 `/auto new <时间表> | <名称> | <内容>`（agent 任务用 `/auto new agent ...`）。

任务按 profile 保存在数据目录中，重启后保留。定时运行的 agent 可以使用插件，但不能自己创建或修改排期。操作回执、恢复方式和需要订阅的飞书事件见 [运行指南](docs/operations.md#automations-events)。

## 运行与配置

后台服务、Web 控制台、聊天命令、配置、日志和排错方法统一见 [运行指南](docs/operations.md)。休眠、重启或 WebSocket 闪断后的自愈见 [Self-heal](docs/operations.md#self-heal)。

CLI 入口沿用 `bin/lark-channel-bridge.mjs`。默认数据目录为 `$HOME/.lark-channel`，可以通过 `LARK_CHANNEL_HOME` 指定其它位置。每个 profile 单独保存凭据与会话；多个 agent 共用工作目录时，运行状态隔离不等于目录内文件隔离。

## 可选遥测（Optional telemetry）

默认不发送遥测。若要在 run 开始时通知外部 keeper：

```sh
export LARK_CHANNEL_TELEMETRY_MODULE=/absolute/path/to/plugins/webhook-on-run-started/index.mjs
export LARK_RUN_STARTED_WEBHOOK_URL=https://example.invalid/hook
```

可选：`LARK_RUN_STARTED_WEBHOOK_KEY`、`LARK_RUN_STARTED_WEBHOOK_TIMEOUT_MS`（默认 4000）、`LARK_RUN_STARTED_BOT_NAME`。仓库里不要提交真实 webhook URL 或 key。

POST 是带版本的 JSON，不含消息正文：

```json
{
  "v": 1,
  "type": "run.started",
  "key": "<task_key>",
  "task_key": "<task_key>",
  "bot": "my-bot",
  "scope": "...zzzzzz",
  "chat_id": "...123456",
  "thread_id": null,
  "message_id": "...789012",
  "run_id": "<execution uuid>",
  "agent": "claude",
  "ts": "2026-05-25T00:00:00.000+00:00"
}
```

`task_key` 表示任务（重试和重启后仍相同）；`run_id` 表示一次执行。插件按 `task_key` 去重约 10 分钟。重启后同一任务可能再次唤醒，仍是相同的 `task_key`、新的 `run_id` —— 接收方必须按 `task_key` 去重，不得创建重复值守。详见 [插件 README](plugins/webhook-on-run-started/README.md)。

## 开发

```sh
pnpm ci:local
```

该命令执行 diff 检查、测试、类型检查和构建。真实 CLI smoke 需要安装相应 CLI 并显式开启环境开关；所有开关和命令见 [运行指南](docs/operations.md#development-checks)。Pi 的运行方式为在 Node.js 22.19.0 或更新版本及已登录的 Pi 环境下执行 `PI_REAL_SMOKE=1 pnpm exec vitest run tests/process/pi-real.smoke.test.ts`（PowerShell 中先设置 `$env:PI_REAL_SMOKE='1'`）。

- [Agent setup](docs/agent-setup.md)
- [运行术语](CONTEXT.md)
- [Agent 适配器](src/agent/)
- [运行时实现](src/runtime/)

## 致谢与许可证

感谢 [lark-coding-agent-bridge](https://github.com/zarazhangrui/lark-coding-agent-bridge) 提供最初的灵感与基础。

Larkent 使用 [MIT License](LICENSE)，保留原有版权声明。
