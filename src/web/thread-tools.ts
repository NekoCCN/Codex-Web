import { RequestError } from "./api.ts";
import { button, codeBlock, el, errorText, field, list, notice, object, option, str, type Wire } from "./dom.ts";
import { section, type PanelActions } from "./provider-panel.ts";
import { tr } from "./locale.ts";

const note = (text = "") => el("p", "small muted break", text);
const localOnly = tr("仅限本机直连独立 Codex。", "Requires a direct connection to standalone local Codex.");
const errors = new Map([
  ["local_only", localOnly],
  ["sample_no_turn", tr("请先完成至少一轮对话。", "Finish a conversation turn first.")],
  ["sample_stale", tr("上下文已变化或确认已过期，请重新确认。", "Context changed or confirmation expired. Confirm again.")],
  ["session_busy", tr("请等待当前回合、审批与队列结束后再试。", "Wait for the current turn, approvals and queue to finish.")],
  ["unsupported", tr("当前 Codex 版本不支持该操作。", "This Codex version does not support the operation.")],
]);
const reason = (error: unknown) => (error instanceof RequestError && errors.get(error.code)) || errorText(error);
const truncated = () => note(tr("内容过长，仅显示前一部分。", "Only the beginning is shown."));

function voiceCatalog(result: Wire) {
  const state = result.history === "present" ? tr("已有记录", "Records available")
    : result.history === "empty" ? tr("暂无记录", "No records")
    : result.history === "pending" ? tr("整理中", "Processing") : tr("不可用", "Unavailable");
  const groups = list(result.groups).map(object);
  const select = el("select");
  for (const group of groups) select.append(option(str(group.version), str(group.version)));
  const names = note();
  const preference = note();
  function show() {
    const group = groups[select.selectedIndex];
    names.textContent = list(group?.names).map(str).join(" · ");
    preference.textContent = tr("协议默认音色", "Protocol default") + " · " +
      (str(group?.preferred) || tr("未报告", "Not reported"));
  }
  select.addEventListener("change", show);
  show();
  return [note(tr("本会话实时记录", "Realtime history for this thread") + " · " + state),
    field(tr("按协议查看音色", "Browse voices by protocol"), select), preference, names];
}

export function connectionStatus(kind: "remote" | "voice", state: Wire, { threadTool }: PanelActions) {
  const remote = kind === "remote";
  const title = remote ? tr("远程控制状态", "Remote control status") : tr("实时语音", "Realtime voices");
  if (state.shared) return section(kind, title, note(localOnly));
  const blurb = remote
    ? tr("仅显示当前 Web 会话所用的 Codex 进程。请在终端用 /rc 管理后台服务和设备。",
      "Only covers the Codex process used by this Web session. Manage the background service and devices with /rc in the terminal.")
    : tr("此处只浏览本机音色名录。使用终端中的 /voice 进行语音对话，用 /voice settings 设置账号音色。",
      "Browse the local catalog here. Use /voice for voice chat and /voice settings for your account voice in the terminal.");
  const status = note();
  status.setAttribute("role", "status");
  const content = el("div", "stack stack--tight");
  const refresh = button(tr("刷新状态", "Refresh status"), () => void read(), "button--quiet small");
  const group = section(kind, title, status, content, note(blurb), refresh);
  let generation = 0;
  async function read() {
    if (!group.open || !group.isConnected || refresh.disabled) return;
    const request = ++generation;
    refresh.disabled = true;
    content.replaceChildren();
    notice(status, tr("正在读取…", "Loading…"));
    try {
      const result = await threadTool({ action: remote ? "remote-status" : "voice-status" });
      if (!group.open || !group.isConnected || generation !== request) return;
      if (remote) {
        const current = result.status === "connected" ? tr("已连接", "Connected")
          : result.status === "connecting" ? tr("连接中", "Connecting")
          : result.status === "disabled" ? tr("已关闭", "Disabled") : tr("连接出错", "Connection error");
        notice(status, tr("当前进程", "Current process") + " · " + current);
      } else {
        notice(status);
        content.append(...voiceCatalog(result));
      }
    } catch (error) {
      if (generation === request) notice(status, reason(error));
    } finally { if (generation === request) refresh.disabled = false; }
  }
  group.addEventListener("toggle", () => {
    if (group.open) return void read();
    generation++;
    refresh.disabled = false;
    notice(status);
    content.replaceChildren();
  });
  return group;
}

export function threadMemory(state: Wire, { threadTool, run }: PanelActions) {
  const title = tr("会话记忆", "Thread memory");
  if (state.shared) return section("memories", title, note(localOnly));
  const status = note();
  status.setAttribute("role", "status");
  const summary = el("div", "stack stack--tight");
  const totals = note();
  const refresh = button(tr("刷新记忆状态", "Refresh memory status"), () => void read(false), "button--quiet small");
  const reveal = button(tr("查看记忆摘要…", "Show memory summary…"), () => void read(true), "button--quiet small");
  const hide = button(tr("隐藏摘要", "Hide summary"), () => clear(), "button--quiet small");
  const enabled = state.memoryMode === "enabled";
  const mode = enabled ? tr("已开启", "Enabled") : state.memoryMode === "disabled" ? tr("已关闭", "Disabled") : tr("未设置", "Not set");
  const group = section("memories", title,
    note(tr("本会话的记忆偏好", "Memory preference for this thread") + " · " + mode),
    button(enabled ? tr("关闭会话记忆", "Disable thread memory") : tr("开启会话记忆", "Enable thread memory"),
      () => run("memory", { enabled: !enabled }), "button--quiet small"),
    totals, refresh, note(tr("摘要由本机记忆配置决定，可能包含其他项目资料。", "The local memory settings select a summary that may include other projects.")),
    reveal, hide, status, summary);
  hide.hidden = true;
  let generation = 0;
  function clear() {
    generation++;
    summary.replaceChildren();
    hide.hidden = true;
    refresh.disabled = reveal.disabled = false;
    notice(status);
  }
  async function read(content: boolean) {
    if (!group.isConnected || !group.open || refresh.disabled) return;
    if (content && !window.confirm(tr("确认显示当前线程选用的记忆摘要？可能包含其他项目或敏感资料。",
      "Show the memory summary selected for this thread? It may include sensitive data from other projects."))) return;
    clear();
    const request = generation;
    refresh.disabled = reveal.disabled = true;
    notice(status, tr("正在读取…", "Loading…"));
    try {
      const result = await threadTool(content ? { action: "memory-read", confirmed: true } : { action: "memory-status" });
      if (!group.isConnected || !group.open || generation !== request) return;
      notice(status);
      if (!content) {
        totals.textContent = tr("本机配置的 V2 记忆", "Profile memory v2") + " · " +
          (result.v2Ready ? tr("已就绪", "Ready") : tr("未就绪", "Not ready")) + " · " +
          tr("已整合会话数 ", "Consolidated threads ") + result.v2ConsolidatedThreads;
        return;
      }
      const text = str(result.summary);
      if (!text) {
        notice(status, tr("记忆未启用，或当前版本没有可读取的摘要。", "Memory is off or no summary is available for this version."));
        return;
      }
      summary.append(codeBlock(text));
      if (result.truncated) summary.append(truncated());
      hide.hidden = false;
    } catch (error) {
      if (generation === request) notice(status, reason(error));
    } finally { if (generation === request) refresh.disabled = reveal.disabled = false; }
  }
  group.addEventListener("toggle", () => { if (group.open) void read(false); else clear(); });
  return group;
}

export function sideQuestion(state: Wire, { threadTool, disposed }: PanelActions) {
  const title = tr("临时提问", "Side question");
  if (state.shared) return section("sample", title, note(localOnly));
  const question = el("textarea");
  question.name = "side-question";
  question.maxLength = 8192;
  question.rows = 4;
  question.autocomplete = "off";
  const ask = button(tr("确认提问…", "Ask…"), () => void submit(), "button--quiet small");
  const stop = button(tr("取消临时提问", "Cancel question"), () => void cancel(), "button--quiet small");
  const clear = button(tr("清空", "Clear"), () => { erase(); question.focus(); }, "button--quiet small");
  const controls = el("div", "row");
  controls.append(ask, stop, clear);
  const status = note();
  status.setAttribute("role", "status");
  const result = el("div", "stack stack--tight");
  const group = section("sample", title, note(tr(
    "单次提问会将问题和最近一轮结束时的上下文发给当前模型，可能产生费用。问答不会加入原对话，每次提问都独立。",
    "Each question sends the latest finished turn’s context to the current model and may incur charges. Questions are independent and stay out of the thread.")),
    field(tr("临时问题", "Question"), question), controls, status, result);
  let pending = "";
  stop.hidden = true;
  ask.disabled = true;
  question.addEventListener("input", () => { ask.disabled = !question.value.trim(); });
  function erase() {
    question.value = "";
    result.replaceChildren();
    ask.disabled = true;
    notice(status);
  }
  async function cancel() {
    const ticket = pending;
    if (!ticket || stop.disabled) return;
    stop.disabled = true;
    notice(status, tr("正在取消…", "Cancelling…"));
    try {
      await threadTool({ action: "cancel", ticket });
    } catch (error) {
      if (pending === ticket && group.open) {
        stop.disabled = false;
        notice(status, tr("未确认取消。", "Cancellation unconfirmed. ") + reason(error));
      }
    }
  }
  async function submit() {
    const prompt = question.value.trim();
    if (!prompt || ask.disabled || !group.isConnected || !group.open) return;
    question.disabled = ask.disabled = clear.disabled = true;
    notice(status, tr("正在核对最近一轮…", "Checking the latest turn…"));
    try {
      const { ticket } = await threadTool({ action: "prepare" });
      if (!group.open || disposed.aborted || typeof ticket !== "string") return;
      if (!window.confirm(tr("确认调用当前模型？问题和当前对话上下文将发送给模型服务，可能产生费用。",
        "Call the current model? Your question and conversation context will be sent to the provider and may incur charges."))) {
        notice(status);
        return;
      }
      result.replaceChildren();
      pending = ticket;
      stop.disabled = stop.hidden = false;
      notice(status, tr("正在生成临时回答…", "Generating a side answer…"));
      const data = await threadTool({ action: "sample", ticket, prompt, confirmed: true });
      if (!group.open || disposed.aborted) return;
      if (data.cancelled === true) { notice(status, tr("已取消临时提问。", "Side question cancelled.")); return; }
      const answer = str(data.text);
      notice(status, answer ? "" : tr("模型未返回可显示的文本，可能尝试了工具调用。", "No final text was returned. The model may have attempted a tool call."));
      if (answer) result.append(codeBlock(answer));
      if (data.truncated) result.append(truncated());
      const usage = [["inputTokens", tr("输入", "Input")], ["cachedInputTokens", tr("缓存", "Cached")],
        ["outputTokens", tr("输出", "Output")]].filter(([key]) => typeof data[key] === "number").map(([key, label]) => label + " " + data[key]);
      if (usage.length) result.append(note(usage.join(" · ") + " tokens"));
    } catch (error) {
      if (group.open && !disposed.aborted) notice(status, reason(error));
    } finally {
      pending = "";
      stop.hidden = true;
      question.disabled = clear.disabled = false;
      ask.disabled = !question.value.trim();
    }
  }
  group.addEventListener("toggle", () => { if (!group.open) { void cancel(); erase(); } });
  disposed.addEventListener("abort", () => { void cancel(); erase(); }, { once: true });
  return group;
}
