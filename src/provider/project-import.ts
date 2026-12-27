import { createHmac, randomBytes } from "node:crypto";
import { join } from "node:path";
import { array, record, WebError, type WireObject } from "../protocol.ts";
import type { Catalog } from "./catalog.ts";
import { checkProject, inspectInputs, kinds, planProject, verifyImported, type Plan, type Source } from "./migration-files.ts";
import { str } from "./projection.ts";
import { changed, readProfile } from "./resource-profile.ts";
import { invalidReply, type Rpc } from "./rpc.ts";

const categories = new Set<string>([...kinds, "CONFIG", "PLUGINS", "MCP_SERVER_CONFIG", "HOOKS", "MEMORY", "SESSIONS"]);
const uncertain = () => new WebError(409, "import_unconfirmed", "导入结果未完全确认。请检查项目文件和导入记录，不要重复提交。");

function projectCounts(rows: unknown, cwd: string) {
  const items = array(rows).map(record).filter(row => row.cwd === cwd && categories.has(str(row.itemType)));
  return { count: items.length, kinds: [...new Set(items.map(row => str(row.itemType)))] };
}

// Source and target in a native report can be absolute paths. Use them for
// reconciliation only. Never send session titles, connector data or errors.
function matches(cwd: string, plan: Plan, outcome: WireObject) {
  const successes = array(outcome.successes).map(record);
  if (!Array.isArray(outcome.failures) || outcome.failures.length || successes.length !== plan.names.length ||
      successes.some(row => row.itemType !== plan.kind || row.cwd !== cwd)) return false;
  if (plan.kind === "AGENTS_MD") return successes[0].target === join(cwd, "AGENTS.md") &&
    successes[0].source === join(cwd, plan.files[0].from);
  return plan.names.every(name => successes.some(row => row.source === name && row.target === name));
}

// Native completion can share a read with the import RPC response. Reserve
// the single pending slot first and match both the random import ID and scope.
export class ImportNotifications {
  #pending?: (params: WireObject) => void;
  completed(params: WireObject) { this.#pending?.(params); }

  async run(rpc: Rpc, cwd: string, source: Source, item: WireObject, plan: Plan) {
    if (this.#pending) throw changed();
    const completion = Promise.withResolvers<boolean>();
    const early = new Map<string, boolean>();
    let expected = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    this.#pending = params => {
      const id = str(params.importId);
      if (!id || id.length > 128) return;
      const results = array(params.itemTypeResults).map(record);
      const ok = results.length === 1 && results[0].itemType === plan.kind && matches(cwd, plan, results[0]);
      if (id === expected) completion.resolve(ok);
      else if (!expected && early.size < 4) early.set(id, ok);
    };
    try {
      const result = await rpc.request("externalAgentConfig/import", {
        source: "codex_web", migrationSource: source, migrationItems: [item],
      }, 20_000);
      expected = str(result.importId);
      if (!expected) throw uncertain();
      if (early.has(expected)) completion.resolve(early.get(expected)!);
      timer = setTimeout(() => completion.resolve(false), 2500);
      if (!await completion.promise) {
        const past = await rpc.request("externalAgentConfig/import/readHistories", {}, 5000);
        const history = array(past.data).map(record).find(row => row.importId === expected);
        if (!history || !matches(cwd, plan, history)) throw uncertain();
      }
      await verifyImported(cwd, plan);
      return { ok: true, imported: plan.names.length, files: plan.files.length };
    } catch { throw uncertain(); }
    finally {
      if (timer) clearTimeout(timer);
      this.#pending = undefined;
    }
  }
}

export class ProjectImport {
  readonly #key = randomBytes(32);
  constructor(readonly catalog: Catalog, readonly cwd: string) {}

  async #history() {
    const response = await this.catalog.rpc.request("externalAgentConfig/import/readHistories", {}, 5000);
    if (!Array.isArray(response.data)) throw invalidReply();
    return response.data.map(record).flatMap(row => {
      const good = projectCounts(row.successes, this.cwd), bad = projectCounts(row.failures, this.cwd);
      if (!good.count && !bad.count || !Number.isSafeInteger(row.completedAtMs)) return [];
      return [{ time: row.completedAtMs, success: good.count, failure: bad.count, kinds: [...new Set([...good.kinds, ...bad.kinds])] }];
    }).slice(0, 24);
  }

  async #scan(source: Source) {
    const { cwd, catalog } = this;
    if (!catalog.skillProfile || catalog.rpc.socket) throw changed();
    const directory = await checkProject(cwd, catalog.skillProfile);
    await inspectInputs(cwd, source);
    const profile = await readProfile(catalog.rpc, cwd, catalog.skillProfile);
    const detected = await catalog.rpc.request("externalAgentConfig/detect", {
      includeHome: false, cwds: [cwd], migrationSource: source, maxSessions: 0, maxSessionAgeDays: 1,
    }, 10_000);
    if (!Array.isArray(detected.items)) throw invalidReply();
    const rows = detected.items.map(record);
    if (rows.length > 32 || rows.some(row => row.cwd !== cwd)) throw changed();
    const items: WireObject[] = [];
    const choices = new Map<string, { item: WireObject; plan: Plan }>();
    // Codex 0.180 imports all eligible files of the selected type, even if
    // details contains just one name. Never simulate per-file selection.
    for (const kind of kinds) {
      const found = rows.filter(item => item.itemType === kind);
      try {
        const plan = await planProject(cwd, source, kind);
        if (!plan && !found.length) continue;
        if (found.length !== 1 || !plan || catalog.version !== "0.180.0") throw changed();
        const item = found[0];
        if (kind !== "AGENTS_MD") {
          const names = array(record(item.details)[kind.toLowerCase()]).map(row => str(record(row).name));
          if (names.length !== plan.names.length || plan.names.some(name => !names.includes(name))) throw changed();
        }
        const id = createHmac("sha256", this.#key).update(JSON.stringify([cwd, directory, source, profile.identity, plan])).digest("hex");
        choices.set(id, { item, plan });
        items.push({ kind, id, count: plan.names.length, bytes: plan.bytes, files: plan.files });
      } catch (error) {
        items.push({ kind, blocked: error instanceof WebError && error.code === "import_exists" ? "exists" : "unsafe" });
      }
    }
    for (const row of rows) {
      const kind = str(row.itemType);
      if (categories.has(kind) && !kinds.some(value => value === kind)) items.push({ kind, blocked: "manual" });
    }
    return { items, choices };
  }

  async inventory(source: Source) {
    const { items } = await this.#scan(source);
    return { items, history: await this.#history().catch(() => undefined) };
  }

  async apply(source: Source, id: string) {
    const choice = (await this.#scan(source)).choices.get(id);
    if (!choice || !this.catalog.skillProfile) throw changed();
    await checkProject(this.cwd, this.catalog.skillProfile);
    const current = await planProject(this.cwd, source, choice.plan.kind);
    if (current?.digest !== choice.plan.digest) throw changed();
    return this.catalog.imports.run(this.catalog.rpc, this.cwd, source, choice.item, choice.plan);
  }
}
