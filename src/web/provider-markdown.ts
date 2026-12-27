import { button, el, errorText, field, notice, str } from "./dom.ts";
import { tr } from "./locale.ts";
import { section, type PanelActions } from "./provider-panel.ts";

export function markdownPreview(actions: PanelActions) {
  const body = el("fieldset", "stack stack--tight");
  const panel = section("raw", tr("查看 Markdown 原文", "View raw Markdown"), body);
  const note = el("p", "small muted break", tr(
    "仅提取当前分支里的用户和助手文字。请删掉密钥、内部链接和其他隐私。编辑不改变原记录。",
    "Only user and assistant text from the current branch. Remove secrets, internal links and private details. Edits leave history intact."));
  const message = el("p", "small break");
  message.setAttribute("role", "status");
  const editor = el("textarea", "mono");
  editor.rows = 12;
  editor.spellcheck = false;
  editor.autocomplete = "off";
  const preview = el("div", "stack stack--tight");
  preview.hidden = true;
  const load = button(tr("准备 Markdown 正文", "Prepare Markdown text"), async () => {
    body.disabled = true;
    panel.dataset.editing = "1";
    notice(message, tr("读取中…", "Loading…"));
    try {
      const data = await actions.inspect({ action: "export_markdown" });
      if (!panel.isConnected) return;
      editor.value = str(data.markdown);
      if (!editor.value) throw new Error(tr("没有可导出的正文。", "No conversation text to export."));
      preview.hidden = false;
      load.hidden = true;
      notice(message);
      body.disabled = false;
      editor.focus();
      editor.setSelectionRange(0, 0);
    } catch (error) { notice(message, errorText(error)); delete panel.dataset.editing; }
    finally { body.disabled = false; }
  });
  const filename = "codex-session.md";
  const file = () => new File([editor.value], filename, { type: "text/markdown;charset=utf-8" });
  const controls = el("div", "row");
  const clear = button(tr("清空预览", "Clear preview"), () => {
    preview.hidden = true;
    editor.value = "";
    editor.dispatchEvent(new Event("input"));
    load.hidden = false;
    delete panel.dataset.editing;
    load.focus();
  }, "button--quiet");
  controls.append(button(tr("复制", "Copy"), async () => {
    try { await navigator.clipboard.writeText(editor.value); notice(message, tr("已复制。", "Copied.")); }
    catch { editor.select(); notice(message, tr("已选中正文，请手动复制。", "Text selected. Copy manually.")); }
  }), button(tr("下载", "Download"), () => {
    const link = el("a");
    link.href = URL.createObjectURL(file());
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
  }));
  if (navigator.share) controls.append(button(tr("系统分享", "Share via system"), async () => {
    const files = [file()];
    try { await navigator.share(navigator.canShare?.({ files }) ? { files } : { text: editor.value }); }
    catch (error) { if (!(error instanceof DOMException && error.name === "AbortError")) notice(message, errorText(error)); }
  }));
  controls.append(clear);
  preview.append(field(tr("对话副本（可编辑）", "Editable transcript copy"), editor), controls);
  editor.oninput = () => notice(message);
  body.append(note, load, preview, message);
  return panel;
}
