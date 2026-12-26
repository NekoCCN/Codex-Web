import { parseSession, type Api, type Session } from "./api.ts";
import { byId, errorText, list, notice, object, option, str } from "./dom.ts";
import { tr } from "./locale.ts";

export function cliLive(api: Api, onClose: () => void, join: (session: Session) => void, allowed: (cwd: string) => boolean) {
  const modal = byId("cli-live-dialog", HTMLDialogElement);
  const select = byId("cli-live-session", HTMLSelectElement);
  const connect = byId("cli-live-connect", HTMLButtonElement);
  const refresh = byId("cli-live-refresh", HTMLButtonElement);
  const close = byId("cli-live-close", HTMLButtonElement);
  const alert = byId("cli-live-error", HTMLElement);
  const status = byId("cli-live-status", HTMLElement);
  const choice = byId("cli-live-choice", HTMLElement);
  const guide = byId("shared-setup", HTMLDetailsElement);
  let transport: "waiting" | "open" | "lost" = "waiting";
  let request: AbortController | undefined;
  let joining = false;
  let opened = false;

  function render() {
    const cwd = select.selectedOptions[0]?.dataset.cwd;
    const busy = Boolean(request) || joining;
    notice(byId("cli-live-workspace", HTMLElement), cwd);
    select.disabled = busy;
    refresh.disabled = busy;
    close.disabled = joining;
    connect.disabled = busy || !cwd || !allowed(cwd) || transport !== "open";
  }

  async function listLoaded() {
    if (!modal.open || joining) return;
    request?.abort();
    const read = request = new AbortController();
    const previous = select.value;
    select.replaceChildren();
    choice.hidden = true;
    notice(alert);
    notice(status, tr("正在读取共享会话…", "Loading shared threads…"));
    render();
    try {
      const data = await api.request("/api/cli-live", undefined, AbortSignal.any([read.signal, AbortSignal.timeout(15_000)]));
      if (request !== read) return;
      for (const row of list(data.sessions).map(object)) {
        const cwd = str(row.cwd), id = str(row.id);
        if (!id || !allowed(cwd)) continue;
        const item = option((row.running ? tr("运行中 · ", "Running · ") : "") + (str(row.name) || cwd), id);
        item.dataset.cwd = cwd;
        select.append(item);
      }
      if ([...select.options].some(row => row.value === previous)) select.value = previous;
      choice.hidden = !select.length;
      guide.open = data.available !== true;
      notice(status, !data.available ? tr("未连接共享服务。独立模式可从会话管理恢复 CLI 历史。", "No shared server. Resume CLI history in Sessions when running standalone.")
        : !select.length ? tr("当前工作目录没有已载入的会话。", "No loaded threads in the current workspaces.")
        : tr("加入后可收发消息。关闭网页连接不会停止共享回合。", "Join to send messages. Disconnecting Web leaves shared turns running."));
    } catch (error) {
      if (request === read) { notice(status); notice(alert, errorText(error)); }
    } finally {
      if (request === read) { request = undefined; render(); }
    }
  }
  select.addEventListener("change", render);
  refresh.addEventListener("click", () => void listLoaded());
  close.addEventListener("click", () => modal.close());
  modal.addEventListener("cancel", event => { if (joining) event.preventDefault(); });
  modal.addEventListener("close", () => {
    request?.abort();
    request = undefined;
    if (!opened) onClose();
    opened = false;
  });
  connect.addEventListener("click", async () => {
    if (connect.disabled) return;
    joining = true;
    notice(alert);
    render();
    try {
      const data = await api.cliLiveAction(select.value, { action: "connect" });
      const session = parseSession(data.session);
      if (!session || !allowed(session.cwd)) throw new Error(tr("会话已变化，请刷新。", "Thread changed. Refresh."));
      opened = true;
      modal.close();
      join(session);
    } catch (error) { notice(alert, errorText(error)); }
    finally { joining = false; render(); }
  });
  return {
    open() { if (!modal.open) { modal.showModal(); void listLoaded(); } },
    scopeChanged() { if (modal.open) void listLoaded(); },
    setTransport(next: typeof transport) { transport = next; render(); },
  };
}
