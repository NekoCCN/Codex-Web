import { createHmac, randomBytes } from "node:crypto";
import { record, WebError, type WireObject } from "../protocol.ts";
import { str } from "./projection.ts";
import { invalidReply, type Rpc } from "./rpc.ts";

export type WorkspaceChoice = {
  id: string;
  account: number;
  email?: string;
  workspace: number;
  label?: string;
  kind?: "personal" | "workspace";
  active: boolean;
  requiresLogin: boolean;
};
export type AccountList = {
  supportsAccountSwitch: boolean;
  canAdd: boolean;
  choices: WorkspaceChoice[];
  truncated: boolean;
};
type NativeChoice = { sessionId: string; accountId: string };
const stale = () => new WebError(409, "account_changed", "可用账号或工作区已变化，请刷新账号后重试。");
const trustedId = (value: unknown): value is string => !!str(value) && str(value).length <= 512 && !/\p{Cc}/u.test(str(value));

export function maskedEmail(value: unknown) {
  const email = str(value);
  const initial = /^([\p{L}\p{N}])[^@]+@[^@]+$/u.exec(email)?.[1];
  return email ? (initial ?? "") + "***@***" : undefined;
}

// A choice belongs to the current server and active login. Neither native
// session nor workspace ids are ever accepted from or disclosed to a browser.
export class AccountSessions {
  readonly #key = randomBytes(32);
  #recent?: { until: number; choices: Set<string> };
  constructor(readonly rpc: Rpc) {}

  async list(refresh = false) {
    if (this.rpc.socket) throw stale();
    const data = await this.rpc.request("accountSession/list", { refreshWorkspaceMetadata: refresh }, refresh ? 25_000 : 4000);
    const result = this.#parse(data);
    if (refresh) this.#recent = { until: Date.now() + 5 * 60_000, choices: new Set(result.map.keys()) };
    return result;
  }

  #parse(data: WireObject) {
    const { activeSessionId, sessions, supportsChatgptAccountSwitching } = data;
    if (typeof supportsChatgptAccountSwitching !== "boolean" || !Array.isArray(sessions) ||
        !trustedId(activeSessionId) || !sessions.length || sessions.length > 20) throw stale();
    const logins = sessions.map(record);
    const active = logins.find(item => item.sessionId === activeSessionId && item.isActive === true);
    if (!active || !trustedId(active.selectedWorkspaceAccountId) || logins.filter(item => item.isActive === true).length !== 1 ||
        new Set(logins.map(item => item.sessionId)).size !== logins.length) throw stale();
    const choices: WorkspaceChoice[] = [];
    const map = new Map<string, NativeChoice>();
    let truncated = false;
    for (const [i, row] of logins.entries()) {
      if (!supportsChatgptAccountSwitching && row !== active) continue;
      const sessionId = row.sessionId;
      if (!trustedId(sessionId) || !Array.isArray(row.workspaces)) throw invalidReply();
      const email = maskedEmail(row.email);
      for (const [j, item] of row.workspaces.entries()) {
        if (choices.length >= 100 || j >= 200) { truncated = true; break; }
        const entry = record(item), accountId = entry.accountId;
        const selected = row === active && accountId === active.selectedWorkspaceAccountId;
        if (!trustedId(accountId) || entry.isDeactivated !== false || entry.isFedrampCompliantWorkspace !== false) continue;
        const id = createHmac("sha256", this.#key).update(JSON.stringify([
          activeSessionId, active.selectedWorkspaceAccountId, sessionId, accountId, entry.canAccessWithSession,
        ])).digest("hex");
        if (map.has(id)) throw invalidReply();
        map.set(id, { sessionId, accountId });
        const first = /^([\p{L}\p{N}])[\s\S]+$/u.exec(str(entry.name).trim())?.[1];
        const kind = entry.kind === "personal" || entry.kind === "workspace" ? entry.kind : undefined;
        choices.push({ id, account: i + 1, email, workspace: j + 1, label: first && first + "***", kind,
          active: selected, requiresLogin: entry.canAccessWithSession === false });
      }
    }
    if (!choices.some(row => row.active)) throw stale();
    const view: AccountList = { supportsAccountSwitch: supportsChatgptAccountSwitching,
      canAdd: supportsChatgptAccountSwitching && sessions.length < 2, choices, truncated };
    return { view, map };
  }

  async add() {
    if (!(await this.list()).view.canAdd) throw stale();
    return this.rpc.request("accountSession/add", { switchToAddedAccount: false }, 18_000);
  }

  async switch(id: string) {
    let { map, view } = await this.list();
    // Hosts without saved-account storage return just the current workspace
    // on a cache-only read. Recheck memberships only for a recently offered choice.
    if (!map.has(id) && this.#recent && this.#recent.until > Date.now() && this.#recent.choices.has(id)) {
      ({ map, view } = await this.list(true));
    }
    const target = map.get(id);
    if (!target || !view.choices.some(row => row.id === id && !row.active)) throw stale();
    const result = await this.rpc.request("accountSession/switch", { ...target, allowBrowserLogin: true }, 33_000);
    if (result.loginId && result.authUrl) return result;
    const after = this.#parse(result);
    const selected = after.view.choices.find(row => row.active);
    const resolved = selected && after.map.get(selected.id);
    if (resolved?.sessionId !== target.sessionId || resolved.accountId !== target.accountId) throw stale();
  }
}
