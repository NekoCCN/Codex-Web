import { expandTemplate } from "../plugin-template.ts";
import { parseSession, RequestError, type Api, type Session } from "./api.ts";
import { button, el, errorText, field, list, notice, num, object, option, str, type Wire } from "./dom.ts";
import { tr } from "./locale.ts";
import type { PeerPalette } from "../peer-theme.ts";
import { palettePreview, verifiedPalette } from "./pi-palette.ts";

const kinds = new Map([
  ["skill", tr("技能", "Skills")], ["prompt", tr("模板", "Templates")], ["mcp", "MCP"],
  ["hook", tr("钩子", "Hooks")], ["app", tr("应用", "Apps")], ["extension", tr("扩展", "Extensions")],
  ["theme", tr("主题", "Themes")],
]);
const reasons = new Map([
  ["native", tr("需要原生运行时", "Requires native runtime")],
  ["policy", tr("已停用或有限制", "Disabled or restricted")],
  ["credentials", tr("需要原生连接配置", "Requires native connection settings")],
]);
const hint = (text: string) => el("p", "small muted break", text);
const invocation = (row: Wire) => (row.kind === "skill" ? "$" : row.kind === "prompt" ? "/" : "") + str(row.alias);

export function openPluginBridge(api: Api, dialog: HTMLDialogElement, session: Session, peer: string,
  insert: (text: string) => boolean, open: (session: Session) => void, openMcp: () => void,
  applyPalette: (palette: PeerPalette) => boolean) {
  if (dialog.open) return;
  const content = dialog.querySelector<HTMLElement>(".bridge-content")!;
  const generation = api.authGeneration;
  let request: AbortController | undefined;
  const selected = new Map<string, Wire>();
  const search = el("input");
  search.type = "search";
  search.maxLength = 120;
  search.placeholder = tr("搜索名称、包或说明", "Search names or packages");
  search.setAttribute("aria-label", search.placeholder);
  const filter = el("select");
  filter.setAttribute("aria-label", tr("资源类型", "Resource type"));
  for (const key of ["", "skill", "prompt", "mcp", "theme", "native"]) {
    filter.append(option(kinds.get(key) ?? (key ? tr("原生专属", "Native only") : tr("全部类型", "All types")), key));
  }
  const query = el("form", "row bridge-filters");
  const find = el("button", "button", tr("搜索", "Search"));
  find.type = "submit";
  query.append(search, filter, find);
  const message = el("p", "small muted break");
  message.setAttribute("role", "status");
  const results = el("div", "bridge-results");
  const footer = el("footer", "row row--between");
  const main = el("div", "stack stack--tight");
  main.append(hint(tr("只读扫描本机 " + peer + " 资源。可添加到草稿、在新会话中加载资源，或为此浏览器选择配色。",
    "Browse local " + peer + " resources. Add text to your draft, load resources in a new session or choose a browser palette.")), query, results, footer);
  const detail = el("div", "stack stack--tight");
  detail.hidden = true;
  content.replaceChildren(message, main, detail);

  async function run(input: Wire, apply: (data: Wire) => void) {
    request?.abort();
    const controller = request = new AbortController();
    const current = () => !controller.signal.aborted && dialog.open && generation === api.authGeneration;
    notice(message, input.action === "start" ? tr("正在启动新会话…", "Starting session…") : tr("正在读取…", "Loading…"));
    try {
      const data = await api.request("/api/plugin-bridge", { sessionId: session.id, ...input }, controller.signal);
      if (!current()) return;
      notice(message);
      apply(data);
    } catch (error) {
      if (!current()) return;
      const code = error instanceof RequestError ? error.code : "";
      notice(message, code === "plugin_local_only" ? tr("请在本机直连独立工作台使用此功能。", "Use a direct local, standalone workbench.")
        : code === "plugin_changed" ? tr("资源已变化，请返回列表并刷新。", "Resources changed. Return to the list and refresh.")
          : code === "plugin_conflict" ? tr("存在重名资源，请更改选择或改用草稿。", "Name conflict. Change your selection or use the draft.")
            : errorText(error));
    }
  }

  function show(...nodes: HTMLElement[]) {
    detail.replaceChildren(...nodes);
    detail.hidden = false;
    main.hidden = true;
    dialog.scrollTop = 0;
    detail.querySelector("button")?.focus();
  }
  function back(origin: HTMLElement) {
    return button(tr("返回列表", "Back to list"), () => {
      request?.abort();
      notice(message);
      detail.hidden = true;
      detail.replaceChildren();
      main.hidden = false;
      origin.focus();
    }, "button--quiet");
  }
  function preview(row: Wire, origin: HTMLElement) {
    void run({ action: "preview", id: row.id }, data => {
      const item = object(data.item);
      const heading = el("h3", "break", str(row.name));
      if (row.kind === "theme") {
        const palette = verifiedPalette(item.palette);
        if (!palette || item.id !== row.id || item.kind !== "theme") {
          notice(message, tr("无法读取主题配色。", "Cannot read the theme colors."));
          return;
        }
        const apply = button(tr("应用到此浏览器", "Apply to this browser"), () => {
          apply.disabled = true;
          void run({ action: "preview", id: row.id }, payload => {
            const latest = object(payload.item);
            const verified = verifiedPalette(latest.palette);
            if (latest.kind !== "theme" || latest.id !== item.id || !verified || JSON.stringify(verified) !== JSON.stringify(palette)) {
              notice(message, tr("主题已变化，请重新预览。", "Theme changed. Preview again."));
              return;
            }
            notice(message, applyPalette(verified)
              ? tr("已应用 Pi 配色。可在「外观与语言」恢复内置配色。", "Pi palette applied. Reset it in Appearance and language.")
              : tr("浏览器无法保存，配色仅在本页生效。", "Storage unavailable. Palette applied to this page only."));
          }).finally(() => { apply.disabled = false; });
        }, "button--primary");
        show(back(origin), heading, hint(str(row.from)),
          hint(tr("这是适配 Web 明暗背景的近似配色。仅保存在此浏览器，不更改账号、终端设置或会话。",
            "Approximate Web colors for light and dark backgrounds. Saved in this browser only. Account, terminal and session settings stay unchanged.")),
          palettePreview(palette), apply);
        return;
      }
      const body = str(item.body);
      const text = el("pre", "bridge-text", body || str(item.url));
      text.tabIndex = 0;
      const args = el("input");
      args.maxLength = 2000;
      args.placeholder = tr('示例： "API 变更" 测试', 'Example: "API changes" tests');
      const add = button(tr("追加到草稿", "Append to draft"), () => {
        if (!text.textContent || !insert(text.textContent)) {
          notice(message, tr("当前草稿无法追加，请手动复制。", "Cannot append to the current draft. Copy the text manually."));
        }
      }, "button--primary");
      const update = () => {
        try { text.textContent = expandTemplate(body, args.value); add.disabled = !text.textContent; }
        catch { text.textContent = tr("展开的模板过长。", "Expanded template is too long."); add.disabled = true; }
      };
      const fields: HTMLElement[] = [];
      if (row.kind === "prompt") {
        args.addEventListener("input", update);
        fields.push(field(tr("模板参数", "Template arguments"), args));
        update();
      }
      const links = list(item.references).map(ref => {
        const content = el("pre", "bridge-text");
        content.hidden = true;
        content.tabIndex = 0;
        const view = button(str(ref), () => {
          if (content.textContent) { content.hidden = !content.hidden; return; }
          void run({ action: "preview", id: row.id, reference: ref }, data => {
            content.textContent = str(data.text);
            content.hidden = false;
          });
        });
        return [view, content];
      });
      show(back(origin), heading, hint(str(row.from)), ...fields, text, ...links.flat(),
        ...(body ? [hint(tr("先核对正文。追加不会自动发送。", "Review the content first. Appending does not send it.")), add]
          : [hint(tr("仅在确认新建会话后连接。", "Connects only after you confirm a new session."))]));
    });
  }

  const next = button("", () => {
    const rows = el("div", "bridge-results");
    const useCodex = el("input");
    useCodex.type = "checkbox";
    const confirmation = el("label", "bridge-select small");
    confirmation.append(useCodex, el("span", "break", tr("同意采用 Codex 的工具可见性设置。Pi 中需要搜索或通过代码调用的工具在这里可能直接可用。",
      "Use Codex tool visibility. Tools that require search or code in Pi may be available directly here.")));
    const create = button(tr("确认并新建会话", "Confirm and start session"), () => {
      create.disabled = true;
      useCodex.disabled = true;
      cancel.disabled = true;
      void run({ action: "start", ids: [...selected.keys()], confirmed: true, useCodexExposure: useCodex.checked || undefined }, data => {
        const created = parseSession(data.session);
        if (!created || created.cwd !== session.cwd) throw new Error(tr("未收到新会话。", "No new session was returned."));
        dialog.close();
        open(created);
      }).finally(() => { useCodex.disabled = create.disabled = cancel.disabled = false; });
    }, "button--primary");
    const hasMcp = [...selected.values()].some(row => row.kind === "mcp");
    if (hasMcp) {
      create.disabled = true;
      useCodex.addEventListener("change", () => { create.disabled = !useCodex.checked; });
    }
    for (const row of selected.values()) {
      const line = el("div", "bridge-row");
      line.append(el("strong", "break", invocation(row)), hint([row.from, row.kind === "mcp" && row.url].filter(Boolean).join(" · ")));
      if (row.exposure) line.append(hint("Pi · " + str(row.exposure)));
      if (row.explicitOnly) line.append(hint(tr("仅手动调用", "Explicit invocation only")));
      if (list(row.references).length) line.append(hint(list(row.references).join(" · ")));
      rows.append(line);
    }
    const cancel = back(next);
    show(cancel, el("h3", "", tr("核对本次加载", "Review selection")), hint(session.cwd), rows,
      hint(tr("仅用于这次新会话。仅载入技能和模板正文及列出的说明文件，不复制脚本或登录信息。会话关闭后需重新选择。",
        "For this new session only. Loads Markdown and listed text references only. Scripts and logins stay in place. Re-select after closing.")),
      hint(tr("只加载你信任的内容。选中的 MCP 端点将由本机 CLI 连接，调用工具可能发送会话数据。",
        "Load only trusted content. The local CLI connects to selected MCP endpoints. Tool calls may transmit session data.")),
      ...(hasMcp ? [confirmation] : []), create);
  }, "button--primary");
  const reset = button(tr("清空选择", "Clear"), () => {
    selected.clear();
    for (const check of results.querySelectorAll("input")) check.checked = false;
    count();
  }, "button--quiet");
  function count() {
    next.textContent = tr("核对选择", "Review") + " · " + selected.size;
    next.disabled = !selected.size;
    reset.disabled = !selected.size;
  }
  const navigation = el("div", "row");
  const actions = el("div", "row");
  actions.append(reset, next);
  footer.append(navigation, actions);
  count();
  function load(offset = 0) {
    const searchText = search.value.trim(), kind = filter.value;
    actions.hidden = kind === "theme" && !selected.size;
    results.replaceChildren();
    navigation.replaceChildren();
    void run({ action: "list", offset, kind, search: searchText }, data => {
      const total = num(data.total) ?? 0;
      const rows = list(data.items).map(object);
      if (data.incomplete === true) notice(message, tr("部分资源因格式、路径或大小限制已跳过。", "Some resources were skipped due to format, path or size limits."));
      if (!rows.length) results.append(hint(searchText || kind ? tr("没有匹配项。", "No matching resources.")
        : tr("没有找到可读取的 " + peer + " 资源。请检查本机用户目录。", "No readable " + peer + " resources found. Check the local profile.")));
      for (const row of rows) {
        const id = str(row.id);
        const line = el("div", "bridge-row");
        const label = el("label", "bridge-select");
        const check = el("input");
        check.type = "checkbox";
        check.disabled = !row.alias;
        check.checked = selected.has(id);
        check.setAttribute("aria-label", str(row.name));
        check.addEventListener("change", () => {
          if (check.checked && selected.size >= 24) {
            check.checked = false;
            notice(message, tr("每次最多加载 24 项。", "Select up to 24 resources."));
            return;
          }
          if (check.checked) selected.set(id, row);
          else selected.delete(id);
          count();
        });
        const name = el("div", "stack stack--tight");
        const title = el("div", "row");
        title.append(el("span", "bridge-kind", kinds.get(str(row.kind))), el("strong", "break", str(row.name)));
        const availability = row.kind === "theme"
          ? (row.preview ? tr("浏览器配色", "Browser palette") : tr("无法转换此主题", "Unsupported theme"))
          : row.alias ? invocation(row) : reasons.get(str(row.reason));
        name.append(title, hint([row.from, availability].filter(Boolean).join(" · ")));
        if (row.exposure) name.append(hint("Pi · " + str(row.exposure)));
        if (row.explicitOnly) name.append(hint(tr("仅手动调用", "Explicit invocation only")));
        if (row.description) name.append(hint(str(row.description)));
        if (row.local) {
          name.append(hint(row.local === "disabled" ? tr("本机同名服务已停用", "Local namesake disabled")
            : row.local === "target" ? tr("本机已配置同名、同目标服务，身份和权限以本机为准。", "Same name and target configured locally. Local credentials and permissions apply.")
              : tr("本机有同名服务，连接配置不同。", "A local server has the same name with different settings.")));
        }
        const refs = list(row.references).length;
        if (refs) name.append(hint(tr("附带说明文件", "Reference files") + " · " + refs));
        if (row.kind === "theme") line.append(name);
        else { label.append(check, name); line.append(label); }
        if (row.preview) {
          const view = button(tr("预览", "Preview"), () => preview(row, view));
          view.setAttribute("aria-label", view.textContent + " " + str(row.name));
          line.append(view);
        }
        if (row.local) line.append(button(tr("本机 MCP", "Local MCP"), () => {
          dialog.close();
          openMcp();
        }));
        results.append(line);
      }
      results.scrollTop = 0;
      if (offset) navigation.append(button(tr("上一页", "Previous"), () => load(Math.max(0, offset - 48))));
      navigation.append(hint(total ? (offset + 1) + "–" + (offset + rows.length) + " / " + total : "0"));
      if (offset + rows.length < total) navigation.append(button(tr("下一页", "Next"), () => load(offset + rows.length)));
    });
  }
  query.onsubmit = event => { event.preventDefault(); load(); };
  filter.onchange = () => load();
  search.oninput = () => { if (!search.value) load(); };
  dialog.addEventListener("close", () => {
    request?.abort();
    if (!dialog.open) content.replaceChildren();
  }, { once: true });
  dialog.showModal();
  search.focus();
  load();
}
