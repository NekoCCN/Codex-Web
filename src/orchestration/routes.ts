import { join } from "node:path";
import { z } from "zod";
import { WebError, type WireObject } from "../protocol.ts";
import { WEB_ACP_BYTES, type WebAcpRequest } from "../web-acp.ts";
import { Acp, executable, portableModel, type Executable } from "./acp.ts";
import { digest } from "./history.ts";
import { failure, privateDirectory, readPrivate, saveJson, trustedFile } from "./files.ts";

const backendId = z.string().regex(/^external-[a-z0-9][a-z0-9-]{0,69}$/);
const role = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/);
const level = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/);
const binding = z.strictObject({ backend: backendId, model: portableModel.nullable(), reasoning: level.nullish() });
const manifestSchema = z.strictObject({
  version: z.literal(1),
  roles: z.record(backendId, executable),
  managedModels: z.record(backendId, portableModel.nullable()).optional(),
  disabledBackends: z.record(backendId, z.literal(true)).optional(),
  roleBindings: z.record(role, binding).optional(),
  categoryBindings: z.record(role, binding).optional(),
});
const route = z.strictObject({ name: role, section: z.enum(["agents", "categories"]),
  model: portableModel.nullable().optional(), reasoning: level.nullable().optional(),
  description: z.string().max(4096).nullable().optional(), acpBinding: binding.nullish() });
const settings = z.strictObject({
  routes: z.array(route).max(160),
  backends: z.record(backendId, z.strictObject({ enabled: z.boolean().optional(), model: portableModel.nullable().optional() })),
});
type Route = z.infer<typeof route>;
type Settings = z.infer<typeof settings>;
type RouteInput = Extract<WebAcpRequest, { surface: "routes" }>["input"];
type BackendInput = Extract<WebAcpRequest, { surface: "backends" }>["input"];
type Target = Extract<WebAcpRequest, { surface: "agent" }>["input"];
export type Selection = { backend?: string; spec?: Executable; model?: string; reasoning?: string; description?: string };

const defaults = {
  agents: {
    "model-worker": "Complete the assigned implementation and verify the result.",
    explore: "Explore the workspace and report relevant files, symbols and evidence. Do not edit files.",
    librarian: "Check documentation and cite primary sources. Do not edit files.",
    "plan-consultant": "Develop an actionable implementation plan and identify dependencies.",
    "plan-reviewer": "Review the proposed plan for gaps and risks. Do not edit files.",
    "image-aesthetic-reviewer": "Review image composition, typography, lighting and visual consistency. Identify concrete corrections.",
    "gate-reviewer": "Check requirements, release criteria and verification results. Report blocking issues and missing evidence.",
    "qa-executor": "Exercise the user workflow, record reproducible defects, and verify relevant fixes.",
    "code-reviewer": "Review code for regressions, edge cases and security issues without changing the workspace.",
    reviewer: "Review the changes for regressions and missing tests. Cite file and line references.",
    tester: "Reproduce the issue and test the change. Report the commands and observed results.",
  },
  categories: {
    quick: "Handle the focused task with minimal changes.",
    deep: "Investigate the root cause and verify the solution against edge cases.",
    "design-3d": "Design or inspect a 3D scene, respecting spatial relationships, lighting and performance constraints.",
    "memory-recall": "Look for relevant prior decisions and documentation in this workspace. Cite evidence and flag uncertainties.",
    "memory-reflection": "Summarize verified decisions, unresolved issues and lessons from the supplied material.",
    architect: "Assess architectural trade-offs, interfaces, dependencies and migration risks.",
    artistry: "Develop the creative direction and deliver the requested design.",
    ultrabrain: "Work through complex constraints and independently verify the proposed solution.",
    writing: "Write or edit the requested content for its intended audience.",
    "visual-engineering": "Implement the interface and verify accessibility and responsive behavior.",
  },
};

const budget = WEB_ACP_BYTES - 2048;
function bounded<T>(rows: readonly T[], max = budget) {
  let bytes = 2, n = 0;
  for (const row of rows) {
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes > max) break;
    n++;
  }
  return rows.slice(0, n);
}

const emptyManifest = (): z.infer<typeof manifestSchema> => ({ version: 1, roles: {} });
async function loadManifest(file?: string) {
  if (!file) return emptyManifest();
  try {
    await trustedFile(file);
    const manifest = manifestSchema.parse(JSON.parse((await readPrivate(file, 256 * 1024, true))!));
    if (Object.keys(manifest.roles).length > 64) throw failure();
    for (const key of [...Object.keys(manifest.managedModels ?? {}), ...Object.keys(manifest.disabledBackends ?? {}),
      ...Object.values(manifest.roleBindings ?? {}).map(value => value.backend),
      ...Object.values(manifest.categoryBindings ?? {}).map(value => value.backend)]) {
      if (!Object.hasOwn(manifest.roles, key)) throw failure();
    }
    return manifest;
  } catch { throw failure("manifest_unavailable"); }
}

export class Routes {
  #manifest = emptyManifest();
  #saved: Settings = { routes: [], backends: {} };
  #ready?: Promise<void>;
  #writing = false;
  #stopping = new AbortController();

  constructor(private readonly dir: string, private readonly env: NodeJS.ProcessEnv) {}

  async #load() {
    this.#manifest = await loadManifest(this.env.WEB_ACP_MANIFEST);
    const raw = await readPrivate(join(this.dir, "routes.json"), 2 * 1024 * 1024);
    if (raw) this.#saved = settings.parse(JSON.parse(raw));
  }

  ready() { return this.#ready ??= this.#load(); }

  #routes() {
    const rows = new Map<string, Route>();
    for (const section of ["agents", "categories"] as const) {
      const bindings = section === "agents" ? this.#manifest.roleBindings : this.#manifest.categoryBindings;
      const builtins = defaults[section];
      for (const name of new Set([...Object.keys(builtins), ...Object.keys(bindings ?? {})])) {
        rows.set(`${section}:${name}`, { name, section,
          description: Object.hasOwn(builtins, name) ? Reflect.get(builtins, name) : undefined,
          acpBinding: bindings && Object.hasOwn(bindings, name) ? bindings[name] : undefined });
      }
    }
    for (const saved of this.#saved.routes) {
      const key = `${saved.section}:${saved.name}`;
      rows.set(key, { ...rows.get(key), ...saved });
    }
    return [...rows.values()];
  }

  #enabled(key: string) {
    return Object.hasOwn(this.#manifest.roles, key) &&
      (this.#saved.backends[key]?.enabled ?? !this.#manifest.disabledBackends?.[key]);
  }

  #model(key: string) {
    const saved = this.#saved.backends[key];
    return saved?.model !== undefined ? saved.model : this.#manifest.managedModels?.[key] ?? null;
  }

  #backend(role: string) {
    if (!Object.hasOwn(this.#manifest.roles, role)) throw failure("unknown_role");
    const enabled = this.#enabled(role), managedModel = this.#model(role);
    return { role, enabled, managed: true, managedModel, registered: true, revision: digest([role, enabled, managedModel]) };
  }

  #publicRoute(item: Route, details = false) {
    const { name, section, model, reasoning, description, acpBinding } = item;
    const backend = acpBinding?.backend;
    const enabled = backend ? this.#enabled(backend) : undefined;
    return { kind: "native", name, section, status: "ready", primary: model, nativeFollowsParent: !model,
      revision: digest([name, section, model, reasoning, description, backend, acpBinding?.model, acpBinding?.reasoning, enabled]),
      reasoning, ...(details ? { description } : {}), acpBinding, acpBackendEnabled: enabled };
  }

  async #probe(cwd: string, key: string, model?: string | null, reasoning?: string | null, verify = false,
    deadline = AbortSignal.timeout(24_000)) {
    this.#backend(key);
    if (!this.#enabled(key)) throw failure("backend_disabled");
    const signal = AbortSignal.any([this.#stopping.signal, deadline]);
    const acp = await Acp.open(this.#manifest.roles[key]!, this.env, cwd, model ?? undefined, reasoning ?? undefined, undefined, signal);
    try {
      let verification = "not_run";
      if (verify) {
        const nonce = crypto.randomUUID();
        const response = await acp.prompt(`Reply with exactly ${nonce}. Do not use tools.`, 16_000);
        verification = response.trim() === nonce ? "passed" : "failed";
      }
      const reported = acp.model, effort = acp.reasoning;
      return { health: { status: "ready", verification,
        model: { selected: reported.selected, choices: bounded(reported.choices, 32 * 1024) },
        reasoning: { selected: effort.selected, choices: bounded(effort.choices, 8 * 1024) } },
        supportsModelOverride: Boolean(reported.key), supportsReasoningOverride: Boolean(effort.key) };
    } finally { acp.close(); }
  }

  async #report(cwd: string, key: string, model?: string | null, verify = false, deadline?: AbortSignal) {
    try { return await this.#probe(cwd, key, model, undefined, verify, deadline); }
    catch (error) {
      const code = error instanceof WebError ? error.code : "";
      const status = code === "external_auth_required" ? "auth_required" : code === "unsupported" ? "unsupported" : "unavailable";
      return { health: { status, model: { selected: undefined, choices: [] }, verification: verify ? "failed" : "not_run" },
        supportsModelOverride: false, supportsReasoningOverride: false };
    }
  }

  async #catalogue(cwd: string, role: string, bytes = budget - 1024, deadline?: AbortSignal) {
    const row = this.#backend(role);
    if (!row.enabled) return { ...row, status: "disabled", models: [], truncated: false };
    const { health, supportsModelOverride } = await this.#report(cwd, role, undefined, false, deadline);
    const models = health.model.choices.map(({ id, label }) => ({
      id, label, ref: `acp:${role}/${id}`, selectable: supportsModelOverride,
      ...(!supportsModelOverride && { reason: "override_unsupported" }),
    }));
    const limited = bounded(models, bytes);
    return { ...row, status: health.status, supportsModelOverride, selected: health.model.selected,
      models: limited, truncated: limited.length !== models.length };
  }

  async #backends(input: BackendInput, cwd: string) {
    const ids = Object.keys(this.#manifest.roles);
    if (input.action === "list") {
      const all = this.#routes();
      const agents = ids.map(key => {
        const bound = all.filter(item => item.acpBinding?.backend === key);
        return { ...this.#backend(key), boundRoles: bound.filter(item => item.section === "agents").map(item => item.name),
          boundCategories: bound.filter(item => item.section === "categories").map(item => item.name) };
      });
      const routes = bounded(all.map(item => this.#publicRoute(item)), budget - Buffer.byteLength(JSON.stringify(agents)));
      return { manifestConfigured: !!this.env.WEB_ACP_MANIFEST, agents, routes, truncated: routes.length < all.length };
    }
    if (input.action === "models") {
      if (input.role) return this.#catalogue(cwd, input.role);
      const enabled = ids.filter(key => this.#enabled(key));
      // A single directory load should not start every installed CLI at once.
      // Reserve time for the HTTP binding recheck before the 30s outer deadline.
      const deadline = AbortSignal.timeout(24_000);
      const discover = (key: string) => this.#catalogue(cwd, key, Math.floor(budget / enabled.length) - 700, deadline);
      const roles: Awaited<ReturnType<typeof discover>>[] = [];
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(enabled.length, 4) }, async () => {
        while (next < enabled.length && !deadline.aborted && !this.#stopping.signal.aborted) {
          const index = next++;
          roles[index] = await discover(enabled[index]!);
        }
      }));
      return { roles, truncated: roles.length !== enabled.length || roles.some(item => item.truncated) };
    }
    const row = this.#backend(input.role);
    if (input.action === "health") {
      return { ...row, ...await this.#report(cwd, input.role, input.model === undefined ? row.managedModel : input.model, input.verify) };
    }
    if (input.action === "set" && input.model !== null) await this.#probe(cwd, input.role, input.model);
    const next = structuredClone(this.#saved);
    const preference = next.backends[input.role] ??= {};
    if (input.action === "set") preference.model = input.model;
    else preference.enabled = input.action === "enable";
    await this.#save(next);
    return { ...this.#backend(input.role), restartRequired: false };
  }

  async #manage(input: RouteInput, cwd: string) {
    const all = this.#routes();
    const external = (name: string) => ({ kind: "external", name, ...this.#backend(name) });
    if (input.action === "list") {
      const available = [...(input.kind === "native" ? [] : Object.keys(this.#manifest.roles).map(external)),
        ...(input.kind === "external" ? [] : all.map(item => this.#publicRoute(item)))];
      const routes = bounded(available);
      return { routes, truncated: routes.length < available.length };
    }
    if (input.kind === "external") {
      const row = external(input.name);
      return input.action === "probe" ? { ...row, ...await this.#report(cwd, input.name, row.managedModel) } : row;
    }
    const { name, section } = input;
    const match = (entry: Route) => entry.section === section && entry.name === name;
    const row = all.find(match);
    if (input.action === "show" || input.action === "probe") {
      if (!row) throw failure("unknown_route");
      const target = this.#publicRoute(row, true);
      if (input.action === "show") return target;
      const backend = input.backend ?? row.acpBinding?.backend;
      if (!backend) throw failure("unknown_role");
      const model = input.model ?? null;
      return { ...target, acpBinding: { backend, model }, ...await this.#report(cwd, backend, model) };
    }
    if (!section) throw failure("invalid_arguments");
    const pin = input.action === "create" ? input.model : input.field === "model" ? input.value : undefined;
    if (pin && !/^[^/:]+\/[^/:]+(?:\/[^/:]+)*$/u.test(pin)) throw failure("model_unavailable");
    const next = structuredClone(this.#saved);
    const identity = { kind: "native", name, section, scope: "user_config", restartRequired: false };
    if (input.action === "create") {
      if (row || name.startsWith("external-")) throw failure("route_exists");
      const created = { name, section, description: input.description, model: input.model };
      next.routes.push(created);
      await this.#save(next);
      return { ...identity, ...this.#publicRoute(created, true), changed: true };
    }
    if (!row) throw failure("unknown_route");
    const { field, value } = input;
    if (field === "acpBinding" && value) await this.#probe(cwd, value.backend, value.model, value.reasoning);
    const patch = next.routes.find(match) ?? { section, name };
    if (!next.routes.includes(patch)) next.routes.push(patch);
    const changed = JSON.stringify(row[field] ?? null) !== JSON.stringify(value);
    Object.assign(patch, { [field]: value });
    await this.#save(next);
    return { ...identity, field, changed, ...(field === "acpBinding" ? { acpBinding: value } : { value }) };
  }

  async #save(next: Settings) {
    settings.parse(next);
    await privateDirectory(this.dir);
    await saveJson(join(this.dir, "routes.json"), next);
    this.#saved = next;
  }

  async manage(request: Extract<WebAcpRequest, { surface: "routes" | "backends" }>, cwd: string) {
    await this.ready();
    const change = ["set", "create", "enable", "disable"].includes(request.input.action);
    if (this.#writing && change) throw failure("config_busy");
    if (change) this.#writing = true;
    try {
      return request.surface === "backends" ? await this.#backends(request.input, cwd) : await this.#manage(request.input, cwd);
    } finally { if (change) this.#writing = false; }
  }

  select(input: Omit<Target, "requestId">, parentModel?: string): Selection {
    if (!input.role) {
      if (input.source !== "native" || input.revision || input.kind) throw failure("unknown_route");
      return { model: input.model ?? parentModel };
    }
    const direct = input.role.startsWith("external-") && input.kind !== "category";
    const section = input.kind === "category" ? "categories" : "agents";
    const target = this.#routes().find(item => item.name === input.role && item.section === section);
    if (!direct && !target) throw failure("unknown_route");
    const backend = direct ? input.role : target?.acpBinding?.backend;
    if (input.source && input.source !== (backend ? "acp" : "native")) throw failure("incompatible_route");
    if (input.revision && input.revision !== (direct ? this.#backend(input.role) : this.#publicRoute(target!)).revision) {
      throw failure("incompatible_route");
    }
    const description = target?.description ?? undefined;
    if (backend) {
      if (!this.#enabled(backend)) throw failure("backend_disabled");
      const saved = target?.acpBinding;
      const model = input.model ?? (saved ? saved.model : this.#model(backend)) ?? undefined;
      const reasoning = !input.model || input.model === saved?.model ? saved?.reasoning ?? undefined : undefined;
      return { backend, spec: this.#manifest.roles[backend], model, reasoning, description };
    }
    const model = input.model ?? target?.model ?? parentModel;
    if (model && !/^[^/:]+\/[^:]+$/.test(model)) throw failure("model_unavailable");
    return { model, reasoning: target?.reasoning ?? undefined, description };
  }

  stop() { this.#stopping.abort(); }
}
