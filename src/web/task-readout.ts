import { button, el, fold, object, str } from "./dom.ts";
import type { Wire } from "./dom.ts";
import { elapsedText, executionText, executionTime } from "./task-time.ts";
import { knownActivityState, timeText } from "./native-activity.ts";
import { tr } from "./locale.ts";
import type { BindTaskOutput } from "./task-output.ts";

const stateLabel = (state: string) => knownActivityState(state) ?? tr("状态未知", "Unknown status");
export type TaskExecution = {
  readonly title: string;
  readonly description: string;
  readonly configuredModel: string;
  readonly effectiveModel: string;
  readonly reasoning: string;
};
type Fact = readonly [label: string, value: string | HTMLElement, direction?: "ltr"];
function executionFacts(items: readonly Fact[]): HTMLElement {
  const facts = el("dl", "capability-list small numerical break");
  for (const [label, value, direction] of items) {
    const row = el("div");
    const cell = el("dd", value ? "" : "muted");
    cell.append(typeof value === "string" && value && direction ? executionText(value, direction)
      : value || tr("未报告", "Not reported"));
    row.append(el("dt", "", label), cell);
    facts.append(row);
  }
  return facts;
}

function modelFacts(task?: TaskExecution): readonly Fact[] {
  return [[tr("生效模型", "Effective model"), task?.effectiveModel ?? "", "ltr"],
    ...(task?.reasoning ? [[tr("推理档位", "Reasoning"), task.reasoning, "ltr"] as const] : [])];
}

export function taskExecution(row: Wire): TaskExecution {
  const effective = object(row.effectiveModel);
  const provider = str(effective.provider);
  const model = str(effective.modelId);
  return { title: str(row.title), description: str(row.description), configuredModel: str(row.configuredModel),
    effectiveModel: provider && model ? `${provider}/${model}` : "", reasoning: provider && model ? str(effective.reasoning) : "" };
}

export function executionState(state: string, label = stateLabel(state)): HTMLElement {
  const chip = el("span", "execution-state", label);
  chip.dataset.state = state;
  return chip;
}

function routeMeta(agent: string, category: string, labels: boolean): HTMLElement | "" {
  if (!agent && !category) return "";
  const route = el("span");
  for (const [id, label] of [[agent, tr("代理：", "Agent: ")], [category, tr("类别：", "Category: ")]] as const) {
    if (!id) continue;
    if (route.hasChildNodes()) route.append(" · ");
    if (labels) route.append(label);
    route.append(executionText(id, "ltr"));
  }
  return route;
}

function taskElapsed(row: Wire): string {
  return elapsedText(executionTime(row.createdAt), executionTime(row.updatedAt));
}

export function taskMeta(row: Wire): HTMLElement {
  const route = routeMeta(str(row.agent), str(row.category), false);
  const elapsed = taskElapsed(row);
  const meta = el("p", "execution-meta small muted numerical");
  if (route) meta.append(route);
  if (elapsed) meta.append(route ? ` · ${elapsed}` : elapsed);
  meta.hidden = !route && !elapsed;
  return meta;
}

const rosterScrolls = new WeakMap<HTMLDetailsElement, number>();
export function taskDetail(row: Wire, heading: readonly [string, string], link?: {
  readonly key: string;
  readonly bindOutput?: BindTaskOutput;
}): HTMLDetailsElement {
  const task = taskExecution(row);
  const description = task.description ? el("p", "task-description break", task.description) : undefined;
  if (description) description.dir = "auto";
  const model = (observed: TaskExecution) => executionFacts(modelFacts(observed));
  let report = model(task);
  const metadata = fold(tr("执行明细", "Execution metadata"), executionFacts([
    [tr("路由", "Route"), routeMeta(str(row.agent), str(row.category), true)],
    [tr("执行方式", "Execution mode"), str(row.executionMode), "ltr"],
    [tr("请求模型", "Requested model"), task.configuredModel, "ltr"],
    [tr("创建", "Created"), timeText(row.createdAt)], [tr("更新", "Updated"), timeText(row.updatedAt)],
    [tr("记录时长", "Recorded span"), taskElapsed(row)],
  ]));
  metadata.className = "task-metadata";
  const output = link?.bindOutput ? el("div", "task-output-host") : undefined;
  const actions = el("div", "row execution-actions");
  const navigation = el("div", "row row--between task-reader-navigation");
  const back = button(tr("返回名册", "Back to agents"), closeReader, "button--quiet task-back");
  navigation.append(back);
  const detail = fold("", navigation, ...(description ? [description] : []), report, actions, ...(output ? [output] : []), metadata);
  const label = el("span", "execution-heading");
  const name = el("strong");
  name.append(executionText(heading[0]));
  label.append(name, executionState(str(row.status), heading[1]));
  const summary = detail.querySelector("summary")!;
  summary.append(label, taskMeta(row));
  detail.className = "task-run";
  detail.name = "native-subagent-task";
  if (link) detail.dataset.taskKey = link.key;
  const scroller = () => detail.closest<HTMLElement>("#details-scroll");
  summary.addEventListener("click", event => {
    if (detail.open) {
      event.preventDefault();
      closeReader();
    } else {
      const top = scroller()?.scrollTop;
      if (top !== undefined) rosterScrolls.set(detail, top);
      detail.open = true;
      event.preventDefault();
      focusExecution(summary);
    }
  });
  detail.addEventListener("keydown", event => {
    if (!detail.open || event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
    event.preventDefault();
    closeReader();
  });
  function closeReader() {
    detail.open = false;
    const scroll = scroller();
    const rosterScroll = rosterScrolls.get(detail);
    if (scroll && rosterScroll !== undefined) scroll.scrollTop = rosterScroll;
    summary.focus({ preventScroll: true });
    summary.scrollIntoView({ block: "nearest" });
  }
  const old = link && document.querySelector<HTMLDetailsElement>(`#runtime-subagent .task-run[open][data-task-key="${link.key}"]`);
  if (old) {
    const rosterScroll = rosterScrolls.get(old);
    if (rosterScroll !== undefined) rosterScrolls.set(detail, rosterScroll);
    metadata.open = old.querySelector<HTMLDetailsElement>(".task-metadata")?.open === true;
    const focused = document.activeElement;
    const control = old.contains(focused) && (focused?.matches(".task-back") ? back
      : focused?.matches(".task-metadata > summary") ? metadata.querySelector("summary") : undefined);
    if (control) queueMicrotask(() => {
      if (detail.open && document.activeElement === summary && control.getClientRects().length) control.focus({ preventScroll: true });
    });
  }
  if (output) link?.bindOutput?.(detail, output, actions, effectiveModel => {
    const observed = taskExecution({ effectiveModel });
    const next = model(observed.effectiveModel ? observed : task);
    report.replaceWith(next);
    report = next;
  });
  return detail;
}

export function focusExecution(summary: HTMLElement, anchor = summary): void {
  summary.focus({ preventScroll: true });
  anchor.scrollIntoView({ block: "start", inline: "nearest" });
}
