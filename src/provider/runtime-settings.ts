import { createHmac, randomBytes } from "node:crypto";
import { record, type WireObject } from "../protocol.ts";
import type { Catalog } from "./catalog.ts";
import { str } from "./projection.ts";
import { changed, readProfile, safeKey, unconfirmed, type Profile } from "./resource-profile.ts";
import { bounded, catalogText } from "./resources.ts";
import { invalidReply } from "./rpc.ts";

const runtimeNames = new Set(["tool_suggest", "mentions_v2"]);
const known = (value: unknown, names: string[]) => names.includes(str(value)) ? str(value) : undefined;

// Switching the default affects future prompts. Only allow a reversible choice
// between two preconfigured user gateways without custom headers or auth code.
function gateway(row: WireObject, profile: Profile) {
  const key = str(row.id), name = str(row.name), settings = record(row.settings);
  if (!safeKey(key) || !name || catalogText(name) !== name || row.canEdit !== true ||
      settings.type !== "customGateway" || !profile.exclusive("model_providers", key)) return;
  const entry = record(record(profile.user.model_providers)[key]);
  const effective = record(record(profile.config.model_providers)[key]);
  if (entry.name !== name || effective.name !== name || entry.base_url !== row.baseUrl || effective.base_url !== row.baseUrl ||
      effective.wire_api !== "responses" || effective.requires_openai_auth !== false ||
      ["query_params", "http_headers", "env_http_headers", "model_catalog_url", "usage_url", "auth", "gateway_oauth",
        "experimental_bearer_token", "credential_file"].some(field => entry[field] != null || effective[field] != null)) return;
  const auth = record(settings.auth);
  if (auth.mode === "environmentVariable") {
    if (!/^[A-Z_][A-Z0-9_]{0,127}$/u.test(str(auth.envKey)) || effective.env_key !== auth.envKey || entry.env_key !== auth.envKey) return;
  } else if (auth.mode !== "none" || effective.env_key != null || entry.env_key != null) return;
  const url = URL.parse(str(row.baseUrl));
  if (!url || url.username || url.password || url.hash || url.search ||
      !(url.protocol === "https:" || url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))) return;
  return { key, name, origin: url.origin, auth: auth.mode };
}

export class RuntimeSettings {
  readonly #key = randomBytes(32);
  constructor(readonly catalog: Catalog, readonly thread: string, readonly cwd: string) {}
  #sign = (value: unknown) => createHmac("sha256", this.#key).update(JSON.stringify(value)).digest("hex");
  #profile = () => readProfile(this.catalog.rpc, this.cwd, this.catalog.skillProfile);

  async #inventory(local: boolean) {
    const [response, profile] = await Promise.all([
      this.catalog.rpc.request("modelProvider/list", {}, 5000),
      local ? this.#profile().catch(() => undefined) : undefined,
    ]);
    if (!Array.isArray(response.data)) throw invalidReply();
    const rows = response.data.map(record);
    const preferred = str(response.defaultProviderId);
    const choices = new Map<string, NonNullable<ReturnType<typeof gateway>>>();
    if (profile && profile.exclusiveDefault && response.canChangeDefault === true &&
        preferred === profile.user.model_provider && preferred === profile.config.model_provider) {
      const keys = rows.map(row => str(row.id).toLowerCase());
      const names = rows.map(row => catalogText(row.name).toLowerCase());
      if (new Set(keys).size === rows.length && new Set(names).size === rows.length) {
        const targets = rows.map(row => gateway(row, profile));
        const current = targets.find(row => row?.key === preferred);
        if (current) for (const target of targets) {
          if (!target || target === current) continue;
          const id = this.#sign(["provider", profile.identity, current, target]);
          choices.set(id, target);
        }
      }
    }
    return { rows, choices, preferred, profile };
  }

  async providers(selected: string, local: boolean) {
    const { rows, choices, preferred } = await this.#inventory(local);
    // This method has no provider parameter and describes the default only.
    const capabilities = await this.catalog.rpc.request("modelProvider/capabilities/read", {}, 4000).catch(() => undefined);
    const byKey = new Map([...choices].map(([id, target]) => [target.key, id]));
    return bounded(rows.flatMap(row => {
      const name = catalogText(row.name) || catalogText(row.id);
      if (!name || !str(row.id)) return [];
      const settings = record(row.settings);
      const type = known(settings.type, ["openai", "customGateway", "bedrock", "gcp"]);
      return [{ name, active: row.id === selected, preferred: row.id === preferred, type,
        id: byKey.get(str(row.id)), auth: known(record(settings.auth).mode, ["none", "environmentVariable", "externallyConfigured"]),
        canEdit: typeof row.canEdit === "boolean" ? row.canEdit : undefined,
        ...(type === "bedrock" && { hasRegion: !!settings.region, hasProfile: !!settings.profile }),
        ...(type === "gcp" && { hasRegion: !!settings.location, hasProject: !!settings.projectId, hasCredentials: !!settings.credentialFile }),
        ...(row.id === preferred && capabilities && {
          imageGeneration: typeof capabilities.imageGeneration === "boolean" ? capabilities.imageGeneration : undefined,
          webSearch: typeof capabilities.webSearch === "boolean" ? capabilities.webSearch : undefined,
        }) }];
    }));
  }

  async review(id: string) {
    const { choices, profile } = await this.#inventory(true);
    const target = choices.get(id);
    if (!profile || !target) throw changed();
    const { name, origin, auth } = target;
    return { name, origin, auth, revision: this.#sign(["review", id, name, origin, auth]) };
  }

  async setDefault(id: string, revision: string) {
    const { choices, profile } = await this.#inventory(true);
    const target = choices.get(id);
    if (!profile || !target || revision !== this.#sign(["review", id, target.name, target.origin, target.auth])) throw changed();
    try {
      const result = await this.catalog.rpc.request("modelProvider/default/set", { providerId: target.key }, 15_000);
      const next = await this.#inventory(true);
      if (result.status !== "ok" || result.filePath !== profile.path || result.overriddenMetadata ||
          !next.profile || result.version !== next.profile.version || next.preferred !== target.key ||
          next.profile.user.model_provider !== target.key || next.profile.config.model_provider !== target.key ||
          !next.profile.exclusiveDefault || !gateway(next.rows.find(row => row.id === target.key) ?? {}, next.profile)) throw unconfirmed();
      this.catalog.refresh();
      return { ok: true };
    } catch { throw unconfirmed(); }
  }

  async experimental(local: boolean) {
    const [rows, profile] = await Promise.all([this.catalog.features(this.thread), local ? this.#profile().catch(() => undefined) : undefined]);
    const items = rows.flatMap(row => {
      const key = str(row.name), stage = known(row.stage, ["beta", "underDevelopment", "stable", "deprecated", "removed"]);
      if (!safeKey(key) || !stage || typeof row.enabled !== "boolean") return [];
      const mutable = profile && runtimeNames.has(key) && stage === "stable" && rows.filter(item => item.name === key).length === 1 &&
        profile.exclusive("features", key) && !Object.hasOwn(record(profile.user.features), key) &&
        record(profile.config.features)[key] === row.enabled;
      return [{ name: catalogText(row.displayName) || key, key, stage,
        id: mutable ? this.#sign(["runtime", key, row.enabled, profile.identity]) : undefined,
        description: catalogText(row.description, 420) || undefined, announcement: catalogText(row.announcement, 420) || undefined,
        enabled: row.enabled, defaultEnabled: typeof row.defaultEnabled === "boolean" ? row.defaultEnabled : undefined }];
    });
    const order = ["beta", "underDevelopment", "stable", "deprecated", "removed"];
    return bounded(items.sort((a, b) => Number(!!b.id) - Number(!!a.id) || order.indexOf(a.stage) - order.indexOf(b.stage)
      || Number(b.enabled) - Number(a.enabled) || a.key.localeCompare(b.key)), false, 512);
  }

  async toggle(id: string, enabled: boolean) {
    const item = (await this.experimental(true)).items.find(row => row.id === id);
    if (!item || item.enabled === enabled) throw changed();
    try {
      const result = await this.catalog.rpc.request("experimentalFeature/enablement/set", { enablement: { [item.key]: enabled } }, 15_000);
      const updated = (await this.experimental(true)).items.find(row => row.key === item.key);
      if (record(result.enablement)[item.key] !== enabled || !updated?.id || updated.enabled !== enabled) throw unconfirmed();
      this.catalog.refresh();
      return { ok: true };
    } catch { throw unconfirmed(); }
  }
}
