import { byId, el, notice, object } from "./dom.ts";
import { tr } from "./locale.ts";

const key = "codex-web-status-display";
const labels = {
  context: tr("上下文用量", "Context usage"), cache: tr("最新缓存", "Latest cache"),
  run: tr("运行状态", "Run state"), model: tr("模型", "Model"), effort: tr("思考档", "Reasoning"),
  folder: tr("目录名", "Folder name"), session: tr("会话名", "Session name"),
};
type Item = keyof typeof labels;
const tabItems: Item[] = ["run", "model", "folder", "session"];
const lineItems: Item[] = ["context", "cache", "run", "model", "effort", "folder", "session"];
type Settings = { label: string; tab: Item[]; line: Item[] };
const defaults: Settings = { label: "", tab: [], line: ["context", "cache"] };
const clean = (value: string) => Array.from(value.replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ").replace(/\s+/gu, " ").trim()).slice(0, 64).join("");

// Never persist the resolved title, workspace, model or session name.
export function readStatusDisplay(raw: string | null): Settings {
  if (!raw || raw.length > 1024) return defaults;
  try {
    const value = object(JSON.parse(raw));
    if (Object.keys(value).length !== 3) return defaults;
    const { label, tab, line } = value;
    const valid = (entries: unknown, allowed: Item[]): entries is Item[] => Array.isArray(entries)
      && new Set(entries).size === entries.length && entries.every(id => allowed.includes(id));
    if (typeof label === "string" && label === clean(label) && valid(tab, tabItems) && valid(line, lineItems)) {
      return { label, tab, line };
    }
  } catch { /* Ignore damaged local preferences. */ }
  return defaults;
}

function controls(section: "tab" | "line", items: Item[]) {
  const root = byId("display-" + section + "-fields", HTMLElement);
  return items.map(id => {
    const input = el("input");
    input.type = "checkbox";
    input.id = "display-" + section + "-" + id;
    const label = el("label", "row small");
    label.append(input, labels[id]);
    root.append(label);
    return { id, input };
  });
}

type Snapshot = Omit<Record<Item, string>, "folder"> & { cwd: string };
export function createStatusDisplay() {
  const original = document.title;
  const dialog = byId("display-dialog", HTMLDialogElement);
  const form = byId("display-form", HTMLFormElement);
  const label = byId("display-title", HTMLInputElement);
  const error = byId("display-error", HTMLElement);
  const preview = byId("display-preview", HTMLElement);
  const extra = byId("extra-status", HTMLElement);
  const context = byId("context-usage", HTMLElement);
  const cache = byId("cache-usage", HTMLElement);
  const tab = controls("tab", tabItems);
  const line = controls("line", lineItems);
  label.placeholder = original;
  let settings = defaults;
  try { settings = readStatusDisplay(localStorage.getItem(key)); } catch { /* Browser storage is optional. */ }
  let values: Partial<Record<Item, string>> = {};
  const selected = (group: typeof tab) => group.flatMap(({ id, input }) => input.checked ? [id] : []);
  const draft = (): Settings => ({ label: clean(label.value), tab: selected(tab), line: selected(line) });
  const title = (prefs: Settings) => [prefs.label || original, ...prefs.tab.map(id => values[id])].filter(Boolean).join(" · ");
  const updatePreview = () => { preview.textContent = title(draft()); };
  function render() {
    const text = title(settings);
    if (document.title !== text) document.title = text;
    const { line } = settings;
    notice(context, line.includes("context") ? values.context : "");
    notice(cache, line.includes("cache") ? values.cache : "");
    const details = line.filter(id => id !== "context" && id !== "cache").map(id => values[id]).filter(Boolean);
    notice(extra, details.join(" · "));
    extra.parentElement!.toggleAttribute("data-custom", line.join() !== defaults.line.join());
    if (dialog.open) updatePreview();
  }
  function load(prefs: Settings) {
    label.value = prefs.label;
    for (const item of tab) item.input.checked = prefs.tab.includes(item.id);
    for (const item of line) item.input.checked = prefs.line.includes(item.id);
    notice(error);
    updatePreview();
  }
  function show(panel: "title" | "statusline" = "title") {
    load(settings);
    dialog.showModal();
    (panel === "title" ? label : line[0].input).focus();
    return dialog.open;
  }
  byId("display-preferences", HTMLButtonElement).addEventListener("click", () => show());
  byId("display-cancel", HTMLButtonElement).addEventListener("click", () => dialog.close());
  byId("display-reset", HTMLButtonElement).addEventListener("click", () => load(defaults));
  dialog.addEventListener("close", () => {
    if (dialog.open) return;
    label.value = "";
    preview.replaceChildren();
  });
  form.addEventListener("input", updatePreview);
  form.addEventListener("submit", event => {
    event.preventDefault();
    settings = draft();
    render();
    try {
      const value = JSON.stringify(settings);
      if (value === JSON.stringify(defaults)) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
      dialog.close();
    } catch {
      notice(error, tr("已应用到本页，浏览器无法保存。", "Applied to this page. Browser storage is unavailable."));
    }
  });
  window.addEventListener("storage", event => {
    if (event.storageArea !== localStorage || event.key !== null && event.key !== key) return;
    settings = readStatusDisplay(event.newValue);
    render();
  });
  render();
  return { show, update(data?: Snapshot) {
    values = data ? { context: data.context, cache: data.cache, run: data.run, model: clean(data.model),
      effort: clean(data.effort), session: clean(data.session), folder: clean(data.cwd.split(/[\\/]/u).filter(Boolean).at(-1) ?? "") } : {};
    render();
  } };
}
