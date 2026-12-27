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

## MCP、插件和应用

在「工作区 → 配置、技能与扩展」展开对应列表。MCP 明细显示服务和认证状态、工具说明、资源名称及模板。网页不展示端点、资源 URI、输入模式中的默认值、授权参数或启动配置。插件详情提供版本、描述、技能、钩子、关联应用和 MCP 服务。较大清单会标记截断。

仅在本机直连独立服务、插件已安装且全局允许、原生线程报告 `disabledPluginIds` 时提供当前会话的开关。网页只修改这个线程的禁用列表，并等待原生服务确认。不会安装、卸载插件或修改全局配置。关联应用被多个插件共用时，停用其中一个插件后，应用仍可能由其他插件提供。详见 [Codex App Server 的插件协议](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/README.md#thread-plugin-settings)。

停用插件后，所属技能会从当前会话的命令列表移除。这个开关不能用于权限隔离。

## 技能

输入 `/skills`，或在「工作区 → 配置、技能与扩展 → 技能」查看。按名称、说明、来源或启用状态搜索已加载的条目，展开结果查看详情。清单较长时，点击「加载更多技能」会保留搜索条件。点击「加入草稿」只会把技能引用放进输入框。明确调用时，把 `$技能名` 放在行首并补充要求。插件技能使用 `$插件名:技能名`，也可使用 `/skill:插件名:技能名`。

**「在配置中停用」和「在配置中启用」会修改 Codex 用户配置**，影响共用该配置且能加载同一技能路径的网页会话与终端。修改后请新建会话。用 Codex 0.180.0 实测，网页技能清单和命令补全立即更新，已载入的原生线程仍可能使用先前的技能。停用无法撤回先前发送的内容，也不能用于权限隔离。

- 仅本机直连独立服务提供配置开关。操作前完成所有已连接会话的回合、审批和队列，核对技能名称和来源，再确认操作。
- 支持当前工作目录、用户技能目录、内置技能和当前已启用插件的标准安装路径。管理员技能、同名冲突、不能核实的路径和共享连接只显示状态。按名称禁用或由策略控制的技能请在本机 Codex 中管理。
- 网页从 [`skills/list`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/catalog_processor.rs#L531-L623) 读取说明和状态。提交前重新核对清单，使用 [`skills/config/write`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/catalog_processor.rs#L732-L768) 按路径写入，再重新读取状态。浏览器不会收到技能路径、文件正文或依赖启动参数。
- 同时使用独立的其他 CLI 时，请避免并发修改配置。网页无法协调这些进程。若写入超时或状态未确认，请先刷新核对。其他终端可能需要重新开启，插件升级后也需检查新路径的状态。

## 配置来源

用 `/debug-config` 读取当前目录的[配置层](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/config_manager_service.rs#L188-L198)。列表按优先级从高到低展示，列出每层包含的常用设置名称。启用的配置层也可能被更高层覆盖。浏览器不接收配置原文、文件名和停用原因。会话的实时审批和沙箱设置请查看 `/permissions`。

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
