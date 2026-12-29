import { el, list, num, object, str } from "./dom.ts";
import type { Wire } from "./dom.ts";
import { knownActivityState, timeText } from "./native-activity.ts";
import { taskDetail, taskExecution } from "./task-readout.ts";
import type { TaskExecution } from "./task-readout.ts";
import { executionTime, runtimeKey } from "./task-time.ts";
import { tr, uiLocale } from "./locale.ts";
import type { BindTaskOutput } from "./task-output.ts";

const unavailable = new Map([
  ["inactive", tr("会话未接入", "Session disconnected")],
  ["binding_unverified", tr("会话归属未核验", "Session ownership unverified")],
  ["unsupported", tr("宿主不支持", "Host unsupported")],
  ["native_unavailable", tr("宿主未报告", "Host did not report")],
  ["engine_unavailable", tr("宿主不可用", "Host unavailable")],
  ["web_unsupported", tr("Web 服务不支持", "Web server unsupported")],
  ["read_refused", tr("读取被拒绝", "Read refused")],
  ["read_failed", tr("读取失败，刷新重试", "Read failed. Refresh to retry")],
]);
const counts = new Intl.NumberFormat(uiLocale);
type Pane = "tasks";
type Snapshot = "waiting" | Wire;
type PaneOptions = {
  readonly snapshot?: Snapshot;
  readonly taskOutput?: (key: string) => BindTaskOutput;
};
function count(value: unknown): number | undefined {
  const n = num(value);
  return n !== undefined && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

export function runtimeMessage(data: Wire): string {
  switch (data.status) {
    case "unavailable": {
      return unavailable.get(str(data.reason)) ?? tr("不可用", "Unavailable");
    }
    case "ownership_changed": return tr("会话归属已变化", "Session ownership changed");
    default: return tr("数据无效", "Invalid data");
  }
}

export function canShowSnapshot(data: Wire): boolean {
  return data.status === "unavailable" && data.reason === "unsupported";
}

function liveRows(data: Wire): readonly Wire[] | undefined {
  if (data.status !== "ok") return;
  const entries = list(data.rows).map(object);
  if (!entries.length || entries.length > 256 || count(data.omittedCount) === undefined || !entries.every(row =>
    knownActivityState(str(row.status)) && executionTime(row.createdAt) !== undefined && executionTime(row.updatedAt) !== undefined)) return;
  return entries;
}

export function runtimeTaskIndex(data: Wire): ReadonlyMap<string, TaskExecution> {
  const unique = new Map<string, TaskExecution>();
  const duplicates = new Set<string>();
  for (const row of liveRows(data) ?? []) {
    const key = runtimeKey(row.key);
    if (!key || duplicates.has(key)) continue;
    if (unique.delete(key)) duplicates.add(key);
    else unique.set(key, taskExecution(row));
  }
  return unique;
}

export const taskRosterRows = (data: Wire): readonly Wire[] | undefined => liveRows(data);

function rows(kind: Pane, data: readonly Wire[], options: PaneOptions & { readonly taskKeys?: ReadonlyMap<string, TaskExecution> } = {}): HTMLElement {
  const { taskOutput, taskKeys, snapshot } = options;
  const persisted = snapshot !== undefined;
  const result = el("ol", persisted ? "inline-list numerical" : "execution-roster numerical");
  for (const [i, row] of data.entries()) {
    const item = el("li", "stack stack--tight");
    const created = row.startedAt, updated = row.completedAt;
    const state = knownActivityState(str(row.status)) ?? tr("状态未知", "Unknown status");
    const label = str(persisted ? row.description : row.title);
    const title = label || `${tr("任务", "Task")} ${counts.format(i + 1)}`;
    const heading = `${title} · ${state}`;
    const key = runtimeKey(row.key);
    if (!persisted) {
      item.append(taskDetail(row, [title, state], taskKeys?.has(key) ? {
        key, bindOutput: taskOutput?.(key),
      } : undefined));
      result.append(item);
      continue;
    }
    item.append(el("p", "metric-label small", heading));
    if (num(created) !== undefined) {
      item.append(el("p", "small muted", persisted && kind === "tasks"
        ? tr(`开始：${timeText(created)}`, `Started: ${timeText(created)}`) : tr(`创建：${timeText(created)}`, `Created: ${timeText(created)}`)));
    }
    if (num(updated) !== undefined && updated !== created) {
      item.append(el("p", "small muted", persisted && kind === "tasks"
        ? tr(`结束：${timeText(updated)}`, `Ended: ${timeText(updated)}`) : tr(`更新：${timeText(updated)}`, `Updated: ${timeText(updated)}`)));
    }
    result.append(item);
  }
  return result;
}

function snapshotSection(kind: Pane, snapshot: Snapshot): HTMLElement {
  const section = el("section", "subpanel stack stack--tight");
  section.append(el("h4", "", tr("磁盘快照 · 只读", "Saved snapshot · Read-only")));
  if (snapshot === "waiting") {
    const status = el("p", "small muted", tr("读取快照…", "Loading snapshot…"));
    status.setAttribute("role", "status");
    section.append(status);
  } else if (snapshot.status === "ok") {
    const entries = list(snapshot.tasks).map(object);
    section.append(el("p", "small muted", tr(`保存于 ${timeText(snapshot.updatedAt)}`, `Saved ${timeText(snapshot.updatedAt)}`)));
    section.append(entries.length ? rows(kind, entries, { snapshot }) : el("p", "small muted",
      tr("快照无匹配记录。", "No matching records in snapshot.")));
  } else {
    section.append(el("p", "small muted", tr("没有可读快照。", "No readable snapshot.")));
  }
  return section;
}

export function renderRuntimePane(kind: Pane, data?: Wire, { snapshot, taskOutput }: PaneOptions = {}): HTMLElement[] {
  const section = el("section", "subpanel stack stack--tight execution-section");
  section.append(el("h3", "", tr("子代理任务", "Subagent tasks")));
  const status = el("p", "small muted");
  status.setAttribute("role", "status");
  section.append(status);
  if (!data) {
    status.textContent = tr("读取中…", "Loading…");
  } else if (data.status === "empty") {
    status.textContent = tr("无子代理任务", "No subagent tasks");
  } else if (data.status === "ok") {
    const entries = liveRows(data);
    const omitted = count(data.omittedCount);
    if (entries) {
      status.hidden = true;
      section.append(rows(kind, entries, { taskOutput, taskKeys: runtimeTaskIndex(data) }));
      if (omitted) section.append(el("p", "small muted", tr(`另有 ${counts.format(omitted)} 项未显示`,
        `${counts.format(omitted)} omitted`)));
    } else status.textContent = runtimeMessage({});
  } else {
    status.textContent = runtimeMessage(data);
  }
  return [section, ...(data && snapshot && canShowSnapshot(data) ? [snapshotSection(kind, snapshot)] : [])];
}
