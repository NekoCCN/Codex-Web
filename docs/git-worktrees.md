# Git 工作树与工作目录

打开会话侧栏的「工作区 → Git 工作树与工作目录」，或在输入栏执行 `/worktree`、`/cd`。这两个入口都打开面板，路径在界面里选择。它们不会向模型发送消息。

## 在另一目录工作

目标列表显示已授权目录和可浏览范围内的 Git 工作树。每个工作树会显示分支或分离 HEAD、提交短哈希与锁定状态。未授权的子目录需要单独点击「授权此目录」并确认。若工作树位于已有授权范围之外，先在侧栏的目录浏览器中手动打开该目录。

- **新建空白会话**会预选目标目录，确认创建后开始新对话。
- **复制当前对话继续**适用于已有消息且空闲的独立本机 Codex 会话。确认后，服务通过原生 `thread/fork` 新建线程，把目标目录作为 `cwd` 和唯一的 `runtimeWorkspaceRoots`。服务核对原生返回的目录与工作区根，再通过原有恢复流程打开副本。原会话和草稿留在原处。副本含已有对话内容，向另一个项目复制前请留意对话中的敏感信息。
- **查看目录历史**打开目标目录的历史选择器，供选择已有线程继续。

Codex CLI 0.180.0 的 [slash_command.rs](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/tui/src/slash_command.rs) 将 `/cd` 定义为切换工作目录，`/worktree` 支持在新工作树内开始或继续对话。[Codex app-server](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/README.md) 提供线程分支和后续回合设置接口。Web 会话的身份、文件下载和历史绑定到初始授权目录，因此 Web 版保留原会话的工作目录，跨目录继续时采用副本。未实现原地修改当前线程的 `cwd`。

## 创建隔离工作树

在 Git 主工作树中选择已授权的父目录，输入一个新文件夹名。确认框显示完整提交号和目标路径。按 [git-worktree](https://git-scm.com/docs/git-worktree) 的分离 HEAD 模式检出当前提交，原工作树未提交的改动留在原处。若父目录位于另一个仓库内，新目录可能显示为未跟踪文件。需要长期保留提交时，请在本机 Git 中创建分支。

创建当前限 Linux 本机直连的独立 Codex，要求目录归服务用户所有且组和其他用户不可写。主仓库需要已有提交及正常的 `.git` 目录。仓库中使用了配置包含、外部过滤器、稀疏检出、部分克隆或工作树专属配置时，服务会禁用创建。已存在的目标即使是空目录也不会被复用。创建时关闭 Git 钩子、文件系统监视器、子模块递归和网络传输。创建本身不会增加会话授权目录。

面板不提供强制覆盖、删除、清理、推送或合并。创建中断后请刷新列表，必要时在本机核对目标文件夹和 Git 工作树登记。服务不会自动删除残留目录。

## 为当前会话添加可写目录

打开「工作区 → 会话工作区与附加目录」，或在输入栏执行 `/add-dir`。这是 Web 面板入口。Codex CLI 0.180.0 对应的命令行参数是 [`--add-dir`](https://developers.openai.com/codex/cli/reference/)，可以为主工作区增加可写目录。

1. 先在侧栏授权另一个项目目录。附加目录选择器仅列出已授权、身份可核验、归服务用户所有且其他用户和组不可写的目录。主目录的上级、用户主目录、Codex 配置、Web 数据及常见凭据目录不会列为候选。
2. 在本机直连的独立 Codex 会话中，确认沙箱使用「可写入工作区」。只读会话只显示当前状态，不能从附加目录面板提升权限。共享主机、远程环境、自定义权限及无法核实的现有根目录配置不开放编辑。
3. 在回合、审批和待发送队列均为空时选择目录并确认。最多附加 16 个目录。可以逐项移除或清空，移除保留文件和侧栏目录授权。切回只读会同步清空附加目录。重新连接后以 Codex 实际报告的权限为准，Web 不会把这些临时目录写入用户配置或自动重新授权。

目录的写权限覆盖目录树。移除附加目录只会撤回本次添加的那一项，既有主目录、重叠路径和系统临时目录仍按原沙箱规则处理。附加目录不会扩大工作台文件下载范围。若目录被替换，工作台会拒绝新的提示和涉及该目录的操作。请清空附加目录，重新核实路径并授权。

Web 使用 0.180.0 的 [ThreadSettingsUpdateParams](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/v2/thread.rs#L256) 和 [TurnEnvironmentParams](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/v2/turn.rs#L105)，通过 `thread/settings/update` 调整唯一的本机环境，核对 Codex 返回的 `runtimeWorkspaceRoots`、`writableRoots`、原有审批和沙箱设置。每次选择都绑定当前会话、目录身份和设置版本。操作无需发送模型消息。

## 验证

`bun test --timeout 45000 test/workspace-trees.test.ts test/workspace-diff.test.ts` 在临时仓库和隔离的 Codex 配置目录中运行，模型响应来自本机回环。安装 Chrome 并配置 `BUN_CHROME_PATH` 后还会验证中英文、窄屏与桌面、取消确认、新建会话和复制对话。
