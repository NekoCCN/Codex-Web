# 标签页标题与状态栏

在「外观与语言」中选择「标签页标题与状态栏」。在会话中执行 `/title` 可直接编辑标题，执行 `/statusline` 可跳到状态栏选项。两个命令都只在网页处理，不接受附加参数。

- **标签页标题**默认保持「Codex Web · 会话工作台」，英语界面沿用英文标题。可填写最多 64 个字符的固定标题，勾选运行状态、模型、目录名或会话名。目录名只显示末级。面板提供预览，点击「应用」后才更改标签页。
- **状态栏**默认保留输入框下方的上下文用量和最新缓存。还可以选择运行状态、模型、思考档、目录名或会话名。没有数据时省略相应项目。自选项目较多时，可在状态栏横向滚动。取消全部勾选仍可使用提示和审批控件。
- 点击「恢复默认」，再点击「应用」可清除自定义选项。点击「取消」或按 Esc 放弃尚未应用的修改。

浏览器标题可能被历史记录、标签页同步和屏幕共享捕获。目录名、会话名等动态信息默认关闭。网页在当前站点的 `localStorage` 中只保存手填标题和所选字段名，不保存拼接出的标题、路径或会话名。浏览器禁止保存时会提示只在当前页面生效。上述偏好不写入 Codex 配置，也不更改会话名。

这两个入口参考 [Codex CLI 0.180.0 的命令定义](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/tui/src/slash_command.rs#L129) 和 [StatusLineItem](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/tui/src/bottom_pane/status_line_setup.rs#L52)。网页只使用当前会话已提供的信息。需要定制终端本身的标题、状态行顺序或其他终端专有项目时，请在 Codex 终端中运行相应命令。

配置本机 Chrome 后可运行 `bun test --timeout 45000 test/provider/browser.test.ts -t "customizes private|malformed title"`。
