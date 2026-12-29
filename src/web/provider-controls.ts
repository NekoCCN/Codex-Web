import { workspaceChanges } from "./workspace-diff.ts";
import { workspaceTrees } from "./workspace-trees.ts";
import { workspaceRoots } from "./workspace-roots.ts";
import { connectionStatus, sideQuestion, threadMemory } from "./thread-tools.ts";
import { button, el, field, list, num, object, str, type Wire } from "./dom.ts";
import { markdownPreview } from "./provider-markdown.ts";
import { reportControls } from "./provider-report.ts";
import { choice, section, type PanelActions } from "./provider-panel.ts";
import { resourceGroup, skillGroup } from "./provider-resources.ts";
import { projectImport } from "./provider-import.ts";
import { threadProjects } from "./provider-projects.ts";
import { nativeAgents } from "./provider-agents.ts";
import { tr, uiLocale } from "./locale.ts";

const note = (value: string) => el("p", "muted small break", value);
const submit = (text: string) => el("button", "button", text);
const numbers = new Intl.NumberFormat(uiLocale, { maximumFractionDigits: 1 });

function preferences(state: Wire, { save, run }: PanelActions) {
  const form = el("form", "stack stack--tight");
  const grid = el("div", "provider-grid");
  for (const [key, label, options] of [
    ["sandbox", tr("文件权限", "File access"), [["readOnly", tr("只读", "Read only")], ["workspaceWrite", tr("可写入工作区", "Workspace write")]]],
    ["approvalPolicy", tr("命令审批", "Approval policy"), [["on-request", tr("按需询问", "On request")], ["untrusted", tr("非受信命令先询问", "Ask for untrusted commands")]]],
    ["personality", tr("回复风格", "Personality"), [["none", tr("默认", "Default")], ["friendly", tr("友好", "Friendly")], ["pragmatic", tr("务实", "Pragmatic")]]],
    ["summary", tr("思考摘要", "Reasoning summary"), [["auto", tr("自动", "Automatic")], ["concise", tr("简明", "Concise")], ["detailed", tr("详细", "Detailed")], ["none", tr("关闭", "Off")]]],
  ] as const) grid.append(choice(label, key, str(state[key]), options));
  const actions = el("div", "row");
  const apply = submit(tr("保存到当前会话", "Save for this session"));
  const changes = () => Object.fromEntries([...new FormData(form)].filter(([key, value]) => value !== state[key]));
  apply.disabled = true;
  form.addEventListener("change", () => { apply.disabled = !Object.keys(changes()).length; });
  form.addEventListener("submit", event => {
    event.preventDefault();
    const data = changes();
    if (Object.keys(data).length) save(data);
  });
  const memory = state.memoryMode === "enabled";
  actions.append(apply, button(memory ? tr("关闭记忆", "Disable memory") : tr("开启记忆", "Enable memory"),
    () => run("memory", { enabled: !memory }), "button--quiet"));
  form.append(grid, note(tr("Codex 0.180.0 仅保存回复风格选项。要让模型遵循具体语气，请在提示词库中设置。",
    "Codex 0.180.0 saves the personality preference but no longer uses it for style. Set tone in the prompt library.")));
  if (typeof state.networkAccess === "boolean") form.append(note(state.networkAccess
    ? tr("沙箱允许访问网络。", "Sandbox network access is enabled.") : tr("沙箱限制网络访问。", "Sandbox network access is restricted.")));
  if (state.updatePlanSource) form.append(note(state.updatePlanSource === "web"
    ? tr("Web 已为本会话提供待办工具。", "Web enabled the task plan tool for this session.")
    : state.updatePlanSource === "profile" ? tr("待办工具由 Codex 配置控制。", "The Codex profile controls the task plan tool.")
    : tr("待办工具沿用 Codex 原生设置。", "The task plan tool follows native Codex settings.")));
  if (!state.memoryMode) form.append(note(tr("此会话尚未设置记忆偏好。", "No memory preference has been set for this session.")));
  form.append(actions);
  return section("preferences", tr("权限、协作与回复", "Permissions, collaboration and replies"), form);
}

function review({ run }: PanelActions) {
  const form = el("form", "stack stack--tight");
  const select = choice(tr("审查范围", "Review target"), "target", "uncommittedChanges", [
    ["uncommittedChanges", tr("未提交的更改", "Uncommitted changes")],
    ["baseBranch", tr("与基准分支比较", "Compare with a base branch")],
    ["commit", tr("指定提交", "A specific commit")],
    ["custom", tr("自定义审查", "Custom review")],
  ]).querySelector("select")!;
  const input = el("textarea");
  input.rows = 2;
  input.maxLength = 6000;
  const value = field("", input);
  const sync = () => {
    value.hidden = select.value === "uncommittedChanges";
    input.required = !value.hidden;
    value.querySelector("span")!.textContent = select.value === "commit" ? tr("提交 SHA", "Commit SHA")
      : select.value === "baseBranch" ? tr("基准分支", "Base branch") : tr("审查要求", "Review instructions");
  };
  select.addEventListener("change", () => { input.value = ""; sync(); });
  form.append(field(tr("审查范围", "Review target"), select), value,
    note(tr("在本会话中启动模型审查，可能产生费用。", "Runs a model review in this session and may incur charges.")),
    submit(tr("开始审查", "Start review")));
  form.addEventListener("submit", event => {
    event.preventDefault();
    run("review", { target: select.value, ...(value.hidden ? {} : { value: input.value.trim() }) });
  });
  sync();
  return section("review", tr("代码审查", "Code review"), form);
}

function goal(state: Wire, { run }: PanelActions) {
  const current = object(state.goal);
  const form = el("form", "stack stack--tight");
  const objective = el("textarea");
  objective.value = str(current.objective);
  objective.required = true;
  objective.maxLength = 8000;
  objective.rows = 3;
  const budget = el("input");
  budget.type = "number";
  budget.min = "1";
  budget.max = "1000000000";
  budget.placeholder = tr("不设上限", "No limit");
  budget.value = current.tokenBudget == null ? "" : String(current.tokenBudget);
  const buttons = el("div", "row");
  buttons.append(submit(tr("保存目标", "Save goal")));
  if (current.objective) {
    const active = current.status === "active";
    form.append(note([str(current.status), numbers.format(num(current.tokensUsed) ?? 0) + " tokens",
      numbers.format(num(current.timeUsedSeconds) ?? 0) + " s"].filter(Boolean).join(" · ")));
    buttons.append(button(active ? tr("暂停", "Pause") : tr("继续", "Resume"),
      () => run("goal", { status: active ? "paused" : "active" })));
    if (current.status !== "complete") buttons.append(button(tr("标为完成", "Complete"), () => run("goal", { status: "complete" })));
    buttons.append(button(tr("清除目标", "Clear goal"), () => {
      if (confirm(tr("清除当前会话的目标？", "Clear the goal for this session?"))) run("goal_clear");
    }, "button--danger"));
  }
  form.append(field(tr("目标", "Objective"), objective), field(tr("Token 预算", "Token budget"), budget),
    note(tr("启用目标后，Codex 可能继续执行后续回合。", "An active goal can cause Codex to continue with additional turns.")), buttons);
  form.addEventListener("submit", event => {
    event.preventDefault();
    run("goal", { objective: objective.value.trim(), tokenBudget: budget.value ? budget.valueAsNumber : null });
  });
  return section("goal", tr("会话目标", "Session goal"), form);
}

function queue(state: Wire, { run }: PanelActions) {
  const rows = list(state.queue).map(object);
  const items = rows.map(({ id, text }, index) => {
    const input = el("textarea");
    input.value = str(text);
    input.maxLength = 200_000;
    input.rows = 2;
    const controls = el("div", "row");
    const move = (offset: number) => {
      const ids = rows.map(item => item.id);
      ids.splice(index + offset, 0, ...ids.splice(index, 1));
      run("queue_reorder", { ids });
    };
    controls.append(button(tr("更新", "Update"), () => run("queue_update", { id, text: input.value })),
      button(tr("立即开始", "Start now"), () => run("queue_start", { id })));
    if (index > 0) controls.append(button(tr("上移", "Move up"), () => move(-1), "button--quiet"));
    if (index < rows.length - 1) controls.append(button(tr("下移", "Move down"), () => move(1), "button--quiet"));
    controls.append(button(tr("移除", "Remove"), () => {
      if (confirm(tr("移除这条排队输入？", "Remove this queued message?"))) run("queue_delete", { id });
    }, "button--danger"));
    const item = el("div", "stack stack--tight");
    item.append(field(tr("排队输入 ", "Queued message ") + (index + 1), input), controls);
    return item;
  });
  if (!items.length) items.push(note(tr("没有排队的输入。", "No queued messages.")));
  return section("queue", tr("管理队列", "Manage queue") + " · " + rows.length, ...items);
}

function processes(state: Wire, { run }: PanelActions) {
  const terms = list(state.terminals).map(object);
  const rows = terms.map(({ id, command }) => {
    const row = el("div", "row row--between");
    row.append(el("code", "small break", str(command) || str(id)),
      button(tr("停止", "Stop"), () => {
        if (confirm(tr("停止这个后台终端？", "Stop this background terminal?"))) run("terminal_stop", { id });
      }, "button--danger"));
    return row;
  });
  const body = section("terminals", tr("后台终端", "Background terminals") + " · " + rows.length,
    ...(rows.length ? rows : [note(tr("没有运行中的终端。", "No active terminals."))]));
  if (rows.length) body.lastElementChild!.append(button(tr("清理全部终端", "Clean up all terminals"), () => {
    if (confirm(tr("停止并清理本会话所有后台终端？", "Stop and clean up all background terminals for this session?"))) run("terminals_clean");
  }, "button--danger"));
  return body;
}

export function providerControls(state: Wire, actions: PanelActions) {
  const { run } = actions;
  const parts: HTMLElement[] = [preferences(state, actions), review(actions), goal(state, actions), nativeAgents(actions)];
  if (Array.isArray(state.queue)) parts.push(queue(state, actions));
  if (Array.isArray(state.terminals)) parts.push(processes(state, actions));
  parts.push(workspaceChanges(str(state.diff), actions));
  parts.push(workspaceTrees(actions));
  parts.push(workspaceRoots(actions));
  parts.push(threadProjects(state, actions));
  parts.push(threadMemory(state, actions), sideQuestion(state, actions));
  parts.push(connectionStatus("remote", state, actions), connectionStatus("voice", state, actions));
  parts.push(section("brief", tr("项目说明与会话回顾", "Project instructions and recap"),
    note(tr("先将请求写入草稿，检查后再发送。发送会调用模型，可能产生费用。",
      "Add a request to your draft and review it before sending. Sending uses the model and may incur charges.")),
    button(tr("起草 AGENTS.md 请求", "Draft AGENTS.md request"), () => actions.draft(tr(
      "请检查当前项目的结构、构建、测试与提交约定，在当前目录创建简洁的 AGENTS.md。只写有依据的指引。如果文件已存在，请先提出修改建议，不要覆盖。",
      "Inspect this project’s structure, build, test and contribution conventions. Create a concise AGENTS.md here using verified guidance. If one exists, suggest edits first without overwriting it."))),
    button(tr("起草会话回顾请求", "Draft recap request"), () => actions.draft(tr(
      "请根据本次会话简要总结目标、已完成的工作、验证结果和待处理问题。仅回复总结，不执行其他操作。",
      "Briefly recap this conversation’s goal, completed work, verification and open questions. Respond only with the recap and take no other actions.")))));
  parts.push(section("export", tr("导出对话", "Export conversation"),
    note(tr("下载当前分支的用户和助手正文，可能包含项目提示词。分享前请检查内容。",
      "Download user and assistant text from this branch. Check for project instructions before sharing.")),
    button(tr("导出 Markdown", "Export Markdown"), () => run("export_markdown"))));
  parts.push(markdownPreview(actions), reportControls(state, actions));
  const resources = el("div", "stack stack--tight");
  resources.append(skillGroup(state, actions),
    projectImport(state, actions),
    resourceGroup("layers", tr("配置来源与优先级", "Configuration sources and priority"), actions),
    resourceGroup("warnings", tr("原生警告", "Native warnings"), actions),
    resourceGroup("providers", tr("模型提供商", "Model providers"), actions),
    resourceGroup("profiles", tr("权限配置列表", "Permission profiles"), actions),
    resourceGroup("experimental", tr("实验功能状态", "Experimental feature status"), actions),
    resourceGroup("hooks", tr("钩子", "Hooks") + (Array.isArray(state.hooks) ? " · " + state.hooks.length : ""), actions),
    resourceGroup("mcp", tr("MCP 服务", "MCP servers"), actions),
    resourceGroup("plugins", tr("已安装插件", "Installed plugins"), actions),
    resourceGroup("marketplace", tr("插件市场", "Marketplace"), actions, Boolean(state.localNative && state.manageResources)),
    resourceGroup("apps", tr("应用", "Apps"), actions));
  if (state.manageResources) resources.append(button(tr("重新加载 MCP", "Reload MCP"), () => {
    if (confirm(tr("重新加载所有 MCP 服务？共用该 Codex 配置的会话可能启动已配置的本地程序或连接网络服务。请先核对配置。",
      "Reload all MCP servers? Sessions using this Codex profile may start configured programs or connect to network services. Check their settings first."))) {
      run("mcp_reload", { confirmProfile: true });
    }
  }));
  parts.push(section("resources", tr("配置、技能与扩展", "Configuration, skills and extensions"), resources));
  return parts;
}
