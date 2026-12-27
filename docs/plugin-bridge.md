# 在 Codex Web 中使用 Pi 插件

打开会话，在「详情 → 扩展」中点「使用 Pi 插件」，或输入 `/pi-plugins`。两个工作台都支持 `/plugin-bridge`。这项功能要求在本机直接打开前台启动的独立工作台，代理、共享连接和后台服务不提供跨平台加载。

## 两种用法

1. **只用一次**。搜索技能或模板，点「预览」。模板可以填入参数，例如 `"登录表单" 回归测试`。核对展开后的正文，再点「追加到草稿」。草稿可修改，工作台不会自动发送。
2. **在一次新会话里反复用**。勾选不超过 24 项，点「核对选择」，检查工作目录、调用名、说明文件和 MCP 地址。确认后会在同一目录创建新会话。原会话、个人配置和插件安装目录不变。关闭后再打开历史时，需要重新选择这些资源。

例如，名为 `visitor` 的技能可以用 `$pi-visitor` 调用，名为 `inspect.md` 的模板可以用 `/pi-inspect "登录表单" 回归测试` 调用。请以页面列出的名字为准。遇到同名资源时，只选一个版本，或使用草稿。

## 支持范围

| 类型 | 处理方式 |
| --- | --- |
| 技能 | 通过 Codex 的会话能力目录加载 `SKILL.md`，使用 `$` 触发。支持正文里直接引用的 `references/` 或 `docs/` 下的 Markdown 和纯文本。预览时可点文件名核对。 |
| 提示模板 | 由工作台在会话内做一次文本参数替换，支持位置参数、全部参数、切片和默认值。预览时工作台不会执行模板里的 shell 指令。 |
| MCP | 仅转接无需凭据、无额外连接或工具策略且使用常规路径的 HTTPS 或回环 HTTP 地址。支持 Pi 的 `direct`、`deferred` 和 `codemode`。确认页列出原有模式，需要勾选同意使用 Codex 的工具可见性设置，工具可能直接对模型可见。`hidden` 和带 `toolExposure` 的服务不会加载。 |
| 已有同名 MCP | 显示本机个人配置中的匹配情况，点「本机 MCP」查看实际连接。地址或启动命令相同也可能使用不同身份。不会在平台间传递令牌、请求头、环境变量或启动命令。 |
| Pi 主题 | 可[预览并应用静态 JSON 主题](pi-palettes.md)。只把转换后的配色存到当前浏览器，随时可恢复内置配色。 |
| Pi 扩展 | 仅显示来源和不可加载的原因。Pi 的 TypeScript / JavaScript 扩展依赖 Pi 事件与工具接口。 |

## 仅手动调用

[Pi 的 `disable-model-invocation: true`](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/skills.md) 和 [Codex 的 `policy.allow_implicit_invocation: false`](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/skills/src/assets/samples/skill-creator/references/openai_yaml.md) 会保留到目标会话。列表和确认页显示「仅手动调用」。从技能菜单选择或输入 `$技能名` 后才会向模型提供这个技能。手动追加到草稿的正文仍会随消息发送。

## 从哪里读取

按 `ANOTHER_PI_WEB_CLI_AGENT_DIR`、`PI_CODING_AGENT_DIR`、`~/.pi/agent` 的顺序选取一个目录。读取个人资源、`mcp.json` 和 `settings.json` 中可核验的本地、npm 或 Git 包。只看这个目录内已安装的内容，跳过外部路径和不支持的过滤写法。

仅检查所选的个人目录。使用自定义路径时，请在启动这个工作台的环境中设置对应变量。不会在当前项目中自动搜寻或安装对方的插件。

- 每次扫描最多读取 16 MiB，最多列出 1,024 项。每份技能或模板正文上限 96 KiB，每个技能最多附带 12 个说明文件，每份上限 48 KiB，合计上限 256 KiB。依赖脚本、图片、动态变量或其他目录的技能可能只能部分工作。
- 预览、确认时会重新核对资源。来源变化后需刷新并重新选择。新会话读取单独的临时副本。避免向技能或提示模板写入密钥，文本也可能引导模型调用工具。
- 预览不会启动对方的程序。新会话中的 MCP 可访问网络，工具调用可能向服务发送数据。请仅使用已检查且可信的资源。

参考 [Pi 包与资源](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/packages.md)、[Pi MCP](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/mcp.md) 和 [Codex 0.180.0 插件加载实现](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core-plugins/src/loader.rs)。
