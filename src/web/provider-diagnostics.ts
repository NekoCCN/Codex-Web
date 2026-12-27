import { button, el, errorText, fold, list, notice, num, object, str, type Wire } from "./dom.ts";
import { tr, uiLocale } from "./locale.ts";
import type { PanelActions } from "./provider-panel.ts";

const note = (text: string) => el("p", "small muted break", text);
const time = (value: unknown) => num(value) ? new Date(Number(value)).toLocaleString(uiLocale) : "";
const names = new Map([
  ["warning", tr("警告", "Warning")], ["guardianWarning", tr("安全审查警告", "Guardian warning")],
  ["configWarning", tr("配置警告", "Configuration warning")], ["deprecationNotice", tr("弃用通知", "Deprecation")],
  ["windows/worldWritableWarning", tr("Windows 目录权限", "Windows directory permissions")],
  ["user", tr("用户", "User")], ["system", tr("系统", "System")], ["project", tr("项目", "Project")],
  ["plugin", tr("插件", "Plugin")], ["sessionFlags", tr("启动参数", "Startup flags")],
  ["trusted", tr("已信任", "Trusted")], ["untrusted", tr("未信任", "Untrusted")], ["managed", tr("受管", "Managed")],
  ["modified", tr("内容已修改", "Modified")], ["command", tr("命令", "Command")], ["mcpTool", tr("MCP 工具", "MCP tool")],
  ["prompt", tr("提示词", "Prompt")], ["agent", tr("代理", "Agent")], ["completed", tr("已完成", "Completed")],
  ["failed", tr("失败", "Failed")], ["blocked", tr("已阻止", "Blocked")], ["stopped", tr("已停止", "Stopped")],
  ["openai", "OpenAI"], ["customGateway", tr("自定义网关", "Custom gateway")], ["gcp", "Google Cloud"], ["bedrock", "Amazon Bedrock"],
  ["environmentVariable", tr("环境变量认证", "Environment credentials")], ["none", tr("未配置认证", "No configured authentication")],
  ["externallyConfigured", tr("外部认证", "External credentials")], ["stable", tr("稳定", "Stable")], ["beta", "Beta"],
  ["underDevelopment", tr("开发中", "In development")], ["deprecated", tr("已弃用", "Deprecated")], ["removed", tr("已移除", "Removed")],
]);
const label = (key: unknown) => names.get(str(key)) || str(key);
const enabled = (row: Wire) => row.enabled ? tr("已启用", "Enabled") : tr("已停用", "Disabled");
const card = (title: string, values: unknown[]) => {
  const panel = el("section", "subpanel stack stack--tight");
  panel.append(el("h4", "break", title), note(values.filter(Boolean).join(" · ")));
  return panel;
};

export function warnings(result: Wire) {
  const nodes: HTMLElement[] = [note(tr("记录本次服务启动以来的警告和本会话通知。敏感详情已隐藏。点刷新查看最新记录。",
    "Warnings from this server run and the current thread. Sensitive details are hidden. Refresh to see new entries."))];
  if (result.server) {
    const server = object(result.server);
    const facts = [num(server.threads) !== undefined && tr("已加载会话 ", "Live threads ") + server.threads,
      num(server.requests) !== undefined && tr("处理中请求 ", "Requests in flight ") + server.requests,
      num(server.memory) !== undefined && tr("常驻内存 ", "Resident memory ") + Math.round(Number(server.memory) / 1_048_576) + " MiB"];
    if (facts.some(Boolean)) nodes.push(card(tr("原生服务诊断", "App Server diagnostics"), facts));
  }
  for (const row of list(result.items).map(object)) {
    const panel = card(label(row.name), [row.scope === "thread" ? tr("本会话", "Current session") : tr("服务", "Server"), time(row.time)]);
    if (typeof row.affected === "number") panel.append(note(tr("涉及路径数 · ", "Affected paths · ") + row.affected +
      (row.failedScan ? tr(" · 扫描不完整", " · Incomplete scan") : "")));
    else panel.append(note(str(row.description) || tr("内容已隐藏，请在本机 Codex 查看。", "Content hidden. Check local Codex.")));
    nodes.push(panel);
  }
  return nodes;
}

export function hooks(result: Wire) {
  const inspect = (data: Wire) => {
    const nodes: HTMLElement[] = [note(tr("警告 · ", "Warnings · ") + data.warnings + tr("　错误 · ", "　Errors · ") + data.errors)];
    for (const row of list(data.items).map(object)) {
      const panel = card(str(row.name), [enabled(row), label(row.handler), label(row.source), label(row.trust),
        row.managed && row.trust !== "managed" && label("managed")]);
      const info = [typeof row.async === "boolean" && (row.async ? tr("异步", "Async") : tr("同步", "Sync")),
        row.hasMatcher && tr("按条件匹配", "Conditional"),
        num(row.timeout) !== undefined && tr("超时 ", "Timeout ") + row.timeout + " s",
        num(row.order) !== undefined && tr("顺序 ", "Order ") + row.order,
        num(row.contextLimit) !== undefined && tr("上下文上限 ", "Context limit ") + row.contextLimit];
      if (info.some(Boolean)) panel.append(note(info.filter(Boolean).join(" · ")));
      nodes.push(panel);
    }
    if (data.truncated) nodes.push(note(tr("仅显示部分条目。", "Some entries are omitted.")));
    return nodes;
  };
  const nodes: HTMLElement[] = [note(tr("当前会话加载的钩子。信任决定与执行命令请在本机 Codex 核对。",
    "Hooks loaded for this session. Review trust and commands in local Codex."))];
  nodes.push(...inspect(result));
  if (result.configured) nodes.push(fold(tr("当前目录配置", "Current directory configuration"), ...inspect(object(result.configured))));
  const recent = list(result.recent).map(object);
  if (recent.length) nodes.push(fold(tr("最近执行", "Recent runs"), ...recent.map(row =>
    card(str(row.name), [label(row.status), label(row.handler), label(row.source), time(row.time),
      num(row.duration) !== undefined && row.duration + " ms"]))));
  return nodes;
}

export function provider(row: Wire, actions: PanelActions) {
  const panel = card(str(row.name), [label(row.type), label(row.auth), row.active && tr("当前会话", "Current session"),
    row.preferred && tr("默认提供商", "Default provider")]);
  const pairs = [
    ["imageGeneration", tr("支持图像生成", "Image generation supported"), tr("不支持图像生成", "Image generation unsupported")],
    ["webSearch", tr("支持网页搜索", "Web search supported"), tr("不支持网页搜索", "Web search unsupported")],
    ["canEdit", tr("可在 Codex 编辑", "Editable in Codex"), tr("只读", "Read-only")],
    ["hasRegion", tr("已设区域", "Region set"), tr("未设区域", "No region set")],
    ["hasProject", tr("已设项目", "Project set"), tr("未设项目", "No project set")],
    ["hasCredentials", tr("已设凭据文件", "Credential file set"), tr("未设凭据文件", "No credential file set")],
    ["hasProfile", tr("已设配置档案", "Profile set"), tr("未设配置档案", "No profile set")],
  ];
  const info = pairs.filter(([key]) => typeof row[key] === "boolean").map(([key, yes, no]) => row[key] ? yes : no);
  if (info.length) panel.append(note(info.join(" · ")));
  if (row.id) {
    const feedback = note("");
    const review = button(tr("设为新会话默认项", "Set default for new sessions"), () => void change(), "small");
    async function change() {
      review.disabled = true;
      try {
        const result = await actions.inspect({ action: "provider_review", id: row.id });
        if (!panel.isConnected || !str(result.revision) || result.name !== row.name) return;
        if (confirm([tr("切换默认模型提供商？", "Change the default model provider?"),
          result.name + " · " + result.origin + " · " + label(result.auth),
          tr("写入 Codex 用户配置。共用配置的新会话和终端会向该网关发送对话、工具内容和已配置的认证信息，可能产生费用。当前会话仍使用原提供商。",
            "Updates the Codex profile. New sessions and terminals using it will send prompts, tool data and configured credentials to this gateway. Charges may apply. This session keeps its current provider.")].join("\n"))) {
          actions.run("provider_default", { id: row.id, revision: result.revision, confirmProfile: true });
        }
      } catch (error) { notice(feedback, errorText(error)); }
      finally { review.disabled = false; }
    }
    panel.append(review, feedback);
  }
  return panel;
}

export function feature(row: Wire, actions: PanelActions) {
  const panel = card(str(row.name), [row.key !== row.name && str(row.key), label(row.stage), enabled(row),
    typeof row.defaultEnabled === "boolean" && (row.defaultEnabled ? tr("默认开启", "On by default") : tr("默认关闭", "Off by default"))]);
  const info = row.key === "mentions_v2" ? tr("新版提及处理", "Updated mention handling")
    : row.key === "tool_suggest" ? tr("工具建议", "Tool suggestions") : str(row.description);
  if (info) panel.append(note(info));
  if (str(row.announcement)) panel.append(note(str(row.announcement)));
  if (row.id) {
    const action = row.enabled ? tr("运行时停用", "Disable at runtime") : tr("运行时启用", "Enable at runtime");
    panel.append(button(action, () => {
      if (confirm(action + " · " + row.key + "?\n" + tr(
        "仅更改当前 Codex 进程，影响该服务的所有会话并重新加载配置。重启后恢复原配置。",
        "Updates this Codex process for all its sessions and reloads configuration. Restarting restores the configured values."))) {
        actions.run("experimental_toggle", { id: row.id, enabled: !row.enabled, confirmRuntime: true });
      }
    }, "small"));
  }
  return panel;
}
