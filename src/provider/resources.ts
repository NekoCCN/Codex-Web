import { createHmac, randomBytes } from "node:crypto";
import { array, record, WebError, type WireObject } from "../protocol.ts";
import type { ResourceChange } from "./controls.ts";
import { mcpAccess, type McpLogin } from "./mcp-access.ts";
import { readResourceText, resourceHandle } from "./mcp-text.ts";
import { str } from "./projection.ts";
import { changed, marketLocation, pluginIdentity, readProfile, setEnabled, unconfirmed,
  type Plugin, type Profile, type ProfileRoot } from "./resource-profile.ts";
import { invalidReply, type Rpc } from "./rpc.ts";

const unavailable = () => new WebError(409, "plugin_unavailable", "插件清单或可用状态已变化，请刷新后重试。");
const tooMany = 64;
const entryLimit = 40;
const bytes = 196_608;
type Detail = { name: string; description?: string; mimeType?: string; template?: true };

// Catalogs may contain endpoints with auth parameters, launch instructions,
// private paths, OAuth URLs, schemas and tool defaults. Never echo raw rows.
function clean(value: unknown, limit = 160) {
  const text = str(value).replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim();
  if (!text || /(?:\w+:\/\/|(?:^|\s)(?:\/(?:home|tmp|Users|root|etc|var|opt)\/|[a-z]:\\)|\b(?:sk-[\w-]{6,}|eyJ[\w-]{8,}\.|bearer\s+|basic\s+[a-z0-9+/]{12}|(?:api.?key|password|secret|authorization|token)\s*[:=]))/iu.test(text)) return "";
  return text.length > limit ? text.slice(0, limit - 1) + "…" : text;
}
export { clean as catalogText };

function detail(row: WireObject, template = false): Detail | undefined {
  const name = clean(row.name) || clean(row.title);
  if (!name) return;
  const description = clean(row.description, 440);
  const mimeType = /^[\w.+-]+\/[\w.+-]+$/u.test(str(row.mimeType)) ? clean(row.mimeType, 120) : "";
  return { name, ...(description && { description }), ...(mimeType && { mimeType }), ...(template && { template: true }) };
}

export function bounded<T>(items: T[], clipped = false, maxItems = tooMany) {
  let left = bytes;
  const rows: T[] = [];
  for (const row of items) {
    left -= Buffer.byteLength(JSON.stringify(row)) + 1;
    if (left < 0 || rows.length === maxItems) break;
    rows.push(row);
  }
  return { items: rows, truncated: clipped || rows.length !== items.length };
}

export function disabledIds(settings: WireObject): string[] | undefined {
  const ids = settings.disabledPluginIds;
  if (!Array.isArray(ids) || ids.length > 512 || ids.some(item => !str(item) || str(item).length > 512) ||
      new Set(ids).size !== ids.length) return;
  return ids;
}
const supportsToggle = (plugin: WireObject) => plugin.enabled === true && plugin.availability === "AVAILABLE" &&
  /^[^\s@/\\\p{Cc}]{1,240}@[^\s@/\\\p{Cc}]{1,240}$/u.test(str(plugin.id));
const version = (row: WireObject) => clean(row.localVersion || row.version, 90) || undefined;
const allowed = (value: unknown, values: string[]) => values.includes(str(value)) ? str(value) : undefined;
const pluginFields = (data: WireObject) => [data.id, data.name, data.source, data.remotePluginId, data.version, data.localVersion,
  data.installed, data.enabled, data.installPolicy, data.authPolicy, data.availability, data.disabledReason, data.mustShowInstallationInterstitial];

export class Resources {
  readonly #key = randomBytes(32);
  constructor(readonly rpc: Rpc, readonly threadId: string, readonly cwd: string, readonly root?: ProfileRoot) {}

  #sign = (body: unknown) => createHmac("sha256", this.#key).update(JSON.stringify(body)).digest("hex");
  #profile = () => readProfile(this.rpc, this.cwd, this.root);

  async #page(method: string) {
    const rows: WireObject[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const response = await this.rpc.request(method, { threadId: this.threadId, cursor,
        limit: tooMany, ...(method === "mcpServerStatus/list" && { detail: "full" }) }, 8000);
      if (!Array.isArray(response.data)) throw invalidReply();
      rows.push(...response.data.slice(0, tooMany + 1).map(record));
      cursor = str(response.nextCursor) || undefined;
      if (cursor && seen.has(cursor)) throw invalidReply();
      if (cursor) seen.add(cursor);
    } while (cursor && rows.length < tooMany && seen.size < 3);
    return { rows: rows.slice(0, tooMany), truncated: !!cursor || rows.length > tooMany };
  }

  async #registrations(profile?: Profile) {
    const page = await this.#page("mcpServerStatus/list");
    const rows = page.rows.map(row => {
      const unique = !page.truncated && page.rows.filter(other =>
        str(other.name).toLowerCase() === str(row.name).toLowerCase()).length === 1;
      return { row, access: profile && unique && clean(row.name) === row.name ? mcpAccess(row, profile, this.#sign) : undefined };
    });
    return { ...page, rows };
  }

  async #mcp(local: boolean) {
    const page = await this.#registrations(local ? await this.#profile().catch(() => undefined) : undefined);
    const result = page.rows.flatMap(({ row, access }) => {
      const name = clean(row.name);
      if (!name) { page.truncated = true; return []; }
      const status = ["notStarted", "starting", "connected", "authenticationRequired", "failed", "cancelled", "disabled"]
        .includes(str(row.runtimeStatus)) ? str(row.runtimeStatus) : "unknown";
      const authStatus = ["unknown", "unsupported", "notLoggedIn", "bearerToken", "oAuth"].includes(str(row.authStatus))
        ? str(row.authStatus) : undefined;
      const toolRows = Object.entries(record(row.tools));
      const tools = toolRows.slice(0, entryLimit).flatMap(([key, item]) => {
        const data = record(item);
        return detail({ ...data, name: data.name || key }) ?? [];
      });
      const resources: Detail[] = [];
      const concrete = array(row.resources), templates = array(row.resourceTemplates);
      for (const [rows, template] of [[concrete, false], [templates, true]] as const) {
        for (const item of rows.slice(0, entryLimit)) {
          if (resources.length === entryLimit) break;
          const data = record(item);
          const info = detail(data, template);
          if (info) {
            const id = !template && info.name === data.name && resourceHandle(row, access, data, this.#sign);
            resources.push(id ? Object.assign(info, { id }) : info);
          }
        }
      }
      const truncated = !!row.toolsError || toolRows.length !== tools.length || concrete.length + templates.length !== resources.length;
      const { canPreview, ...registration } = access ?? {};
      return [{ name, status, authStatus, tools, resources, truncated, ...registration }];
    });
    return bounded(result, page.truncated);
  }

  async readText(id: string) {
    const profile = await this.#profile();
    const { rows } = await this.#registrations(profile);
    for (const { row, access } of rows) {
      for (const item of array(row.resources).slice(0, entryLimit).map(record)) {
        if (resourceHandle(row, access, item, this.#sign) !== id) continue;
        const value = await readResourceText(this.rpc, this.threadId, row, item);
        if (JSON.stringify((await this.#profile()).identity) !== JSON.stringify(profile.identity)) throw changed();
        return value;
      }
    }
    throw changed();
  }

  async #plugins(marketplace = false) {
    const response = await this.rpc.request(marketplace ? "plugin/list" : "plugin/installed", {
      cwds: [this.cwd], ...(marketplace && { marketplaceKinds: ["local"] }),
    }, 8000);
    if (!Array.isArray(response.marketplaces)) throw invalidReply();
    let truncated = !!array(response.marketplaceLoadErrors).length;
    const items: Plugin[] = [];
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const raw of response.marketplaces) {
      const source = record(raw);
      const market = str(source.name), path = str(source.path);
      if (!market || !Array.isArray(source.plugins)) { truncated = true; continue; }
      for (const item of source.plugins) {
        const data = record(item), nativeId = str(data.id), name = str(data.name);
        const key = nativeId.toLowerCase();
        if (seen.has(key)) duplicates.add(key);
        seen.add(key);
        if (!nativeId || !clean(name) || typeof data.installed !== "boolean" || !marketplace && !data.installed ||
            typeof data.enabled !== "boolean" || duplicates.has(key)) {
          truncated = true;
          continue;
        }
        const id = this.#sign(["plugin", marketplace, market, path, ...pluginFields(data)]);
        items.push({ id, name, market, path, nativeId, data });
      }
    }
    return { items: items.filter(row => !duplicates.has(row.nativeId.toLowerCase())), truncated,
      featured: new Set(array(response.featuredPluginIds).map(str)) };
  }

  async #apps() {
    const [page, installed] = await Promise.all([
      this.#page("app/list"),
      this.rpc.request("app/installed", { threadId: this.threadId }, 8000).catch(() => undefined),
    ]);
    const active = Array.isArray(installed?.apps) ? new Set(installed.apps.map(item => str(record(item).id)).filter(Boolean)) : undefined;
    const result = page.rows.flatMap(row => {
      const name = clean(row.name);
      if (!name) { page.truncated = true; return []; }
      return [{ name, description: clean(row.description, 520) || undefined,
        enabled: typeof row.isEnabled === "boolean" ? row.isEnabled : undefined,
        accessible: typeof row.isAccessible === "boolean" ? row.isAccessible : undefined,
        installed: str(row.id) ? active?.has(str(row.id)) : undefined }];
    });
    return bounded(result, page.truncated);
  }

  async list(kind: "apps" | "plugins" | "marketplace" | "mcp", disabled?: string[], offset = 0, local = false) {
    if (kind === "apps") return this.#apps();
    if (kind === "mcp") return this.#mcp(local);
    const marketplace = kind === "marketplace";
    const result = await this.#plugins(marketplace);
    const page = bounded(result.items.slice(offset, offset + tooMany).map(({ id, data, name, nativeId, market, path }) => ({
      id, name: clean(name), version: version(data), enabled: data.enabled === true, installed: data.installed === true,
      market: clean(market) || undefined, location: marketLocation(path, this.cwd, this.root)?.type,
      source: allowed(record(data.source).type, ["local", "git", "npm", "remote"]),
      policy: allowed(data.installPolicy, ["AVAILABLE", "INSTALLED_BY_DEFAULT", "NOT_AVAILABLE"]),
      availability: allowed(data.availability, ["AVAILABLE", "DISABLED_BY_ADMIN"]),
      disabledReason: allowed(data.disabledReason, ["disabled_by_admin", "plan_not_eligible", "required_app_unavailable", "unknown"]),
      authPolicy: allowed(data.authPolicy, ["ON_USE", "ON_INSTALL"]),
      ...(result.featured.has(nativeId) && { featured: true }),
      developer: clean(record(data.interface).developerName) || undefined,
      displayName: clean(record(data.interface).displayName) || undefined,
      category: clean(record(data.interface).category, 80) || undefined,
      description: clean(record(data.interface).shortDescription, 450) || undefined,
      ...(!marketplace && !this.rpc.socket && disabled && supportsToggle(data) && { sessionDisabled: disabled.includes(nativeId) }),
    })), result.truncated);
    return { ...page, total: result.items.length };
  }

  async #resolve(id: string, marketplace = false) {
    const result = (await this.#plugins(marketplace)).items.find(item => item.id === id);
    if (!result) throw unavailable();
    return result;
  }

  async toggle(id: string, enabled: boolean, current: string[]) {
    if (this.rpc.socket) throw unavailable();
    const item = await this.#resolve(id);
    if (!supportsToggle(item.data) || current.includes(item.nativeId) !== enabled || (!enabled && current.length >= 512)) throw unavailable();
    return enabled ? current.filter(key => key !== item.nativeId) : [...current, item.nativeId];
  }

  async #details(source: Plugin) {
    const response = await this.rpc.request("plugin/read", {
      pluginName: source.name, ...(source.path ? { marketplacePath: source.path } : { remoteMarketplaceName: source.market }),
    }, 8000);
    const item = record(response.plugin), summary = record(item.summary);
    if (summary.id !== source.nativeId || summary.name !== source.name || item.marketplaceName !== source.market ||
        (source.path && item.marketplacePath !== source.path)) throw unavailable();
    return { item, summary };
  }

  async #verify(source: Plugin, summary: WireObject) {
    if (JSON.stringify(pluginFields(source.data)) !== JSON.stringify(pluginFields(summary))) throw changed();
    const profile = await this.#profile();
    const identity = await pluginIdentity(source, this.cwd, profile);
    return { profile, revision: this.#sign(["revision", source.id, identity]) };
  }

  async read(id: string, marketplace = false, local = false) {
    const source = await this.#resolve(id, marketplace);
    const { item, summary } = await this.#details(source);
    const info = record(summary.interface);
    const verified = local ? await this.#verify(source, summary).catch(() => undefined) : undefined;
    let truncated = false;
    const names = (rows: unknown, key?: string) => {
      const values = array(rows);
      const labels = values.slice(0, entryLimit).map(row => clean(key ? record(row)[key] : row)).filter(Boolean);
      if (values.length !== labels.length) truncated = true;
      return labels;
    };
    return { name: clean(source.name), version: version(summary), ...(verified && { revision: verified.revision }),
      description: clean(item.description, 1600) || clean(info.longDescription, 1600) || clean(info.shortDescription, 450) || undefined,
      skills: names(item.skills, "name"), hooks: names(item.hooks, "eventName"), apps: names(item.apps, "name"),
      appTemplates: names(item.appTemplates, "name"), scheduledTasks: names(item.scheduledTasks, "name"),
      capabilities: names(info.capabilities), keywords: names(summary.keywords), mcpServers: names(item.mcpServers), truncated };
  }

  async #managePlugin(input: Extract<ResourceChange, { action: "plugin_manage" }>) {
    const source = await this.#resolve(input.id, input.marketplace);
    const { summary } = await this.#details(source);
    const { profile, revision } = await this.#verify(source, summary);
    const operation = input.operation;
    const enabled = operation === "install" || operation === "enable";
    const installed = operation !== "uninstall";
    if (revision !== input.revision || source.data.installed === (operation === "install") ||
        (operation === "enable" || operation === "disable") && source.data.enabled === enabled) throw changed();
    // Native install/uninstall do not support expectedVersion. Recheck their
    // effects using the native marketplace and the user's effective config.
    try {
      let authCount = 0;
      if (operation === "install") {
        const result = await this.rpc.request("plugin/install", {
          marketplacePath: source.path, pluginName: source.name, installAttemptId: crypto.randomUUID(),
        }, 23_000);
        authCount = array(result.appsNeedingAuth).length;
      } else if (operation === "uninstall") {
        await this.rpc.request("plugin/uninstall", { pluginId: source.nativeId }, 23_000);
      } else {
        await setEnabled(this.rpc, profile, "plugins", source.nativeId, enabled);
      }
      const after = (await this.#plugins(true)).items.find(row => row.nativeId === source.nativeId && row.path === source.path);
      const updated = await this.#profile();
      const config = record(updated.user.plugins);
      if (after?.data.installed !== installed || after.data.enabled !== enabled ||
          (installed ? record(config[source.nativeId]).enabled !== enabled : Object.hasOwn(config, source.nativeId))) throw unconfirmed();
      return { ok: true, ...(authCount && { authCount }) };
    } catch { throw unconfirmed(); }
  }

  async change(input: ResourceChange, login: McpLogin) {
    if (!input.confirmProfile || this.rpc.socket || !this.root) throw changed();
    if (input.action === "plugin_manage") return this.#managePlugin(input);
    const profile = await this.#profile();
    if (input.action === "mcp_reload") {
      await this.rpc.request("config/mcpServer/reload", {}, 20_000);
      return { ok: true };
    }
    const registration = (await this.#registrations(profile)).rows.find(({ access }) => access?.id === input.id);
    if (!registration?.access) throw changed();
    const { row, access } = registration;
    if (input.action === "mcp_login") {
      if (!access.canLogin) throw changed();
      return login.start(this.rpc, this.threadId, row);
    }
    const name = str(row.name);
    if (input.enabled === access.enabled) throw changed();
    try {
      await setEnabled(this.rpc, profile, "mcp_servers", name, input.enabled);
      const updated = await this.#profile();
      if (!updated.exclusive("mcp_servers", name) || record(record(updated.config.mcp_servers)[name]).enabled !== input.enabled ||
          record(record(updated.user.mcp_servers)[name]).enabled !== input.enabled) throw unconfirmed();
      return { ok: true };
    } catch { throw unconfirmed(); }
  }
}
