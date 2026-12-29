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
  const back = button(tr("返回列表", "Back to list"), () => void load(), "small button--quiet");
  const refresh = button(tr("刷新", "Refresh"), () => void load(selected), "small");
  const controls = el("div", "row");
  back.hidden = true;
  controls.append(back, refresh);
  const panel = section("nativeAgents", tr("Codex 原生子代理", "Codex subagents"), controls, feedback, body);

  async function load(id?: string) {
    if (actions.disposed.aborted || refresh.disabled) return;
    selected = id;
    back.hidden = !id;
    refresh.disabled = back.disabled = true;
    body.replaceChildren();
    notice(feedback, tr("正在读取子代理…", "Loading subagents…"));
    try {
      const data = await actions.inspect({ action: "native_agents", id });
      if (actions.disposed.aborted) return;
      notice(feedback, data.truncated ? tr("仅显示最近的部分记录。", "Showing recent records only.") : "");
      if (!id) {
        for (const agent of list(data.rows).map(object)) {
          const card = identity(agent);
          if (agent.preview) card.append(el("p", "small break", str(agent.preview)));
          const open = button(tr("查看对话和结果", "View transcript and result"), () => void load(str(agent.id)), "small");
          open.setAttribute("aria-label", [open.textContent, agent.name || agent.preview].filter(Boolean).join(" · "));
          card.append(open);
          body.append(card);
        }
        if (!body.childElementCount) notice(feedback, tr("此会话没有原生子代理。", "No native subagents in this thread."));
      } else {
        body.append(identity(data));
        const messages = list(data.messages).map(object);
        if (!messages.length) body.append(el("p", "small muted", tr("尚无可显示的对话。", "No conversation to show yet.")));
        for (const row of messages) {
          const label = row.role === "user" ? tr("任务", "Task") : row.role === "toolResult"
            ? row.isError ? tr("工具失败", "Tool failed") : tr("工具", "Tool")
            : data.status === "completed" && row === messages.at(-1) ? tr("结果", "Result") : tr("子代理", "Subagent");
          const message = el("div", "stack stack--tight");
          message.append(el("h4", "small muted", label), el("p", "plain", str(row.text)));
          body.append(message);
        }
      }
    } catch (error) {
      if (!actions.disposed.aborted) notice(feedback, errorText(error));
    } finally {
      refresh.disabled = back.disabled = false;
      if (id && !actions.disposed.aborted && panel.open) back.focus();
    }
  }
  panel.addEventListener("toggle", () => { if (panel.open) void load(selected); });
  return panel;
}
