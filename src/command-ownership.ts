/** Only a deliberately selected Web control may perform a native operation. */
export const panelCommands = [
  ["pwd", "cwd", "当前工作目录", "Working directory"],
  ["clear", "fresh", "新建空白会话并保留历史", "Start a fresh session and keep history"],
  ["presets", "library", "提示词库", "Prompt library"],
  ["init", "brief", "起草 AGENTS.md 请求", "Draft AGENTS.md request"],
  ["recap", "brief", "起草会话回顾请求", "Draft recap request"],
  ["debug-config", "layers", "配置来源与优先级", "Configuration sources and priority"],
  ["providers", "providers", "模型提供商", "Model providers"],
  ["profiles", "profiles", "权限配置列表", "Permission profiles"],
  ["experimental", "experimental", "实验功能状态", "Experimental feature status"],
  ["theme", "appearance", "网页外观与语言", "Web appearance and language"],
  ["keybindings", "shortcuts", "网页快捷键", "Web keyboard shortcuts"],
  ["export", "export", "导出 Markdown 对话", "Export Markdown conversation"],
  ["usage", "profile", "账号与用量", "Account usage"],
  ["plan", "mode", "切换规划模式", "Plan mode selector"],
  ["memories", "preferences", "会话记忆", "Thread memory"],
  ["config", "preferences", "会话偏好", "Thread preferences"],
  ["personality", "preferences", "回复风格", "Personality"],
  ["subagents", "subagents", "子代理列表", "Subagent list"],
  ["stop", "terminals", "停止后台终端", "Stop background terminals"],
  ["archive", "archive", "会话归档设置", "Archive options"],
  ["account", "profile", "Codex 账号", "Codex account"],
  ["mention", "mention", "引用工作目录中的文件", "Mention a workspace file"],
  ["status", "overview", "会话用量", "Session usage"],
  ["extensions", "capabilities", "扩展清单", "Extensions"],
  ["agents", "subagents", "子代理", "Subagents"],
  ["queue", "queue", "输入队列", "Input queue"],
  ["prompts", "library", "提示词库", "Prompt library"],
  ["mode", "mode", "会话模式", "Session mode"],
  ["context", "context", "上下文与自动压缩", "Context and compaction"],
  ["skills", "skills", "技能", "Skills"],
  ["review", "review", "代码审查", "Code review"],
  ["permissions", "preferences", "沙箱与审批", "Sandbox and approvals"],
  ["diff", "diff", "Git 更改与本轮差异", "Git changes and turn diff"],
  ["goal", "goal", "会话目标", "Thread goal"],
  ["ps", "terminals", "后台终端", "Background terminals"],
  ["mcp", "mcp", "MCP 服务", "MCP servers"],
  ["apps", "apps", "已连接的应用", "Connected apps"],
  ["plugins", "plugins", "插件", "Plugins"],
  ["hooks", "hooks", "钩子", "Hooks"],
  ["login", "profile", "登录方式", "Sign-in options"],
  ["logout", "profile", "退出登录确认", "Sign-out options"],
] as const;
export type PanelCommand = typeof panelCommands[number][0];

export const terminalCommandGroups = {
  settings: ["worktree", "import"],
  terminal: ["delete", "quit", "exit", "feedback", "debug", "statusline", "title", "add-dir", "ide", "remote", "resume-remote"],
} as const;
export const terminalOnlyCommands = Object.values(terminalCommandGroups).flat();

export const dedicatedCommands = [
  "tasks", "todo", "reasoning", "efforts", "compact", "settings", "setting", "rules", "help", "fast",
  ...panelCommands.map(([name]) => name),
] as const;
