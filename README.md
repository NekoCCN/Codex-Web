# Codex Web

在浏览器里使用本机 Codex CLI。工作台沿用 [OmO Web](https://github.com/NekoCCN/OmO-Web) 的会话栏、对话区和运行详情，通过 [Codex App Server](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/README.md) 连接 Codex。可独立运行，无需安装 OmO。

[快速启动](#快速启动) · [功能入口](#功能入口) · [使用 Pi 插件](docs/plugin-bridge.md) · [安装包与访问设置](packaging/npm/README.md) · [终端共享](docs/codex-terminal.md) · [测试](#开发与验证)

![Codex Web 桌面版，展示会话列表、代码对话与工作区设置](docs/screenshots/workbench.png)

## 快速启动

准备 [Bun](https://bun.com/docs/installation) 1.3 以上和 [Codex CLI](https://developers.openai.com/codex/cli/)。本项目在 Linux、Bun 1.4.5 和 Codex CLI 0.180.0 下验证。在本仓库根目录运行以下命令。

```sh
codex --version
bun install --frozen-lockfile
bun run start
```

打开 [http://127.0.0.1:4318](http://127.0.0.1:4318)，点左下角的「Codex 账号」检查登录，再选目录、新建会话。首次启动会编译前端，之后可用 `bun run serve` 复用构建。修改前端代码后重新执行 `bun run build`。

默认工作目录是启动目录。要操作其他项目，可在启动时指定已有的绝对路径。Linux 和 macOS 的多个路径之间用 `:`，Windows 用 `;`。

```sh
CODEX_WEB_WORKSPACES="$HOME/OpenProjects/my-project" bun run start
```

## 功能入口

| 位置 | 可执行的操作 |
| --- | --- |
| 侧栏底部的 **Codex 账号** | 查看脱敏登录状态、套餐、额度窗口、余额和用量。使用 ChatGPT 浏览器或设备码登录，取消登录、退出或切换当前账号下的工作区 |
| 详情 → **工作区** | 设置文件权限、命令审批、思考摘要和记忆。发起审查、管理目标和输入队列，查看后台终端 |
| 工作区 → **Git 更改与本轮差异** | 用 `/diff` 查看当前目录内已暂存、未暂存和未跟踪的文件，按文件预览。Codex 返回的本轮差异单独显示 |
| 工作区 → **项目说明与会话回顾** | 用 `/init` 或 `/recap` 打开面板，点击按钮把请求加入草稿。检查并发送后才会调用模型 |
| 工作区 → **配置、技能与扩展** | 用 `/skills`、`/plugins`、`/marketplace` 和 `/mcp` [管理技能、插件与服务](docs/codex-terminal.md#mcp插件和应用)。`/hooks` 和 `/warnings` 可查看执行记录与警告 |
| 工作区 → **提供商与配置** | `/debug-config` 查看来源，`/profiles` 查看权限配置。`/providers` 和 `/experimental` 支持[切换符合条件的默认提供商和运行时设置](docs/codex-terminal.md#运行时功能和模型提供商) |
| 工作区 → **工作树与附加目录** | `/worktree`、`/cd` 和 `/add-dir` 可[创建隔离工作树、新开或复制会话、管理额外可写目录](docs/git-worktrees.md) |
| 工作区 → **记忆与临时提问** | `/memories` 查看选用的记忆摘要，`/btw`、`/side` 发起或取消[一次性提问](docs/thread-tools.md)。`/remote`、`/rc`、`/voice` 可核对远控状态和音色目录 |
| 工作区 → **项目与会话分区** | `/projects` 管理[当前目录的原生项目、线程归属、置顶和分区](docs/codex-terminal.md#codex-项目与会话分区) |
| 工作区 → **项目导入** | `/import` 预检并按类别[导入 Claude Code 或 Cursor 项目资源](docs/codex-terminal.md#导入项目资源)，不覆盖现有文件 |
| 详情 → **扩展 → 使用 Pi 插件** | `/pi-plugins` 或 `/plugin-bridge` [预览、插入草稿或在新会话使用 Pi 技能、模板与兼容 MCP](docs/plugin-bridge.md)。[预览或应用 Pi 主题配色](docs/pi-palettes.md) |
| 外观与语言 | `/title`、`/statusline` [自定义浏览器标签和状态栏](docs/status-display.md)，默认不显示会话名或项目名 |
| 详情 → **工作区 → 导出对话** | `/export` 直接下载 Markdown。`/raw` 打开可编辑副本，复制、下载或通过系统分享。只导出用户和助手正文，请先检查敏感信息 |
| 详情 → **扩展** | 浏览当前会话可用的命令、技能和扩展 |
| 侧栏 → **会话管理** | 按项目查看原生历史、搜索对话正文、预览记录，批量归档或恢复。归档保留原生历史 |
| 侧栏 → **实时** | 接入共享的 Codex App Server，连接正在运行的线程并接收输出。见[终端、账号、插件和待办](docs/codex-terminal.md) |
| 对话区和输入框 | 查看流式回复、工具结果和审批，选择模型、思考档位和模式，发送、转向、排队或停止。用 `@` 引用文件，回形针上传附件，`/` 查找命令 |
| 详情 → **子代理** | 创建子任务、查看输出、追加指令或中止。本机子任务需要独立 Codex、内建只读或工作区沙箱及人工审批。更改权限前请结束本机子任务 |
| 详情 → **待办** | 查看会话实际报告的任务、状态和历史 |
| 输入框 → **提示词库** | `/prompts` 管理工作台提示词。`/presets` 查看、编辑和删除 [Codex 终端的 0 到 9 号预设](docs/codex-terminal.md#终端预设)，可手动插入草稿 |
| 输入框下方与 **概览** | 查看上下文、缓存和用量，预览或设置模型压缩阈值。统计内容取决于模型与 CLI 的回执 |
| 会话标题栏 | 新建分支、复制会话、重命名、归档，或在可用时交回本机 CLI |

<details>
<summary>手机深色界面与交互式内容示例</summary>

<img src="docs/screenshots/mobile.png" width="320" alt="手机端的 Codex 账号界面">
<img src="docs/screenshots/git-diff.png" width="320" alt="手机端按文件查看 Git 已暂存和未暂存的差异">

截图使用隔离的测试配置、真实 Codex CLI 和本机模拟模型响应。工作台支持文件交付、[交互表单](docs/genui-examples.json)、[关系图](docs/genui-relations.json) 和[练习](docs/genui-practice.json)。受保护的实例还可打开本机开发服务预览。

</details>

## 配置与限制

- `/quit` 和 `/exit` 在确认后关闭当前空闲会话，保留历史。永久删除可能连带删除其他记录，网页提供[归档和恢复](docs/codex-terminal.md#归档与恢复)。
- `/feedback` 和 `/debug` 在前台本机生成最多 12 MiB 的 ZIP，不自动上传。默认只附带说明和诊断信息。勾选日志后可能包含完整会话、其他线程、路径和工具结果，请在发送给任何人前检查。
- 默认启动独立的 `codex app-server`。需要和 TUI 共享运行中会话时，在本机使用[受保护的 Unix 套接字](docs/codex-terminal.md)。独立运行的其他终端无法实时接入。
- 登录、退出、工作区切换和会话插件开关要求本机直连独立服务。账号切换受 [Codex 0.180.0 工作区接口](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/account_processor/workspace_switching.rs) 限制。不同账号请先退出再登录。新配置也会影响使用同一 `CODEX_HOME` 的 CLI。
- 额度和套餐以原生服务实际返回为准。API 密钥继续交给本机 CLI 配置。`/account`、`/review`、`/goal`、`/permissions`、`/skills`、`/mcp` 和 `/plugins` 可直接打开对应界面。
- `/pwd` 查看工作目录，`/clear` 新建空白会话并保留历史。`/theme` 设置网页外观与语言，`/keybindings` 查看网页快捷键。[Codex 0.180.0 已弃用回复风格设置](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/README.md#deprecated-thread-personality-setting)，可在 `/prompts` 中设置要自动附加的风格要求。
- 停止独立会话后，点「退回的消息」可把确认已移出队列的文字追加到草稿。退回列表只保留在当前页面，刷新前请处理，图片需重新附加。共享连接停止时保留原生队列。
- 工作台状态默认保存在 `~/.codex-web`，可通过 `CODEX_WEB_DATA` 改写。CLI 的配置和历史优先取 `CODEX_WEB_CLI_AGENT_DIR`，随后为 `CODEX_HOME`，最后为 `~/.codex`。工作台访问密码与模型账号分别管理。
- 默认只监听本机。获准访问的人可以操作工作目录并调用本机工具。远程访问前请配置[密码和 HTTPS](packaging/npm/README.md#访问保护)。不要把未受保护的服务直接暴露到网络。

### 可选的外部代理

未配置 ACP 时可使用本机子任务。只在信任相应程序时，将 `CODEX_WEB_ACP_MANIFEST` 设为私有 JSON 文件的绝对路径，使用实际程序路径及其 ACP 启动参数。

```json
{ "version": 1, "roles": { "external-demo": { "command": "/absolute/path/to/agent", "args": ["--acp"] } } }
```

清单指定可在本机执行的程序。在工作台里选择已配置的后端、角色、模型和临时覆盖项。外部 ACP 程序有自己的权限和审批规则，请在启动前核对。子任务会独立消耗模型额度。

## 开发与验证

```sh
bun run check
bun run verify:native
bun run test
bun run npm:pack
```

- `check` 运行 TypeScript 检查。`verify:native` 检查 CLI、HTTP 和浏览器集成。`test` 先构建前端，再运行全套测试。真实 CLI、浏览器和特定操作系统的用例需要相应环境。见[验证说明](docs/VERIFY.md)。
- `npm:pack` 在 `dist/` 和 `dist/npm/` 输出可独立运行的归档、离线安装包和 SHA-256 校验文件。命令不会发布到 npm。安装后可运行 `codex-web tui`。

设计和交互约定见 [DESIGN.md](DESIGN.md)。本项目基于 OmO Web 的 MIT 许可代码，保留原作者声明，见 [LICENSE](LICENSE)。
