# 在 Codex Web 使用 Pi 主题配色

请使用本机直连的独立 Codex Web，并打开一个已授权的会话。

1. 执行 `/pi-plugins` 或 `/plugin-bridge`，在资源类型中选择「主题」。可按文件名或包名搜索。
2. 点击「预览」查看浅色和深色两种效果。预览不会改变当前页面。无法转换的主题没有应用按钮。
3. 点击「应用到此浏览器」。工作台会重新核对配色，发现颜色已经改变时需要重新预览。无需新建会话，也不会触发模型请求。
4. 通过「外观与语言」或 `/theme` 切换浅色、深色或跟随系统。点击「已用 Pi 配色 · 恢复内置」回到之前的内置配色，选择另一套内置配色也会清除 Pi 配色。

网页只把三个规范化的十六进制颜色值写到本站点的 `localStorage`，键名为 `codex-web-pi-palette`。同一浏览器中的同源标签页共享这组颜色。它不会将主题文件、路径、包名或主题名保存到偏好中，也不会改动账号、Codex 配置或 Pi 配置。浏览器禁用存储时，更改只在当前页生效。

## 颜色如何映射

这是适用于工作台的近似配色。Pi 主题为终端角色指定颜色，Web 从 `accent`、`selectedBg`、`export.pageBg` 等角色提取强调色、选区色和背景色，按页面明暗重新调整强调色亮度及背景色范围。正文、错误、警告等语义颜色沿用工作台规则。主题里的 `appearance` 不会切换网页明暗模式。

支持 `#RGB`、`#RRGGBB`、0 到 255 的 ANSI 色号、OKLCH、OKHSL、链式变量及空字符串。OKHSL 按对应色相与亮度可显示的色度范围近似转换。终端默认颜色取空值，缺少主强调色时依次尝试强调边框、链接色和文字色。完全依赖终端查询的动态 `system` 主题无法转换。

## 读取范围与验证

- 使用现有插件桥接的 Pi 用户目录和已声明的本地包路径及过滤规则。默认目录为 `~/.pi/agent/themes`。不遍历外部目录，不执行扩展、不加载 CSS，也不会根据 `$schema` 联网。
- 仅处理 96 KiB 以内的静态 UTF-8 JSON，使用现有文件读取保护拒绝符号链接和硬链接。按 Pi 1.8.0 校验主题结构和必需颜色项，限制变量数量和解析深度。未知属性、无效颜色、缺失引用或循环引用会使主题无法转换。
- 浏览器只能按资源列表返回的标识请求预览。服务端不提供原始主题内容。主题不能作为技能、提示词或 MCP 服务器加入会话。

格式依据为 [Pi 1.8.0 themes.md](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/themes.md) 和 [theme-tokens.ts](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/src/modes/interactive/theme/theme-tokens.ts)。开发时核对了本机 1.8.0 自带的 `dark.json` 与 `light.json`，没有读取个人主题内容。

配置 Chrome 并安装本地 Codex CLI 后，可运行以下专项测试。

```sh
bun test --timeout 45000 test/provider/peer-palette.test.ts test/provider/plugin-bridge.test.ts
bun test --timeout 45000 test/provider/browser.test.ts -t "local Pi palette"
```
