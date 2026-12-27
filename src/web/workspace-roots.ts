import { RequestError } from "./api.ts";
import { button, el, errorText, field, list, notice, object, option, str, type Wire } from "./dom.ts";
import { section, type PanelActions } from "./provider-panel.ts";
import { tr } from "./locale.ts";

const note = (text: string) => el("p", "small muted break", text);

export function workspaceRoots({ cwd, worktrees }: PanelActions) {
  const status = note("");
  status.setAttribute("role", "status");
  const body = el("fieldset", "stack stack--tight");
  const refresh = button(tr("刷新工作区", "Refresh workspaces"), () => void load(), "button--quiet small");
  const group = section("workspaceRoots", tr("会话工作区与附加目录", "Session workspaces and extra folders"),
    note(tr("主目录", "Primary folder")), el("p", "break", cwd), refresh, status, body);

  async function load(selection?: string, question?: string) {
    if (refresh.disabled || !group.isConnected || (question && !window.confirm(question))) return;
    body.disabled = refresh.disabled = true;
    status.classList.remove("error");
    notice(status, selection ? tr("正在更新本次会话…", "Updating this session…") : tr("正在读取会话目录…", "Reading session folders…"));
    try {
      if (selection) await worktrees({ action: "set-roots", selection, confirmed: true });
      const data = await worktrees({ action: "roots" });
      if (!group.isConnected) return;
      render(data);
      notice(status, selection ? tr("Codex 已确认目录变更。", "Codex confirmed the folder change.") : "");
    } catch (error) {
      body.replaceChildren();
      status.classList.add("error");
      const code = error instanceof RequestError ? error.code : "";
      notice(status, code === "local_only" ? tr("仅本机直连独立 Codex 可管理会话工作区。", "Connect directly to standalone local Codex to manage workspaces.") :
        code === "roots_changed" ? tr("工作区或权限已变化，请刷新并重新确认。", "Folder access or permissions changed. Refresh and confirm again.") :
        code === "session_busy" ? tr("请在会话空闲后刷新。", "Refresh once the session is idle.") : errorText(error));
    } finally { body.disabled = refresh.disabled = false; }
  }

  function render(data: Wire) {
    const extra = list(data.extra).map(object);
    body.replaceChildren();
    if (data.sandbox === "readOnly") {
      body.append(note(tr("当前沙箱只读。附加目录需要可写入工作区权限。", "The sandbox is read only. Extra folders require workspace write access.")),
        button(tr("查看会话权限", "View session permissions"), () => {
          const panel = group.closest("#provider-panel")?.querySelector<HTMLDetailsElement>('details[data-panel="preferences"]');
          if (panel) {
            panel.open = true;
            panel.querySelector<HTMLSelectElement>('[name="sandbox"]')?.focus();
          }
        }, "button--quiet small"));
      return;
    }
    if (data.sandbox !== "workspaceWrite") {
      body.append(note(tr("无法核实当前环境、可写目录或权限配置，无法在此修改。", "This environment or permission profile cannot be verified for editing.")));
      return;
    }
    body.append(note(tr("添加后，Codex 可在本次会话后续回合中写入该目录。切回只读会清空附加目录。",
      "Codex can write to added folders on future turns of this session. Switching back to read only clears them.")));
    if (!data.idle) body.append(note(tr("请等回合、审批与队列结束后刷新。", "Refresh when turns, approvals and queued inputs have finished.")));
    if (data.stale) body.append(el("p", "error small break", tr("目录身份或权限发生变化。请清空附加目录再继续。",
      "Folder identity or access changed. Clear extra folders before continuing.")));
    for (const item of extra) {
      const path = str(item.path);
      body.append(el("p", "break", path));
      if (item.remove) body.append(button(tr("移除此附加目录", "Remove extra folder"), () => void load(str(item.remove),
        tr("从本次会话移除此目录？保留文件和工作台目录授权。\n", "Remove from this session? Files and workbench access will be kept.\n") + path), "button--quiet small"));
    }
    if (data.reset && (data.stale || extra.length > 1)) body.append(button(tr("清空附加目录", "Clear extra folders"), () => void load(str(data.reset),
      tr("只保留本次会话的主目录？不会删除文件。", "Keep only this session’s primary folder? Files will be kept.")), "button--quiet small"));
    const candidates = list(data.candidates).map(object);
    if (!candidates.length) {
      if (data.idle && !data.stale) body.append(note(extra.length >= 16 ? tr("已达到 16 个附加目录的上限。", "The 16 extra folder limit is reached.") :
        tr("暂无可添加的授权目录。可从侧栏打开其他项目目录后刷新。", "No eligible folders. Open another project from the sidebar, then refresh.")));
      return;
    }
    const select = el("select");
    select.name = "additional-workspace";
    select.replaceChildren(...candidates.map(item => option(str(item.path), str(item.add))));
    const path = note(str(candidates[0].path));
    select.onchange = () => { path.textContent = str(candidates[select.selectedIndex]?.path); };
    body.append(field(tr("可添加的授权目录", "Eligible authorized folders"), select), path,
      button(tr("添加可写目录…", "Add writable folder…"), () => {
        const choice = candidates[select.selectedIndex];
        if (choice?.add) void load(str(choice.add), tr("允许 Codex 在本次会话后续回合中写入这整个目录？审批策略保持不变。\n",
          "Allow Codex to write throughout this folder on future turns of this session? The approval policy stays the same.\n") + str(choice.path));
      }, "button--quiet small"));
  }
  group.addEventListener("toggle", () => { if (group.open) void load(); });
  return group;
}
