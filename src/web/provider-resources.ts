import { button, el, errorText, fold, list, notice, object, str, type Wire } from "./dom.ts";
import { section, type PanelActions } from "./provider-panel.ts";
import { tr } from "./locale.ts";

const note = (text: string) => el("p", "small muted break", text);
const clipped = () => note(tr("仅显示部分条目。", "Some entries are omitted."));
const labels = new Map([
  ["notStarted", tr("未启动", "Not started")], ["starting", tr("启动中", "Starting")],
  ["connected", tr("已连接", "Connected")], ["authenticationRequired", tr("需要认证", "Authentication required")],
  ["failed", tr("连接失败", "Failed")], ["cancelled", tr("已取消", "Canceled")],
  ["disabled", tr("已停用", "Disabled")], ["notLoggedIn", tr("未登录", "Signed out")],
  ["bearerToken", tr("令牌认证", "Bearer token")], ["oAuth", "OAuth"],
]);

function server(item: Wire) {
  const panel = el("section", "subpanel stack stack--tight");
  panel.append(el("h4", "break", str(item.name)), note([labels.get(str(item.status)) || tr("状态未知", "Unknown status"),
    labels.get(str(item.authStatus))].filter(Boolean).join(" · ")));
  for (const [key, label] of [["tools", tr("工具", "Tools")], ["resources", tr("资源", "Resources")]]) {
    const rows = list(item[key]).map(object);
    const body = el("div", "stack stack--tight");
    for (const row of rows) {
      const entry = el("div", "break small");
      entry.append(el("bdi", "", [str(row.name), str(row.mimeType), row.template && tr("模板", "Template")].filter(Boolean).join(" · ")));
      if (str(row.description)) entry.append(note(str(row.description)));
      body.append(entry);
    }
    if (rows.length) panel.append(fold(label + " · " + rows.length, body));
    else panel.append(note(label + " · 0"));
  }
  if (item.truncated) panel.append(clipped());
  return panel;
}

function plugin(row: Wire, actions: PanelActions) {
  const panel = el("section", "subpanel stack stack--tight");
  const heading = el("h4", "break", [str(row.name), str(row.version)].filter(Boolean).join(" · "));
  const details = el("div", "stack stack--tight");
  const load = button(tr("查看详情", "Details"), () => void read(), "button--quiet small");
  async function read() {
    load.disabled = true;
    try {
      const result = await actions.inspect({ action: "plugin_read", id: row.id });
      if (!panel.isConnected) return;
      details.replaceChildren();
      for (const [key, label] of [["skills", tr("技能", "Skills")], ["hooks", tr("钩子", "Hooks")],
        ["apps", tr("应用", "Apps")], ["mcpServers", tr("MCP 服务", "MCP servers")]]) {
        const values = list(result[key]).map(str).filter(Boolean);
        if (values.length) details.append(note(label + " · " + values.join(", ")));
      }
      if (result.truncated) details.append(clipped());
      if (!details.childElementCount) details.append(note(tr("未列出组件。", "No components listed.")));
      load.remove();
    } catch (error) {
      details.replaceChildren(note(errorText(error)));
      load.disabled = false;
    }
  }
  const controls = el("div", "row");
  controls.append(load);
  if (typeof row.sessionDisabled === "boolean") {
    const enabled = row.sessionDisabled;
    const label = enabled ? tr("本会话启用", "Enable for session") : tr("本会话停用", "Disable for session");
    controls.append(button(label, () => {
      if (confirm(label + " · " + str(row.name) + "?")) actions.run("plugin_toggle", { id: row.id, enabled });
    }, "small"));
  }
  panel.append(heading, note(row.sessionDisabled ? tr("本会话已停用", "Disabled in this session")
    : row.enabled ? tr("已启用", "Enabled") : tr("已停用", "Disabled")));
  if (str(row.description)) panel.append(note(str(row.description)));
  panel.append(controls, details);
  return panel;
}

function app(row: Wire) {
  const panel = el("section", "subpanel stack stack--tight");
  panel.append(el("h4", "break", str(row.name)));
  const status = [typeof row.installed === "boolean" && (row.installed ? tr("已安装", "Installed") : tr("未安装", "Not installed")),
    typeof row.enabled === "boolean" && (row.enabled ? tr("已启用", "Enabled") : tr("停用", "Disabled")),
    typeof row.accessible === "boolean" && (row.accessible ? tr("可用", "Accessible") : tr("不可用", "Unavailable"))].filter(Boolean);
  if (status.length) panel.append(note(status.join(" · ")));
  if (str(row.description)) panel.append(note(str(row.description)));
  return panel;
}

export function resourceGroup(kind: "plugins" | "mcp" | "apps", label: string, actions: PanelActions) {
  const body = el("div", "provider-list stack stack--tight");
  const feedback = note("");
  feedback.setAttribute("role", "status");
  const refresh = button(tr("刷新", "Refresh"), () => void load(), "button--quiet small");
  const group = section(kind, label, feedback, body, refresh);
  let loaded = false;
  async function load() {
    if (!group.isConnected || refresh.disabled) return;
    refresh.disabled = true;
    notice(feedback, tr("读取中…", "Loading…"));
    try {
      const result = await actions.inspect({ action: "resources", kind });
      if (!group.isConnected) return;
      const rows = list(result.items).map(object);
      body.replaceChildren(...rows.map(row => kind === "mcp" ? server(row) : kind === "apps" ? app(row) : plugin(row, actions)));
      notice(feedback, rows.length ? "" : tr("没有条目。", "No entries."));
      if (result.truncated) body.append(clipped());
      loaded = true;
    } catch (error) {
      body.replaceChildren();
      notice(feedback, errorText(error));
    } finally { refresh.disabled = false; }
  }
  group.addEventListener("toggle", () => { if (group.open && !loaded) void load(); });
  return group;
}
