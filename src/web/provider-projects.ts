import { button, el, errorText, field, fold, list, notice, object, option, str, type Wire } from "./dom.ts";
import { tr } from "./locale.ts";
import { section, type PanelActions } from "./provider-panel.ts";

const note = (value: string) => el("p", "small muted break", value);
const label = (item: Wire) => item.pinned ? tr("置顶", "Pinned") : str(item.name);
function nameField(name: string) {
  const input = el("input");
  input.name = name;
  input.maxLength = 80;
  input.autocomplete = "off";
  input.placeholder = tr("最多 80 个字符", "Up to 80 characters");
  return input;
}

function group(data: Wire, actions: PanelActions, sections: boolean) {
  const items = list(sections ? data.sections : data.projects).map(object);
  const current = items.find(item => item.assigned);
  const locked = sections ? data.sectionLocked : data.projectLocked;
  const editable = data.saved && !locked;
  const title = sections ? tr("会话分区", "Thread section") : tr("所属项目", "Project");
  const selected = current ? label(current) : locked ? tr("不可管理", "Unavailable") : tr("未分配", "Unassigned");
  const body = el("section", "subpanel stack stack--tight");
  body.append(el("h4", "break", title + " · " + selected));
  if (sections) body.append(note(tr("可选置顶和本目录近期会话使用的分区。每个会话只能属于一个分区。",
    "Choose Pinned or a section used by recent threads in this folder. A thread belongs to one section at a time.")));
  if (locked) body.append(note(tr("无法核对当前归属，请在本机 Codex 管理。", "Use local Codex to manage the current assignment.")));

  function submit(operation: string, description: string, params: Wire = {}) {
    const scope = operation === "rename" ? tr("项目新名称对使用它的所有会话可见。", "The new project name applies to all its threads.")
      : operation === "create" ? tr("只创建项目，当前会话归属不变。", "Creates the project without assigning this thread.")
        : operation === "section_create" ? tr("先创建共用分区，再移入当前会话。移动失败时新分区仍可能保留。",
          "Creates a profile-wide section, then moves only this thread. The section may remain if the move fails.")
          : tr("仅更改当前会话的归属。", "Changes only this thread’s assignment.");
    if (confirm([tr("确认更新 Codex 项目或分区？", "Update Codex projects or sections?"), actions.cwd,
      description, scope, tr("不会移动文件或改动目录权限。", "No files are moved and folder permissions stay unchanged.")].join("\n"))) {
      actions.run("project_change", { revision: data.revision, confirmProject: true, change: { operation, ...params } });
    }
  }
  if (items.length) {
    const choose = el("select");
    choose.name = sections ? "nativeSection" : "nativeProject";
    items.forEach((item, index) => choose.append(option(label(item), String(index))));
    const active = () => items[choose.selectedIndex];
    choose.selectedIndex = current ? items.indexOf(current) : 0;
    const controls = el("div", "row");
    const join = button(sections ? tr("移入分区", "Move to section") : tr("加入项目", "Join project"), () => {
      submit(sections ? "section_join" : "join", title + " · " + selected + " → " + label(active()), { id: active().id });
    }, "small");
    if (editable) controls.append(join);
    if (editable && current) controls.append(button(sections ? tr("移出分区", "Leave section") : tr("移出项目", "Leave project"),
      () => submit(sections ? "section_leave" : "leave", title + " · " + selected + " → " + tr("未分配", "Unassigned")), "button--quiet small"));
    body.append(field(sections ? tr("选择分区", "Select section") : tr("选择项目", "Select project"), choose), controls);

    const rename = nameField("nativeProjectRename");
    const save = button(tr("保存名称", "Save name"), () => submit("rename", label(active()) + " → " + rename.value.trim(),
      { id: active().id, name: rename.value.trim() }), "small");
    const sync = () => {
      join.disabled = !!active().assigned || !!active().ambiguous;
      rename.disabled = !!active().ambiguous;
      save.disabled = rename.disabled || !rename.value.trim() || rename.value.trim() === active().name;
    };
    if (!sections) body.append(fold(tr("重命名所选项目", "Rename selected project"),
      field(tr("新名称", "New name"), rename), save));
    choose.addEventListener("change", () => { rename.value = ""; sync(); });
    rename.addEventListener("input", sync);
    sync();
    if (items.some(item => item.ambiguous)) body.append(note(tr("同名条目请在本机 Codex 核对。", "Check duplicate names in local Codex.")));
  } else if (!sections) body.append(note(tr("此目录尚无可用项目。", "No eligible projects for this folder.")));

  if (!sections || editable) {
    const name = nameField(sections ? "nativeSectionName" : "nativeProjectName");
    const row = el("div", "row");
    const add = (operation: string, caption: string) => {
      const node = button(caption, () => submit(operation, caption + " · " + name.value.trim() +
        (operation === "create" ? "" : "\n" + title + " · " + selected + " → " + name.value.trim()), { name: name.value.trim() }), "small");
      node.disabled = true;
      name.addEventListener("input", () => { node.disabled = !name.value.trim(); });
      row.append(node);
    };
    if (!sections) add("create", tr("创建项目", "Create project"));
    if (editable) add(sections ? "section_create" : "create_join", sections
      ? tr("创建并移入", "Create and move") : tr("创建并加入", "Create and join"));
    const create = field(sections ? tr("新分区名称", "New section name") : tr("新项目名称", "New project name"), name);
    if (items.length) body.append(fold(sections ? tr("新建会话分区", "New thread section") : tr("新建项目", "New project"), create, row));
    else body.append(create, row);
  }
  return body;
}

export function threadProjects(state: Wire, actions: PanelActions) {
  const title = tr("Codex 项目与会话分区", "Codex projects and thread sections");
  if (!state.localNative || !state.manageResources) return section("projects", title,
    note(tr("项目管理仅限本机直连的前台独立工作台。", "Use a direct connection to a local standalone foreground workbench.")));
  const status = note("");
  status.setAttribute("role", "status");
  const body = el("div", "stack stack--tight");
  const panel = section("projects", title, note(actions.cwd), note(tr(
    "项目保存在本机 Codex，只显示以当前目录为唯一根目录的项目。更改归属不会移动文件、切换目录或扩大权限。",
    "Projects are saved in local Codex. Only projects rooted solely in this folder are shown. Assignments never change files, folders or permissions.")),
    status, body);
  let request = 0;
  panel.addEventListener("toggle", async () => {
    const sequence = ++request;
    if (!panel.open || actions.disposed.aborted) return;
    body.replaceChildren();
    notice(status, tr("正在核对项目…", "Checking projects…"));
    try {
      const data = await actions.inspect({ action: "project_inventory" });
      if (sequence !== request || !panel.isConnected || !panel.open || actions.disposed.aborted) return;
      notice(status, data.saved ? "" : tr("当前会话尚未进入本机历史，保存后可更改归属。", "Assignments become available after Codex saves this thread to local history."));
      body.replaceChildren(group(data, actions, false), ...(data.saved ? [group(data, actions, true)] : []));
    } catch (error) { if (sequence === request) notice(status, errorText(error)); }
  });
  return panel;
}
