import { z } from "zod";
import { array, record, WebError, type WireObject } from "../protocol.ts";
import { str } from "./projection.ts";
import { invalidReply, type Rpc } from "./rpc.ts";
import { AccountSessions, maskedEmail, type AccountList } from "./account-sessions.ts";

const method = z.enum(["chatgpt", "chatgptDeviceCode"]);

export const accountControl = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("read") }),
  z.strictObject({ action: z.literal("refresh") }),
  z.strictObject({ action: z.literal("login"), method }),
  z.strictObject({ action: z.literal("cancel"), attempt: z.uuid().optional() }),
  z.strictObject({ action: z.literal("workspaces") }),
  z.strictObject({ action: z.literal("add_account"), confirmed: z.literal(true) }),
  z.strictObject({ action: z.literal("switch"), id: z.string().regex(/^[a-f0-9]{64}$/u), confirmed: z.literal(true) }),
  z.strictObject({ action: z.literal("logout"), confirmed: z.literal(true) }),
]);

type Method = z.infer<typeof method>;
type Window = { usedPercent: number; resetsAt?: number; windowDurationMins?: number };
export type AccountLimits = {
  limitId?: string;
  limitName?: string;
  planType?: string;
  primary?: Window;
  secondary?: Window;
  credits?: { hasCredits: boolean; unlimited: boolean; balance?: string };
  individualLimit?: { unit: string; limit: string; used: string; remainingPercent: number; resetsAt: number };
  spendControlReached?: boolean;
  rateLimitReachedType?: string;
};
export type AccountView = {
  shared: boolean;
  account: { type: string; planType?: string; email?: string } | null;
  requiresOpenaiAuth: boolean;
  rateLimits?: AccountLimits;
  limits?: AccountLimits[];
  ordinaryUsageAllowed?: boolean;
  resetCredits?: number;
  accounts?: AccountList;
  loginAttempt?: string;
  loginExpiresAt?: number;
  loginPurpose?: "signin" | "switch" | "add_account";
  usage?: {
    lifetimeTokens?: number;
    peakDailyTokens?: number;
    longestRunningTurnSec?: number;
    currentStreakDays?: number;
    longestStreakDays?: number;
    daily?: { startDate: string; tokens: number }[];
  };
  login?: {
    method: Method;
    status: "pending" | "success" | "failed" | "canceled";
    authUrl?: string;
    verificationUrl?: string;
    userCode?: string;
  };
};

const shortLabel = (value: unknown) => typeof value === "string" && /^[\p{L}\p{N}][\p{L}\p{N} ._()/-]{0,95}$/u.test(value) &&
  !/(?:^|[\s/])(?:sk-|eyJ|bearer |token |api.key|secret)/iu.test(value) ? value : undefined;
const nonnegative = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const percentage = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100 ? value : undefined;
const amount = (value: unknown) => typeof value === "string" && /^-?\d{1,20}(?:\.\d{1,16})?$/u.test(value) ? value : undefined;

function windowView(value: unknown): Window | undefined {
  const row = record(value), usedPercent = percentage(row.usedPercent);
  if (usedPercent === undefined) return;
  return { usedPercent, resetsAt: nonnegative(row.resetsAt), windowDurationMins: nonnegative(row.windowDurationMins) };
}

function limitView(value: unknown): AccountLimits | undefined {
  const row = record(value), credits = record(row.credits), control = record(row.individualLimit);
  if (!Object.keys(row).length) return;
  const limit = amount(control.limit), used = amount(control.used), resetsAt = nonnegative(control.resetsAt);
  const remainingPercent = percentage(control.remainingPercent);
  return {
    limitId: shortLabel(row.limitId), limitName: shortLabel(row.limitName), planType: shortLabel(row.planType),
    primary: windowView(row.primary), secondary: windowView(row.secondary),
    credits: typeof credits.hasCredits === "boolean" && typeof credits.unlimited === "boolean" ?
      { hasCredits: credits.hasCredits, unlimited: credits.unlimited, balance: amount(credits.balance) } : undefined,
    individualLimit: (control.unit === "usd" || control.unit === "credit") && limit && used &&
      resetsAt !== undefined && remainingPercent !== undefined ?
      { unit: control.unit, limit, used, remainingPercent, resetsAt } : undefined,
    spendControlReached: typeof row.spendControlReached === "boolean" ? row.spendControlReached : undefined,
    rateLimitReachedType: shortLabel(row.rateLimitReachedType),
  };
}

function limitsView(input: unknown): Partial<AccountView> {
  const result = record(input);
  const rateLimits = limitView(result.rateLimits);
  const limits = Object.values(record(result.rateLimitsByLimitId)).flatMap(row => {
    const view = limitView(row);
    return view && view.limitId !== rateLimits?.limitId ? [view] : [];
  });
  return { rateLimits, limits, resetCredits: nonnegative(record(result.rateLimitResetCredits).availableCount),
    ordinaryUsageAllowed: typeof result.ordinaryUsageAllowed === "boolean" ? result.ordinaryUsageAllowed : undefined };
}

function usageView(input: unknown): AccountView["usage"] {
  const result = record(input);
  const source = record(result.summary);
  if (!Object.keys(source).length) return;
  const daily = array(result.dailyUsageBuckets).map(record).flatMap(row => {
    const startDate = str(row.startDate), tokens = nonnegative(row.tokens);
    return /^\d{4}-\d{2}-\d{2}$/u.test(startDate) && tokens !== undefined ? [{ startDate, tokens }] : [];
  });
  return { lifetimeTokens: nonnegative(source.lifetimeTokens), peakDailyTokens: nonnegative(source.peakDailyTokens),
    longestRunningTurnSec: nonnegative(source.longestRunningTurnSec), currentStreakDays: nonnegative(source.currentStreakDays),
    longestStreakDays: nonnegative(source.longestStreakDays), daily: daily.length ? daily : undefined };
}

function accountView(value: unknown): AccountView["account"] {
  if (value === null) return null;
  const account = record(value);
  const type = str(account.type);
  if (!type) throw invalidReply();
  if (type !== "chatgpt") return { type: ["apiKey", "amazonBedrock", "gcp"].includes(type) ? type : "unknown" };
  // Never forward the domain, user/workspace identifiers, profile routing, or a raw email.
  return { type, planType: shortLabel(account.planType), email: maskedEmail(account.email) };
}

// OAuth is run by app-server. The only outbound URLs accepted here are the
// managed ChatGPT flows. Never let provider diagnostics turn into a login link.
function loginDetails(type: Method, response: WireObject) {
  const raw = str(type === "chatgpt" ? response.authUrl : response.verificationUrl);
  if (type !== response.type || !raw || raw.length > 8192 || /[\s\p{Cc}]/u.test(raw)) throw invalidReply();
  const url = URL.parse(raw);
  if (!url || url.protocol !== "https:" || url.port || url.username || url.password || url.hash ||
      !["auth.openai.com", "chatgpt.com"].includes(url.hostname)) throw invalidReply();
  if (type === "chatgptDeviceCode") {
    const userCode = str(response.userCode);
    if (url.pathname !== "/codex/device" || url.search || !/^[\w-]{4,32}$/u.test(userCode)) throw invalidReply();
    return { verificationUrl: url.href, userCode };
  }
  const redirects = url.searchParams.getAll("redirect_uri");
  const callback = redirects.length === 1 ? URL.parse(redirects[0]) : null;
  if (url.pathname !== "/oauth/authorize" || !callback || callback.protocol !== "http:" || callback.username ||
      callback.password || !["localhost", "127.0.0.1", "[::1]"].includes(callback.hostname) || callback.hash ||
      callback.search || !callback.port || callback.pathname !== "/auth/callback" ||
      [...url.searchParams.keys()].some(name => /^(access_token|refresh_token|token|api[_-]?key|code|client_secret)$/iu.test(name))) {
    throw invalidReply();
  }
  return { authUrl: url.href };
}

const pending = () => new WebError(409, "account_busy", "另一项 Codex 账号操作仍在进行中。");
const unknown = () => new WebError(409, "unknown_login", "当前 Web 连接没有可取消的登录。");

export class Account {
  #writing = false;
  #starting = false;
  #switching = false;
  #login?: { id: string; method: Method; status: NonNullable<AccountView["login"]>["status"];
    purpose: AccountView["loginPurpose"]; attempt: string; expiresAt: number };
  readonly #sessions: AccountSessions;
  readonly #early = new Map<string, boolean>();
  #revision = 0;
  #cache?: { expires: number; data: Promise<AccountView> };

  constructor(readonly rpc: Rpc, readonly notify: () => void, readonly idle: () => boolean) {
    this.#sessions = new AccountSessions(rpc);
  }

  get switching() {
    return this.#switching || (this.#login?.purpose === "switch" && this.#login.status === "pending");
  }

  #changed() {
    this.#cache = undefined;
    this.notify();
  }

  event(name: string, params: WireObject) {
    if (name === "account/login/completed") {
      const id = str(params.loginId);
      if (!id) return;
      if (this.#starting && this.#early.size < 8) this.#early.set(id, params.success === true);
      if (!this.#login || this.#login.id !== id || this.#login.status !== "pending") return;
      this.#login.status = params.success === true ? "success" : "failed";
    } else if (name === "account/updated") {
      this.#revision++;
    } else if (name !== "account/rateLimits/updated") return;
    this.#changed();
  }

  async #snapshot(refreshToken: boolean, retry = true): Promise<AccountView> {
    const revision = this.#revision;
    const raw = await this.rpc.request("account/read", { refreshToken }, 12_000);
    const account = accountView(raw.account);
    if (typeof raw.requiresOpenaiAuth !== "boolean") throw invalidReply();
    const base = { account, shared: !!this.rpc.socket, requiresOpenaiAuth: raw.requiresOpenaiAuth };
    if (account?.type !== "chatgpt") return base;
    const [limits, usage] = await Promise.all([
      this.rpc.request("account/rateLimits/read", { excludeResetCreditDetails: true }, 7000).catch(() => undefined),
      this.rpc.request("account/usage/read", {}, 7000).catch(() => undefined),
    ]);
    if (this.#revision !== revision) {
      if (retry) return this.#snapshot(false, false);
      throw pending();
    }
    return { ...base, ...limitsView(limits), usage: usageView(usage) };
  }

  async read(refreshToken = false): Promise<AccountView> {
    const cached = this.#cache;
    let data: Promise<AccountView>;
    if (!refreshToken && cached && Date.now() < cached.expires) data = cached.data;
    else {
      data = this.#snapshot(refreshToken);
      this.#cache = { expires: Date.now() + 5000, data };
      void data.catch(() => { if (this.#cache?.data === data) this.#cache = undefined; });
    }
    const view = await data;
    const state = this.#login;
    return state ? { ...view, login: { method: state.method, status: state.status } } : view;
  }

  async #present(data: AccountView, local: boolean, refresh = false): Promise<AccountView> {
    if (!local || this.rpc.socket) return data;
    const login = this.#login;
    if (login?.status === "pending") {
      return { ...data, loginAttempt: login.attempt, loginExpiresAt: login.expiresAt, loginPurpose: login.purpose };
    }
    if (data.account?.type !== "chatgpt") return data;
    const revision = this.#revision;
    const result = await this.#sessions.list(refresh).catch(error => { if (refresh) throw error; });
    if (revision !== this.#revision || this.#login !== login) throw pending();
    return result ? { ...data, accounts: result.view } : data;
  }

  async #start(type: Method, change?: { action: "switch"; id: string } | { action: "add_account" }): Promise<AccountView> {
    if (this.#login?.status === "pending") throw pending();
    const view = await this.read();
    if (change && view.account?.type !== "chatgpt") throw new WebError(409, "account_changed", "请先登录托管的 ChatGPT 账号。");
    if (change?.action === "switch" && !this.idle()) {
      throw new WebError(409, "account_sessions_busy", "请先等待当前回合、审批、排队消息和会话操作结束后再切换。");
    }
    this.#starting = true;
    try {
      const expiresAt = Date.now() + 15 * 60_000;
      const result = change?.action === "switch" ? await this.#sessions.switch(change.id) :
        change?.action === "add_account" ? await this.#sessions.add() :
          await this.rpc.request("account/login/start", { type }, 20_000);
      if (!result) {
        this.#login = undefined;
        this.#revision++;
        this.#changed();
        return this.read();
      }
      const id = str(result.loginId);
      if (!id || id.length > 200) throw invalidReply();
      let details;
      try { details = loginDetails(type, change ? { ...result, type } : result); }
      catch (error) {
        await this.rpc.request("account/login/cancel", { loginId: id }, 5000).catch(() => {});
        throw error;
      }
      const completed = this.#early.get(id);
      const status = completed === undefined ? "pending" : completed ? "success" : "failed";
      this.#login = { id, method: type, status, purpose: change?.action ?? "signin", expiresAt, attempt: crypto.randomUUID() };
      this.#changed();
      if (status !== "pending") return this.read();
      // Only this initiating response receives the code or URL. They are never
      // cached, broadcast to other browser tabs, logged, or echoed by a GET.
      return { ...view, login: { method: type, status, ...details } };
    } finally {
      this.#starting = false;
      this.#early.clear();
    }
  }

  async request(fields: WireObject): Promise<AccountView> {
    const { directLocal, ...body } = fields;
    const parsed = accountControl.safeParse(body);
    if (!parsed.success || !z.boolean().optional().safeParse(directLocal).success) {
      throw new WebError(400, "invalid_account_request", "Codex 账号请求无效。");
    }
    const input = parsed.data;
    if (input.action === "read") return this.#present(await this.read(), directLocal === true);
    if (this.rpc.socket || directLocal !== true) {
      throw new WebError(403, "local_account_only", "请通过本机直连的私有 Codex 服务管理账号。");
    }
    if (this.#writing) throw pending();
    this.#writing = true;
    this.#switching = input.action === "switch";
    try {
      switch (input.action) {
        case "workspaces": return await this.#present(await this.read(), true, true);
        case "refresh": return await this.#present(await this.read(true), true);
        case "login": return await this.#present(await this.#start(input.method), true);
        case "switch": case "add_account":
          return await this.#present(await this.#start("chatgpt", input), true);
        case "cancel": {
          const current = this.#login;
          if (!current || current.status !== "pending" || (input.attempt && input.attempt !== current.attempt)) throw unknown();
          const result = await this.rpc.request("account/login/cancel", { loginId: current.id }, 8000);
          if (result.status === "canceled") current.status = "canceled";
          else if (result.status === "notFound") {
            if (current.status === "pending") current.status = "failed";
          } else throw invalidReply();
          break;
        }
        case "logout":
          if (this.#login?.status === "pending") throw pending();
          await this.rpc.request("account/logout", {}, 15_000);
          this.#login = undefined;
          this.#revision++;
          break;
      }
      this.#changed();
      return await this.#present(await this.read(), true);
    } finally { this.#writing = this.#switching = false; }
  }
}
