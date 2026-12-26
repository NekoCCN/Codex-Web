import { tr } from "./locale.ts";
import { BUILTIN_COMMANDS, parseBuiltinInput } from "./builtin-commands.ts";
import { commandListIndex, isPlainCommandKey, scrollCommandRow } from "./command-list-keys.ts";
import { el, list, object, str } from "./dom.ts";
import { getExtraExtensionCommand } from "./extra-extension-actions.ts";

export const commandToken = /^(?:\/[A-Za-z0-9_-]{1,64}|(?:\/skill:|\$)[A-Za-z0-9_-]{1,64}(?::[A-Za-z0-9_-]{1,64})?)$/;
const prefix = /^(?:\/[A-Za-z0-9_-]{0,64}|(?:\/skill:|\$)[A-Za-z0-9_-]{0,64}(?::[A-Za-z0-9_-]{0,64})?)$/;
type Candidate = { readonly invocation: string; readonly description: string; readonly replacement?: string };

export function commandCatalog(raw: unknown) {
  return [
    ...BUILTIN_COMMANDS.map(command => ({ ...command, source: "builtin" })),
    ...list(raw).map(object).filter(command => parseBuiltinInput(str(command.invocation)).kind === "plain"),
  ];
}

export function installedExtension(command: ReturnType<typeof commandCatalog>[number]) {
  const invocation = str(command.invocation);
  if (command.source !== "extension" || !("machine" in command) || command.machine !== "omo-ext-v1" || !invocation.startsWith("/")) return;
  return getExtraExtensionCommand(invocation.slice(1));
}

export function inlineCommandCompletion(input: HTMLTextAreaElement, popup: HTMLElement,
  files: (id: string, query: string, signal: AbortSignal) => Promise<unknown>) {
  let search: { id: string; value: string; controller: AbortController } | undefined;
  let choices: readonly Candidate[] = [];
  let active = -1;
  let dismissed: string | undefined;
  let composing = false;

  function close() {
    search?.controller.abort();
    search = undefined;
    choices = [];
    active = -1;
    popup.hidden = true;
    input.removeAttribute("aria-activedescendant");
  }

  function display(next: Candidate[]) {
    if (next.length === choices.length && next.every((item, index) =>
      item.invocation === choices[index]?.invocation && item.description === choices[index]?.description)) return;
    choices = next;
    active = -1;
    input.removeAttribute("aria-activedescendant");
    popup.replaceChildren(...next.map((choice, index) => {
      const row = el("li");
      row.id = `inline-command-${index}`;
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", "false");
      row.append(el("code", "", choice.invocation), el("span", "small muted", choice.description));
      return row;
    }));
    popup.hidden = !next.length;
    popup.scrollTop = 0;
  }

  function mention(id: string, value: string, query: string) {
    if (search?.id === id && search.value === value) return;
    close();
    const controller = new AbortController();
    search = { id, value, controller };
    const { signal } = controller;
    const start = value.slice(0, value.length - query.length);
    const timer = setTimeout(async () => {
      if (signal.aborted) return;
      try {
        const matches = list(await files(id, query, signal)).map(object);
        if (signal.aborted || input.value !== value || document.activeElement !== input) return;
        display(matches.filter(row => str(row.path)).map(row => {
          const path = str(row.path);
          const name = /[\s"\\]/u.test(path) ? JSON.stringify(path) : path;
          return { invocation: "@" + path, replacement: start + name + (row.directory && name === path ? "/" : " "),
            description: row.directory ? tr("目录", "Folder") : tr("文件", "File") };
        }));
      } catch { if (!signal.aborted) close(); }
    }, 125);
    signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  }

  function select(index: number) {
    const choice = choices[index];
    if (!choice) return;
    if (search && input.value !== search.value) { close(); return; }
    const next = choice.replacement ?? choice.invocation + " ";
    if (next.length > input.maxLength) { close(); return; }
    input.value = next;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    close();
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  input.addEventListener("compositionstart", () => { composing = true; close(); });
  input.addEventListener("compositionend", () => { composing = false; });
  input.addEventListener("blur", close);
  popup.addEventListener("mousedown", event => event.preventDefault());
  popup.addEventListener("click", event => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const index = Array.from(popup.children).findIndex(row => row.contains(target));
    select(index);
  });

  return {
    get composing() { return composing; },
    reset() { dismissed = undefined; close(); },
    render(raw: unknown, canList: boolean, sessionId?: string) {
      const value = input.value;
      if (dismissed !== value) dismissed = undefined;
      if (!canList || composing || dismissed === value || document.activeElement !== input ||
          input.selectionStart !== value.length || input.selectionEnd !== value.length) {
        close();
        return;
      }
      const ref = sessionId && /(?:^|\s)@([^\s@"\u0000-\u001F]{0,256})$/u.exec(value);
      if (sessionId && ref && !value.startsWith("/")) { mention(sessionId, value, ref[1]); return; }
      if (!prefix.test(value)) { close(); return; }
      if (search) close();
      const skill = value.startsWith("$") || value.startsWith("/skill:");
      const query = value.toLowerCase().replace(/^\/skill:/, "$");
      const matches = new Map<string, Candidate>();
      for (const command of commandCatalog(raw)) {
        const invocation = str(command.invocation);
        if (!commandToken.test(invocation) || invocation.startsWith("$") !== skill) continue;
        const normalized = invocation.toLowerCase();
        if (normalized.startsWith(query) && !matches.has(invocation)) {
          matches.set(invocation, { invocation, description: str(command.description) });
        }
      }
      const next = [...matches.values()].sort((a, b) =>
        Number(b.invocation === query) - Number(a.invocation === query) || a.invocation.localeCompare(b.invocation));
      display(next);
    },
    key(event: KeyboardEvent): boolean {
      if (composing || popup.hidden || !isPlainCommandKey(event)) return false;
      switch (event.key) {
        case "Escape":
          dismissed = input.value;
          close();
          break;
        case "ArrowDown":
        case "ArrowUp":
        case "PageDown":
        case "PageUp": {
          const next = commandListIndex(event.key, active, popup.children, popup);
          if (next === undefined) return false;
          popup.children[active]?.setAttribute("aria-selected", "false");
          active = next;
          const current = popup.children[active];
          current.setAttribute("aria-selected", "true");
          input.setAttribute("aria-activedescendant", current.id);
          scrollCommandRow(popup, current);
          break;
        }
        case "Enter":
        case "Tab":
          if (active < 0) return false;
          select(active);
          break;
        default: return false;
      }
      event.preventDefault();
      return true;
    },
  };
}
