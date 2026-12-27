# 会话记忆、临时提问、远控状态与实时语音

在「工作区」中打开相应面板。以下查询和临时提问要求本机直连的独立 Codex 和已授权的当前会话。通过共享主机或反向代理时，服务拒绝这些请求。服务端根据当前会话查找原生线程，浏览器不能指定其他线程、文件路径、模型、设备或原生请求编号。

## 会话记忆

执行 `/memories`。面板保留当前会话的记忆偏好，并通过 `memory/status` 显示本机配置的 V2 就绪状态和已整合的线程数。这个统计属于整个 Codex 配置。它不能说明当前会话是否有摘要，也不代表摘要版本。

点击「查看记忆摘要…」并确认后，服务才调用 `thread/memory/read`。摘要取决于当前线程选用的记忆版本，可能涉及多个项目。界面按纯文本显示，可以隐藏或折叠清空。若 Codex 未启用记忆使用，或选中版本的摘要缺失、空白、不可读，界面会提示没有可用内容。它不会自动读取另一版本或重置全局记忆。Codex 自己可能按本机配置在后台进行记忆整合。

依据 [Codex app-server 0.180.0](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/README.md#thread-memory-summary-experimental)、[thread_memory.rs](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/thread_memory.rs) 和 [memory_status.rs](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/memory_status.rs)。

## 临时提问

完成一轮对话后执行 `/btw` 或 `/side`，在面板中填写问题。确认会调用模型并使用当前上下文后才会提交。模型服务可能收取费用，取消也无法保证已生成的部分不计费。问题和回答不会追加到原会话中。

- 每次均为一次独立提问，沿用最新结束回合的上下文。Web 暂不提供连续多轮的侧对话或进行中回合的采样。
- 确认只对当前会话、最新回合和设置版本有效，限用一次，等待超过两分钟需要重新确认。服务不会自动重发。
- 可以点「取消临时提问」。切换会话或关闭面板时，界面也会尝试取消未完成的请求。网络断开时可能无法确认取消结果。
- 面板只展示原生接口返回的最终文本和可用的 token 统计。若模型只尝试工具调用或没有最终文本，会提示没有可显示的回答。Web 不会将工具请求转成原会话操作。
- 折叠面板会清空临时问题与结果。Web 不写入草稿存储、聊天记录或浏览器本地存储。此限制不涉及模型服务商自身的留存规则。长回答和记忆摘要最多显示前 131072 个 UTF-16 码元。

[Codex 0.180.0 的 slash_command.rs](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/tui/src/slash_command.rs) 将两个命令用于侧对话。Web 采用实验性的 [thread/sample 与 thread/sample/cancel](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/v2/thread_sample.rs) 完成单次临时问答，按 [Thread sampling](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/README.md#thread-sampling) 只使用最终结果。

## 远程控制状态

执行 `/remote` 或 `/rc`，展开面板或点击「刷新状态」可读取当前 Web 会话使用的 Codex 进程状态。独立进程与本机后台服务可能有不同的连接状态。请在本机终端使用 `/rc` 管理后台服务及配对设备。

Web 通过 [remoteControl/status/read](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/remote_control_processor.rs#L112) 获取状态，仅向浏览器返回已关闭、连接中、已连接或连接出错。服务端过滤机器名、安装标识及环境标识。Web 不启用远控、不配对、不撤销设备，也不调用使用远程服务及账号认证的 [remoteControl/client/list](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-transport/src/transport/remote_control/mod.rs#L755)。

## 实时语音

执行 `/voice` 可按协议版本浏览本机 [thread/realtime/listVoices](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/v2/realtime.rs#L462) 返回的音色和默认项。版本选择只用于筛选。Codex 0.180.0 只提供 V1 和 V2 的默认项，V3 显示「未报告」。协议默认项不代表账号偏好。

「本会话实时记录」通过 `thread/realtime/list` 请求至多一条记录。只向浏览器返回有无记录、整理中或不可用，省略事件、转写内容与游标。该提示不能判断麦克风或语音通话是否开启。面板不会请求录音权限、播放试听或读写 [ChatGPT 账号语音偏好](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/account_processor/voice_settings.rs#L36)。语音对话和设置保留在支持这些功能的 [Codex 终端](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/tui/src/slash_command.rs#L144)，分别使用 `/voice` 和 `/voice settings`。

## 验证

`bun test --timeout 45000 test/provider/thread-tools.test.ts` 使用隔离的 Codex 配置、合成摘要与本机回环模型，校验方法范围和敏感字段过滤。配置 Chrome 后运行 `bun test --timeout 45000 test/provider/browser.test.ts -t "Chromium confirms memory|Chromium reads local remote"`，覆盖中文窄屏和英文桌面下的查看确认、取消、文本转义、原对话隔离、状态刷新与音色筛选。
