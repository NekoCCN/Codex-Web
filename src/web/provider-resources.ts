import { button, el, errorText, field, fold, list, notice, num, object, str, type Wire } from "./dom.ts";
import { section, type PanelActions } from "./provider-panel.ts";
import { feature, hooks, provider, warnings } from "./provider-diagnostics.ts";
import { tr } from "./locale.ts";

const note = (text: string) => el("p", "small muted break", text);
const clipped = () => note(tr("仅显示部分条目。", "Some entries are omitted."));
const labels = new Map([
  ["notStarted", tr("未启动", "Not started")], ["starting", tr("启动中", "Starting")],
  ["connected", tr("已连接", "Connected")], ["authenticationRequired", tr("需要认证", "Authentication required")],
  ["failed", tr("连接失败", "Failed")], ["cancelled", tr("已取消", "Canceled")],
  ["disabled", tr("已停用", "Disabled")], ["notLoggedIn", tr("未登录", "Signed out")],
  ["bearerToken", tr("令牌认证", "Bearer token")], ["oAuth", "OAuth"],
  ["unsupported", tr("不支持登录", "Login unsupported")],
  ["home", tr("用户市场", "User marketplace")], ["project", tr("项目市场", "Project marketplace")],
  ["profile", tr("配置市场", "Profile marketplace")], ["local", tr("本地包", "Local package")],
  ["git", "Git"], ["npm", "npm"], ["remote", tr("远程包", "Remote package")],
  ["DISABLED_BY_ADMIN", tr("管理员已停用", "Disabled by administrator")],
  ["disabled_by_admin", tr("管理员已停用", "Disabled by administrator")],
  ["plan_not_eligible", tr("当前方案不支持", "Ineligible plan")],
  ["required_app_unavailable", tr("依赖应用不可用", "Required app unavailable")],
  ["NOT_AVAILABLE", tr("不可安装", "Installation unavailable")],
  ["INSTALLED_BY_DEFAULT", tr("默认安装", "Installed by default")],
  ["ON_INSTALL", tr("安装时授权", "Authorization during installation")],
  ["ON_USE", tr("使用时授权", "Authorization on use")],
]);
const profileWarning = tr("写入 Codex 用户配置，影响共用该配置的所有会话和终端。已加载的会话可能需要重开。",
  "Updates the Codex profile for all sessions and terminals using it. Loaded sessions may need to be reopened.");
const enableLabel = (enabled: boolean) => enabled ? tr("在配置中启用", "Enable in profile") : tr("在配置中停用", "Disable in profile");

const skillSources = new Map([
  ["peer", tr("Pi · 本次会话", "Pi · This session")],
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

function oauth(item: Wire, actions: PanelActions) {
  const area = el("div", "stack stack--tight");
  const feedback = note("");
  feedback.setAttribute("role", "status");
  const start = button(tr("登录 MCP", "Sign in to MCP"), () => void login(), "small");
  const live = () => area.isConnected && !area.closest('details:not([open]),dialog:not([open]),[hidden]');
  async function login() {
    const origin = str(item.origin);
    if (!confirm(tr("开始 MCP 授权？", "Start MCP authorization?") + "\n" + item.name + " · " + origin + "\n" +
      tr("Codex 将连接此服务并请求权限。授权成功后，凭据由本机 Codex 保存，同一用户配置下的会话可使用。只授权你信任的服务。",
        "Codex will contact this service and request permissions. Local Codex stores successful credentials for sessions using this profile. Only authorize trusted services."))) return;
    start.disabled = true;
    notice(feedback, tr("正在请求授权…", "Requesting authorization…"));
    let link: HTMLAnchorElement | undefined;
    try {
      const result = await actions.inspect({ action: "mcp_login", id: item.id, confirmProfile: true });
      const url = new URL(str(result.authorizationUrl));
      if (url.origin !== origin || !["http:", "https:"].includes(url.protocol) || !str(result.attempt)) throw new Error(tr("授权地址无效。", "Invalid authorization URL."));
      if (!live()) return;
      link = el("a", "break", tr("打开授权页面", "Open authorization page"));
      link.href = url.href;
      link.rel = "noopener noreferrer";
      link.target = "_blank";
      area.append(link);
      notice(feedback, tr("请在本机浏览器中授权。3 分钟内有效，关闭面板只会隐藏链接。", "Authorize in a browser on this machine within 3 minutes. Closing the panel only hides the link."));
      while (live() && Date.now() < Number(result.expiresAt)) {
        await new Promise(resolve => setTimeout(resolve, 1250));
        if (!live()) break;
        const { status } = await actions.inspect({ action: "mcp_login_status", attempt: result.attempt });
        if (status === "pending") continue;
        if (status === "success") {
          notice(feedback, tr("已授权，请刷新服务列表。", "Authorized. Refresh the server list."));
          start.remove();
        } else notice(feedback, tr("未完成授权，请刷新后重试。", "Authorization incomplete. Refresh and retry."));
        return;
      }
      notice(feedback, tr("链接已隐藏，请刷新核对登录状态。", "Link hidden. Refresh to check the sign-in status."));
    } catch (error) { notice(feedback, errorText(error)); }
    finally {
      link?.removeAttribute("href");
      link?.remove();
      start.disabled = false;
    }
  }
  area.append(start, feedback);
  return area;
}

function resourcePreview(server: Wire, resource: Wire, actions: PanelActions) {
  const area = el("div", "stack stack--tight");
  const status = note("");
  status.setAttribute("role", "status");
  const output = el("pre", "small break");
  output.hidden = true;
  output.tabIndex = 0;
  output.setAttribute("aria-label", str(resource.name));
  const read = button(tr("预览文本", "Preview text"), () => void preview(), "button--quiet small");
  const hide = button(tr("清除预览", "Clear preview"), () => clear(), "button--quiet small");
  hide.hidden = true;
  let current: AbortController | undefined;
  function clear() {
    current?.abort();
    current = undefined;
    output.hidden = hide.hidden = true;
    read.disabled = false;
    output.textContent = "";
    notice(status, "");
  }
  const live = () => area.isConnected && !actions.disposed.aborted && !area.closest('details:not([open]),dialog:not([open]),[hidden]');
  async function preview() {
    if (!live() || current || !confirm([tr("读取这项 MCP 资源？", "Read this MCP resource?"),
      server.name + " · " + (str(server.origin) || "stdio"), resource.name + " · " + resource.mimeType,
      tr("将向已连接的本地服务发送一次读取请求，服务可能访问本机数据或联网。只读取可信的非敏感资源。内容仅按纯文本显示，不发送给模型。",
        "Sends one read request to this connected local server. It may access local data or the network. Only read trusted, non-sensitive resources. The preview is plain text and is never sent to the model.")].join("\n"))) return;
    const task = current = new AbortController();
    const options = { signal: task.signal };
    for (let node = area.parentElement; node; node = node.parentElement) {
      if (node instanceof HTMLDetailsElement) node.addEventListener("toggle", () => { if (!live()) clear(); }, options);
      if (node instanceof HTMLDialogElement) node.addEventListener("close", clear, options);
    }
    actions.disposed.addEventListener("abort", clear, options);
    read.disabled = true;
    hide.hidden = false;
    notice(status, tr("读取中…", "Loading…"));
    try {
      const result = await actions.inspect({ action: "mcp_resource_read", id: resource.id, confirmRead: true });
      if (current !== task || !live()) return;
      output.textContent = str(result.text);
      output.hidden = false;
      notice(status, "");
    } catch {
      if (current !== task) return;
      clear();
      notice(status, tr("无法安全预览，请刷新并核对资源。", "Unable to preview safely. Refresh and check the resource."));
    }
  }
  area.append(read, status, output, hide);
  return area;
}

function server(item: Wire, actions: PanelActions) {
  const panel = el("section", "subpanel stack stack--tight");
  panel.append(el("h4", "break", str(item.name)), note([labels.get(str(item.status)) || tr("状态未知", "Unknown status"),
    labels.get(str(item.authStatus))].filter(Boolean).join(" · ")));
  if (str(item.id) && typeof item.enabled === "boolean") {
    const description = str(item.origin) || tr("本地进程 · stdio", "Local process · stdio");
    const label = enableLabel(!item.enabled);
    const warning = item.enabled ? tr("已启动的程序可能继续运行。", "Already running programs may remain active.")
      : tr("Codex 可能启动已配置的本地程序或连接网络服务。请先核对启动配置。", "Codex may start configured programs or contact network services. Check the launch settings first.");
    panel.append(note(description), note(item.enabled ? tr("配置已启用", "Enabled in profile") : tr("配置已停用", "Disabled in profile")),
      button(label, () => {
        if (confirm(label + " · " + item.name + "?\n" + description + "\n" + profileWarning + "\n" + warning)) {
          actions.run("mcp_toggle", { id: item.id, enabled: !item.enabled, confirmProfile: true });
        }
      }, "small"));
    if (item.canLogin) panel.append(oauth(item, actions));
  }
  for (const [key, label] of [["tools", tr("工具", "Tools")], ["resources", tr("资源", "Resources")]]) {
    const rows = list(item[key]).map(object);
    const body = el("div", "stack stack--tight");
    for (const row of rows) {
      const entry = el("div", "break small");
      entry.append(el("bdi", "", [str(row.name), str(row.mimeType), row.template && tr("模板", "Template")].filter(Boolean).join(" · ")));
      if (str(row.description)) entry.append(note(str(row.description)));
      if (key === "resources" && !row.template && str(row.id)) entry.append(resourcePreview(item, row, actions));
      body.append(entry);
    }
    if (rows.length) panel.append(fold(label + " · " + rows.length, body));
    else panel.append(note(label + " · 0"));
  }
  if (item.truncated) panel.append(clipped());
  return panel;
}

function plugin(row: Wire, actions: PanelActions, marketplace: boolean) {
  const panel = el("section", "subpanel stack stack--tight");
  const heading = el("h4", "break", [str(row.name), str(row.version)].filter(Boolean).join(" · "));
  const origin = [str(row.market), labels.get(str(row.location)), labels.get(str(row.source))].filter(Boolean).join(" · ");
  const details = el("div", "stack stack--tight");
  const load = button(tr("查看详情", "Details"), () => void read(), "button--quiet small");
  function manage(operation: string, label: string, revision: string) {
    const warning = operation === "uninstall" ? tr("将删除本地插件缓存和该插件的用户设置，无法撤销。已授予的外部权限不会撤销。",
      "Deletes the local plugin cache and its profile settings. This cannot be undone. External authorizations remain active.")
      : operation === "disable" ? tr("已加载的工具可能继续运行。", "Already loaded tools may remain active.")
      : tr("仅继续你信任的本地插件。安装或启用可能启动第三方程序、运行钩子、联网下载或发起账号授权。请先核对插件文件。",
        "Check the package first. Installing or enabling a trusted local plugin may run third-party programs and hooks, download content or request account access.");
    return button(label, () => {
      if (confirm([label + " · " + heading.textContent + "?", origin, profileWarning, warning].join("\n"))) {
        actions.run("plugin_manage", { operation, id: row.id, marketplace, revision, confirmProfile: true });
      }
    }, "small");
  }
  async function read() {
    load.disabled = true;
    try {
      const result = await actions.inspect({ action: "plugin_read", id: row.id, marketplace });
      if (!panel.isConnected) return;
      details.replaceChildren();
      if (str(result.description) && result.description !== row.description) details.append(note(str(result.description)));
      for (const [key, label] of [["skills", tr("技能", "Skills")], ["hooks", tr("钩子", "Hooks")],
        ["apps", tr("应用", "Apps")], ["mcpServers", tr("MCP 服务", "MCP servers")],
        ["appTemplates", tr("应用模板", "App templates")], ["scheduledTasks", tr("计划任务", "Scheduled tasks")],
        ["capabilities", tr("能力", "Capabilities")], ["keywords", tr("关键词", "Keywords")]]) {
        const values = list(result[key]).map(str).filter(Boolean);
        if (values.length) details.append(note(label + " · " + values.join(", ")));
      }
      if (result.truncated) details.append(clipped());
      if (!details.childElementCount) details.append(note(tr("未列出组件。", "No components listed.")));
      const revision = str(result.revision);
      if (revision) {
        const controls = el("div", "row");
        if (row.installed) controls.append(manage(row.enabled ? "disable" : "enable", enableLabel(!row.enabled), revision),
          manage("uninstall", tr("卸载插件", "Uninstall plugin"), revision));
        else controls.append(manage("install", tr("安装插件", "Install plugin"), revision));
        details.append(note(profileWarning), controls);
      } else details.append(note(tr("此处仅可查看，请在本机 Codex 中管理此插件。", "Read-only here. Manage this plugin in local Codex.")));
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
  panel.append(heading);
  if (origin) panel.append(note(origin));
  const meta = [row.displayName !== row.name && str(row.displayName), str(row.developer), str(row.category)].filter(Boolean);
  if (meta.length) panel.append(note(meta.join(" · ")));
  panel.append(note([row.featured && tr("推荐", "Featured"), !row.installed ? tr("未安装", "Not installed")
    : row.sessionDisabled ? tr("本会话已停用", "Disabled in this session") : row.enabled ? tr("已启用", "Enabled") : tr("已停用", "Disabled"),
    labels.get(str(row.disabledReason)) || labels.get(str(row.availability)), labels.get(str(row.policy)),
    labels.get(str(row.authPolicy))].filter(Boolean).join(" · ")));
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
    typeof row.installed === "boolean" && (row.installed ? tr("已安装", "Installed") : tr("未安装", "Not installed")),
    typeof row.enabled === "boolean" && (row.enabled ? tr("已启用", "Enabled") : tr("停用", "Disabled")),
    typeof row.accessible === "boolean" && (row.accessible ? tr("可用", "Accessible") : tr("不可用", "Unavailable"))].filter(Boolean);
  if (status.length) panel.append(note(status.join(" · ")));
  if (str(row.description)) panel.append(note(str(row.description)));
  return panel;
}

function marketplaceSources(actions: PanelActions) {
  const noticeArea = note("");
  noticeArea.setAttribute("role", "status");
  const choices = el("div", "stack stack--tight");
  const scan = button(tr("检查本地市场", "Check local marketplaces"), () => void inspect(), "button--quiet small");
  async function inspect() {
    scan.disabled = true;
    choices.replaceChildren();
    notice(noticeArea, tr("正在核对目录和注册信息…", "Checking folders and registrations…"));
    try {
      const result = await actions.inspect({ action: "marketplace_sources" });
      if (!choices.isConnected || actions.disposed.aborted) return;
      const items = list(result.items).map(object);
      for (const item of items) {
        const adding = item.operation === "add";
        const entry = el("section", "subpanel stack stack--tight");
        const label = adding ? tr("注册本地市场", "Register marketplace") : tr("取消市场注册", "Unregister marketplace");
        const warning = adding ? tr("将把这个本地目录注册为持续更新的插件来源。只添加你信任的目录。此操作不会安装插件。",
          "This local folder becomes a live source of plugins. Register only a trusted folder. No plugin will be installed.")
          : tr("只清除此市场的用户配置项。源目录和缓存会保留。Codex 仍可能自动发现当前项目的市场。",
            "Only this profile entry will be cleared. Source files and caches are kept. Codex can still discover the current project's marketplace.");
        const plugins = list(item.plugins).map(str).join(", ");
        entry.append(el("h4", "break", str(item.name)), el("code", "break small", str(item.folder)), note(plugins),
          button(label, () => {
            if (confirm([label + " · " + item.name + "?", actions.cwd, str(item.folder), plugins, profileWarning, warning].join("\n"))) {
              actions.run("marketplace_change", { id: item.id, operation: item.operation, confirmProfile: true });
            }
          }, "small"));
        choices.append(entry);
      }
      notice(noticeArea, items.length ? "" : tr("未找到可管理的本地市场。", "No eligible local marketplaces found."));
      if (result.truncated) choices.append(note(tr("部分目录已跳过。请检查权限、已安装插件和同名来源，或直接打开市场目录。",
        "Some folders were skipped. Check permissions, installed plugins and duplicate names, or open the marketplace folder directly.")));
    } catch (error) { notice(noticeArea, errorText(error)); }
    finally { scan.disabled = false; }
  }
  return section("marketplace-sources", tr("本地市场注册", "Local marketplace registrations"),
    note(actions.cwd), note(tr("检查当前目录及两级子目录中的本地插件市场。注册会影响所有使用此配置的会话。取消注册前请先卸载该市场的插件。",
      "Check the current folder and two levels of subfolders. Registration affects all sessions using this profile. Uninstall this marketplace’s plugins before unregistering.")),
    scan, noticeArea, choices);
}

export function resourceGroup(kind: "plugins" | "marketplace" | "mcp" | "apps" | "experimental" | "providers" | "profiles" | "layers" | "warnings" | "hooks", label: string, actions: PanelActions, local = false) {
  const body = el("div", "provider-list stack stack--tight");
  const feedback = note("");
  feedback.setAttribute("role", "status");
  const refresh = button(tr("刷新", "Refresh"), () => void load(), "button--quiet small");
  const group = section(kind, label, feedback, body, refresh);
  const plugins = kind === "plugins" || kind === "marketplace";
  const search = el("input");
  search.type = "search";
  search.name = kind + "-search";
  const more = button("", () => void load(true), "button--quiet small");
  more.hidden = true;
  const entries = new Map<string, { text: string; node: HTMLElement }>();
  let total = 0;
  if (plugins) {
    if (kind === "marketplace") feedback.before(note(tr(
      "列出 Codex 已发现的本地市场和缓存。打开详情后可管理符合条件的本地包。Git、npm 和远程包请在本机 Codex 中安装。",
      "Browse local marketplaces and cached catalogs discovered by Codex. Open details to manage eligible local packages. Use local Codex to install Git, npm and remote packages.")));
    if (kind === "marketplace" && local) feedback.before(marketplaceSources(actions));
    feedback.before(field(tr("搜索已加载的插件和市场", "Search loaded plugins and marketplaces"), search));
    refresh.before(more);
    search.addEventListener("input", filter);
  }
  if (kind === "experimental") {
    feedback.before(note(tr("按名称、说明、阶段或状态搜索。运行时开关会影响此 Codex 服务的所有会话。其余功能请在本机 Codex 核对。",
      "Search by name, description, stage or status. Runtime switches affect every session on this Codex server. Check other features in local Codex.")),
      field(tr("搜索功能", "Search features"), search));
    search.addEventListener("input", filter);
  }
  if (kind === "providers") feedback.before(note(tr(
    "图像生成和网页搜索是默认提供商声明的能力。只有能核实来源和认证方式的已配置网关可切换。切换前请核对网关地址。",
    "Image generation and web search are capabilities reported for the default provider. Switching requires verified configured gateways. Check the destination first.")));
  if (kind === "layers") feedback.before(note(tr(
    "按优先级从高到低列出配置层及常用设置名称。会话临时设置可能另有覆盖。配置值和路径已隐藏。",
    "Layers and common setting names in descending priority. Session overrides may apply. Values and paths are hidden.")));
  let loaded = false;
  function filter() {
    const term = search.value.trim().toLowerCase();
    let count = 0;
    for (const { node, text } of entries.values()) {
      node.hidden = !text.includes(term);
      if (!node.hidden) count++;
    }
    if (kind === "experimental") {
      notice(feedback, tr("匹配功能 · ", "Matching features · ") + count + "/" + entries.size);
      return;
    }
    more.hidden = entries.size >= total;
    more.textContent = tr("加载更多插件", "Load more plugins") + " · " + entries.size + "/" + total;
    notice(feedback, total ? (term ? tr("匹配插件 · ", "Matching plugins · ") : tr("已加载 · ", "Loaded · ")) + count + "/" + total
      : tr("没有条目。", "No entries."));
  }
  async function load(append = false) {
    if (!group.isConnected || refresh.disabled) return;
    refresh.disabled = more.disabled = true;
    notice(feedback, tr("读取中…", "Loading…"));
    try {
      const result = await actions.inspect({ action: "resources", kind, ...(append && { offset: entries.size }) });
      if (!group.isConnected) return;
      const rows = list(result.items).map(object);
      if (plugins) {
        if (append && (!rows.length || total !== result.total || rows.some(row => entries.has(str(row.id))))) {
          throw new Error(tr("插件清单已变化，请刷新。", "Plugins changed. Refresh to continue."));
        }
        if (!append) entries.clear();
        total = num(result.total) ?? rows.length;
        for (const row of rows) {
          const node = plugin(row, actions, kind === "marketplace");
          entries.set(str(row.id), { text: node.textContent.toLowerCase(), node });
        }
        body.replaceChildren(...Array.from(entries.values(), entry => entry.node));
        filter();
      } else if (kind === "experimental") {
        entries.clear();
        for (const row of rows) {
          const node = feature(row, actions);
          entries.set(str(row.key), { node, text: node.textContent.toLowerCase() });
        }
        body.replaceChildren(...Array.from(entries.values(), entry => entry.node));
        filter();
      } else {
        body.replaceChildren(...(kind === "warnings" ? warnings(result) : kind === "hooks" ? hooks(result) :
          rows.map(row => kind === "mcp" ? server(row, actions) : kind === "providers" ? provider(row, actions)
            : summary(kind === "layers" ? { ...row, name: layerNames.get(str(row.name)) } : row))));
        notice(feedback, rows.length ? "" : tr("没有条目。", "No entries."));
      }
      if (result.truncated && more.hidden) body.append(clipped());
      loaded = true;
    } catch (error) {
      if (!append) {
        body.replaceChildren();
        entries.clear();
      }
      more.hidden = true;
      notice(feedback, errorText(error));
    } finally { refresh.disabled = more.disabled = false; }
  }
  group.addEventListener("toggle", () => { if (group.open && !loaded) void load(); });
  return group;
}
