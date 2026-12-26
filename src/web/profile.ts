import type { AccountLimits, AccountView } from "../provider/account.ts";
import { RequestError, type Api } from "./api.ts";
import { button, el, errorText, field, fold, notice, option, type Wire } from "./dom.ts";
import { tr, uiLocale } from "./locale.ts";

const count = new Intl.NumberFormat(uiLocale, { maximumFractionDigits: 1 });
const note = (text: string) => el("p", "small muted break", text);
const resets = (seconds: number) => tr("重置于 ", "Resets ") + new Date(seconds * 1000).toLocaleString(uiLocale);
type Response = AccountView & { canManage: boolean };

function profileError(error: unknown) {
  if (error instanceof RequestError) {
    if (error.code === "account_sessions_busy") return tr("有回合、审批或排队输入尚未结束，请稍后再切换。",
      "Wait for turns, approvals and queued messages to finish before switching.");
    if (error.code === "account_changed") return tr("账号或工作区已变更，请重新选择。", "Account or workspace changed. Select again.");
    if (error.code === "account_busy") return tr("有账号操作尚未完成。", "An account operation is in progress.");
    if (error.code === "unknown_login") return tr("这次授权已结束，请刷新查看。", "This sign-in has ended. Refresh to check the current state.");
  }
  return errorText(error);
}

function fact(parent: HTMLElement, name: string, value: string) {
  const row = el("div", "row row--between small break");
  row.append(el("span", "muted", name), el("bdi", "numerical", value));
  parent.append(row);
}

function allowance(data: AccountLimits) {
  const section = el("section", "subpanel stack stack--tight");
  section.append(el("h3", "break", data.limitName || data.limitId || tr("用量限制", "Usage limits")));
  const meter = (label: string, percent: number, reset?: number) => {
    const used = Math.min(100, Math.max(0, percent));
    fact(section, label, tr("已用 ", "Used ") + count.format(used) + "%");
    const bar = el("meter", "profile-meter");
    bar.max = 100;
    bar.low = 75;
    bar.high = 95;
    bar.optimum = 0;
    bar.value = used;
    bar.setAttribute("aria-label", label);
    section.append(bar);
    if (reset) section.append(note(resets(reset)));
  };
  for (const [window, label] of [[data.primary, tr("主要额度", "Primary limit")], [data.secondary, tr("次要额度", "Secondary limit")]] as const) {
    if (!window) continue;
    const minutes = window.windowDurationMins;
    const duration = !minutes ? label : minutes % 1440 === 0 ? tr(minutes / 1440 + " 天", minutes / 1440 + "d") :
      minutes % 60 === 0 ? tr(minutes / 60 + " 小时", minutes / 60 + "h") : tr(minutes + " 分钟", minutes + " min");
    meter(duration, window.usedPercent, window.resetsAt);
  }
  const extra = data.individualLimit;
  if (extra) meter(extra.used + " / " + extra.limit + " " + extra.unit, 100 - extra.remainingPercent, extra.resetsAt);
  if (data.credits) fact(section, tr("余额", "Credits"), data.credits.unlimited ? tr("无限制", "Unlimited")
    : data.credits.balance ?? (data.credits.hasCredits ? tr("可用", "Available") : tr("已用完", "Exhausted")));
  if (data.spendControlReached) section.append(note(tr("已达到支出上限。", "Spending limit reached.")));
  if (data.rateLimitReachedType) section.append(note(data.rateLimitReachedType));
  return section;
}

function activity(data: NonNullable<AccountView["usage"]>) {
  const section = el("section", "subpanel stack stack--tight");
  section.append(el("h3", "", tr("使用记录", "Usage history")));
  for (const [value, title, unit] of [
    [data.lifetimeTokens, tr("累计用量", "All-time usage"), " tokens"],
    [data.peakDailyTokens, tr("单日峰值", "Daily peak"), " tokens"],
    [data.longestRunningTurnSec, tr("最长回合", "Longest turn"), tr(" 秒", " s")],
    [data.currentStreakDays, tr("连续使用", "Current streak"), tr(" 天", " days")],
    [data.longestStreakDays, tr("最长连续使用", "Longest streak"), tr(" 天", " days")],
  ] as const) if (value !== undefined) fact(section, title, count.format(value) + unit);
  if (data.daily?.length) {
    const days = el("div", "profile-rows stack stack--tight");
    for (const row of data.daily) fact(days, row.startDate, count.format(row.tokens) + " tokens");
    section.append(fold(tr("每日用量", "Daily usage"), days));
  }
  return section;
}

function accountPicker(data: NonNullable<AccountView["accounts"]>, load: (input: Wire) => Promise<void>) {
  const section = el("section", "subpanel stack stack--tight");
  section.append(el("h3", "", data.supportsAccountSwitch ? tr("账号与工作区", "Accounts and workspaces")
    : tr("工作区", "Workspaces")));
  const select = el("select");
  select.name = "account-workspace";
  const placeholder = option(tr("请选择目标", "Choose a destination"), "");
  const labels = new Map<string, string>();
  placeholder.disabled = true;
  select.append(placeholder);
  for (const item of data.choices) {
    const who = tr("账号 ", "Account ") + item.account + (item.email ? " · " + item.email : "");
    const where = item.kind === "personal" ? tr("个人", "Personal") :
      tr("工作区 ", "Workspace ") + item.workspace + (item.label ? " · " + item.label : "");
    const text = who + " · " + where;
    if (item.active) fact(section, tr("当前", "Current"), text);
    else {
      labels.set(item.id, text + (item.requiresLogin ? tr(" · 需授权", " · Sign-in required") : ""));
      const prefix = data.supportsAccountSwitch ? item.account + (item.email ? " " + item.email : "") + " · " : "";
      select.append(option(prefix + where, item.id));
    }
  }
  if (select.options.length > 1) {
    select.value = "";
    const destination = note("");
    destination.hidden = true;
    const change = button(tr("切换", "Switch"), () => {
      const id = select.value;
      if (!id) return;
      const label = labels.get(id);
      if (!label) return;
      if (window.confirm(tr("切换至 " + label + "？Codex 将关闭已加载的会话，使用同一配置的本机 CLI 也会受影响。",
        "Switch to " + label + "? Codex will close loaded sessions. This affects the local CLI using this profile."))) {
        void load({ action: "switch", id, confirmed: true });
      }
    });
    change.disabled = true;
    select.addEventListener("change", () => {
      change.disabled = !select.value;
      destination.hidden = !select.value;
      destination.textContent = labels.get(select.value) ?? "";
    });
    const controls = el("div", "row");
    controls.append(change);
    section.append(field(tr("切换目标", "Switch to"), select), destination,
      note(tr("请先等待回合、审批和队列结束。", "Wait for turns, approvals and queues to finish.")), controls);
  }
  if (data.truncated) section.append(note(tr("仅显示部分工作区。", "Only some workspaces are shown.")));
  const actions = el("div", "row");
  actions.append(button(tr("刷新工作区", "Refresh workspaces"), () => void load({ action: "workspaces" }), "button--quiet"));
  if (data.canAdd) actions.append(button(tr("添加账号", "Add account"), () => {
    if (window.confirm(tr("为当前 Codex 配置添加账号？当前账号将保持登录。", "Add an account to this Codex profile? Your current account stays active."))) {
      void load({ action: "add_account", confirmed: true });
    }
  }));
  section.append(actions);
  return section;
}

export function createProfile(api: Api) {
  let target: HTMLElement | undefined;
  let reading: AbortController | undefined;
  let pending: string | undefined;
  let expires: number | undefined;
  let timer: number | undefined;
  let polling = false;
  let changedDuringRead = false;
  const status = el("p", "small muted");
  status.setAttribute("role", "status");
  const content = el("fieldset", "profile-body stack");
  const refresh = button(tr("刷新", "Refresh"), () => void load(), "button--quiet small");
  const header = el("header", "row row--between");
  header.append(el("h3", "", tr("Codex 账号", "Codex account")), refresh);

  function forgetLogin() {
    clearTimeout(expires);
    pending = undefined;
    for (const token of content.querySelectorAll(".profile-code, a")) {
      token.removeAttribute("href");
      token.textContent = "";
      token.remove();
    }
  }

  function render(data: Response) {
    const { account, login } = data;
    const attempt = data.loginAttempt;
    const expiresAt = data.loginExpiresAt ?? 0;
    // Polls deliberately carry no OAuth link or device code. Keep the
    // initiating tab's existing nodes only while the same attempt is live.
    if (data.canManage && pending && pending === attempt && login?.status === "pending" &&
        !login.authUrl && !login.verificationUrl) return;
    forgetLogin();
    const info = el("section", "subpanel stack stack--tight");
    info.append(el("strong", "break", account?.email || (account ? account.type : data.requiresOpenaiAuth
      ? tr("尚未登录", "Signed out") : tr("当前提供商无需登录 OpenAI", "This provider does not require OpenAI sign-in"))));
    if (account) fact(info, tr("登录方式", "Authentication"), account.type);
    const plan = account?.planType || data.rateLimits?.planType;
    if (plan) fact(info, tr("订阅", "Plan"), plan);
    if (data.ordinaryUsageAllowed !== undefined) fact(info, tr("常规用量", "Standard usage"),
      data.ordinaryUsageAllowed ? tr("可用", "Available") : tr("受限", "Restricted"));
    if (data.resetCredits !== undefined) fact(info, tr("重置次数", "Reset credits"), count.format(data.resetCredits));
    const actions = el("div", "row");
    if (!data.canManage) {
      info.append(note(data.shared ? tr("共享服务的账号由宿主管理。", "The shared server manages sign-in.")
        : tr("账号操作仅限本机直连。", "Manage sign-in on a direct local connection.")));
    } else if (login?.status === "pending") {
      pending = attempt;
      const url = login.authUrl || login.verificationUrl;
      const expired = tr("授权信息已过期，请先取消再重试。", "Sign-in details expired. Cancel and start again.");
      if (data.loginPurpose === "switch") info.append(note(tr("完成或取消授权后即可继续使用会话。",
        "Finish or cancel sign-in to continue working.")));
      if (expiresAt <= Date.now()) info.append(note(expired));
      else if (url && attempt) {
        const link = el("a", "button button--primary", tr("打开授权页", "Open sign-in page"));
        link.target = "_blank";
        link.rel = "noreferrer noopener";
        link.href = url;
        const instructions = note(login.userCode ? tr("将设备码输入官方授权页，请勿分享。", "Enter this private code on the official site.")
          : tr("请在本机浏览器完成授权。", "Finish signing in on this computer."));
        info.append(instructions);
        if (login.userCode) info.append(el("code", "profile-code", login.userCode));
        const expire = () => {
          if (pending !== attempt) return;
          forgetLogin();
          pending = attempt;
          instructions.textContent = expired;
        };
        link.addEventListener("click", event => {
          if (Date.now() >= expiresAt || pending !== attempt) { event.preventDefault(); expire(); }
        });
        expires = window.setTimeout(expire, expiresAt - Date.now());
        actions.append(link);
      } else info.append(note(tr("请在发起登录的窗口完成授权。", "Complete sign-in in the original window.")));
      actions.append(button(tr("取消登录", "Cancel sign-in"), () => void load({ action: "cancel", attempt })));
    } else {
      pending = undefined;
      if (login?.status === "failed") info.append(note(tr("授权未完成，请重新登录。", "Authorization failed. Sign in again.")));
      if (account) {
        actions.append(button(tr("刷新凭据", "Refresh sign-in"), () => void load({ action: "refresh" })));
        actions.append(button(tr("退出登录", "Sign out"), () => {
          if (window.confirm(tr("退出当前 Codex 账号？使用同一配置的本机 CLI 也会退出。", "Sign out of Codex? This also signs out the local CLI using this profile."))) {
            void load({ action: "logout", confirmed: true });
          }
        }, "button--danger"));
      } else {
        actions.append(button(tr("使用 ChatGPT 登录", "Sign in with ChatGPT"), () => void load({ action: "login", method: "chatgpt" }), "button--primary"),
          button(tr("使用设备码", "Use device code"), () => void load({ action: "login", method: "chatgptDeviceCode" })));
      }
    }
    if (actions.childElementCount) info.append(actions);
    content.replaceChildren(info);
    if (data.canManage && data.accounts && login?.status !== "pending") content.append(accountPicker(data.accounts, load));
    const limits = [...(data.limits ?? [])];
    if (data.rateLimits && !limits.some(row => row.limitId === data.rateLimits?.limitId)) limits.unshift(data.rateLimits);
    for (const item of limits) content.append(allowance(item));
    if (!limits.length) content.append(note(tr("当前账号未报告额度。", "No limits reported for this account.")));
    if (data.usage) content.append(activity(data.usage));
  }

  async function load(input?: Wire, background = false) {
    if (!target || (reading && !polling)) return;
    reading?.abort();
    clearTimeout(timer);
    const controller = reading = new AbortController();
    polling = background;
    if (!background) {
      refresh.disabled = content.disabled = true;
      notice(status, input ? tr("正在处理…", "Working…") : tr("读取账号…", "Loading account…"));
    }
    try {
      const response = await api.request("/api/account", input, AbortSignal.any([controller.signal, AbortSignal.timeout(50_000)]));
      if (reading !== controller) return;
      const data = response as Response;
      render(data);
      notice(status);
    } catch (error) {
      if (reading === controller) {
        if (input && input.action !== "workspaces" && input.action !== "refresh") {
          forgetLogin();
          content.replaceChildren();
          // A lost reply cannot safely be replayed. Read the current state once.
          try {
            const current = await api.request("/api/account", undefined, AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]));
            if (reading === controller) render(current as Response);
          } catch { /* Keep the original operation error and the manual refresh button. */ }
        }
        if (reading === controller) notice(status, profileError(error));
      }
    } finally {
      if (reading === controller) {
        reading = undefined;
        polling = false;
        refresh.disabled = content.disabled = false;
        if (changedDuringRead) { changedDuringRead = false; void load(undefined, true); }
        else if (pending) timer = window.setTimeout(() => void load(undefined, true), 3000);
      }
    }
  }
  function clearContent() {
    clearTimeout(timer);
    forgetLogin();
    reading?.abort();
    reading = undefined;
    content.replaceChildren();
    changedDuringRead = polling = false;
  }
  function reset() {
    clearContent();
    target = undefined;
  }
  window.addEventListener("pagehide", clearContent);
  window.addEventListener("pageshow", event => { if (event.persisted && target) void load(); });
  return {
    reset,
    show(host: HTMLElement, reload: boolean) {
      if (target !== host) {
        reset();
        target = host;
        host.replaceChildren(header, status, content);
        void load();
      } else if (reload) void load();
    },
    changed() {
      if (reading) changedDuringRead = true;
      else void load(undefined, true);
    },
  };
}
