import { button, codeBlock, el, errorText, field, list, notice, object, option, str } from "./dom.ts";
import { section, type PanelActions } from "./provider-panel.ts";
import { tr } from "./locale.ts";

function patch(text: string) {
  const block = codeBlock("");
  const content = block.firstElementChild!;
  const lines = text.split("\n");
  if (lines.length > 2500) return codeBlock(text);
  for (const [i, line] of lines.entries()) {
    const kind = /^(?:@@|diff --git |index |--- |\+\+\+ )/u.test(line) ? "mark"
      : line.startsWith("+") ? "add" : line.startsWith("-") ? "remove" : "text";
    content.append(el("span", "tool-diff-line--" + kind, (i ? "\n" : "") + line));
  }
  return block;
}

export function workspaceChanges(turn: string, { changes }: PanelActions) {
  const status = el("p", "small muted break");
  status.setAttribute("role", "status");
  const select = el("select");
  const picker = field(tr("文件", "File"), select);
  picker.hidden = true;
  const result = el("div", "stack stack--tight");
  const refresh = button(tr("刷新 Git 更改", "Refresh Git changes"), () => void load(), "button--quiet small");
  const group = section("diff", tr("Git 更改与本轮差异", "Git changes and turn diff"),
    refresh, status, picker, result, el("h4", "", tr("本轮差异", "Turn diff")),
    turn ? patch(turn) : el("p", "small muted", tr("Codex 尚未返回本轮差异。", "No turn diff from Codex yet.")));
  let loaded = false;
  async function load(path?: string) {
    if (refresh.disabled || !group.isConnected) return;
    refresh.disabled = select.disabled = true;
    result.replaceChildren();
    notice(status, tr("正在读取 Git 更改…", "Reading Git changes…"));
    try {
      const data = await changes(path);
      if (!group.isConnected) return;
      if (!path) {
        const files = list(data.files).map(object);
        select.replaceChildren(option(tr("选择文件查看差异", "Select a file to preview"), ""));
        for (const file of files) {
          const name = str(file.path);
          const code = str(file.status);
          const tag = code === "??" ? tr("未跟踪", "Untracked") : [
            code.includes("U") || ["AA", "DD"].includes(code) ? tr("冲突", "Conflict") :
              code[0] !== " " && tr("已暂存", "Staged"),
            code[1] !== " " && tr("未暂存", "Unstaged"),
          ].filter(Boolean).join(" · ");
          select.append(option(tag + " · " + name, name));
        }
        picker.hidden = !files.length;
        notice(status, (files.length ? tr(files.length + " 个更改文件", files.length + " changed files")
          : tr("当前目录没有可显示的更改。", "No changes to show in this directory.")) +
          (data.truncated ? tr(" · 部分路径未列出", " · Some paths omitted") : ""));
        loaded = true;
        return;
      }
      notice(status, path);
      if (data.binary) result.append(el("p", "small muted", tr("二进制或非 UTF-8 文件。", "Binary or non-UTF-8 file.")));
      if (typeof data.untracked === "string") {
        result.append(el("h4", "", tr("未跟踪文件", "Untracked file")),
          data.untracked ? codeBlock(data.untracked) : el("p", "small muted", tr("空文件", "Empty file")));
      }
      for (const [key, title] of [["staged", tr("已暂存", "Staged")], ["unstaged", tr("未暂存", "Unstaged")]] as const) {
        if (str(data[key])) result.append(el("h4", "", title), patch(str(data[key])));
      }
      if (!result.childElementCount) result.append(el("p", "small muted", tr("没有可预览的差异。", "No preview available.")));
    } catch (error) {
      if (!path) picker.hidden = true;
      notice(status, errorText(error));
    } finally { refresh.disabled = select.disabled = false; }
  }
  select.addEventListener("change", () => void load(select.value || undefined));
  group.addEventListener("toggle", () => { if (group.open && !loaded) void load(); });
  return group;
}
