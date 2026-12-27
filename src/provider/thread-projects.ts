import { createHmac, randomBytes } from "node:crypto";
import { realpath } from "node:fs/promises";
import { dirname, sep } from "node:path";
import { array, record, WebError, type WireObject } from "../protocol.ts";
import { validWorkspaceRoot } from "../workspace-roots.ts";
import type { Catalog } from "./catalog.ts";
import { projectName, type ProviderControl } from "./controls.ts";
import { checkThread, readThread } from "./history.ts";
import { str } from "./projection.ts";
import { resourceNode } from "./resource-profile.ts";
import { busy, invalidReply } from "./rpc.ts";

const pinned = "01984de2-8f74-7c91-a3b2-5c5e937cf318";
const key = (value: unknown) => /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/iu.test(str(value));
const changed = () => new WebError(409, "projects_changed", "项目、会话归属或工作目录已变化，请刷新后核对。");
const unconfirmed = () => new WebError(409, "projects_unconfirmed", "操作可能已部分生效，请刷新项目和分区后核对，避免重复创建。");
type Change = Extract<ProviderControl, { action: "project_change" }>;
type Entry = { id: string; native: string; name: string; assigned: boolean; pinned?: boolean };
const ambiguous = (entries: Entry[], selected: Entry) =>
  entries.some(item => item !== selected && item.name.toLowerCase() === selected.name.toLowerCase());

/** App Server projects and sections belong to the entire profile. Never return
 * the unfiltered catalog, metadata, IDs, paths or other threads to a browser. */
export class ThreadProjects {
  readonly #secret = randomBytes(32);
  readonly #createdSections = new Set<string>();
  constructor(readonly catalog: Catalog, readonly threadId: string, readonly cwd: string) {}
  #sign = (body: unknown) => createHmac("sha256", this.#secret).update(JSON.stringify(body)).digest("hex");
  #call = (method: string, params: WireObject) => this.catalog.rpc.request(method, params, 6000);

  async #workspace() {
    const root = this.catalog.skillProfile;
    if (!root?.home || this.catalog.rpc.socket || !validWorkspaceRoot(this.cwd) || this.cwd === root.home ||
        dirname(this.cwd) === this.cwd || root.home.startsWith(this.cwd + sep) || this.cwd === root.directory ||
        this.cwd.startsWith(root.directory + sep) || root.directory.startsWith(this.cwd + sep) ||
        this.cwd.split(sep).some(part => /^\.(?:git|ssh|aws|config|gnupg|codex|kube|docker|local)$/iu.test(part)) ||
        await realpath(this.cwd).catch(() => "") !== this.cwd) throw changed();
    const dir = await resourceNode(this.cwd);
    if (!dir?.isDirectory()) throw changed();
    return [dir.dev, dir.ino, dir.birthtimeMs];
  }

  async #catalog(method: "project/list" | "threadSection/list") {
    const items: WireObject[] = [];
    const ids = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 8; page++) {
      const reply = await this.#call(method, { cursor, limit: 100 });
      if (!Array.isArray(reply.data) || reply.data.length > 100) throw invalidReply();
      for (const item of reply.data.map(record)) {
        const id = str(item.id);
        if (!key(id) || ids.has(id)) throw invalidReply();
        items.push(item);
        ids.add(id);
      }
      if (reply.nextCursor === null) return items;
      if (!str(reply.nextCursor) || reply.nextCursor === cursor) throw invalidReply();
      cursor = str(reply.nextCursor);
    }
    throw invalidReply();
  }

  async #thread() {
    const thread = await readThread(this.catalog.rpc, this.threadId, this.cwd);
    const local = array(thread.environments).map(record);
    if (thread.ephemeral !== false || thread.parentThreadId != null || thread.attachedToThreadId != null ||
        local.length !== 1 || local[0].environmentId !== "local" || local[0].cwd !== this.cwd ||
        thread.projectId !== null && !key(thread.projectId) || thread.section !== null && !key(record(thread.section).id)) throw changed();
    return thread;
  }

  #project(row: WireObject, current: unknown): Entry | undefined {
    const roots = array(row.roots);
    if (roots.length !== 1 || record(roots[0]).path !== this.cwd || !key(row.id) || !projectName.safeParse(row.name).success) return;
    const id = this.#sign(["project", row.id, row.name, roots, row.metadata, row.createdAt, row.updatedAt]);
    return { id, native: str(row.id), name: str(row.name), assigned: current === row.id };
  }

  async #snapshot() {
    const workspace = await this.#workspace();
    const scope = { cwd: this.cwd, archived: false, modelProviders: [], useStateDbOnly: true,
      sourceKinds: ["cli", "vscode", "exec", "appServer"] };
    const [thread, catalog, sections, indexed, recent] = await Promise.all([
      this.#thread(), this.#catalog("project/list"), this.#catalog("threadSection/list"),
      this.#call("thread/list", { ...scope, includedThreadIds: [this.threadId], limit: 1 }),
      this.#call("thread/list", { ...scope, limit: 64, sortKey: "updated_at" }),
    ]);
    if (!Array.isArray(indexed.data) || indexed.data.length > 1 || indexed.nextCursor !== null ||
        !Array.isArray(recent.data) || recent.data.length > 64) throw invalidReply();
    const selected = record(thread.section).id;
    const saved = indexed.data.length === 1;
    if (saved) {
      const match = checkThread(indexed.data[0], this.cwd, this.threadId);
      if (match.projectId !== thread.projectId || record(match.section).id !== selected || match.path !== thread.path) throw changed();
    }
    const projects = catalog.flatMap(row => this.#project(row, thread.projectId) ?? []);
    const visible = new Set<unknown>([pinned, selected, ...this.#createdSections]);
    for (const row of recent.data.map(record)) {
      if (row.cwd === this.cwd && !row.parentThreadId && !row.attachedToThreadId && !row.ephemeral) visible.add(record(row.section).id);
    }
    const groups: Entry[] = sections.flatMap(row => {
      if (!visible.has(row.id) || !projectName.safeParse(row.name).success) return [];
      return [{ id: this.#sign(["section", row.id, row.name]), native: str(row.id), name: str(row.name),
        pinned: row.id === pinned, assigned: row.id === selected }];
    });
    const projectLocked = thread.projectId !== null && !projects.some(item => item.assigned);
    const sectionLocked = !!selected && !groups.some(item => item.assigned);
    const revision = this.#sign([workspace, thread.id, thread.path, saved, thread.projectId, selected, projects, groups]);
    return { revision, thread, saved, projectLocked, sectionLocked, projects, groups };
  }

  async inventory() {
    const { revision, saved, projects, groups, projectLocked, sectionLocked } = await this.#snapshot();
    const entry = (row: Entry, _: number, items: Entry[]) => {
      const { native, ...value } = row;
      return { ...value, ...(ambiguous(items, row) && { ambiguous: true }) };
    };
    return { revision, saved, projectLocked, sectionLocked, projects: projects.map(entry), sections: groups.map(entry) };
  }

  async change({ revision, change }: Change) {
    const current = await this.#snapshot();
    if (revision !== current.revision) throw changed();
    const { thread, projects, groups } = current;
    if (record(thread.status).type !== "idle" || thread.canAcceptDirectInput !== true) throw busy();
    const op = change.operation;
    const section = op.startsWith("section_");
    const entries = section ? groups : projects;
    const target = "id" in change ? entries.find(item => item.id === change.id) : undefined;
    const name = "name" in change ? change.name : "";
    if (name && entries.some(entry => entry.name.toLowerCase() === name.toLowerCase()) ||
        "id" in change && (!target || ambiguous(entries, target) || target.assigned && op !== "rename") ||
        (op === "leave" || op === "section_leave") && !entries.some(item => item.assigned) ||
        op !== "create" && op !== "rename" && (!current.saved || (section ? current.sectionLocked : current.projectLocked))) throw changed();

    const read = async (projectId: string) => this.#project(record((await this.#call("project/read", { projectId })).project), null);
    if (!section && target && (await read(target.native))?.id !== target.id) throw changed();
    const threadId = this.threadId;
    let expectedProject = thread.projectId;
    let expectedSection = record(thread.section).id;
    try {
      if (op === "create" || op === "create_join" || op === "rename") {
        const reply = op === "rename"
          ? await this.#call("project/update", { projectId: target!.native, name })
          : await this.#call(op === "create" ? "project/create" : "project/import", {
            name, roots: [{ path: this.cwd }], idempotencyKey: this.#sign([revision, op, name]),
            ...(op === "create_join" && { threads: [threadId] }),
          });
        const item = this.#project(record(reply.project), null);
        if (!item || item.name !== name || (target && target.native !== item.native) ||
            (await read(item.native))?.id !== item.id) throw unconfirmed();
        if (op === "create_join") expectedProject = item.native;
      } else if (section) {
        expectedSection = target?.native;
        if (op === "section_create") {
          const item = record((await this.#call("threadSection/create", { name })).section);
          if (!key(item.id) || item.name !== name || item.id === pinned) throw unconfirmed();
          this.#createdSections.add(str(item.id));
          expectedSection = item.id;
          const latest = await this.#thread();
          if (latest.projectId !== thread.projectId || record(latest.section).id !== record(thread.section).id ||
              record(latest.status).type !== "idle") throw unconfirmed();
        }
        await this.#call("thread/section/move", { threadId, sectionId: expectedSection ?? null });
      } else {
        expectedProject = target?.native ?? null;
        const reply = await this.#call("thread/metadata/update", { threadId, projectId: expectedProject ?? "" });
        if (checkThread(reply.thread, this.cwd, threadId).projectId !== expectedProject) throw unconfirmed();
      }
      const after = await this.#thread();
      if (after.projectId !== expectedProject || record(after.section).id !== expectedSection) throw unconfirmed();
      return { ok: true };
    } catch { throw unconfirmed(); }
  }
}
