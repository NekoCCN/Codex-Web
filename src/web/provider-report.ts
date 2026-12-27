import { button, el, errorText, field, notice, str, type Wire } from "./dom.ts";
import { tr } from "./locale.ts";
import { section, type PanelActions } from "./provider-panel.ts";

export function reportControls(state: Wire, actions: PanelActions) {
  const body = el("fieldset", "stack stack--tight");
  const panel = section("report", tr("本地诊断包", "Local diagnostics"), body);
  if (!state.localNative) {
    body.append(el("p", "small muted", tr("请在本机直接打开独立工作台。", "Open a standalone workbench directly on this computer.")));
    return panel;
  }
  const reason = el("textarea");
  reason.rows = 3;
  reason.maxLength = 2000;
  reason.autocomplete = "off";
  const include = el("input");
  include.type = "checkbox";
  const choice = el("label", "row small break");
  const detail = tr("附带日志与会话记录，可能包含其他线程、文件路径和敏感内容。", "Include logs and transcripts. They may contain other threads, file paths and private data.");
  choice.append(include, detail);
  const message = el("p", "small break");
  message.setAttribute("role", "status");
  const save = button(tr("下载诊断 ZIP", "Download diagnostics ZIP"), async () => {
    if (body.disabled || !confirm([tr("将诊断包保存到本机？", "Save a diagnostics archive on this device?"),
      include.checked ? detail : tr("仅含问题说明、会话标识和诊断信息。", "Includes your note, session identifiers and diagnostics.")].join("\n"))) return;
    body.disabled = true;
    panel.dataset.editing = "1";
    notice(message, tr("正在生成…", "Preparing archive…"));
    try {
      const response = await actions.inspect({ action: "report", reason: reason.value, includeDetails: include.checked, confirmed: true });
      if (!panel.isConnected) return;
      const raw = atob(str(response.archive));
      if (!raw.startsWith("PK\u0003\u0004")) throw new Error(tr("诊断包无效。", "Invalid diagnostic archive."));
      const file = el("a");
      file.href = URL.createObjectURL(new Blob([Uint8Array.from(raw, c => c.charCodeAt(0))], { type: "application/zip" }));
      file.download = "codex-feedback.zip";
      file.click();
      setTimeout(() => URL.revokeObjectURL(file.href), 30_000);
      include.checked = false;
      notice(message, tr("已请求浏览器下载。内容未上传。", "Download requested. Nothing was uploaded."));
    } catch (error) { notice(message, errorText(error)); }
    finally { body.disabled = false; }
  });
  body.oninput = () => { panel.dataset.editing = "1"; notice(message); };
  body.append(el("p", "small muted", tr("空闲时生成。含运行环境、会话标识和问题说明，请在分享前检查。工作台不会上传。",
    "Generate while idle. Review system details, session identifiers and your note before sharing. No upload.")),
    field(tr("问题说明（可选）", "Issue description (optional)"), reason), choice, save, message);
  return panel;
}
