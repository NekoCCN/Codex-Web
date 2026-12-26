import { el, fold, list, num, object, str } from "./dom.ts";
import type { Wire } from "./dom.ts";
import { tr, uiLocale } from "./locale.ts";

const states: Readonly<Record<string, string>> = {
  pending: tr("等待中", "Pending"),
  queued: tr("排队中", "Queued"),
  scheduled: tr("已调度", "Scheduled"),
  blocked: tr("被依赖阻塞", "Blocked by dependencies"),
  paused: tr("已暂停", "Paused"),
  running: tr("运行中", "Running"),
  completed: tr("已完成", "Completed"),
  done: tr("已完成", "Completed"),
  success: tr("成功", "Succeeded"),
  failed: tr("失败", "Failed"),
  error: tr("出错", "Error"),
  cancelled: tr("已取消", "Canceled"),
  skipped: tr("已跳过", "Skipped"),
  interrupted: tr("已中断", "Interrupted"),
  lost: tr("已失联", "Lost contact"),
};
const unknownTime = tr("未知时间", "Unknown time");
const number = new Intl.NumberFormat(uiLocale);

export const knownActivityState = (value: string): string | undefined => Object.hasOwn(states, value) ? states[value] : undefined;
const stateText = (value: string): string => knownActivityState(value) ?? value;

export function timeText(value: unknown): string {
  const timestamp = num(value);
  if (timestamp === undefined) return unknownTime;
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? unknownTime : date.toLocaleString(uiLocale, { hour12: false });
}

function durationText(startedAt: unknown, completedAt: unknown): string {
  const start = num(startedAt);
  const end = num(completedAt);
  if (start === undefined || end === undefined || end < start) return "";
  const seconds = Math.round((end - start) / 1000);
  if (seconds < 60) return tr(`${number.format(seconds)} 秒`, `${number.format(seconds)} sec`);
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return tr(`${number.format(minutes)} 分钟`, `${number.format(minutes)} min`);
  const hours = number.format(Math.floor(minutes / 60));
  const remainder = number.format(minutes % 60);
  return tr(`${hours} 小时 ${remainder} 分钟`, `${hours} hr ${remainder} min`);
}

function renderTasks(tasks: readonly Wire[]): HTMLElement {
  const items = el("ul", "inline-list");
  for (const raw of tasks) {
    const task = object(raw);
    const timing = [timeText(task.startedAt), task.completedAt === undefined ? "" : timeText(task.completedAt)]
      .filter(value => value && value !== unknownTime);
    const duration = durationText(task.startedAt, task.completedAt);
    const item = el("li", "stack stack--tight");
    item.append(el("p", "plain", str(task.description) || tr("子任务", "Subtask")));
    item.append(el("p", "small muted break", [
      str(task.id) ? tr(`任务 ID：${str(task.id)}`, `Task ID: ${str(task.id)}`) : "",
      str(task.agent) ? tr(`智能体：${str(task.agent)}`, `Agent: ${str(task.agent)}`) : "",
      str(task.model) ? tr(`模型：${str(task.model)}`, `Model: ${str(task.model)}`) : "",
      str(task.status) ? tr(`状态：${stateText(str(task.status))}`, `Status: ${stateText(str(task.status))}`) : "",
      timing.length ? tr(`时间：${timing.join(" → ")}${duration ? `（耗时 ${duration}）` : ""}`,
        `Time: ${timing.join(" → ")}${duration ? ` (${duration} elapsed)` : ""}`) : "",
    ].filter(Boolean).join(" · ")));
    items.append(item);
  }
  return fold(tr(`子任务（${number.format(items.childElementCount)}）`, `Subtasks (${number.format(items.childElementCount)})`), items);
}

const unavailableReason: Readonly<Record<string, string>> = {
  "unreadable": tr("无法读取子任务记录。", "Cannot read saved subtasks."),
  "invalid-id": tr("会话标识无效。", "Invalid session ID."),
  "session-unavailable": tr("请先恢复会话。", "Resume the session first."),
  "missing-projection": tr("此会话还没有子任务记录。", "No saved subtasks for this session."),
};

export function renderNativeActivity(data: Wire): HTMLElement {
  const result = el("div", "stack stack--tight");
  const subtasks = el("section", "subpanel stack stack--tight");
  subtasks.id = "runtime-subagent";
  subtasks.tabIndex = -1;
  subtasks.append(el("h3", "", tr("子代理", "Subagents")));
  result.append(subtasks);
  if (str(data.status) !== "ok") {
    const reason = str(data.reason);
    const message = unavailableReason[reason] ?? tr("原生任务快照不可用。", "Native task snapshot unavailable.");
    subtasks.append(el("p", "small muted", message));
    return result;
  }
  subtasks.append(el("p", "small muted", tr(`保存于 ${timeText(data.updatedAt)}`, `Saved ${timeText(data.updatedAt)}`)));
  const tasks = list(data.tasks).map(object);
  if (tasks.length) subtasks.append(renderTasks(tasks));
  else subtasks.append(el("p", "small muted", tr("快照无子代理记录。", "No subagents in snapshot.")));
  return result;
}
