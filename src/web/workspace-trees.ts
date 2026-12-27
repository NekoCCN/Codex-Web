import { RequestError } from "./api.ts";
import { button, el, errorText, field, list, notice, object, option, str, type Wire } from "./dom.ts";
import { section, type PanelActions, type WorkspaceAction } from "./provider-panel.ts";
import { tr } from "./locale.ts";

const note = (text = "") => el("p", "small muted break", text);
const errors = new Map([
  ["folder_exists", tr("同名路径已存在，请换一个名称。", "That path already exists. Choose a new name.")],
  ["folder_denied", tr("无法在此处创建目录。", "Cannot create a folder here.")],
  ["worktree_changed", tr("Git 状态已变化，请刷新。", "Git state changed. Refresh the list.")],
  ["worktree_unavailable", tr("请检查 Git 仓库配置与目录权限。", "Check Git configuration and folder permissions.")],
  ["worktree_incomplete", tr("创建结果未确认，请刷新并在本机检查目录。", "Creation unconfirmed. Refresh and check the folder locally.")],
  ["branch_stale", tr("请确认已有对话内容，并刷新后再试。", "Make sure there are messages to copy, then refresh and retry.")],
  ["session_busy", tr("请等待会话空闲后再试。", "Wait for the session to become idle.")],
]);

export function workspaceTrees({ cwd, worktrees, openWorkspace }: PanelActions) {
  const status = note();
  status.setAttribute("role", "status");
  const body = el("fieldset", "stack stack--tight");
  const refresh = button(tr("刷新工作树", "Refresh worktrees"), () => void run("list"), "button--quiet small");
  const group = section("worktrees", tr("Git 工作树与工作目录", "Git worktrees and working directory"),
    note(tr("当前会话目录", "Current working directory")), el("p", "break", cwd), refresh, status, body);
  const target = el("select");
  target.name = "workspace-target";
  const parent = el("select");
  parent.name = "worktree-parent";
  const name = el("input");
  name.name = "worktree-name";
  name.placeholder = "codex-fix";
  name.maxLength = 80;
  name.autocomplete = "off";
  let loaded = false;

  async function run(action: WorkspaceAction | "list" | "create", head?: string) {
    if (body.disabled || !group.isConnected) return;
    let selected = target.value || cwd;
    if (action === "create") {
      if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u.test(name.value)) {
        notice(status, tr("请用字母、汉字或数字开头，只可另加短横线与下划线。", "Start with a letter or number. Only letters, numbers, hyphens and underscores are allowed."));
        name.focus();
        return;
      }
      const path = (parent.value.endsWith("/") ? parent.value : parent.value + "/") + name.value;
      if (!window.confirm(tr("确认从以下提交创建分离 HEAD 工作树？不复制未提交的修改，不自动授权新目录。",
        "Create a detached worktree from this commit? Uncommitted changes are excluded. Folder access stays unchanged.") +
        "\n\n" + head + "\n" + path)) return;
    }
    body.disabled = refresh.disabled = true;
    status.classList.remove("error");
    notice(status, action === "create" ? tr("正在检出提交…", "Checking out commit…")
      : action === "list" ? tr("读取工作树…", "Reading worktrees…") : tr("正在打开…", "Opening…"));
    let created = "";
    try {
      if (action === "create") {
        const result = await worktrees({ action, name: name.value, parent: parent.value, head, confirmed: true });
        created = selected = str(result.path);
        name.value = "";
      } else if (action !== "list") {
        await openWorkspace(action, selected);
        if (action !== "authorize") { notice(status); return; }
      }
      const data = await worktrees({ action: "list" });
      if (!group.isConnected) return;
      render(data, selected);
      loaded = true;
      notice(status, created ? tr("已创建，尚未授权此目录。", "Created. This folder still needs authorization.") + " " + created : "");
    } catch (error) {
      status.classList.add("error");
      const reason = (error instanceof RequestError && errors.get(error.code)) || errorText(error);
      notice(status, (created ? tr("已创建 ", "Created ") + created + " · " : "") + reason);
    } finally { body.disabled = refresh.disabled = false; }
  }

  function render(data: Wire, selected: string) {
    const roots = list(data.roots).map(str).filter(Boolean);
    const trees = list(data.trees).map(object);
    const paths = [...new Set([...trees.map(tree => str(tree.path)), ...roots])];
    body.replaceChildren();
    if (!Array.isArray(data.trees)) body.append(note(tr("未读到 Git 工作树，可使用已授权目录。", "No Git worktrees found. Authorized folders are available.")));
    else if (data.omitted) body.append(note(tr("仅显示授权范围内可访问的工作树。", "Only accessible worktrees within authorized folders are shown.")));
    const describe = (path: string) => {
      const tree = trees.find(item => item.path === path);
      const branch = tree?.detached ? tr("分离 HEAD", "Detached HEAD") : str(tree?.branch);
      return [path === cwd && tr("当前", "Current"), tree ? branch || "Git" : tr("目录", "Folder"),
        str(tree?.head).slice(0, 8), tree?.locked && tr("已锁定", "Locked"), !roots.includes(path) && tr("待授权", "Needs access")].filter(Boolean).join(" · ");
    };
    target.replaceChildren(...paths.map(path => option(describe(path) + " · " + path, path)));
    target.value = paths.includes(selected) ? selected : cwd;
    const context = note();
    const actions = el("div", "row");
    const launch = (action: WorkspaceAction, title: string) => button(title, () => void run(action), "button--quiet small");
    target.onchange = () => {
      const path = target.value;
      context.textContent = describe(path) + "\n" + path;
      actions.replaceChildren();
      if (!roots.includes(path)) {
        actions.append(launch("authorize", tr("授权此目录", "Authorize folder")));
        return;
      }
      actions.append(launch("new", tr("新建空白会话", "New blank session")));
      if (data.local) actions.append(launch("continue", tr("复制当前对话继续", "Continue in a copy")));
      actions.append(launch("history", tr("查看目录历史", "Folder history")));
    };
    target.dispatchEvent(new Event("change"));
    body.append(field(tr("目标工作树或目录", "Target worktree or folder"), target), context, actions,
      note(tr("副本保留已发送的对话，原会话目录不变。", "A copy includes the conversation so far. The original keeps its working directory.")));
    if (!data.local) {
      body.append(note(tr("创建工作树与复制对话仅限本机直连独立 Codex。", "Creation and copying need a direct local connection to standalone Codex.")));
      return;
    }
    const head = str(data.head);
    const parents = list(data.parents).map(str).filter(Boolean);
    if (!head || !parents.length) {
      if (trees.length) body.append(note(tr("请从本机 Linux 上已有提交且配置受支持的 Git 主工作树创建。", "Create from a supported Linux main checkout with an existing commit.")));
      return;
    }
    const previous = parent.value;
    parent.replaceChildren(...parents.map(path => option(path, path)));
    parent.value = parents.includes(previous) ? previous : parents.find(path => path === cwd.slice(0, cwd.lastIndexOf("/"))) ?? cwd;
    body.append(el("h4", "", tr("新建隔离工作树", "Create an isolated worktree")),
      note(tr("分离 HEAD · 仅检出已提交内容", "Detached HEAD · committed files only") + " · " + head.slice(0, 12)),
      field(tr("已授权的父目录", "Authorized parent folder"), parent),
      field(tr("新文件夹名称", "New folder name"), name),
      note(tr("建在仓库内时，Git 可能将新目录列为未跟踪。", "A folder created inside a repository may appear as untracked.")),
      button(tr("创建工作树…", "Create worktree…"), () => void run("create", head), "button--quiet small"));
  }
  group.addEventListener("toggle", () => { if (group.open && !loaded) void run("list"); });
  return group;
}
