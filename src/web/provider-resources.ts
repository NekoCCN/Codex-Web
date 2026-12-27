import { button, el, errorText, field, fold, list, notice, num, object, str, type Wire } from "./dom.ts";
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

const skillSources = new Map([
  ["user", tr("用户", "User")], ["repo", tr("项目", "Project")], ["system", tr("内置", "Built-in")],
  ["admin", tr("管理员", "Admin")], ["plugin", tr("插件", "Plugin")],
]);

export function skillGroup({ skills, skillCount }: Wire, actions: PanelActions) {
  const rows = list(skills).map(object);
  const total = num(skillCount) ?? rows.length;
  const title = tr("技能", "Skills") + (Array.isArray(skills) ? " · " + total : "");
  if (!rows.length) return section("skills", title, note(Array.isArray(skills) ? tr("没有条目。", "No entries.") : tr("未报告。", "Not reported.")));
  const search = el("input");
  search.type = "search";
  search.name = "skill-search";
  const items = el("div", "provider-list stack stack--tight");
  const feedback = note("");
  feedback.setAttribute("role", "status");
  const warning = tr("写入 Codex 用户配置，影响共用该配置的所有会话和终端。已加载的会话可能沿用原技能，请新建会话使用更改。",
    "Updates the Codex profile for all sessions and terminals using it. Loaded sessions may retain their original skills. Start a new session to apply changes.");
  function render(row: Wire) {
    const name = str(row.name);
    const source = skillSources.get(str(row.scope)) || tr("来源未知", "Unknown source");
    const status = row.enabled ? tr("已启用", "Enabled") : tr("已停用", "Disabled");
    const details = el("div", "stack stack--tight");
    if (str(row.displayName) && row.displayName !== name) details.append(el("strong", "break", str(row.displayName)));
    if (str(row.description)) details.append(note(str(row.description)));
    const controls = el("div", "row");
    if (str(row.invocation)) controls.append(button(tr("加入草稿", "Add to draft"),
      () => actions.draft(str(row.invocation) + " "), "button--quiet small"));
    if (str(row.id)) {
      const label = row.enabled ? tr("在配置中停用", "Disable in profile") : tr("在配置中启用", "Enable in profile");
      controls.append(button(label, () => {
        if (confirm(label + " · " + name + " (" + source + ")?\n" + warning)) {
          actions.run("skill_toggle", { id: row.id, enabled: !row.enabled, confirmProfile: true });
        }
      }, "small"));
      details.append(note(warning));
    }
    if (controls.childElementCount) details.append(controls);
    const entry = section("skill-" + name, [name, source, status].join(" · "), details);
    entry.querySelector("summary")!.classList.add("break");
    items.append(entry);
    return { entry, text: [name, source, status, str(row.displayName), str(row.description)].join(" ").toLowerCase() };
  }
  const entries = rows.map(render);
  const more = button("", () => void load(), "button--quiet small");
  async function load() {
    more.disabled = true;
    try {
      const page = await actions.inspect({ action: "resources", kind: "skills", offset: entries.length });
      if (!items.isConnected) return;
      if (page.skillCount !== total || !list(page.skills).length) throw new Error(tr("技能清单已变化，请刷新。", "Skills changed. Refresh to continue."));
      entries.push(...list(page.skills).map(object).map(render));
      filter();
    } catch (error) {
      notice(feedback, errorText(error));
    } finally { more.disabled = false; }
  }
  const filter = () => {
    more.hidden = entries.length >= total;
    more.textContent = tr("加载更多技能", "Load more skills") + " · " + entries.length + "/" + total;
    const term = search.value.trim().toLowerCase();
    let count = 0;
    for (const { entry, text } of entries) {
      entry.hidden = !text.includes(term);
      if (!entry.hidden) count++;
    }
    notice(feedback, term ? tr("匹配技能 · ", "Matching skills · ") + count : "");
  };
  search.addEventListener("input", filter);
  filter();
  return section("skills", title, field(more.hidden ? tr("搜索技能", "Search skills") : tr("搜索已加载的技能", "Search loaded skills"), search), feedback, items, more);
}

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
    panel.append(note(tr("此设置会影响工作台中的技能列表。Codex 仍可能提供插件工具，不能用它限制权限。",
      "This setting changes the workbench skill list. Codex may still expose plugin tools. Do not rely on it for access control.")));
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

const layerNames = new Map([
  ["user", tr("用户配置", "User")], ["project", tr("项目配置", "Project")], ["system", tr("系统配置", "System")],
  ["sessionFlags", tr("会话启动参数", "Session flags")], ["mdm", tr("设备管理", "Device management")],
  ["enterpriseManaged", tr("组织管理", "Organization policy")], ["packagedDefaults", tr("内置默认值", "Packaged defaults")],
  ["legacyManagedConfigTomlFromFile", tr("旧版管理文件", "Legacy managed file")],
  ["legacyManagedConfigTomlFromMdm", tr("旧版设备管理", "Legacy device management")],
  ["other", tr("其他来源", "Other source")],
]);

function summary(row: Wire) {
  const panel = el("section", "subpanel stack stack--tight");
  panel.append(el("h4", "break", str(row.name)));
  const status = [
    typeof row.allowed === "boolean" && (row.allowed ? tr("策略允许", "Allowed by policy") : tr("策略禁止", "Blocked by policy")),
    row.active && tr("当前会话", "Current session"), row.preferred && tr("默认提供商", "Default provider"),
    str(row.type), str(row.key) !== str(row.name) && str(row.key),
    typeof row.beta === "boolean" && (row.beta ? "Beta" : tr("开发中", "In development")),
    typeof row.defaultEnabled === "boolean" && (row.defaultEnabled ? tr("默认开启", "On by default") : tr("默认关闭", "Off by default")),
    typeof row.installed === "boolean" && (row.installed ? tr("已安装", "Installed") : tr("未安装", "Not installed")),
    typeof row.enabled === "boolean" && (row.enabled ? tr("已启用", "Enabled") : tr("停用", "Disabled")),
    typeof row.accessible === "boolean" && (row.accessible ? tr("可用", "Accessible") : tr("不可用", "Unavailable"))].filter(Boolean);
  if (status.length) panel.append(note(status.join(" · ")));
  if (str(row.description)) panel.append(note(str(row.description)));
  return panel;
}

export function resourceGroup(kind: "plugins" | "mcp" | "apps" | "experimental" | "providers" | "profiles" | "layers", label: string, actions: PanelActions) {
  const body = el("div", "provider-list stack stack--tight");
  const feedback = note("");
  feedback.setAttribute("role", "status");
  const refresh = button(tr("刷新", "Refresh"), () => void load(), "button--quiet small");
  const group = section(kind, label, feedback, body, refresh);
  if (kind === "layers") feedback.before(note(tr(
    "按优先级从高到低列出配置层及常用设置名称。会话临时设置可能另有覆盖。配置值和路径已隐藏。",
    "Layers and common setting names in descending priority. Session overrides may apply. Values and paths are hidden.")));
  let loaded = false;
  async function load() {
    if (!group.isConnected || refresh.disabled) return;
    refresh.disabled = true;
    notice(feedback, tr("读取中…", "Loading…"));
    try {
      const result = await actions.inspect({ action: "resources", kind });
      if (!group.isConnected) return;
      const rows = list(result.items).map(object);
      body.replaceChildren(...rows.map(row => kind === "mcp" ? server(row) : kind === "plugins" ? plugin(row, actions) :
        summary(kind === "layers" ? { ...row, name: layerNames.get(str(row.name)) } : row)));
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
