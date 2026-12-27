import { RequestError, sessionPath, type Api } from "./api.ts";
import { button, byId, el, errorText, field, list, notice, object, option, str, type Wire } from "./dom.ts";
import { tr } from "./locale.ts";

const failures: Record<string, string> = {
  duplicate_prompt: tr("名称已存在，请换一个。", "This name is already in use."),
  prompt_not_found: tr("提示词已被移除，请刷新列表。", "This prompt was removed. Refresh the list."),
  prompt_too_large: tr("正文过长，请缩短后再保存。", "Shorten the prompt before saving."),
  prompt_limit: tr("最多可保存 64 条。", "You can save up to 64 prompts."),
  invalid_prompt: tr("请输入有效的名称和正文。", "Enter a valid name and prompt."),
};
const schedule = (mode: string) => mode === "always" ? tr("每次普通发送", "Every normal message")
  : tr("会话开始与压缩后", "At session start and after compaction");

export function openPromptLibrary(api: Api, dialog: HTMLDialogElement, id: string, current: () => boolean,
  draft: (text: string) => boolean, presets: boolean) {
  const slot = byId("prompt-library-slot", HTMLElement);
  const cancel = new AbortController();
  const status = el("p", "notice small");
  status.setAttribute("role", "status");
  const body = el("fieldset", "stack stack--tight");
  const hint = el("p", "small muted", tr("本工作台的所有会话共用。启用的提示词会随普通消息发给模型，不影响命令或排队消息。",
    "Shared across this workbench. Enabled prompts are sent to the model with normal messages, never commands or queued messages."));
  const webHint = hint.textContent;
  const terminal = tr("Codex 终端预设", "Codex terminal presets");
  slot.className = "stack stack--tight";
  slot.replaceChildren(hint, status, body);
  const active = () => !cancel.signal.aborted && dialog.open && current();
  const report = (text = "", error = false) => {
    status.classList.toggle("error", error);
    notice(status, text);
  };
  let pending = false;
  async function request(input: Wire, then: (result: Wire) => void) {
    if (!active() || pending) return;
    pending = body.disabled = true;
    body.setAttribute("aria-busy", "true");
    report(tr("处理中…", "Working…"));
    const native = input.action === "presets" || input.action === "preset_change";
    let data: Wire;
    try {
      data = native ? await api.request(sessionPath(id) + "/provider-actions", input, cancel.signal)
        : await api.request(sessionPath(id) + "/extra", { surface: "prompts", input }, cancel.signal);
    } catch (error) {
      const code = error instanceof RequestError ? error.code : "";
      if (active()) report(!native ? errorText(error)
        : code === "local_only" ? tr("终端预设仅限本机直连独立工作台。", "Terminal presets require a direct local, standalone workbench.")
        : code === "resource_changed" ? tr("配置已变化或无法单独修改，请刷新核对。", "Configuration changed or cannot be edited separately. Refresh and review.")
        : code === "resource_unconfirmed" ? tr("未收到保存确认，请刷新后核对。", "Save unconfirmed. Refresh and verify.")
        : errorText(error), true);
      return;
    } finally {
      pending = body.disabled = false;
      body.removeAttribute("aria-busy");
    }
    if (!active()) return;
    if (native) { report(); then(data); return; }
    if (data.ok !== true) {
      report(failures[str(data.code)] || tr("无法完成操作，请刷新后重试。", "Refresh the list and try again."), true);
      if (!body.childElementCount) body.append(button(tr("重试", "Retry"), showList));
      return;
    }
    report();
    then(object(data.result));
  }

  function editor(saved?: Wire) {
    const form = el("form", "stack");
    const name = el("input"), text = el("textarea"), mode = el("select"), enabled = el("input");
    name.name = "name";
    name.autocomplete = "off";
    name.required = text.required = true;
    name.maxLength = 256;
    name.value = str(saved?.name);
    text.name = "text";
    text.rows = 7;
    text.maxLength = 32768;
    text.value = str(saved?.text);
    mode.name = "mode";
    for (const value of ["start-and-compact", "always"]) mode.append(option(schedule(value), value));
    mode.value = str(saved?.mode) || "start-and-compact";
    enabled.type = "checkbox";
    enabled.name = "enabled";
    enabled.checked = saved?.enabled === true;
    const check = el("label", "row small");
    check.append(enabled, tr("自动附加到普通消息", "Automatically include in normal messages"));
    const footer = el("div", "row");
    const save = el("button", "button button--primary", tr("保存", "Save"));
    save.type = "submit";
    footer.append(save, button(tr("取消", "Cancel"), showList));
    if (saved) footer.append(button(tr("删除", "Delete"), () => {
      if (confirm(tr("永久删除这条提示词？", "Permanently delete this prompt?"))) {
        void request({ action: "remove", name: saved.name, confirm: true }, showList);
      }
    }, "button--danger"));
    form.append(field(tr("名称", "Name"), name), field(tr("正文", "Prompt"), text),
      field(tr("发送时机", "When to include"), mode), check, footer);
    form.addEventListener("submit", event => {
      event.preventDefault();
      if (!name.value.trim() || !text.value.trim()) { report(failures.invalid_prompt!, true); return; }
      const settings = { text: text.value, enabled: enabled.checked, mode: mode.value };
      void request(saved ? { ...settings, action: "update", name: saved.name, nextName: name.value.trim() }
        : { ...settings, action: "add", name: name.value.trim() }, showList);
    });
    report();
    body.replaceChildren(form);
    name.focus();
  }

  function showPresets() {
    hint.textContent = tr("Codex 终端预设保存在个人配置中。选择编号查看或编辑。插入草稿后需手动发送。",
      "Codex terminal presets are saved in your profile. Choose a slot to review or edit. Drafts are never sent automatically.");
    const header = el("div", "row");
    header.append(button(tr("工作台提示词", "Web prompts"), showList), button(tr("刷新", "Refresh"), showPresets));
    body.replaceChildren(header);
    void request({ action: "presets" }, result => {
      const items = list(result.items).map(object);
      const revision = str(result.revision);
      for (const slot of "1234567890") {
        const item = items.find(row => row.slot === slot);
        const caption = item ? str(item.label) || tr("未命名预设", "Untitled preset") : tr("空位", "Empty");
        const choose = button(slot + " · " + caption, () => {
          void request({ action: "presets", slot, revision }, data => editPreset(slot, revision, data.value));
        }, item ? "break" : "button--quiet");
        choose.dataset.preset = slot;
        body.append(choose);
      }
      header.querySelector("button")?.focus();
    });
  }

  function editPreset(slot: string, revision: string, saved: unknown) {
    const label = el("input"), input = el("textarea"), size = el("p", "small muted numerical");
    label.name = "label";
    label.maxLength = 256;
    label.value = str(object(saved).label);
    input.name = "input";
    input.maxLength = 8000;
    input.rows = 7;
    input.value = str(object(saved).input);
    const change = (value: Wire | null) => {
      const action = value ? tr("保存", "Save") : tr("删除", "Delete");
      if (confirm(action + " · " + terminal + " " + slot + "\n" + tr("写入 Codex 用户配置，影响使用此配置的终端。", "Updates the Codex profile used by your terminals."))) {
        void request({ action: "preset_change", slot, revision, value, confirmProfile: true }, showPresets);
      }
    };
    const save = button(tr("保存", "Save"), () => change({ input: input.value, label: label.value.trim() || undefined }), "button--primary");
    const insert = button(tr("插入草稿", "Insert into draft"), () => {
      if (draft(input.value)) dialog.close("insert");
      else report(tr("无法插入，请检查草稿长度或命令。", "Check the draft length or clear its command."), true);
    });
    const update = () => {
      const bytes = new TextEncoder().encode(input.value).length;
      const shell = input.value.trimStart().startsWith("!");
      size.textContent = bytes + " / 8000 UTF-8 " + tr("字节", "bytes") + (shell ? tr(" · 不支持 Shell 指令", " · No shell commands") : "");
      save.disabled = insert.disabled = !input.value.trim() || bytes > 8000 || shell;
    };
    const actions = el("div", "row");
    actions.append(save, insert, button(tr("返回", "Back"), showPresets));
    if (saved) actions.append(button(tr("删除", "Delete"), () => change(null), "button--danger"));
    input.addEventListener("input", update);
    update();
    body.replaceChildren(el("h3", "", terminal + " " + slot), field(tr("标签（选填）", "Label (optional)"), label),
      field(tr("提示词或斜杠命令", "Prompt or slash command"), input), size, actions);
    input.focus();
  }

  function showList() {
    hint.textContent = webHint;
    void request({ action: "list" }, result => {
      const rows = list(result.prompts).map(object);
      const create = button(tr("新增提示词", "Add prompt"), () => editor(), "button--primary");
      create.disabled = rows.length >= 64;
      const toolbar = el("div", "row row--between");
      toolbar.append(create, button(terminal, showPresets), el("span", "numerical small muted", rows.length + " / 64"));
      body.replaceChildren(toolbar);
      if (!rows.length) body.append(el("p", "small muted", tr("还没有提示词。保存后也可手动插入草稿。", "No prompts yet. Save one to insert into drafts.")));
      for (const row of rows) {
        const name = str(row.name);
        const panel = el("section", "subpanel stack stack--tight");
        const heading = el("div", "row row--between");
        const toggle = button(row.enabled ? tr("已启用", "Enabled") : tr("已停用", "Disabled"), () => {
          void request({ action: "update", name, enabled: !row.enabled }, showList);
        }, "button--quiet small");
        toggle.setAttribute("aria-pressed", String(row.enabled === true));
        heading.append(el("bdi", "break", name), toggle);
        const actions = el("div", "row");
        actions.append(button(tr("插入草稿", "Insert into draft"), () => {
          void request({ action: "get", name }, result => {
            const text = str(object(result.prompt).text);
            if (text && draft(text)) dialog.close("insert");
            else report(tr("无法插入，请检查草稿长度或命令。", "Check the draft length or clear its command."), true);
          });
        }), button(tr("编辑", "Edit"), () => {
          void request({ action: "get", name }, result => editor(object(result.prompt)));
        }, "button--quiet"));
        panel.append(heading, el("p", "small muted", schedule(str(row.mode))), actions);
        body.append(panel);
      }
      create.focus();
    });
  }
  dialog.returnValue = "";
  dialog.addEventListener("close", () => {
    cancel.abort();
    if (slot.contains(body)) slot.replaceChildren();
  }, { once: true });
  dialog.showModal();
  if (presets) showPresets();
  else showList();
}
