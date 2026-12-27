import { expect, test } from "bun:test";
import { join } from "node:path";
import { array, record, type WireObject } from "../../src/protocol.ts";
import { Rpc } from "../../src/provider/rpc.ts";
import { http } from "../codex-http.ts";
import { loopback } from "./loopback.ts";

const native = test.skipIf(!Bun.which("codex"));
const scan = { action: "project_inventory" };
const project = (data: WireObject, name: string) => array(data.projects).map(record).find(item => item.name === name)!;
const group = (data: WireObject, name: string) => array(data.sections).map(record).find(item => item.name === name)!;
const update = (state: WireObject, change: WireObject) => ({
  action: "project_change", revision: state.revision, confirmProject: true, change,
});

async function client(app: Awaited<ReturnType<typeof http>>, cwd: string) {
  const path = "sessions/" + record((await app.api("sessions", { cwd })).session).id;
  const run = (input: WireObject, status?: number) => app.api(path + "/provider-actions", input, status);
  const inspect = () => run(scan);
  const change = async (input: WireObject) => {
    expect(await run(update(await inspect(), input))).toEqual({ ok: true });
    return inspect();
  };
  const forwarded = async (input: WireObject) => {
    const reply = await fetch(new URL("/api/" + path + "/provider-actions", app.url), { method: "POST", body: JSON.stringify(input),
      headers: { Origin: app.url.origin, "Content-Type": "application/json", "X-OmO-Token": String(app.bootstrap.token), Forwarded: "for=127.0.0.1" } });
    expect(reply.status).toBe(403);
  };
  const persist = async () => {
    await app.api(path + "/actions", { action: "prompt", message: "Seed", clientMessageId: crypto.randomUUID() });
    for (let i = 0; i < 150; i++) {
      const current = await app.api(path);
      if (!record(current.state).isStreaming && JSON.stringify(current.messages).includes("你好，Codex！") && (await inspect()).saved) return;
      await Bun.sleep(30);
    }
    throw new Error("No persisted thread");
  };
  return { path, run, inspect, change, forwarded, persist };
}

native("Codex project changes are confirmed, scoped to one saved thread and preserve peer memberships and native sections", async () => {
  const f = await loopback();
  try {
    const app = await http(f);
    try {
      const a = await client(app, f.cwd), b = await client(app, f.cwd);
      const initial = await a.inspect();
      expect(initial).toMatchObject({ saved: false, projects: [], projectLocked: false });
      expect(group(initial, "Pinned")).toMatchObject({ pinned: true, assigned: false });
      const draft = { operation: "create", name: "本地项目" };
      const create = update(initial, draft);
      await a.forwarded(scan);
      await a.forwarded(create);
      await b.run(create, 409);
      await a.run(update(initial, { ...draft, operation: "create_join" }), 409);
      await a.run({ ...create, confirmProject: false }, 400);
      await a.run({ ...scan, cwd: f.root }, 400);
      for (const change of [
        { ...draft, roots: [{ path: f.root }] }, { ...draft, threads: ["other"] }, { ...draft, metadata: {} },
        { ...draft, name: " \n  " }, { ...draft, name: f.root }, { ...draft, name: "sk-test_PRIVATE_FIXTURE" },
        { operation: "delete" }, { operation: "section_delete" }, { operation: "leave", threadId: "other" },
      ]) await a.run(update(initial, change), 400);
      expect(await a.run(create)).toEqual({ ok: true });
      await a.run(create, 409);
      const row = project(await a.inspect(), draft.name);
      expect(row.assigned).toBe(false);
      await a.run(update(await a.inspect(), { operation: "join", id: row.id }), 409);
      await a.persist();
      await b.persist();
      const before = await a.inspect();
      await a.run(update(before, { operation: "join", id: group(before, "Pinned").id }), 409);
      const renamed = await b.change({ operation: "rename", id: project(await b.inspect(), draft.name).id, name: "Alpha" });
      expect(project(renamed, "Alpha").assigned).toBe(false);
      await a.run(update(before, { operation: "join", id: row.id }), 409);
      const assignment = await a.change({ operation: "join", id: project(await a.inspect(), "Alpha").id });
      expect(project(assignment, "Alpha").assigned).toBe(true);
      expect(project(await b.inspect(), "Alpha").assigned).toBe(false);
      const two = await b.change({ operation: "create_join", name: "Beta" });
      expect(project(two, "Beta").assigned).toBe(true);
      const named = await a.change({ operation: "section_create", name: "Daily" });
      expect(group(named, "Daily").assigned).toBe(true);
      const also = await b.change({ operation: "section_join", id: group(await b.inspect(), "Daily").id });
      expect(group(also, "Daily").assigned).toBe(true);
      const pinned = await a.change({ operation: "section_join", id: group(named, "Pinned").id });
      expect(group(pinned, "Pinned").assigned).toBe(true);
      expect(project(pinned, "Alpha").assigned).toBe(true);
      const unassigned = await a.change({ operation: "leave" });
      expect(project(unassigned, "Alpha").assigned).toBe(false);
      expect(group(unassigned, "Pinned").assigned).toBe(true);
      const cleared = await a.change({ operation: "section_leave" });
      expect(group(cleared, "Pinned").assigned).toBe(false);
      const other = await b.inspect();
      expect(project(other, "Beta").assigned).toBe(true);
      expect(group(other, "Daily").assigned).toBe(true);
      expect(JSON.stringify(other)).not.toContain(f.root);
      expect(JSON.stringify(other)).not.toMatch(/[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}/u);
      expect(f.requests).toHaveLength(2);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 30_000);

native("Native project inventory never exposes roots, metadata, unrelated folders or unused global sections", async () => {
  const f = await loopback();
  try {
    const rpc = new Rpc(f.command, f.cwd, f.env, () => {}, () => {});
    try {
      const hello = await rpc.request("initialize", { clientInfo: { name: "workbench_fixture", version: "0.1" },
        capabilities: { experimentalApi: true } });
      if (hello.codexHome !== join(f.root, "profile")) throw new Error("Wrong fixture");
      rpc.send({ method: "initialized" });
      for (const paths of [[f.root], [f.cwd, f.root], [f.cwd]]) {
        await rpc.request("project/create", { name: paths.includes(f.root) ? "Unrelated" : "Eligible",
          roots: paths.map(path => ({ path })), metadata: { description: "PRIVATE_FIXTURE" }, idempotencyKey: crypto.randomUUID() });
      }
      await rpc.request("threadSection/create", { name: "Private group" });
    } finally { await rpc.stop(); }
    const app = await http(f);
    try {
      const a = await client(app, f.cwd);
      const view = await a.inspect();
      expect(view.projects).toHaveLength(1);
      expect(project(view, "Eligible").assigned).toBe(false);
      expect(JSON.stringify(view)).not.toContain(f.root);
      expect(JSON.stringify(view)).not.toMatch(/PRIVATE_FIXTURE|Unrelated|Private group|metadata|roots/u);
      expect(f.requests).toHaveLength(0);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 15_000);

native("Managed standalone Codex does not expose project or section data", async () => {
  const f = await loopback();
  try {
    f.env.CODEX_WEB_MANAGED_SERVICE = "1";
    const app = await http(f);
    try {
      const a = await client(app, f.cwd);
      await a.run(scan, 403);
      await a.run(update({ revision: "0".repeat(64) }, { operation: "create", name: "Notes" }), 403);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 15_000);

native("Native assignments survive a cold restart, reject previous handles and protect assignments to unrelated projects", async () => {
  const f = await loopback();
  let app = await http(f).catch(async error => { await f.close(); throw error; });
  try {
    const a = await client(app, f.cwd);
    await a.persist();
    await a.change({ operation: "create_join", name: "Work" });
    const groupView = await a.change({ operation: "section_create", name: "Journal" });
    const reload = async () => {
      app = await http(f);
      await app.api(a.path + "/actions", { action: "resume" });
      return app.api(a.path + "/provider-actions", scan);
    };
    await app.stop();
    const restored = await reload();
    expect(project(restored, "Work").assigned).toBe(true);
    expect(group(restored, "Journal").assigned).toBe(true);
    await app.api(a.path + "/provider-actions", update(groupView, { operation: "leave" }), 409);
    await app.stop();
    const rpc = new Rpc(f.command, f.cwd, f.env, () => {}, () => {});
    try {
      const hello = await rpc.request("initialize", { clientInfo: { name: "workbench_fixture", version: "0.1" },
        capabilities: { experimentalApi: true } });
      if (hello.codexHome !== join(f.root, "profile")) throw new Error("Wrong fixture");
      rpc.send({ method: "initialized" });
      const rows = array((await rpc.request("thread/list", { modelProviders: [], cwd: f.cwd, useStateDbOnly: true,
        sourceKinds: ["cli", "vscode", "exec", "appServer"] })).data).map(record);
      expect(rows).toHaveLength(1);
      const project = record((await rpc.request("project/create", { name: "Elsewhere", roots: [{ path: f.root }],
        idempotencyKey: crypto.randomUUID() })).project);
      await rpc.request("thread/metadata/update", { threadId: rows[0].id, projectId: project.id });
    } finally { await rpc.stop(); }
    const locked = await reload();
    expect(locked.projectLocked).toBe(true);
    expect(JSON.stringify(locked)).not.toContain("Elsewhere");
    for (const change of [{ operation: "leave" }, { operation: "join", id: project(locked, "Work").id },
      { operation: "create_join", name: "Replacement" }]) await app.api(a.path + "/provider-actions", update(locked, change), 409);
    expect((await app.api(a.path + "/provider-actions", scan)).projectLocked).toBe(true);
    expect(f.requests).toHaveLength(1);
  } finally { await app.stop(); await f.close(); }
}, 25_000);

test.skipIf(!Bun.which("codex") || process.platform === "win32")("A shared App Server cannot inspect or change projects", async () => {
  const f = await loopback();
  try {
    await f.share();
    const s = await f.open();
    for (const body of [scan, update({ revision: "1".repeat(64) }, { operation: "create", name: "Test" })]) {
      await expect(s.request("provider_action", { ...body, directLocal: true })).rejects.toMatchObject({ code: "local_only" });
    }
  } finally { await f.close(); }
}, 15_000);
