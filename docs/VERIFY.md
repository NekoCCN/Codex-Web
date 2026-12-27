# 本地验证

在本仓库根目录运行以下命令。Linux 测试使用 Bun 1.4.5、Codex CLI 0.180.0 及 Google Chrome。测试会启动短时本机服务，建议使用临时用户目录。保留包含 Bun、Node、浏览器及 CLI 的 PATH。

```sh
bun install --frozen-lockfile
bun run check
bun run verify:native
bun run test
bun run npm:pack
(cd dist && sha256sum -c *.sha256)
(cd dist/npm && sha256sum -c *.sha256)
```

- 浏览器路径可用 `BUN_CHROME_PATH` 和 `OMO_HANDOFF_CHROMIUM` 指定。浏览器、真实 CLI 或系统能力缺失时，相关用例会显示为跳过。
- 额外的 TLS 用例需在具备非回环 IPv4 地址的隔离测试环境中运行。设置 `CODEX_WEB_TEST_TLS=1` 并执行 `bun test --timeout 45000 test/web-access.test.ts test/npm-tui.test.ts`。安装包测试还需将 `CODEX_WEB_TUI_INSTALLED_CLI` 设为离线安装目录内的启动器 JS 绝对路径。
- 真实 CLI 集成测试使用临时项目和回环模型。登录用例以测试凭据和模拟授权响应运行，不证明真实提供商已授权。Windows 专用权限、文件占用和计划任务应在 Windows 上单独验证。

## 手动检查

1. 冷启动并打开侧栏账号入口。检查未登录、关闭授权、当前登录状态，以及没有可用配置时的说明。
2. 新建会话，切换语言、主题和屏幕宽度。检查输入法、斜杠补全、`@` 引用、提示词库和草稿恢复。确认切换项目时不会混入上一项目的内容。
3. 测试队列、审批、目标、Markdown 导出、会话归档与恢复。共享连接下检查受限操作。
4. 从本机另一终端按[终端说明](codex-terminal.md)接入测试项目，检查附加和断开。确认断开网页不会终止终端自己的任务。
5. 在 Git 子目录测试 `/diff`。暂存一个文件后再改一次，核对两份差异。选择一个未跟踪的中文文件，确认上级目录和忽略的文件没有出现在列表。
6. 在临时 Codex 配置中用 `/skills` 搜索并插入技能，检查原草稿。停用后用新会话核实状态。用 `/debug-config` 核对配置层的优先级和启用状态，检查结果不包含路径、网址和密钥。在 `/providers`、`/profiles` 和 `/experimental` 检查各自的只读列表。
7. 在独立会话排队后停止，切换会话确认退回的文字只在原会话出现。启动本机子任务后尝试更改权限，确认受到拦截。
