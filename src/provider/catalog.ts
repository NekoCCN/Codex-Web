import { array, pick, record, WebError, type WireObject } from "../protocol.ts";
import { invalidReply, type Rpc } from "./rpc.ts";
import { str } from "./projection.ts";
import { catalogText } from "./resources.ts";
import type { Account } from "./account.ts";
import type { ProviderOptions, ProviderSettings } from "./controls.ts";

const levels = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
export const levelName = (value: unknown) => value === "none" ? "off" : str(value);

export function modelRow(provider: string, model: WireObject) {
  const id = str(model.model) || str(model.id);
  const available = array(model.supportedReasoningEfforts).map(row => levelName(record(row).reasoningEffort)).filter(level => levels.has(level));
  return { id, provider, name: str(model.displayName) || id, input: array(model.inputModalities).map(str),
    reasoning: available.length > 0, supportedThinkingLevels: [...new Set(available)],
    defaultLevel: levelName(model.defaultReasoningEffort) || undefined,
    fast: array(model.additionalSpeedTiers).includes("fast") || array(model.serviceTiers).some(tier => record(tier).id === "priority") };
}

export type Model = ReturnType<typeof modelRow>;
const mcpStatuses = new Map([
  ["notStarted", "idle"], ["starting", "connecting"], ["connected", "connected"], ["authenticationRequired", "needs_auth"],
  ["failed", "degraded"], ["cancelled", "suspended"], ["disabled", "disabled"],
]);

type Skill = { name: string; enabled: boolean; description: string; path: string; pluginId: string };
type Cache<T> = { expires: number; data: Promise<T> };
export type PlanSource = NonNullable<ProviderOptions["updatePlanSource"]>;
const planKey = "tools.update_plan.enabled";
export const planOverride = (source: PlanSource) => source === "web" ? { config: { [planKey]: true } } : {};

export class Catalog {
  readonly #models = new Map<string, Cache<Model[]>>();
  readonly #skills = new Map<string, Cache<Skill[]>>();

  constructor(readonly rpc: Rpc, readonly identity: Account) {}

  // Older builds do not have the opt-in update_plan setting. An unknown
  // build, unreadable configuration, or explicit profile always wins.
  version?: string;
  async planSource(cwd: string, enabled: boolean | undefined): Promise<PlanSource> {
    if (this.rpc.socket || enabled === undefined) return "native";
    const [major, minor] = (this.version ?? "").split(".").map(Number);
    if (!(major > 0 || (major === 0 && minor >= 146))) return "native";
    try {
      // The typed config response can omit update_plan. origins records even
      // an explicit false. Do not request or retain the raw configuration layers.
      const response = await this.rpc.request("config/read", { cwd, includeLayers: false, excludeOrigins: false }, 3500);
      const { origins, config } = response;
      if (!origins || typeof origins !== "object" || Array.isArray(origins) ||
          !config || typeof config !== "object" || Array.isArray(config)) return "native";
      if (Object.keys(origins).some(key => key === "tools.update_plan" || key.startsWith("tools.update_plan.")) ||
          record(record(config).tools).update_plan != null) return "profile";
      return enabled ? "web" : "native";
    } catch { return "native"; }
  }

  async #pages(method: string, fields: WireObject) {
    let cursor: string | undefined;
    const rows: WireObject[] = [];
    const seen = new Set<string>();
    do {
      const page = await this.rpc.request(method, { ...fields, cursor, limit: 100 }, 4500);
      if (!Array.isArray(page.data)) throw invalidReply();
      rows.push(...page.data.map(record));
      cursor = str(page.nextCursor) || undefined;
      if (cursor && (seen.has(cursor) || seen.size === 31)) throw invalidReply();
      if (cursor) seen.add(cursor);
    } while (cursor);
    return rows;
  }

  models(provider: string) {
    const cached = this.#models.get(provider);
    if (cached && cached.expires > Date.now()) return cached.data;
    const data = this.#pages("model/list", { modelProvider: provider }).then(rows =>
      rows.filter(row => row.hidden !== true).map(row => modelRow(provider, row)).filter(row => row.id));
    this.#models.set(provider, { expires: Date.now() + 30_000, data });
    void data.catch(() => { if (this.#models.get(provider)?.data === data) this.#models.delete(provider); });
    return data;
  }

  refresh() { this.#skills.clear(); this.#models.clear(); }

  #allSkills(cwd: string) {
    const cached = this.#skills.get(cwd);
    if (cached && cached.expires > Date.now()) return cached.data;
    const data = this.rpc.request("skills/list", { cwds: [cwd] }, 4000).then(result => {
      const row = array(result.data).map(record).find(entry => entry.cwd === cwd);
      if (!Array.isArray(row?.skills)) throw invalidReply();
      return row.skills.map(record).flatMap(skill => {
        const name = str(skill.name), path = str(skill.path);
        const description = str(skill.shortDescription) || str(skill.description);
        if (!name || name !== catalogText(name) || !path || typeof skill.enabled !== "boolean") return [];
        return [{ name, path, description: catalogText(description, 2000), enabled: skill.enabled, pluginId: str(skill.pluginId) }];
      });
    });
    if (this.#skills.size >= 64) this.#skills.delete(this.#skills.keys().next().value!);
    this.#skills.set(cwd, { data, expires: Date.now() + 5000 });
    void data.catch(() => { if (this.#skills.get(cwd)?.data === data) this.#skills.delete(cwd); });
    return data;
  }

  async skills(cwd: string, disabled?: string[]) {
    const rows = await this.#allSkills(cwd);
    return disabled?.length ? rows.map(row => disabled.includes(row.pluginId) ? { ...row, enabled: false } : row) : rows;
  }

  async commands(cwd: string, disabled?: string[]) {
    const skills = await this.skills(cwd, disabled).catch(() => []);
    const unique = new Map<string, Skill>();
    for (const skill of skills) if (skill.enabled && !unique.has(skill.name)) unique.set(skill.name, skill);
    return [...unique.values()].map(skill => ({ source: "skill", name: "skill:" + skill.name, description: skill.description }));
  }

  async plugins(cwd: string, disabled?: string[]) {
    const response = await this.rpc.request("plugin/installed", { cwds: [cwd] }, 4000);
    if (!Array.isArray(response.marketplaces)) throw invalidReply();
    return response.marketplaces.map(record).flatMap(market => array(market.plugins).map(record))
      .filter(plugin => str(plugin.name) && typeof plugin.enabled === "boolean" && plugin.installed !== false)
      .map(plugin => ({ name: catalogText(plugin.name), enabled: plugin.enabled === true && !disabled?.includes(str(plugin.id)) }))
      .filter(plugin => plugin.name);
  }

  async hooks(threadId: string, cwd: string) {
    const response = await this.rpc.request("hooks/list", { threadId }, 4000);
    const entry = array(response.data).map(record).find(row => row.cwd === cwd);
    if (!Array.isArray(entry?.hooks)) throw invalidReply();
    return entry.hooks.map(record).map(hook => ({ name: catalogText(hook.eventName), enabled: hook.enabled === true }))
      .filter(hook => hook.name);
  }

  async mcp(threadId: string) {
    return (await this.#pages("mcpServerStatus/list", { threadId })).map(row => ({
      name: catalogText(row.name), toolCount: Object.keys(record(row.tools)).length,
      status: mcpStatuses.get(str(row.runtimeStatus)) ?? (row.authStatus === "notLoggedIn" ? "needs_auth" : "enabled"),
    })).filter(server => server.name);
  }

  async terminals(threadId: string) {
    return (await this.#pages("thread/backgroundTerminals/list", { threadId })).map(row =>
      ({ id: str(row.processId), command: str(row.command).slice(0, 4000) })).filter(row => row.id);
  }

  async queue(threadId: string) {
    const rows = await this.#pages("thread/queue/list", { threadId });
    if (rows.some(row => !str(row.id) || !Array.isArray(row.input))) throw invalidReply();
    return rows;
  }

  async goal(threadId: string): Promise<ProviderOptions["goal"]> {
    const res = await this.rpc.request("thread/goal/get", { threadId }, 4000);
    if (res.goal === null) return null;
    const goal = record(res.goal);
    if (goal.threadId !== threadId || typeof goal.objective !== "string" || typeof goal.status !== "string" ||
        typeof goal.tokensUsed !== "number" || typeof goal.timeUsedSeconds !== "number" ||
        (goal.tokenBudget !== null && typeof goal.tokenBudget !== "number")) throw invalidReply();
    return { objective: goal.objective, status: goal.status, tokenBudget: goal.tokenBudget, tokensUsed: goal.tokensUsed, timeUsedSeconds: goal.timeUsedSeconds };
  }

  async account(): Promise<Pick<ProviderOptions, "account" | "rateLimits">> {
    const { account, rateLimits } = await this.identity.read();
    return { account: account ? { type: account.type, planType: account.planType } : null,
      rateLimits: rateLimits ? { primary: rateLimits.primary, secondary: rateLimits.secondary } : undefined };
  }
}

export function settingsView(settings: WireObject): ProviderOptions {
  const sandbox = record(settings.sandboxPolicy ?? settings.sandbox);
  const { summary, multiAgentMode, personality } = settings;
  return {
    mode: record(settings.collaborationMode).mode === "plan" ? "plan" : "default",
    summary: summary === "concise" || summary === "detailed" || summary === "none" ? summary : "auto",
    multiAgentMode: multiAgentMode === "proactive" ? "proactive" : typeof multiAgentMode === "object" ? "custom" : "explicitRequestOnly",
    personality: personality === "friendly" || personality === "pragmatic" ? personality : "none",
    approvalPolicy: str(settings.approvalPolicy) || (settings.approvalPolicy ? "granular" : "unknown"),
    sandbox: str(sandbox.type) || "unknown",
    networkAccess: typeof sandbox.networkAccess === "boolean" ? sandbox.networkAccess : undefined,
  };
}

export function settingsUpdate(input: ProviderSettings, current: WireObject) {
  const params = pick(input, ["personality", "summary", "approvalPolicy"]);
  if (input.mode) params.collaborationMode = { mode: input.mode,
    settings: { model: current.model, reasoning_effort: current.effort ?? null, developer_instructions: null } };
  if (input.sandbox) {
    if (record(current.sandboxPolicy ?? current.sandbox).type === "externalSandbox") {
      throw new WebError(409, "unsupported", "无法从 Web 更改外部沙箱。");
    }
    params.sandboxPolicy = input.sandbox === "readOnly" ? { type: "readOnly", networkAccess: false } :
      { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true };
  }
  return params;
}
