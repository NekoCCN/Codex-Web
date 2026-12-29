import { object, str } from "./dom.ts";
import type { Wire } from "./dom.ts";
import type { TaskExecution } from "./task-readout.ts";
import { createTaskOutput } from "./task-output.ts";
import { tr } from "./locale.ts";
import { knownActivityState } from "./native-activity.ts";

export function floatingTaskReader(dialog: HTMLDialogElement, elements: {
  readonly title: HTMLElement; readonly model: HTMLElement; readonly state: HTMLElement;
  readonly host: HTMLElement; readonly closeButton: HTMLButtonElement;
}, compact: MediaQueryList, fallback: () => HTMLElement) {
  const { title, model, state, host, closeButton } = elements;
  const output = createTaskOutput();
  const picker = document.createElement("select");
  picker.id = "task-reader-switch";
  picker.setAttribute("aria-label", tr("切换子代理", "Switch subagent"));
  title.after(picker);
  let tasks: ReadonlyMap<string, TaskExecution> = new Map();
  let selected: { key: string; trigger: HTMLButtonElement } | undefined;
  let observedStatus: string | undefined;
  function choices() {
    if (!selected) return;
    picker.hidden = tasks.size < 2;
    title.hidden = !picker.hidden;
    let i = 0;
    for (const [key, task] of tasks) {
      const label = `#${i + 1} · ${task.title || task.description || tr("子代理", "Subagent")}`;
      const option = picker.options[i];
      if (option?.value !== key || option.text !== label) picker.options[i] = new Option(label, key);
      i++;
    }
    if (picker.length !== i) picker.length = i;
    if (picker.value !== selected.key) picker.value = selected.key;
  }
  function facts(task?: TaskExecution, status = "") {
    state.textContent = observedStatus ?? status;
    state.hidden = !state.textContent;
    model.textContent = task?.effectiveModel
      ? [task.effectiveModel, task.reasoning].filter(Boolean).join(" · ")
      : task?.configuredModel ? `${tr("请求", "Requested")}: ${task.configuredModel}` : "";
    model.hidden = !model.textContent;
  }
  function close(restore = false) {
    const previous = selected;
    selected = undefined;
    observedStatus = undefined;
    output.reset();
    picker.onchange = null;
    picker.replaceChildren();
    title.textContent = "";
    facts();
    delete dialog.dataset.taskState;
    delete dialog.dataset.taskArrival;
    if (dialog.open) dialog.close();
    if (!restore || !previous) return;
    const { key, trigger } = previous;
    const replacement = document.querySelector<HTMLElement>(`.task-run[open][data-task-key="${key}"] .task-reader-open`);
    const target = trigger.getClientRects().length ? trigger : replacement?.getClientRects().length ? replacement : fallback();
    target.focus({ preventScroll: true });
  }
  closeButton.addEventListener("click", () => close(true));
  dialog.addEventListener("cancel", event => { event.preventDefault(); close(true); });
  return {
    close,
    updateState(read: (key: string) => string | undefined) {
      if (!selected) return;
      const next = read(selected.key);
      if (next === dialog.dataset.taskState) return;
      const previous = dialog.dataset.taskState;
      delete dialog.dataset.taskArrival;
      if (!next) { delete dialog.dataset.taskState; return; }
      dialog.dataset.taskState = next;
      observedStatus = knownActivityState(next);
      if (observedStatus) { state.textContent = observedStatus; state.hidden = false; }
      if (previous === "running" && next === "completed") dialog.dataset.taskArrival = "done";
      if (previous === "running" && (next === "failed" || next === "error" || next === "lost")) dialog.dataset.taskArrival = "failed";
    },
    dismiss() {
      if (!dialog.open) return false;
      close(dialog.contains(document.activeElement));
      return true;
    },
    keep(index: ReadonlyMap<string, TaskExecution>) {
      tasks = index;
      if (selected && !tasks.has(selected.key)) close();
      else choices();
    },
    open({ key, trigger, read, readTranscript, keyboard }: {
      readonly key: string; readonly trigger: HTMLButtonElement;
      readonly read: (key: string, cursor: string | undefined, signal: AbortSignal) => Promise<Wire>;
      readonly readTranscript?: (key: string, cursor: string | undefined, signal: AbortSignal) => Promise<Wire>;
      readonly keyboard: boolean;
    }) {
      if (dialog.open && selected?.key === key) { closeButton.focus(); return; }
      close();
      function show(key: string) {
        const task = tasks.get(key);
        if (!task) return close();
        output.reset();
        selected = { key, trigger };
        observedStatus = undefined;
        delete dialog.dataset.taskArrival;
        const summary = document.querySelector(`.task-run[data-task-key="${key}"] summary`);
        const stage = summary?.querySelector<HTMLElement>(".execution-state");
        if (stage?.dataset.state) dialog.dataset.taskState = stage.dataset.state;
        else delete dialog.dataset.taskState;
        title.textContent = task.title || summary?.querySelector(".execution-heading strong")?.textContent || tr("子代理", "Subagent");
        choices();
        facts(task, stage?.textContent);
        output.bind(key, dialog, host, undefined, (effective, status) => {
          if (!status) { facts(); return; }
          const data = object(effective);
          const provider = str(data.provider), id = str(data.modelId), reasoning = str(data.reasoning);
          facts(provider && id ? { ...task, effectiveModel: `${provider}/${id}`, reasoning } : tasks.get(key), status);
        }, read, undefined, readTranscript);
        if (host.parentElement) host.parentElement.scrollTop = 0;
      }
      picker.onchange = () => show(picker.value);
      show(key);
      if (!selected) return;
      dialog.toggleAttribute("data-keyboard-open", keyboard);
      if (compact.matches) dialog.showModal();
      else dialog.show();
      closeButton.focus({ preventScroll: true });
    },
  };
}
