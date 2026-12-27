# 与本机 Codex 终端共用会话

默认情况下，Codex Web 启动自己的 `codex app-server`，通过标准输入输出连接。历史记录由当前 `CODEX_HOME` 下的 Codex 管理。要在终端和网页同时查看同一回合，需要让两端连接同一个 Unix 套接字。网页不会自动发现、启动、重启或停止已有的后台服务。

## 启动共享连接

以下命令在 Linux、Codex CLI 0.180.0、Bun 1.4.5 验证过。需要支持 `--remote unix://` 的 Codex TUI，以及原生支持 `ws+unix` 的 Bun。Windows 可使用默认的独立模式。

1. 在要操作的项目目录中启动原生服务。在这个终端保持它运行。

   ```sh
   export CODEX_HOME="${CODEX_HOME:-$HOME/.codex}"
   socket_dir="$HOME/.local/run/codex-web"
   mkdir -p "$socket_dir"
   chmod 700 "$socket_dir"
   codex app-server --listen "unix://$socket_dir/shared.sock"
   ```

2. 在第二个终端进入同一项目目录，用同一个操作系统用户与 `CODEX_HOME` 打开 Codex。

   ```sh
   codex --remote "unix://$HOME/.local/run/codex-web/shared.sock"
   ```

   也可以通过已知的原生线程 ID 打开之前的会话。将最后一个参数换成真实 ID。

   ```sh
   codex resume --remote "unix://$HOME/.local/run/codex-web/shared.sock" "<thread-id>"
   ```

3. 在第三个终端进入 Codex Web 仓库。将工作目录改为步骤 1 使用的项目绝对路径，然后启动网页。

   ```sh
   export CODEX_WEB_WORKSPACES="$HOME/OpenProjects/my-project"
   export CODEX_WEB_APP_SERVER_SOCKET="$HOME/.local/run/codex-web/shared.sock"
   bun run start
   ```

   `CODEX_WEB_APP_SERVER_SOCKET` 只接受绝对文件路径。该值没有 `unix://` 前缀。若设置了 `CODEX_WEB_CLI_AGENT_DIR`，它必须与宿主的 `CODEX_HOME` 指向同一目录。

4. 从网页的终端会话入口选择已载入的主线程。原生服务仍在处理的回合会继续显示增量。浏览器会话关闭时，网页只退订该线程。要恢复独立模式，在启动网页的终端执行 `unset CODEX_WEB_APP_SERVER_SOCKET` 后重启网页。

如果已运行的本机服务公开了经过授权的 Unix 套接字，可以直接使用该文件的路径。独立运行、没有共享端点的旧终端无法在运行中加入。可先等旧终端结束回合，再用上述命令重新打开历史会话。

## 多端使用约定

- 普通输入使用原生队列。空闲时立即处理，两端同时发送时排队。明确选择转向才把输入发送给当前回合，回合发生变化会拒绝过期请求。
- 两端都可能收到同一项审批，原生服务采纳先收到的回复。对端已处理的请求会从网页消失。私密输入或不支持的原生交互应回到终端处理。
- 关闭网页会话不会清空其他端的队列，也不会中止正在运行的回合。点击中止会影响正在共享的原生回合。显式修改队列或会话设置同样会影响两端。
- 共享期间账号管理只读。归档前先让各端关闭该线程，再从历史列表操作。已载入的线程不能在网页归档。
- `send_file`、`send_link` 与 `render_genui` 由原生线程创建时注册。网页只处理由本次网页连接提交的回合，不重放已交给其他客户端的工具调用。终端创建的历史线程可能没有这些工具。

## 归档与恢复

用 `/archive` 打开当前会话的归档选项。也可以从侧栏打开「会话总览」，选择已关闭的会话并确认归档。恢复时切换到「已归档」，勾选会话，点「恢复」并确认。Codex 会尝试一并[归档](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/thread_processor.rs#L2028-L2106)和[恢复](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/thread_processor.rs#L2410-L2435)原生派生的子会话。

**永久删除 `/delete` 仅限本机终端。** 在网页的命令列表搜索 `/delete`，可以查看原因并打开「会话总览」。直接输入该命令不会发送给模型或更改历史。Codex 0.180.0 的 [`thread/delete`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/thread_delete.rs#L31-L110) 会递归删除所有派生子会话，即使不选择保存的侧聊也如此。接口不能要求「仅当没有子会话时才删除」。[列表查询](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/state/src/runtime/threads.rs#L1326-L1362)还可能遗漏索引不完整的子会话，预先检查无法保证只删除一条记录。

## 终端预设

在本机直连独立工作台时，执行 `/presets` 或在「提示词库」点「Codex 终端预设」。选择编号查看正文，可以插入草稿，或在确认后保存、删除这一项。插入不会发送消息或执行命令。终端预设与 `/prompts` 的自动附加提示词分开保存。

操作只针对当前 Codex 用户配置的 `tui.presets`。其他配置层覆盖预设或操作期间配置发生变化时，刷新后再核对。遵循 [Codex 0.180.0 编号约定](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/config.schema.json#L6219-L6226) 和 [输入校验](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/config/src/types.rs#L865-L879)，支持 0 到 9，每项最多 8,000 个 UTF-8 字节，不接受以 `!` 开头的 Shell 命令。网页标签限 256 个字符。

## Codex 项目与会话分区

输入 `/projects`，也可以从工作区打开「Codex 项目与会话分区」。仅本机直连的前台独立工作台提供管理操作。这里的项目和分区由 Codex App Server 保存，不会移动文件、改动工作目录、扩大权限或触发模型调用。

- 只列出以当前已授权工作目录为唯一根目录的项目。选择「创建项目」只会新建项目。选择「创建并加入」会[创建项目并把当前会话加入其中](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/projects.rs#L125-L195)。选中已有项目后可以改名，名称对使用该项目的所有会话可见。
- 「加入项目」和「移出项目」只改[当前会话的项目归属](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/thread_processor.rs#L2313-L2369)。尚未写入本机历史的空会话可以创建项目，保存后刷新即可更改归属。当前项目同时指向其他目录或无法核对时，网页会隐藏其名称并保留原归属。
- 选择「置顶」或本目录最近 64 条未归档会话用过的分区，再点「移入分区」。[每条会话只属于一个分区](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/thread_processor.rs#L867-L915)，更换分区会替换原先的置顶或分组，项目归属不变。「创建并移入」会先[创建共用分区](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/thread_sections.rs#L45-L84)再迁入当前会话。若第二步失败，分区可能已创建。请先刷新核对，避免重复创建。
- 网页不接受自填路径或线程编号，不提供批量移动、删除或修改分区名称。写入前后会核对原生记录。其他客户端可独立修改这些记录，请避免并发操作。旧版 Windows 桌面端曾有[用户报告侧栏项目归属与 App Server 不一致](https://github.com/openai/codex/issues/54482)。网页以本机 App Server 回读结果为准，不读写桌面端私有状态。

## 原生待办

在独立模式下从网页新建会话，默认向 Codex 提供 `update_plan` 工具。模型调用后，网页通过 `turn/plan/updated` 显示进行中、已完成和待处理的事项，并在会话绑定中保留最近八次更新。模型自行决定是否调用。切换到计划模式不会自动创建清单。

新建时可以取消这个默认选项。网页只对该线程传入临时设置，不会改写 `config.toml`。重新打开时，网页会重新检查当前项目和账号配置。已显式设置的 `tools.update_plan.enabled` 始终优先。共享连接、首次从 CLI 导入的线程和临时子会话沿用 Codex 原生设置。无法识别版本或查询配置时，网页也会沿用原生设置。

需要让终端自行提供待办工具时，可以在当前 Codex 配置中加入以下设置。若已有同名配置节，请直接调整其中的 `enabled` 值。

```toml
[tools.update_plan]
enabled = true
```

可查阅 [Codex 配置读取逻辑](https://github.com/openai/codex/blob/main/codex-rs/core/src/config/mod.rs#L3108-L3114) 和 [工具注册逻辑](https://github.com/openai/codex/blob/main/codex-rs/core/src/tools/spec_plan.rs#L1577-L1579)。在 Codex CLI 0.180.0 上，未启用该工具时，给模型的工具列表里没有 `update_plan`。

## 账号与工作区

从侧栏打开「Codex 账号」。未创建会话时也能查看登录状态、订阅、各额度窗口、余额和用量记录。具体项目取决于登录方式和原生服务返回的数据。网页只显示脱敏邮箱，不读取或显示 API 密钥、登录令牌文件、账号 ID 或工作区 ID。

- 账号管理要求从本机直接连接独立服务。共享连接和反向代理只允许查看脱敏状态。登录链接或设备码只交给发起请求的页面。关闭账号页后会清除这些内容；若需重新取得授权信息，先取消旧登录，再重新开始。网页最多保留授权信息 15 分钟。
- 使用托管的 ChatGPT 登录时，可以通过「刷新工作区」获取可选工作区。切换前需完成或中止现有回合、审批和队列，选择目标，再单独确认。切换会让原生服务关闭已加载会话，也会影响共用同一配置的本机 CLI。需要 SSO 时请在发起切换的页面完成或取消授权。
- [Codex CLI 0.180.0 的工作区实现](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/account_processor/workspace_switching.rs) 仅支持当前登录下的工作区切换。只有服务明确提供跨账号切换能力时，网页才会显示相应选项。账号归属和切换结果仍由原生服务核验。停用和政府专用工作区不进入网页选择列表。

## 导入项目资源

用 `/import` 打开「导入项目资源」。点「检查 Claude Code」或「检查 Cursor」后，工作台只向 [原生检测接口](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/external_agent_migration/processor.rs#L126-L174) 请求当前会话目录的资源，不请求用户主目录、会话或记忆迁移。检查和导入都要求本机直连前台独立工作台。Codex 会[向上查找 Git 根](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/external-agent-migration/src/scope.rs#L22-L73)，请从项目根目录打开会话。网页不会扩大授权范围去导入上级项目。

| 项目来源 | 导入后的项目文件 |
| --- | --- |
| `CLAUDE.md`、`.claude/CLAUDE.md` 或 `.cursorrules` | `AGENTS.md` |
| `.claude/skills/` 或 `.cursor/skills/` 中的纯文档技能 | `.agents/skills/<名称>/` |
| `.claude/commands/` 或 `.cursor/commands/` 中可迁移的纯文本命令 | `.agents/skills/source-command-<名称>/SKILL.md` |
| `.claude/agents/` 或 `.cursor/agents/` 中无权限覆盖的子代理 | `.codex/agents/<名称>.toml` |

**先核对清单中的每个源文件和目标文件，再确认导入整类。** Codex 0.180.0 的[原生迁移逻辑](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/external-agent-migration/src/service.rs#L660-L827)会遍历该类别的完整来源目录。实测即使只选择单条技能或子代理，原生接口也会迁移该目录的其他条目。因此网页仅在核对过的版本和完整分类清单上开放写入。

- 来源文本可能影响后续模型行为。请先检查并信任原文件。网页展示相对路径、条目数、文件数和大小，不展示文件正文。项目配置、MCP、钩子等仅提示类别，不提供导入。附带脚本、权限修改、敏感路径、链接或不可核实元数据的分类会整类跳过。
- 已有同名目标时整类跳过，包括空的 `AGENTS.md`。确认时重新检查来源、内容摘要、目录及目标。迁移期间请勿并发编辑。原生导入逐文件写入，失败时可能已有部分文件落盘。结果不确定时先检查项目和记录，勿重复提交。
- 原生服务会[记录迁移历史并发送完成通知](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/external_agent_migration/processor.rs#L210-L265)。工作台会核对操作编号、分类、项目和目标文件。再次检查任一来源可查看本项目最近的成功与失败数量。新说明和子代理可能需要新建会话才能生效。

## MCP、插件和应用

用 `/plugins`、`/marketplace`、`/mcp` 或 `/apps` 打开「工作区 → 配置、技能与扩展」中的对应列表。应用显示安装、启用和访问状态。插件市场按当前工作目录读取 [Codex 已发现的本地目录和缓存](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/plugins.rs#L563-L645)，不请求远程刷新。可搜索已加载的条目并加载后续页面。「查看详情」列出说明、来源、可用性、技能、钩子、应用、MCP 服务和计划任务名称。

**注册项目中的本地市场。** 打开 `/marketplace`，展开「本地市场注册」，点「检查本地市场」。核对相对目录、市场名和插件名，确认「注册本地市场」。[Codex 直接注册所选目录](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core-plugins/src/marketplace_add.rs#L105-L157)，不会自动安装插件。注册影响共用该配置的所有会话，后续目录变更可能改变插件来源。只注册能持续信任的目录。

- 检查范围为当前会话目录和两级可见子目录。最多检查 96 个目录、列出 32 个市场，每个市场最多 32 个插件。支持 `.agents/plugins/marketplace.json` 或同目录的 `api_marketplace.json`，插件包须使用 `./` 开头的本地子目录。存在链接、同名冲突、远程来源、受管设置或无法核对的文件时会跳过。清单 5 分钟内有效，提交前会复查目录、插件包、已发现的市场和配置。
- 要撤销注册，请先卸载此市场的插件，再次检查并选择「取消市场注册」。网页用 `config/value/write` 校验配置版本，仅清除此市场的注册项，保留源目录和缓存。直接调用 [`marketplace/remove` 还可能删除同名快照](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core-plugins/src/marketplace_remove.rs#L81-L132)。项目根目录的市场仍可能被 Codex 自动发现。
- [`marketplace/upgrade` 仅处理 Git 市场](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core-plugins/src/marketplace_upgrade.rs#L216-L238)。Codex 0.180.0 的 `plugin/search` 在 `workspace` 范围[跳过本地目录](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/plugins/search.rs#L138-L155)，还可能[将搜索词发送到远程目录](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/plugins/search.rs#L55-L100)。网页只在已加载的条目中筛选，不接收仓库地址或命令。

**插件有两种作用范围。** 「本会话停用」只改 [原生线程的禁用列表](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/README.md#thread-plugin-settings)。停用后该插件的技能从本会话命令列表移除，已加载的工具和共用的应用仍可能可用。此开关不能用于权限隔离。

插件详情里的「安装插件」「卸载插件」和「在配置中启用／停用」会影响共用 Codex 用户配置的会话和终端。仅允许核实过的本地市场、包目录和安装缓存。Git、npm、远程共享包、受管包、存在路径别名或来源冲突的条目请在本机 Codex 中管理。[安装或启用插件](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/plugins.rs#L1554-L1668)可能执行第三方代码、连接网络或触发授权。仅安装信任且检查过的包。[卸载](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core-plugins/src/manager.rs#L2839-L2870)会删除本地缓存和该插件的设置，不会撤销已授予的外部权限。

**MCP 配置和当前连接状态分别显示。** 服务详情包括认证状态、工具说明、资源名称和模板。只有能与基础用户配置唯一匹配的服务可在配置中启停。本机核对 HTTP 服务时显示协议、主机和端口，列表隐藏启动命令、完整端点、资源 URI 和输入默认值。「重新加载 MCP」可能启动已配置的程序或连接网络服务，需单独确认。

**单项预览 MCP 文本。** 在 `/mcp` 的资源下点「预览文本」，核对服务和资源名并确认，工作台才会[请求该资源一次](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/mcp_processor.rs#L660-L764)。仅支持已连接、无需认证的本机 stdio 或回环 HTTP 服务列出的具体资源。只接受受限的自定义资源标识和不超过 32 KiB 的单条 `text/plain` 或 `text/markdown` 文本。模板、任意 URI、二进制、返回多项或包含疑似凭据时不预览。网页按纯文本显示，不解析 HTML、调用工具或发送给模型。点「清除预览」或折叠面板可清空正文。服务仍可能读取本机数据或联网，内容筛查不能识别所有敏感信息，请只读取可信的非敏感资源。

对支持的 HTTP 服务点「登录 MCP」，确认服务地址，再点「打开授权页面」。仅发起请求的页面取得链接。网页仅接受与所选服务同源、带 PKCE 和本机回调的 [Codex 原生授权流程](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/mcp_processor.rs#L160-L408)。凭据由本机 Codex 保存。关闭页面隐藏链接，原生请求仍可等待至 3 分钟超时。自定义回调、跨域身份提供商及企业登录请在本机 CLI 处理。

检查或修改市场注册、安装卸载插件、修改插件或 MCP 用户配置、预览资源和开始 MCP 授权，都要求本机直连前台独立工作台。后台托管服务在本机直连时仍可使用原有的会话插件开关和 MCP 重新加载。代理和共享连接仅可查看相应清单。确认前请结束其他回合、审批和队列。原生注册、安装与卸载接口不支持版本条件，请避免同时在独立 CLI 中修改配置和来源。工作台会在操作前后核对状态，若未确认请先刷新检查，再决定是否重试。已加载的会话可能需要重新打开。

## 技能

输入 `/skills`，或在「工作区 → 配置、技能与扩展 → 技能」查看。按名称、说明、来源或启用状态搜索已加载的条目，展开结果查看详情。清单较长时，点击「加载更多技能」会保留搜索条件。点击「加入草稿」只会把技能引用放进输入框。明确调用时，把 `$技能名` 放在行首并补充要求。插件技能使用 `$插件名:技能名`，也可使用 `/skill:插件名:技能名`。

**「在配置中停用」和「在配置中启用」会修改 Codex 用户配置**，影响共用该配置且能加载同一技能路径的网页会话与终端。修改后请新建会话。用 Codex 0.180.0 实测，网页技能清单和命令补全立即更新，已载入的原生线程仍可能使用先前的技能。停用无法撤回先前发送的内容，也不能用于权限隔离。

- 仅本机直连独立服务提供配置开关。操作前完成所有已连接会话的回合、审批和队列，核对技能名称和来源，再确认操作。
- 支持当前工作目录、用户技能目录、内置技能和当前已启用插件的标准安装路径。管理员技能、同名冲突、不能核实的路径和共享连接只显示状态。按名称禁用或由策略控制的技能请在本机 Codex 中管理。
- 网页从 [`skills/list`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/catalog_processor.rs#L531-L623) 读取说明和状态。提交前重新核对清单，使用 [`skills/config/write`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/catalog_processor.rs#L732-L768) 按路径写入，再重新读取状态。浏览器不会收到技能路径、文件正文或依赖启动参数。
- 同时使用独立的其他 CLI 时，请避免并发修改配置。网页无法协调这些进程。若写入超时或状态未确认，请先刷新核对。其他终端可能需要重新开启，插件升级后也需检查新路径的状态。

## 配置来源

用 `/debug-config` 读取当前目录的[配置层](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/config_manager_service.rs#L188-L198)。列表按优先级从高到低展示，列出每层包含的常用设置名称。启用的配置层也可能被更高层覆盖。浏览器不接收配置原文、文件名和停用原因。会话的实时审批和沙箱设置请查看 `/permissions`。

### 原生警告和钩子

- `/warnings` 收集本次 Codex 服务启动后收到的[原生警告](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/schema/typescript/ServerNotification.ts)。按时间倒序区分服务与本会话，涵盖配置、弃用、权限及安全审查通知。点「刷新」查看最新记录。本机直连时还可查看常驻内存、当前请求和已加载线程数。浏览器仅展示经过筛选的简短摘要，隐藏明细、路径和授权信息。
- `/hooks` 对照[已加载线程与当前目录的钩子](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/catalog_processor.rs#L676-L738)。可查看事件、执行方式、来源、超时、顺序、信任状态、警告和错误数量。启用状态与信任状态独立。最近执行记录显示结果和耗时，隐藏命令、匹配表达式、输出和路径。信任决定由本机 Codex 处理。
- 服务在内存保留最近 512 条警告和钩子完成事件。每次最多显示 100 条相关警告和 24 条本会话钩子完成事件。服务重启即清空。共享模式省略服务级警告，其他线程的记录不会出现在当前会话中。

### 运行时功能和模型提供商

- `/experimental` 可按名称、说明、阶段或状态搜索 [Codex 报告的功能](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/catalog_processor.rs#L376-L477)。[运行时接口](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/config_processor.rs#L326-L402)只支持部分功能。网页仅提供已核实且无显式配置覆盖的 `mentions_v2` 和 `tool_suggest` 开关。确认后影响当前 Codex 进程的所有会话，不写用户配置，重启后恢复。涉及认证、网络、远程控制、进程启动或数据迁移的功能只供查看。
- `/providers` 区分当前会话与默认提供商。图像生成和网页搜索是[默认提供商报告的能力](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/config_processor.rs#L251-L262)，实际可用性还取决于模型、凭据与策略。列表隐藏完整端点、认证变量、凭据路径和项目标识。
- 「设为新会话默认项」调用 [`modelProvider/default/set`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/config_processor.rs#L232-L249)，修改 Codex 用户配置。仅支持在两项已配置、来源唯一且能核实身份的自定义网关之间切换。网关须使用 HTTPS 或本机回环 HTTP，直接使用 Responses API，通过环境变量认证或无认证。自定义请求头、脚本认证和受管提供商请在本机 CLI 中管理。切换前核对弹窗中的目标主机、端口与认证方式。新会话会向选定网关发送提示词、工具内容和已配置的认证信息，可能产生费用。已加载会话沿用原提供商。
- 两类操作均需本机直连前台独立工作台，并在所有已接入会话空闲时单独确认。网页会重新核对配置与目标，再读取原生结果。请避免同时在其他 CLI 修改设置。

## 工作区更改

用 `/diff` 打开「Git 更改与本轮差异」。工作台先读当前会话目录下的 [Git 文件状态](https://git-scm.com/docs/git-status)，选中文件后才加载预览。同一文件的[已暂存与未暂存差异](https://git-scm.com/docs/git-diff)分开显示。未跟踪文件可能含敏感信息，请在分享屏幕前检查。

- 列表最多 1,000 项，省略忽略的未跟踪文件、子模块和无法安全表示的路径。重命名按删除和新增显示。状态输出和每份预览的上限各为 256 KiB。文件变化后可点「刷新 Git 更改」。
- 预览不会暂存文件或调用外部差异程序。配置了自定义工作树路径或外部清理过滤器的项目，请在本机 Git 查看。
- 即使 Git 不可用，仍可在下方查看 Codex 提供的本轮差异。

## 连接检查

共享服务具有当前用户的本机操作权限。请使用自己的私有目录并保持网页只监听本机。不要把套接字或授权链接发布到网络。

- 网页校验套接字及所在目录的所有权、权限、规范路径、设备号、inode 和握手返回的账号目录。若连接失败，不会自动启动另一个独立服务。
- 当前 Codex 可能将配置路径建成符号链接。仅允许与原生命令约定完全一致的别名，指向 `/tmp/codex-daemon-<uid>/` 内按路径生成的文件。其目录权限须为 `0700`，套接字权限须为 `0600`。也支持直接使用受保护的套接字文件。
- 服务退出后，请在原终端检查并重新启动原生进程，再从网页重新连接。连接失败或写入结果不确定时请核对会话，网页不会自动重发未确认的输入。

[Codex App Server](https://learn.chatgpt.com/docs/app-server) 介绍原生协议与事件。[OpenAI CLI](https://github.com/openai/codex/blob/main/codex-rs/cli/src/main.rs) 与 [Unix socket transport](https://github.com/openai/codex/blob/main/codex-rs/app-server-transport/src/transport/unix_socket.rs) 记录了本机连接方式和套接字地址规则。
