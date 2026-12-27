import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { array, record, type WireObject } from "../src/protocol.ts";
import { loopback } from "./provider/loopback.ts";
import { http } from "./codex-http.ts";

type Api = Awaited<ReturnType<typeof http>>["api"];
const real = test.skipIf(!Bun.which("codex"));
async function answer(api: Api, path: string, text: string) {
  for (let i = 0; i < 100; i++) {
    const current = await api(path);
    if (record(current.state).isStreaming === false && JSON.stringify(current.messages).includes(text)) return current;
    await Bun.sleep(35);
  }
  throw new Error("Timed out waiting for " + text + ". State " + JSON.stringify((await api(path)).state).slice(0, 500));
}

real("HTTP uses real threads, isolated settings, prompts, branch, handoff, resume and cold restart", async () => {
  const f = await loopback();
  let app = await http(f).catch(async error => { await f.close(); throw error; });
  try {
    const { bootstrap, api } = app;
    expect(bootstrap).toMatchObject({ provider: "codex", engine: { online: true }, workspaces: [f.cwd] });
    const session = record((await api("sessions", { cwd: f.cwd, name: "回环测试" })).session);
    const path = "sessions/" + session.id;
    const action = (action: string, fields: WireObject = {}) => api(path + "/actions", { action, ...fields });
    expect(session.name).toBe("回环测试");
    expect(await api(path + "/provider")).toMatchObject({ mode: "default", sandbox: "readOnly", updatePlanSource: "web" });
    await api("sessions", { cwd: f.cwd, updatePlan: "yes" }, 400);
    const unchanged = record((await api("sessions", { cwd: f.cwd, updatePlan: false })).session);
    expect(await api("sessions/" + unchanged.id + "/provider")).toMatchObject({ updatePlanSource: "native" });
    await api("sessions/" + unchanged.id + "/actions", { action: "close" });
    expect(await api(path + "/provider-settings", { mode: "plan", summary: "concise", personality: "pragmatic" }))
      .toMatchObject({ changed: true });
    expect(await api(path + "/provider")).toMatchObject({ mode: "plan", summary: "concise", personality: "pragmatic" });
    expect(await api(path + "/provider-settings", { mode: "plan", summary: "concise", personality: "pragmatic" }))
      .toMatchObject({ changed: false });
    await api(path + "/provider-settings", { sandbox: "dangerFullAccess" }, 400);
    await api(path + "/provider-settings", { multiAgentMode: "proactive" }, 400);
    await api(path + "/provider-actions", { action: "review", target: "baseBranch", value: "-h" }, 400);
    expect(await api(path + "/extra", { surface: "mode", input: { value: "default" } })).toMatchObject({ ok: true });
    expect(JSON.stringify(await api(path + "/options"))).toContain("gpt-5.4");
    const extra = (input: WireObject) => api(path + "/extra", { surface: "prompts", input });
    expect(await extra({ action: "add", name: "要求", text: "使用中文", enabled: true })).toMatchObject({ ok: true });
    expect(JSON.stringify(await extra({ action: "list" }))).toContain("要求");
    f.replies.push("第一次答复", "第二次答复");
    const send = (message: string) => action("prompt", { message, clientMessageId: crypto.randomUUID() });
    expect((await send("你好")).result).toMatchObject({ disposition: "started" });
    await answer(api, path, "第一次答复");
    expect(JSON.stringify(f.requests[0]?.input)).toContain("使用中文");
    await send("继续");
    await answer(api, path, "第二次答复");
    expect(JSON.stringify(array(f.requests[1]?.input).at(-1))).not.toContain("使用中文");
    const exported = await api(path + "/provider-actions", { action: "export_markdown" });
    expect(exported.markdown).toContain("## Codex\n\n第一次答复");
    expect(exported.markdown).toContain("## User\n\n继续");
    expect(exported.markdown).toEndWith("第二次答复\n\n");
    await api(path + "/provider-actions", { action: "export_markdown", path: "outside.md" }, 400);
    const options = await api(path + "/branch-options");
    expect(options.canClone).toBe(true);
    const selection = record(array(options.forkMessages).at(-1));
    expect(selection.text).toBe("继续");
    const fork = await api(path + "/branches", { kind: "fork", entryId: selection.entryId });
    expect(fork.editorText).toBe("继续");
    expect(record(fork.session).id).not.toBe(session.id);
    expect(JSON.stringify(await api("sessions/" + record(fork.session).id))).not.toContain("第二次答复");
    const clone = await api(path + "/branches", { kind: "clone" });
    expect(JSON.stringify(await api("sessions/" + record(clone.session).id))).toContain("第二次答复");
    const release = await api(path + "/handoff", {});
    expect(String(release.command)).toContain("codex resume");
    const history = await api("cli-history?cwd=" + encodeURIComponent(f.cwd));
    const source = array(history.sessions).map(record).find(row => row.webSessionId === session.id);
    expect(source?.id).toMatch(/^[\da-f]{64}$/);
    const preview = await api("cli-history/" + source!.id);
    expect(JSON.stringify(preview)).toContain("第二次答复");
    const resume = await api("cli-history/" + source!.id + "/resume", {});
    expect(record(resume.session).id).toBe(session.id);
    await action("archive", { enabled: true });
    await action("close");
    await app.stop();
    app = await http(f);
    expect(JSON.stringify(app.bootstrap.sessions)).toContain("回环测试");
    await app.api(path + "/actions", { action: "resume" });
    await app.api(path + "/actions", { action: "archive", enabled: false });
    await answer(app.api, path, "第二次答复");
    expect(f.requests).toHaveLength(2);
  } finally { await app.stop(); await f.close(); }
}, 60_000);

real("HTTP limits file delivery to its originating session, keeps GenUI and restores from archived history", async () => {
  const f = await loopback();
  const app = await http(f).catch(async error => { await f.close(); throw error; });
  try {
    const { api, url } = app;
    const path = "sessions/" + record((await api("sessions", { cwd: f.cwd })).session).id;
    const secret = "only the authorized download may see this body";
    await writeFile(join(f.cwd, "sample.txt"), secret);
    f.replies.push({ tool: "send_file", args: { path: "sample.txt" } },
      { tool: "render_genui", args: { version: 2, title: "Report", summary: "OK", blocks: [{ type: "text", text: "All tests passed" }] } },
      "报告已发送");
    await api(path + "/actions", { action: "prompt", message: "发送文件与报告" });
    const { messages } = await answer(api, path, "报告已发送");
    expect(JSON.stringify(messages)).toContain("All tests passed");
    expect(JSON.stringify(messages)).not.toContain(secret);
    expect(JSON.stringify(f.requests)).not.toContain(secret);
    const result = array(messages).map(record).find(row => row.toolName === "send_file" && row.role === "toolResult");
    expect(result?.isError).toBe(false);
    const attachment = record(JSON.parse(String(record(array(result?.content)[0]).text)));
    expect(attachment?.name).toBe("sample.txt");
    const download = "/attachments/" + attachment!.id;
    expect(await (await fetch(new URL("/api/" + path + download, url))).text()).toBe(secret);
    const other = record((await api("sessions", { cwd: f.cwd })).session);
    expect((await fetch(new URL("/api/sessions/" + other.id + download, url))).status).toBe(404);
    const root = "session-overview/";
    async function select(archived: boolean) {
      const groups = await api(root + "groups" + (archived ? "?archived=1" : ""));
      const group = array(groups.groups).map(record).find(item => item.cwd === f.cwd);
      const rows = await api(root + "groups/" + group!.id + "/sessions");
      for (const item of array(rows.sessions).map(record)) {
        if (JSON.stringify(await api(root + "sessions/" + item.id)).includes("报告已发送")) return String(item.id);
      }
      throw new Error("Could not find thread");
    }
    const update = (id: string) => api(root + "delete", { ids: [id], confirm: true });
    await api(root + "search", { term: " ", archived: false }, 400);
    const hits = await api(root + "search", { term: "报告已发送", archived: false });
    const matched = array(hits.groups).map(record).find(group => group.cwd === f.cwd);
    expect(matched?.sessionCount).toBe(1);
    const page = await api(root + "groups/" + matched!.id + "/sessions");
    expect(JSON.stringify(page.sessions)).toContain("报告已发送");
    expect(JSON.stringify(page.sessions)).not.toContain(secret);
    const id = await select(false);
    expect((await update(id)).results).toEqual([{ id, status: "in_use" }]);
    await api(path + "/actions", { action: "close" });
    expect((await update(id)).results).toEqual([{ id, status: "deleted" }]);
    expect((await update(id)).results).toEqual([{ id, status: "stale" }]);
    const archived = await select(true);
    expect((await update(archived)).results).toEqual([{ id: archived, status: "deleted" }]);
    await select(false);
  } finally { await app.stop(); await f.close(); }
}, 45_000);

test.skipIf(process.platform === "win32" || !Bun.which("codex"))(
  "Codex global search and terminal lists exclude other projects in the same profile", async () => {
  const f = await loopback();
  let app: Awaited<ReturnType<typeof http>> | undefined;
  try {
    await f.share();
    const privateDir = join(f.root, "other");
    await mkdir(privateDir);
    const term = "workspace-isolation-check";
    for (const cwd of [f.cwd, privateDir]) {
      const session = await f.open({ cwd });
      f.replies.push("done");
      const settled = f.next("agent_settled");
      await session.request("prompt", { message: term });
      await settled;
    }
    const raw = await f.provider.request("codex_search", { term, archived: false });
    expect(array(raw.rows).map(row => record(row).cwd).sort()).toEqual([f.cwd, privateDir].sort());
    app = await http(f);
    const result = await app.api("session-overview/search", { term, archived: false });
    expect(result.groups).toMatchObject([{ cwd: f.cwd, sessionCount: 1 }]);
    for (const route of ["session-overview/groups", "cli-live"]) {
      const json = JSON.stringify(await app.api(route));
      expect(json).toContain(f.cwd);
      expect(json).not.toContain(privateDir);
    }
  } finally { await app?.stop(); await f.close(); }
}, 30_000);

test.skipIf(process.platform === "win32" || !Bun.which("codex"))(
  "HTTP connects to a running shared thread, safely detaches and leaves the other client in control", async () => {
  const f = await loopback();
  const reply = Promise.withResolvers<string>();
  let app: Awaited<ReturnType<typeof http>> | undefined;
  try {
    await f.share();
    app = await http(f);
    const { api } = app;
    expect(await api("cli-live")).toMatchObject({ available: true, sessions: [] });
    const host = await f.open();
    const request = f.next("request");
    f.replies.push(reply.promise);
    await host.request("prompt", { message: "终端正在工作" });
    await request;
    const list = await api("cli-live");
    const row = record(array(list.sessions)[0]);
    expect(row).toMatchObject({ running: true, cwd: f.cwd });
    expect(row.id).toMatch(/^[a-f0-9]{64}$/u);
    expect(JSON.stringify(list)).not.toContain(String(host.state.sessionId));
    expect(await api("cli-follow")).toMatchObject({ status: "ok", session: { running: true } });
    const connect = "cli-live/" + row.id + "/actions";
    await api(connect, { action: "disconnect" }, 400);
    await api("cli-live/" + "0".repeat(64) + "/actions", { action: "connect" }, 409);
    const { id } = record((await api(connect, { action: "connect" })).session);
    expect(typeof id).toBe("string");
    const path = "sessions/" + id;
    expect(await api(path + "/provider")).toMatchObject({ shared: true, updatePlanSource: "native" });
    expect(record((await api(path)).state).isStreaming).toBe(true);
    await api(path + "/actions", { action: "archive", enabled: true }, 409);
    await api(path + "/actions", { action: "close" });
    expect((await host.request("get_state")).isStreaming).toBe(true);
    const done = f.next("agent_settled");
    reply.resolve("独立完成");
    await done;
    expect(JSON.stringify(await host.request("get_messages"))).toContain("独立完成");
    expect(JSON.stringify(await api("cli-follow"))).toContain("独立完成");
  } finally { reply.resolve("cleanup"); await app?.stop(); await f.close(); }
}, 30_000);

real("Markdown export exceeds the generic JSON limit without losing non-ASCII text", async () => {
  const f = await loopback();
  const app = await http(f).catch(async error => { await f.close(); throw error; });
  try {
    const id = record((await app.api("sessions", { cwd: f.cwd })).session).id;
    const path = "sessions/" + id;
    const text = "示例".repeat(90_000) + "END";
    f.replies.push(text);
    await app.api(path + "/actions", { action: "prompt", message: "Export fixture" });
    for (let attempt = 0; attempt < 120; attempt++) {
      const data = await app.api(path + "/provider-actions", { action: "export_markdown" }, undefined)
        .catch(error => {
          if (!String(error).includes("HTTP 409")) throw error;
        });
      if (data?.markdown && String(data.markdown).includes("## Codex")) {
        expect(data.markdown === "## User\n\nExport fixture\n\n## Codex\n\n" + text + "\n\n").toBe(true);
        return;
      }
      await Bun.sleep(50);
    }
    throw new Error("No completed export");
  } finally { await app.stop(); await f.close(); }
}, 20_000);
