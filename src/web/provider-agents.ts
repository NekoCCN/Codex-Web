import { button, el, errorText, list, notice, object, str, type Wire } from "./dom.ts";
import { tr } from "./locale.ts";
import { section, type PanelActions } from "./provider-panel.ts";

const states = new Map([
  ["active", tr("运行中", "Running")], ["idle", tr("空闲", "Idle")], ["notLoaded", tr("未加载", "Not loaded")],
  ["systemError", tr("系统错误", "System error")], ["failed", tr("失败", "Failed")],
  ["completed", tr("已完成", "Completed")], ["interrupted", tr("已中断", "Interrupted")],
]);

function identity(agent: Wire) {
  const block = el("div", "stack stack--tight");
  const model = [agent.provider, agent.model].filter(Boolean).join("/");
  const name = [agent.name, agent.role].filter(Boolean).join(" · ") || tr("子代理", "Subagent");
  block.append(el("strong", "break", name), el("p", "small muted break",
    [states.get(str(agent.status)) ?? tr("状态未知", "Unknown status"), model, agent.reasoning].filter(Boolean).join(" · ")));
  return block;
}

export function nativeAgents(actions: PanelActions) {
  const feedback = el("p", "small muted"), body = el("div", "stack");
  feedback.setAttribute("role", "status");
  let selected: string | undefined;
  let snapshot = "";
  let timer: number | undefined;
  let read: AbortController | undefined;
  const back = button(tr("返回列表", "Back to list"), () => select(), "small button--quiet");
  const refresh = button(tr("刷新", "Refresh"), () => void load(), "small");
  const controls = el("div", "row");
  back.hidden = true;
  controls.append(back, refresh);
  const panel = section("nativeAgents", tr("Codex 原生子代理", "Codex subagents"), controls, feedback, body);

  function stop() {
    window.clearTimeout(timer);
    read?.abort();
    read = undefined;
  }

  function select(id?: string) {
    const previous = selected;
    selected = id;
    snapshot = "";
    body.replaceChildren();
    back.hidden = !id;
    (id ? back : refresh).focus();
    void load(previous);
  }

  function render(data: Wire, agents: Wire[], restore?: string) {
    const key = JSON.stringify(data);
    notice(feedback, !selected && !agents.length ? tr("此会话没有原生子代理。", "No native subagents in this thread.")
      : data.truncated ? tr("仅显示最近的部分记录。", "Showing recent records only.") : "");
    if (snapshot === key) return;
    snapshot = key;
    const focused = document.activeElement;
    const focus = focused === refresh ? restore : focused instanceof HTMLElement && body.contains(focused) ? focused.dataset.agent : undefined;
    body.replaceChildren();
    if (!selected) {
      for (const agent of agents) {
        const card = identity(agent);
        if (agent.preview) card.append(el("p", "small break", str(agent.preview)));
        const open = button(tr("查看对话和结果", "View transcript and result"), () => select(str(agent.id)), "small");
        open.dataset.agent = str(agent.id);
        open.setAttribute("aria-label", [open.textContent, agent.name || agent.preview].filter(Boolean).join(" · "));
        card.append(open);
        body.append(card);
        if (open.dataset.agent === focus) open.focus({ preventScroll: !restore });
      }
      return;
    }
    body.append(identity(data));
    const messages = list(data.messages).map(object);
    if (!messages.length) body.append(el("p", "small muted", tr("尚无可显示的对话。", "No conversation to show yet.")));
    for (const row of messages) {
      const label = row.role === "user" ? tr("任务", "Task")
        : row.role === "toolCall" ? row.running ? tr("工具运行中", "Tool running") : tr("工具调用", "Tool call")
        : row.role === "toolResult" ? row.isError ? tr("工具失败", "Tool failed") : tr("工具结果", "Tool result")
        : data.status === "completed" && row === messages.at(-1) ? tr("结果", "Result") : tr("子代理", "Subagent");
      const message = el("div", "stack stack--tight");
      message.append(el("h4", "small muted", label), el("p", "plain", str(row.text)));
      body.append(message);
    }
  }

  function visible() {
    return panel.isConnected && panel.open && !document.hidden && !actions.disposed.aborted;
  }

  async function load(restore?: string) {
    stop();
    if (!visible()) return;
    const request = read = new AbortController();
    if (!snapshot) notice(feedback, tr("正在读取子代理…", "Loading subagents…"));
    let delay = 3000;
    try {
      const data = await actions.inspect({ action: "native_agents", id: selected }, request.signal);
      if (read !== request || !visible()) return;
      const agents = list(data.rows).map(object);
      if (data.status === "active" || agents.some(agent => agent.status === "active")) delay = 750;
      render(data, agents, restore);
    } catch (error) {
      if (read === request && visible()) {
        snapshot = "";
        body.replaceChildren();
        notice(feedback, errorText(error));
      }
    } finally {
      if (read === request && visible()) {
        read = undefined;
        timer = window.setTimeout(() => void load(), delay);
      }
    }
  }
  const sync = () => void load();
  panel.addEventListener("toggle", sync);
  document.addEventListener("visibilitychange", sync, { signal: actions.disposed });
  actions.disposed.addEventListener("abort", stop, { once: true });
  return panel;
}
