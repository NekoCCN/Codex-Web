import { createHmac, randomBytes } from "node:crypto";
import { array, record, WebError, type WireObject } from "../protocol.ts";
import { str } from "./projection.ts";
import { invalidReply, type Rpc } from "./rpc.ts";

const unavailable = () => new WebError(409, "plugin_unavailable", "插件清单或可用状态已变化，请刷新后重试。");
const tooMany = 64;
const entryLimit = 40;
const bytes = 196_608;
type Plugin = { id: string; name: string; market: string; path: string; nativeId: string; data: WireObject };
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

export class Resources {
  readonly #key = randomBytes(32);
  constructor(readonly rpc: Rpc, readonly threadId: string, readonly cwd: string) {}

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

  async #mcp() {
    const page = await this.#page("mcpServerStatus/list");
    const result = page.rows.flatMap(row => {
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
          const info = detail(record(item), template);
          if (info) resources.push(info);
        }
      }
      const truncated = !!row.toolsError || toolRows.length !== tools.length || concrete.length + templates.length !== resources.length;
      return [{ name, status, authStatus, tools, resources, truncated }];
    });
    return bounded(result, page.truncated);
  }

  async #installed() {
    const response = await this.rpc.request("plugin/installed", { cwds: [this.cwd] }, 8000);
    if (!Array.isArray(response.marketplaces)) throw invalidReply();
    let truncated = !!array(response.marketplaceLoadErrors).length;
    const items: Plugin[] = [];
    const seen = new Set<string>();
    for (const raw of response.marketplaces) {
      const source = record(raw);
      const market = str(source.name), path = str(source.path);
      if (!market || !Array.isArray(source.plugins)) { truncated = true; continue; }
      for (const item of source.plugins) {
        if (items.length >= tooMany) return { items, truncated: true };
        const data = record(item), nativeId = str(data.id), name = str(data.name);
        if (!nativeId || !clean(name) || data.installed !== true || typeof data.enabled !== "boolean" || seen.has(nativeId)) {
          truncated = true;
          continue;
        }
        const id = createHmac("sha256", this.#key).update(JSON.stringify([nativeId, name, market, path, version(data)])).digest("hex");
        seen.add(nativeId);
        items.push({ id, name, market, path, nativeId, data });
      }
    }
    return { items, truncated };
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

  async list(kind: "apps" | "plugins" | "mcp", disabled?: string[]) {
    if (kind === "apps") return this.#apps();
    if (kind === "mcp") return this.#mcp();
    const result = await this.#installed();
    return bounded(result.items.map(({ id, data, name, nativeId }) => ({
      id, name: clean(name), version: version(data), enabled: data.enabled === true,
      description: clean(record(data.interface).shortDescription, 450) || undefined,
      ...(!this.rpc.socket && disabled && supportsToggle(data) && { sessionDisabled: disabled.includes(nativeId) }),
    })), result.truncated);
  }

  async #resolve(id: string) {
    const result = (await this.#installed()).items.find(item => item.id === id);
    if (!result) throw unavailable();
    return result;
  }

  async toggle(id: string, enabled: boolean, current: string[]) {
    if (this.rpc.socket) throw unavailable();
    const item = await this.#resolve(id);
    if (!supportsToggle(item.data) || current.includes(item.nativeId) !== enabled || (!enabled && current.length >= 512)) throw unavailable();
    return enabled ? current.filter(key => key !== item.nativeId) : [...current, item.nativeId];
  }

  async read(id: string) {
    const source = await this.#resolve(id);
    const response = await this.rpc.request("plugin/read", {
      pluginName: source.name, ...(source.path ? { marketplacePath: source.path } : { remoteMarketplaceName: source.market }),
    }, 8000);
    const item = record(response.plugin), summary = record(item.summary), info = record(summary.interface);
    if (summary.id !== source.nativeId || summary.name !== source.name || item.marketplaceName !== source.market ||
        (source.path && item.marketplacePath !== source.path)) throw unavailable();
    let truncated = false;
    const names = (rows: unknown, key?: string) => {
      const values = array(rows);
      const labels = values.slice(0, entryLimit).map(row => clean(key ? record(row)[key] : row)).filter(Boolean);
      if (values.length !== labels.length) truncated = true;
      return labels;
    };
    return { name: clean(source.name), version: version(summary),
      description: clean(item.description, 1600) || clean(info.longDescription, 1600) || clean(info.shortDescription, 450) || undefined,
      skills: names(item.skills, "name"), hooks: names(item.hooks, "eventName"), apps: names(item.apps, "name"),
      mcpServers: names(item.mcpServers), truncated };
  }
}
