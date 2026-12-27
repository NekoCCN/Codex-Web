import { createHmac, randomBytes } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, normalize, sep } from "node:path";
import { invocationFor } from "../commands.ts";
import { array, pick, record, WebError, type WireObject } from "../protocol.ts";
import { invalidReply, type Rpc } from "./rpc.ts";
import { str } from "./projection.ts";
import { bounded, catalogText } from "./resources.ts";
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

type Skill = { name: string; enabled: boolean; description: string; details: string; displayName?: string;
  path: string; pluginId: string; scope: string };
const skillChanged = () => new WebError(409, "skill_unavailable", "技能或配置已变化，请刷新后重试。");
type Cache<T> = { expires: number; data: Promise<T> };
export type PlanSource = NonNullable<ProviderOptions["updatePlanSource"]>;
const planKey = "tools.update_plan.enabled";
export const planOverride = (source: PlanSource) => source === "web" ? { config: { [planKey]: true } } : {};

export class Catalog {
  readonly #models = new Map<string, Cache<Model[]>>();
  readonly #skills = new Map<string, Cache<Skill[]>>();
  readonly #skillKey = randomBytes(32);
  skillProfile?: { directory: string; home?: string };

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

  async configuration(kind: "providers" | "experimental" | "profiles" | "layers", threadId: string, cwd: string, selected: string) {
    if (kind === "layers") {
      const { layers } = await this.rpc.request("config/read", { cwd, includeLayers: true, excludeOrigins: true }, 5000);
      if (!Array.isArray(layers)) throw invalidReply();
      // Layer contents, paths and disabled reasons can contain credentials. Expose only known headings.
      const sources = ["user", "project", "system", "sessionFlags", "mdm", "enterpriseManaged",
        "packagedDefaults", "legacyManagedConfigTomlFromFile", "legacyManagedConfigTomlFromMdm"];
      const headings = ["model", "model_provider", "model_reasoning_effort", "approval_policy", "sandbox_mode",
        "permissions", "sandbox_workspace_write", "mcp_servers", "plugins", "skills", "hooks", "tools", "features", "memories"];
      return bounded(layers.map(record).map(layer => {
        const type = str(record(layer.name).type);
        const config = record(layer.config);
        return { name: sources.includes(type) ? type : "other", enabled: layer.disabledReason == null,
          description: headings.filter(key => Object.hasOwn(config, key)).join(" · ") };
      }));
    }
    if (kind === "providers") {
      const response = await this.rpc.request("modelProvider/list", {}, 5000);
      if (!Array.isArray(response.data)) throw invalidReply();
      return bounded(response.data.map(record).flatMap(row => {
        const name = catalogText(row.name) || catalogText(row.id);
        const type = str(record(row.settings).type);
        if (!name || !str(row.id)) return [];
        return [{ name, active: row.id === selected, preferred: row.id === response.defaultProviderId,
          type: ["openai", "customGateway", "bedrock", "gcp"].includes(type) ? type : undefined }];
      }));
    }
    if (kind === "profiles") {
      const rows = await this.#pages("permissionProfile/list", { cwd });
      return bounded(rows.filter(row => catalogText(row.id) && typeof row.allowed === "boolean").map(row => ({
        name: catalogText(row.id), allowed: row.allowed === true, description: catalogText(row.description, 420) || undefined,
      })));
    }
    const rows = await this.#pages("experimentalFeature/list", { threadId });
    return bounded(rows.filter(row => ["beta", "underDevelopment"].includes(str(row.stage)) &&
      catalogText(row.name) && typeof row.enabled === "boolean").map(row => ({
      name: catalogText(row.displayName) || catalogText(row.name), key: catalogText(row.name),
      description: catalogText(row.description, 420) || undefined, beta: row.stage === "beta", enabled: row.enabled === true,
      defaultEnabled: typeof row.defaultEnabled === "boolean" ? row.defaultEnabled : undefined,
    })).sort((a, b) => Number(b.beta) - Number(a.beta) || Number(b.enabled) - Number(a.enabled)), false, 256);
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

  #allSkills(cwd: string, forceReload = false) {
    const cached = this.#skills.get(cwd);
    if (!forceReload && cached && cached.expires > Date.now()) return cached.data;
    const data = this.rpc.request("skills/list", { cwds: [cwd], forceReload }, 8000).then(result => {
      const row = array(result.data).map(record).find(entry => entry.cwd === cwd);
      if (!Array.isArray(row?.skills)) throw invalidReply();
      return row.skills.map(record).flatMap(skill => {
        const name = str(skill.name), path = str(skill.path);
        if (!name || name !== catalogText(name) || !path || typeof skill.enabled !== "boolean") return [];
        const info = record(skill.interface), details = catalogText(skill.description, 2000);
        const description = catalogText(info.shortDescription, 440) || catalogText(skill.shortDescription, 440) || details;
        const scope = ["user", "repo", "system", "admin"].includes(str(skill.scope)) ? str(skill.scope) : "unknown";
        return [{ name, path, description, details, displayName: catalogText(info.displayName) || undefined,
          enabled: skill.enabled, pluginId: str(skill.pluginId), scope }];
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

  #skillId(route: string, cwd: string, skill: Skill) {
    const profile = this.skillProfile;
    const { path, scope, pluginId } = skill;
    if (!profile || this.rpc.socket || !isAbsolute(path) || normalize(path) !== path ||
        basename(path) !== "SKILL.md" || /[\p{Cc}\p{Cf}]/u.test(path)) return;
    const under = (root: string, ...parts: string[]) => path.startsWith(join(root, ...parts) + sep);
    const allowed = pluginId ? scope === "user" && under(profile.directory, "plugins", "cache") :
      scope === "repo" ? under(cwd, ".agents", "skills") || under(cwd, ".codex", "skills") :
      scope === "system" ? under(profile.directory, "skills", ".system") :
      scope === "user" && (under(profile.directory, "skills") || profile.home && under(profile.home, ".agents", "skills"));
    if (allowed) return createHmac("sha256", this.#skillKey).update(JSON.stringify([route, cwd, skill])).digest("hex");
  }

  async skillOptions(cwd: string, disabled?: string[], route?: string, offset = 0) {
    const rows = await this.#allSkills(cwd);
    const limit = 256;
    const names = new Map<string, number>();
    for (const row of rows) names.set(row.name, (names.get(row.name) ?? 0) + 1);
    const page = rows.slice(offset, offset + limit).map(skill => {
      const { name, displayName, details, description, pluginId } = skill;
      const available = !pluginId || disabled && !disabled.includes(pluginId);
      const enabled = skill.enabled && !disabled?.includes(pluginId);
      return { name, displayName, description: details || description, scope: pluginId ? "plugin" : skill.scope, enabled,
        ...(route && available && names.get(name) === 1 && { id: this.#skillId(route, cwd, skill) }),
        ...(enabled && names.get(name) === 1 && { invocation: invocationFor("skill:" + name, "skill") }) };
    });
    return { skills: bounded(page, false, limit).items, skillCount: rows.length };
  }

  async toggleSkill(cwd: string, route: string, id: string, enabled: boolean, disabled?: string[]) {
    const profile = this.skillProfile;
    if (!profile || this.rpc.socket) throw skillChanged();
    const rows = await this.#allSkills(cwd, true);
    const skill = rows.find(item => this.#skillId(route, cwd, item) === id);
    if (!skill || skill.enabled === enabled || (skill.pluginId && (!disabled || disabled.includes(skill.pluginId))) ||
        rows.some(row => row !== skill && (row.name === skill.name || row.path === skill.path))) throw skillChanged();
    // Native writes canonicalize the selector and can follow a linked config file.
    const file = await lstat(join(profile.directory, "config.toml")).catch(error => {
      if (error.code !== "ENOENT") throw skillChanged();
    });
    if ((file && (!file.isFile() || file.nlink !== 1)) || await realpath(profile.directory).catch(() => "") !== profile.directory ||
        await realpath(skill.path).catch(() => "") !== skill.path) throw skillChanged();
    if (enabled) {
      const { config } = await this.rpc.request("config/read", { cwd, includeLayers: false, excludeOrigins: true }, 4000);
      const rules = array(record(record(config).skills).config).map(record);
      if (rules.some(rule => rule.name === skill.name) || !rules.some(rule => rule.path === skill.path && rule.enabled === false)) {
        throw new WebError(409, "skill_policy", "请在 Codex 中核对同名技能或受管设置。");
      }
    }
    const reply = await this.rpc.request("skills/config/write", { path: skill.path, enabled }, 8000);
    const after = await this.#allSkills(cwd, true).catch(() => []);
    if (reply.effectiveEnabled !== enabled || !after.some(row => row.path === skill.path && row.name === skill.name && row.enabled === enabled)) {
      throw new WebError(409, "skill_unconfirmed", "已请求修改配置，但未确认技能状态。请刷新后检查原生设置。");
    }
    return { ok: true };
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
