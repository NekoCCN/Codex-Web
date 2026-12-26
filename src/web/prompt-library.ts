import { sessionPath, type Api } from "./api.ts";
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
  draft: (text: string) => boolean) {
  const slot = byId("prompt-library-slot", HTMLElement);
  const cancel = new AbortController();
  const status = el("p", "notice small");
  status.setAttribute("role", "status");
  const body = el("fieldset", "stack stack--tight");
  const hint = el("p", "small muted", tr("本工作台的所有会话共用。启用的提示词会随普通消息发给模型，不影响命令或排队消息。",
    "Shared across this workbench. Enabled prompts are sent to the model with normal messages, never commands or queued messages."));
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
    let data: Wire;
    try {
      data = await api.request(sessionPath(id) + "/extra", { surface: "prompts", input }, cancel.signal);
    } catch (error) {
      if (active()) report(errorText(error), true);
      return;
    } finally {
      pending = body.disabled = false;
      body.removeAttribute("aria-busy");
    }
    if (!active()) return;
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

  function showList() {
    void request({ action: "list" }, result => {
      const rows = list(result.prompts).map(object);
      const create = button(tr("新增提示词", "Add prompt"), () => editor(), "button--primary");
      create.disabled = rows.length >= 64;
      const toolbar = el("div", "row row--between");
      toolbar.append(create, el("span", "numerical small muted", rows.length + " / 64"));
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
  showList();
}
