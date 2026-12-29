import { sessionPath, type Api } from "./api.ts";
import { byId, button, el, errorText, field, fold, notice, option, str, type Wire } from "./dom.ts";
import { tr } from "./locale.ts";

export type WorkspaceAction = "authorize" | "new" | "history" | "continue";

export type PanelActions = {
  cwd: string;
  disposed: AbortSignal;
  threadTool: (input: Wire) => Promise<Wire>;
  changes: (path?: string) => Promise<Wire>;
  worktrees: (input: Wire) => Promise<Wire>;
  openWorkspace: (action: WorkspaceAction, cwd: string) => Promise<void>;
  inspect: (input: Wire, signal?: AbortSignal) => Promise<Wire>;
  save: (settings: Wire) => void;
  run: (action: string, fields?: Wire) => void;
  draft: (text: string) => void;
};

export function choice(label: string, name: string, current: string, options: readonly (readonly [string, string])[]) {
  const select = el("select");
  select.name = name;
  if (!options.some(([id]) => id === current)) {
    const fallback = option(current || tr("未报告", "Not reported"), current);
    fallback.disabled = true;
    select.append(fallback);
  }
  for (const [id, title] of options) select.append(option(title, id));
  select.value = current;
  return field(label, select);
}

export function section(key: string, label: string, ...content: HTMLElement[]) {
  const node = fold(label, ...content);
  node.classList.add("metric-breakdown");
  node.dataset.panel = key;
  return node;
}

export function bindProviderPanel(api: Api, providerControls: (state: Wire, actions: PanelActions) => HTMLElement[],
  openWorkspace: (id: string, action: WorkspaceAction, cwd: string) => Promise<void>) {
  const panel = byId("provider-panel", HTMLElement);
  const body = el("fieldset", "stack stack--tight");
  const status = el("p", "small muted");
  status.setAttribute("role", "status");
  const receipt = el("div", "stack stack--tight");
  const refresh = button(tr("刷新", "Refresh"), () => void load(), "button--quiet small");
  panel.querySelector("header")!.append(refresh);
  panel.append(status, receipt, body);
  let active: { id: string; cwd: string; changed: () => void; draft: (text: string) => void } | undefined;
  let read: AbortController | undefined;
  let controls: AbortController | undefined;
  let focusPanel: string | undefined;

  function clearReceipt() {
    const link = receipt.querySelector("a");
    if (link) URL.revokeObjectURL(link.href);
    receipt.replaceChildren();
  }

  function report(message: string, error = false) {
    status.classList.toggle("error", error);
    notice(status, message);
  }

  async function load(endpoint?: "settings" | "actions", input?: Wire) {
    const owner = active;
    if (!owner || refresh.disabled) return;
    const path = sessionPath(owner.id) + "/provider";
    const opened = new Set([...body.querySelectorAll<HTMLDetailsElement>("details[open]")].map(item => item.dataset.panel));
    const searches = new Map([...body.querySelectorAll<HTMLInputElement>('input[type="search"][name]')].map(node => [node.name, node.value]));
    const focused = document.activeElement;
    const fieldName = focused instanceof HTMLInputElement || focused instanceof HTMLSelectElement ? focused.name : "";
    const shouldFocus = body.contains(focused);
    refresh.disabled = body.disabled = true;
    body.setAttribute("aria-busy", "true");
    clearReceipt();
    report(endpoint ? tr("操作中…", "Working…") : tr("正在读取设置…", "Loading settings…"));
    let confirmed = false;
    try {
      if (endpoint) {
        const result = await api.request(path + "-" + endpoint, input, AbortSignal.timeout(100_000));
        confirmed = true;
        if (active !== owner) return;
        if (input?.action === "export_markdown") {
          const markdown = str(result.markdown);
          if (!markdown) throw new Error(tr("未收到对话正文。", "No conversation text was returned."));
          const file = el("a", "break", tr("下载 Markdown", "Download Markdown"));
          file.download = "codex-session.md";
          file.href = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
          receipt.append(file);
          file.click();
          report(tr("已生成导出文件。", "Export ready."));
          return;
        }
        if (input?.action === "plugin_manage" && result.authCount) {
          receipt.append(el("p", "small break", tr("请在本机 Codex 中完成应用授权 · ", "Finish app authorization in local Codex · ") + result.authCount));
        }
        owner.changed();
      }
      read = new AbortController();
      const state = await api.request(path, undefined, AbortSignal.any([read.signal, AbortSignal.timeout(40_000)]));
      if (active !== owner) return;
      controls?.abort();
      controls = new AbortController();
      const actions: PanelActions = {
        cwd: owner.cwd,
        disposed: controls.signal,
        threadTool: input => api.request(sessionPath(owner.id) + "/thread-tools", input,
          AbortSignal.timeout(input.action === "sample" ? 175_000 : 20_000)),
        changes: path => api.request(sessionPath(owner.id) + "/changes", { path }, AbortSignal.timeout(15_000)),
        worktrees: input => api.request(sessionPath(owner.id) + "/worktrees", input, AbortSignal.timeout(50_000)),
        openWorkspace: (action, cwd) => openWorkspace(owner.id, action, cwd),
        inspect: (input, signal) => {
          const timeout = AbortSignal.timeout(input.action === "report" ? 60_000 : 30_000);
          return api.request(path + "-actions", input, signal ? AbortSignal.any([signal, timeout]) : timeout);
        },
        save: data => void load("settings", data),
        run: (action, fields) => void load("actions", { action, ...fields }),
        draft: owner.draft,
      };
      const sections = providerControls(state, actions);
      const firstLoad = !body.childElementCount;
      const edits = new Map([...body.querySelectorAll<HTMLElement>("[data-panel][data-editing]")]
        .map(part => [part.dataset.panel, part]));
      body.replaceChildren(...sections.map(part => edits.get(part.dataset.panel) ?? part));
      for (const search of body.querySelectorAll<HTMLInputElement>('input[type="search"][name]')) {
        const value = searches.get(search.name);
        if (value) {
          search.value = value;
          search.dispatchEvent(new Event("input"));
        }
      }
      for (const part of body.querySelectorAll<HTMLDetailsElement>("details")) {
        part.open = opened.has(part.dataset.panel) || Boolean(focusPanel && (focusPanel === part.dataset.panel || part.querySelector('[data-panel="' + CSS.escape(focusPanel) + '"]')))
          || (firstLoad && !focusPanel && part === body.querySelector("details"));
      }
      report(confirmed && input?.action === "skill_toggle" ? tr("技能配置已保存，请新建会话使用更改。", "Skill settings saved. Start a new session to apply changes.")
        : confirmed && input?.action === "plugin_manage" ? tr("插件配置已保存。已加载的会话可能需要重开。", "Plugin settings saved. Loaded sessions may need to be reopened.")
        : confirmed && input?.action === "project_change" ? tr("Codex 项目与分区已更新。", "Codex projects and sections updated.")
        : confirmed && input?.action === "marketplace_change" ? input.operation === "add"
          ? tr("本地市场已注册。", "Local marketplace registered.")
          : tr("已取消注册，源目录和缓存已保留。", "Marketplace unregistered. Source files and caches kept.")
        : confirmed && input?.action === "mcp_toggle" ? tr("MCP 配置已保存。请核对状态，必要时重新加载 MCP。", "MCP settings saved. Check the status and reload MCP if needed.")
        : confirmed && input?.action === "experimental_toggle" ? tr("运行时设置已更新。重启 Codex 后恢复原配置。", "Runtime settings updated. Restart Codex to restore configured values.")
        : confirmed && input?.action === "provider_default" ? tr("新会话的默认提供商已更新。当前会话保持原样。", "Default provider updated for new sessions. This session is unchanged.")
        : confirmed && input?.action === "import_project" ? tr("项目资源已导入。可重新检查来源查看记录。", "Project resources imported. Check the source again to view history.")
        : confirmed ? tr("操作已确认。", "Confirmed.") : "");
    } catch (error) {
      if (active !== owner) return;
      report((confirmed ? tr("操作已确认，刷新失败。", "Confirmed. Refresh failed. ") : "") + errorText(error), true);
    } finally {
      if (active === owner) {
        read = undefined;
        refresh.disabled = body.disabled = false;
        body.removeAttribute("aria-busy");
        const section = [...body.querySelectorAll<HTMLDetailsElement>("details")].find(part => part.dataset.panel === focusPanel);
        if (section) section.querySelector("summary")?.focus();
        else if (shouldFocus) (fieldName ? [...body.querySelectorAll<HTMLElement>("[name]")].find(node => node.getAttribute("name") === fieldName) ?? refresh : refresh).focus({ preventScroll: true });
        focusPanel = undefined;
      }
    }
  }

  function reset() {
    active = undefined;
    controls?.abort();
    controls = undefined;
    read?.abort();
    read = undefined;
    refresh.disabled = body.disabled = false;
    clearReceipt();
    body.replaceChildren();
    panel.hidden = true;
  }
  function show(id: string, cwd: string, changed: () => void, draft: (text: string) => void, target?: string, reload = false) {
    if (active?.id === id) {
      if (target || (reload && !body.contains(document.activeElement))) {
        focusPanel = target;
        void load();
      }
      return;
    }
    reset();
    active = { id, cwd, changed, draft };
    focusPanel = target;
    panel.hidden = false;
    void load();
  }
  return { show, reset };
}
