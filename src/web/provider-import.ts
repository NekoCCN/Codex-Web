import { button, el, errorText, fold, list, notice, object, str, type Wire } from "./dom.ts";
import { tr, uiLocale } from "./locale.ts";
import { section, type PanelActions } from "./provider-panel.ts";

const titles = new Map([
  ["AGENTS_MD", tr("项目说明", "Project instructions")], ["SKILLS", tr("技能", "Skills")],
  ["COMMANDS", tr("命令转技能", "Commands to skills")], ["SUBAGENTS", tr("子代理", "Subagents")],
  ["CONFIG", tr("配置", "Configuration")], ["HOOKS", tr("钩子", "Hooks")], ["SESSIONS", tr("会话", "Sessions")],
  ["MCP_SERVER_CONFIG", tr("MCP 服务", "MCP servers")], ["PLUGINS", tr("插件", "Plugins")], ["MEMORY", tr("记忆", "Memory")],
]);
const title = (kind: unknown) => titles.get(str(kind)) || tr("其他", "Other");
const note = (value: string) => el("p", "small muted break", value);

export function projectImport(state: Wire, actions: PanelActions) {
  const label = tr("导入项目资源", "Import project resources");
  if (!state.localNative || !state.manageResources) return section("import", label,
    note(tr("项目导入仅限本机直连独立工作台。", "Project import requires a direct connection to a standalone local workbench.")));
  const status = note("");
  status.setAttribute("role", "status");
  const choices = el("div", "row");
  const body = el("div", "provider-list stack stack--tight");
  const history = el("div", "stack stack--tight");
  const explanation = tr("检测只针对当前项目。Codex 按整类导入，转换说明、技能、命令和子代理。请先检查原文件，导入的内容会影响后续模型行为。",
    "Detection targets this project. Codex imports whole categories of instructions, skills, commands and subagents. Review source files first. Imported content can influence later model behavior.");
  async function detect(source: string, product: string) {
    const buttons = choices.querySelectorAll("button");
    for (const node of buttons) node.disabled = true;
    body.replaceChildren();
    history.replaceChildren();
    notice(status, tr("正在检查项目…", "Checking project…"));
    try {
      const result = await actions.inspect({ action: "import_inventory", source });
      if (!body.isConnected) return;
      const rows = list(result.items).map(object);
      notice(status, product + " · " + (rows.length ? tr("类别数 ", "Categories ") + rows.length : tr("未发现项目资源。", "No project resources found.")));
      for (const row of rows) {
        const panel = el("section", "subpanel stack stack--tight");
        const heading = title(row.kind);
        panel.append(el("h4", "break", heading));
        if (!row.id) {
          panel.append(note(row.blocked === "exists" ? tr("已有同名目标，整类跳过，不覆盖文件。", "A target already exists. The entire category is skipped.")
            : row.blocked === "manual" ? tr("仅显示类别，请在本机 CLI 处理。", "Category only. Use local Codex to import it.")
            : tr("来源、文件内容、版本或清单未通过检查，整类跳过。", "Source, file contents, version or inventory could not be verified. Category skipped.")));
        } else {
          const files = list(row.files).map(object);
          const count = tr("条目 ", "Items ") + row.count + tr(" · 文件 ", " · Files ") + files.length + " · " + row.bytes + " B";
          panel.append(note(count));
          for (const file of files) panel.append(el("code", "small break", file.from + " → " + file.to));
          panel.append(button(tr("导入整类", "Import category"), () => {
            if (confirm([tr("导入当前项目的整类资源？", "Import this entire project category?"),
              actions.cwd, product + " · " + heading + " · " + count,
              tr("将按清单新建项目文件，Codex 会记录导入历史。请确认已核对全部来源并信任这些指令，操作期间不要编辑目录。完成后可能需要重开会话。",
                "Creates the listed project files and records native import history. Verify and trust all source instructions first. Avoid concurrent edits. You may need to reopen the session.")].join("\n"))) {
              actions.run("import_project", { source, id: row.id, confirmProject: true });
            }
          }, "small"));
        }
        body.append(panel);
      }
      const records = list(result.history).map(object);
      history.append(fold(tr("本项目导入记录", "Project import history") + " · " + records.length,
        ...(records.length ? records.map(row => note(new Date(Number(row.time)).toLocaleString(uiLocale) + "\n" +
          list(row.kinds).map(title).join(", ") + tr(" · 成功 ", " · Succeeded ") + row.success + tr(" · 失败 ", " · Failed ") + row.failure))
          : [note(Array.isArray(result.history) ? tr("暂无记录。", "No history.") : tr("记录不可用。", "History unavailable."))])));
    } catch (error) { notice(status, errorText(error)); }
    finally { for (const node of buttons) node.disabled = false; }
  }
  choices.append(button(tr("检查 Claude Code", "Check Claude Code"), () => void detect("claude-code", "Claude Code"), "small"),
    button(tr("检查 Cursor", "Check Cursor"), () => void detect("cursor", "Cursor"), "small"));
  return section("import", label, note(actions.cwd), note(explanation), choices, status, body, history);
}
