<h1 align="center">Codex Web</h1>

<p align="center"><strong>Codex CLI 的自托管开发工作台</strong><br>接续终端线程，审查 Git 更改，在独立工作树中验证另一种实现。</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@chulise/codex-web"><img alt="npm" src="https://img.shields.io/npm/v/@chulise/codex-web?style=flat-square&amp;logo=npm&amp;color=cb3837"></a>
  <a href="#快速开始"><img alt="Bun 1.3 及以上" src="https://img.shields.io/badge/Bun-1.3%2B-f2ceab?style=flat-square&amp;logo=bun"></a>
  <a href="LICENSE"><img alt="MIT 许可证" src="https://img.shields.io/badge/license-MIT-137c70?style=flat-square"></a>
</p>

<p align="center"><a href="#快速开始"><strong>快速开始</strong></a> · <a href="#功能特色">功能特色</a> · <a href="#目录">目录</a> · <a href="#本地开发">本地开发</a> · <a href="README.md">English</a></p>

<table align="center" width="100%">
<tr>
<td width="33%" align="center"><a href="#会话与工作区"><strong>会话接续</strong></a><br>查看终端历史与运行状态</td>
<td width="34%" align="center"><a href="#git-工作树与审查"><strong>Git 工作树与审查</strong></a><br>按文件核对本轮变更</td>
<td width="33%" align="center"><a href="#跨平台插件"><strong>使用 Pi 插件</strong></a><br>预览技能、模板与兼容 MCP</td>
</tr>
</table>

![Codex Web 桌面版，展示会话列表、代码对话与工作区设置](docs/screenshots/workbench.png)

## 功能特色

在浏览器里使用本机 Codex CLI。工作台沿用 [OmO Web](https://github.com/NekoCCN/OmO-Web) 的会话栏、对话区和运行详情，通过 [Codex App Server](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/README.md) 连接 Codex。可独立运行，无需安装 OmO。

从左下角的「Codex 账号」检查登录和额度。在会话里用 `/permissions` 核对文件权限和命令审批，再用 `/goal` 设置目标。工作区同时保留 Git 状态与本轮补丁，便于区分已有修改和本次任务。

## 目录

| 用途 | 章节 |
| --- | --- |
| 入门 | [快速开始](#快速开始) · [离线安装](#离线安装) · [会话与工作区](#会话与工作区) |
| 日常开发 | [Git 工作树与审查](#git-工作树与审查) · [功能入口](#功能入口) · [子代理](#子代理) · [跨平台插件](#跨平台插件) |
| 检查结果 | [文件与开发服务预览](#文件与开发服务预览) · [移动端与外观](#移动端与外观) |
| 运维 | [配置与限制](#配置与限制) · [部署](#部署) · [本地开发](#本地开发) · [常见问题](#常见问题) |

## 快速开始

准备 [Bun](https://bun.com/docs/installation) 1.3 以上和 [Codex CLI](https://developers.openai.com/codex/cli/)。本项目在 Linux、Bun 1.4.5 和 Codex CLI 0.180.0 下验证。安装启动器需要 Node.js 18 或更高版本。在要操作的项目目录中运行以下命令。

```sh
npm install -g @chulise/codex-web
codex-web
```

### 从源码启动

```sh
codex --version
git clone https://github.com/NekoCCN/Codex-Web.git
cd Codex-Web
bun install --frozen-lockfile
bun run start
```

打开 [http://127.0.0.1:4318](http://127.0.0.1:4318)，点左下角的「Codex 账号」检查登录，再选目录、新建会话。首次启动会编译前端，之后可用 `bun run serve` 复用构建。修改前端代码后重新执行 `bun run build`。

默认工作目录是启动目录。要操作其他项目，可在启动时指定已有的绝对路径。Linux 和 macOS 的多个路径之间用 `:`，Windows 用 `;`。

```sh
CODEX_WEB_WORKSPACES="$HOME/OpenProjects/my-project" bun run start
```

第一次使用可以先发送「只阅读项目文件，告诉我测试命令及其出处，不要修改文件」。在回复中展开工具调用，检查读取的文件与命令。模型请求可能消耗账号额度。

### 离线安装

要从其他项目目录启动，可先在已安装依赖的源码目录打包。以下命令在 Linux 上校验本地文件并安装启动器，需要 Node.js 18 及以上。

```sh
bun run npm:pack
(cd dist/npm && sha256sum -c codex-web-0.1.3.tgz.sha256) &&
  npm install --global --offline --ignore-scripts ./dist/npm/codex-web-0.1.3.tgz
codex-web --version
```

在目标项目目录运行 `codex-web tui`，选择「启动 Web」。只用启动环境时运行 `codex-web serve`。安装包包含构建结果，仍需本机的 Bun 和 Codex CLI。

## 会话与工作区

在侧栏选目录，打开「会话管理」预览历史。要从不同角度继续同一问题，可以复制会话。新会话有独立的对话记录，同一目录里的文件仍然共享。

需要同时在终端操作时，按[共享连接说明](docs/codex-terminal.md)连接同一个 App Server。独立启动的另一个 Codex 进程不会自动出现在实时列表里。

### 消息与命令

输入 `@` 引用文件，输入 `/` 搜索可用操作。任务进行时，可以转向当前任务或把后续要求放进队列。审批前请核对命令和工作目录。停止后若出现「退回的消息」，在刷新前取回需要的文字。

## Git 工作树与审查

1. 在目标项目里打开一条会话，输入 `/diff`，先查看工作区已有的改动。切换到本轮差异，可以单独核对 Codex 报告的补丁。
2. 要独立试验另一种修复，输入 `/worktree`。核对提交和目标路径后创建工作树，再授权新目录。它从当前提交检出，未提交的修改留在原目录。
3. 在新目录创建空白会话，或复制空闲会话继续。副本包含已有对话。用 `/review` 发起审查，再从 `/projects` 整理线程归属。

[创建工作树](docs/git-worktrees.md)需要满足 Linux 本机目录检查。新工作树使用分离 HEAD，长期保留提交前请创建分支。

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

## 子代理

用 `/tasks` 查看本会话的子任务，包括主模型发起的任务。展开一项可查看模型、输出和子对话。任务运行期间可以发消息或取消。用 `/agents` 打开「单次派发」，直接选本机子代理或 ACP 后端，无需配置角色。

同时运行多项任务时，点「悬浮阅读」，用顶部菜单切换子代理。每项都有独立的对话、工具调用和结果。窗口可见时，工作台约每 750 毫秒读取一次进行中的记录。后端提供增量输出时，命令结束前就能看到预览。

工作台派发的本机子任务只把当前项目设为工作区根目录。配置里附加的其他目录仍由父会话使用。

新建的独立 Web 会话通过 [Codex 动态工具](https://developers.openai.com/codex/app-server/) 提供 `subagent`，同时保留原生 `spawn_agent`。点「查看 Codex 原生子代理」可只读查看同一工作目录下最近 100 个直属子线程。每个线程最多显示 120 条记录、64,000 个字符。这里的模型是 Codex 报告的线程配置。

打开一个原生子线程即可跟踪回复和正在运行的工具。命令完成后会显示匹配的终端输出。MCP 工具的原始结果和文件差异不会出现在这里。

可以直接对主模型说「请先列出可用后端，再委派一个子代理只读检查当前项目」。在工作台核对目标和任务内容后确认。Web 工具只传 `prompt` 就会使用本机子代理。也可以用 `backend` 指定 ACP 后端，或用 `subagent_type`、`category` 选择角色或分类，三者只选一个。设置 `run_in_background` 可后台运行。工具支持列出最近的委派任务、查询后端模型，以及按 `task_id` 查看输出或取消任务。

并行修改时请分配不同的文件。外部程序的配置见[可选的外部代理](#可选的外部代理)。

## 跨平台插件

在本机直接打开前台独立实例，输入 `/plugin-bridge`。工作台从本机 Pi 个人目录读取资源，无需同时启动另一个网页服务。

- **只用一次**。预览模板，填写参数，检查展开后的正文再追加到草稿。不会自动发送。
- **同一会话多次使用**。最多选择 24 项，核对来源、调用名与服务地址，确认后在同一目录新建会话。重新打开历史时需要再次选择。
- **兼容范围**。支持文本技能、提示模板和部分无凭据的 HTTPS 或回环 HTTP MCP。不会转移令牌、请求头或启动命令。Pi 的动态扩展仍需 Pi 运行环境。

例如，若列表里有 `inspect.md`，可在新会话用 `/pi-inspect "登录表单" 回归测试`。以核对页显示的名称为准。详见[支持范围与来源检查](docs/plugin-bridge.md)。

## 文件与开发服务预览

用回形针添加输入文件。需要下载构建产物时，可以请模型用 `send_file` 交付具体文件。要比较多组数据，可以参考 [GenUI 表单](docs/genui-examples.json)和[关系图](docs/genui-relations.json)。

在已设置访问密码且会话提供 `send_link` 的实例中，先启动项目的开发服务，再请模型发送服务地址。例如「用 send_link 预览 http://127.0.0.1:5173」。在返回卡片里选「内嵌预览」或「打开网页」。地址从工作台主机访问，只应打开可信页面。预览闲置 30 分钟或创建满 8 小时后过期。

## 移动端与外观

使用 `/theme` 选择明暗模式、界面语言或预览 Pi 配色。应用的 Pi 配色只保存在当前浏览器。需要查看快捷键时输入 `/keybindings`。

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

已使用 Extra 的用户可以在启动器的「Codex 运行设置 → 选择 ACP 清单」中选取 `~/.omo/acp-manifest.json`。直接运行 `serve` 时需指定清单路径。

```sh
CODEX_WEB_ACP_MANIFEST="$HOME/.omo/acp-manifest.json" codex-web serve
```

用 `/extensions` 打开「扩展 → ACP 后端」查看模型和登录状态。用 `/agents` 打开「子代理」，在「角色与分类」中调整绑定，或在「单次派发」中运行任务。工作台单独保存覆盖项，不改写 Extra 清单。各后端需要单独登录，验证和派发可能消耗额度。

每个角色或分类都可以选择「跟随后端默认」，在每次派发时自动获取模型，也可以从实时列表中选定固定模型。Thinking 档位可以单独保存。如果新模型不支持该档位，任务会在发送提示词前停止。单次派发临时选用其他模型不会改写绑定。

## 部署

### 直接使用 HTTPS

在启动器的「访问设置」里选择网卡、设置密码并生成证书，或指定现有证书。使用前台命令时，可用 `codex-web password-file <path>` 创建密码文件。私钥和密码文件仅应允许服务用户读取。

### 反向代理

代理负责 HTTPS 时，将 `CODEX_WEB_PROXY_ORIGIN` 设为浏览器实际访问的完整来源，如 `https://web.example.com`。转发时保留原始 Host，后端监听回环地址。账号变更、插件转接等要求本机直连的操作请在开发机上完成。

### 服务管理

先停止同端口的前台实例，再运行 `codex-web service register`。用 `service status` 查看状态，`service restart` 重启，卸载前用 `service unregister` 注销。Linux 使用用户级 systemd，Windows 使用当前用户的计划任务。

### 配置速查

| 环境变量 | 用途 |
| --- | --- |
| `CODEX_WEB_BIN` | 指定 Codex 可执行文件 |
| `CODEX_WEB_WORKSPACES` | 允许打开的初始工作目录 |
| `CODEX_WEB_HOST`、`CODEX_WEB_PORT` | 监听地址和端口 |
| `CODEX_WEB_PASSWORD_FILE` | 工作台密码文件路径 |
| `CODEX_WEB_ORIGIN`、`CODEX_WEB_TLS_CERT`、`CODEX_WEB_TLS_KEY` | 直接使用 HTTPS 时同时指定来源、证书和私钥 |

完整配置见[安装与访问保护](packaging/npm/README.md)。

## 本地开发

| 路径 | 职责 |
| --- | --- |
| [src/main.ts](src/main.ts)、[src/server.ts](src/server.ts) | 启动、访问控制与 HTTP 路由 |
| [src/provider](src/provider)、[native](native) | Codex 通信、原生工具与会话适配 |
| [src/web](src/web)、[public](public) | 浏览器交互、页面和样式 |
| [test/provider](test/provider) | 原生 CLI、本机模拟模型和浏览器集成测试 |

### 检查与打包

```sh
bun run check
bun run verify:native
bun run test
bun run npm:pack
```

- `check` 运行 TypeScript 检查。`verify:native` 检查 CLI、HTTP 和浏览器集成。`test` 先构建前端，再运行全套测试。真实 CLI、浏览器和特定操作系统的用例需要相应环境。见[验证说明](docs/VERIFY.md)。
- `npm:pack` 在 `dist/` 和 `dist/npm/` 输出可独立运行的归档、离线安装包和 SHA-256 校验文件。命令不会发布到 npm。安装后可运行 `codex-web tui`。

## 常见问题

| 现象 | 排查方法 |
| --- | --- |
| 无法找到 Codex | 在启动工作台的环境执行 `codex --version`。后台服务的 PATH 可能不同，可指定可执行文件的绝对路径 |
| 历史为空 | 先核对项目目录和 CLI 配置目录，再检查终端连接方式 |
| 插件列表里没有预期资源 | 核对[扫描目录](docs/plugin-bridge.md)，确认资源已安装、未禁用，源文件有改动时刷新列表 |
| 页面没有显示刚改的界面 | 重新执行 `bun run build` 后刷新。离线安装的实例需要重新打包、安装并重启 |
| 没有找到终端命令 | `/delete`、`/ide` 和 `/resume-remote` 保留在 Codex 终端。网页可用归档保留历史 |

设计和交互约定见 [DESIGN.md](DESIGN.md)。本项目基于 OmO Web 的 MIT 许可代码，保留原作者声明，见 [LICENSE](LICENSE)。
