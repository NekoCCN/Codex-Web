import { expect, test } from "bun:test";
import { mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { CodexHistory } from "../../src/codex-history.ts";
import { Engine } from "../../src/engine.ts";
import { WorkspaceAccess } from "../../src/workspace-access.ts";
import { TRANSCRIPT_PAGE_BYTES } from "../../src/transcript-pages.ts";
import { loopback } from "./loopback.ts";

const shared = test.skipIf(process.platform === "win32" || !Bun.which("codex"));

async function observe(f: Awaited<ReturnType<typeof loopback>>) {
  await mkdir(join(f.root, "web"), { mode: 0o700 });
  const engine = new Engine(f.command, f.cwd, () => {}, () => {}, undefined,
    { dataDir: join(f.root, "web"), privateHost: true, env: f.env });
  const access = await WorkspaceAccess.fromConfig([f.cwd]);
  const history = new CodexHistory(engine, access);
  return { history, access, engine,
    close: async () => { history.stop(); await engine.stop(); },
  };
}

test("Read-only follow never launches a private host when no shared socket was requested", async () => {
  const f = await loopback();
  try {
    const observer = await observe(f);
    try {
      expect(await observer.history.loaded()).toEqual({ available: false, sessions: [] });
      expect(await observer.history.follow()).toEqual({ status: "unavailable" });
      expect(observer.engine.status.online).toBe(false);
    } finally { await observer.close(); }
  } finally { await f.close(); }
});

shared("Read-only follow scopes loaded threads, conceals native IDs and Web tool arguments, and does not attach", async () => {
  const f = await loopback();
  try {
    await f.share();
    const observer = await observe(f);
    const { history, engine } = observer;
    try {
      expect(await history.follow()).toEqual({ status: "none" });
      const hidden = join(f.root, "hidden");
      await mkdir(hidden);
      const outside = await f.open({ cwd: hidden });
      await outside.request("set_session_name", { name: "private outside name" });
      const child = await f.open({ isChild: true });
      expect(await history.loaded()).toEqual({ available: true, sessions: [] });
      expect(await history.follow()).toEqual({ status: "none" });
      const source = await f.open();
      f.replies.push({ tool: "send_file", args: { path: "private-file-name.txt" } }, "普通回复");
      const settled = f.next("agent_settled");
      await source.request("prompt", { message: "公开输入", titleHint: "公开标题" });
      await settled;
      const available = await history.loaded();
      expect(available.sessions).toHaveLength(1);
      expect(available.sessions[0]).toMatchObject({ id: source.state.sessionId, nativeSessionId: source.state.sessionId,
        active: false, cwd: f.cwd, name: "公开标题" });
      const one = await history.follow();
      if (one.status !== "ok") throw new Error("Expected one visible native thread, got " + one.status);
      expect(one.session.id).toMatch(/^[a-f0-9]{64}$/u);
      expect(one.session.running).toBe(false);
      expect(one.messages.map(row => row.content)).toEqual(["公开输入", "普通回复"]);
      expect(JSON.stringify(one)).not.toContain(String(source.state.sessionId));
      expect(JSON.stringify(one)).not.toMatch(/private-file-name|private outside|send_file|bridge-fixture|toolCallId|nativeSessionId|workspaceKey/u);
      expect(await history.follow()).toMatchObject({ status: "ok", session: { id: one.session.id } });
      expect((await engine.requestExisting("list_sessions")).sessions).toEqual([]);
      expect(f.bridgeRequests).toHaveLength(1);
      expect(f.requests).toHaveLength(2);
      await child.request("close_session");
      await source.request("close_session");
      // Shared app-server can keep an unsubscribed thread in memory. Neither
      // client may acquire a new route just by observing this retained thread.
      await history.follow();
      expect((await engine.requestExisting("list_sessions")).sessions).toEqual([]);
      expect((await f.provider.request("list_sessions")).sessions).toHaveLength(1);
    } finally { await observer.close(); }
  } finally { await f.close(); }
}, 30000);

shared("When multiple visible threads are loaded, follow chooses only a single active thread and rejects ambiguity", async () => {
  const f = await loopback();
  const first = Promise.withResolvers<string>(), second = Promise.withResolvers<string>();
  try {
    await f.share();
    const observer = await observe(f);
    try {
      const a = await f.open(), b = await f.open();
      expect(await observer.history.follow()).toEqual({ status: "ambiguous" });
      f.replies.push(first.promise, second.promise);
      const requestA = f.next("request");
      await a.request("prompt", { message: "唯一活动线程" });
      await requestA;
      const selected = await observer.history.follow();
      expect(selected).toMatchObject({ status: "ok", session: { running: true } });
      expect(JSON.stringify(selected)).toContain("唯一活动线程");
      const requestB = f.next("request");
      await b.request("prompt", { message: "另一个线程" });
      await requestB;
      expect(await observer.history.follow()).toEqual({ status: "ambiguous" });
      const done = f.next("agent_settled");
      first.resolve("完成");
      await done;
      const latest = await observer.history.follow();
      expect(latest).toMatchObject({ status: "ok", session: { running: true } });
      expect(JSON.stringify(latest)).toContain("另一个线程");
      expect(JSON.stringify(latest)).not.toContain("唯一活动线程");
      expect((await observer.engine.requestExisting("list_sessions")).sessions).toHaveLength(0);
    } finally { first.resolve("done"); second.resolve("done"); await observer.close(); }
  } finally { await f.close(); }
}, 30000);

shared("Follow and history expose clipping. A replaced workspace is refused even when its pathname is reused", async () => {
  const f = await loopback();
  try {
    await f.share();
    const observer = await observe(f);
    try {
      const a = await f.open();
      f.replies.push("x".repeat(TRANSCRIPT_PAGE_BYTES + 2048));
      const done = f.next("agent_settled");
      await a.request("prompt", { message: "过长的回复" });
      await done;
      const view = await observer.history.follow();
      expect(view).toMatchObject({ status: "ok", transcript: { status: "truncated" } });
      expect(JSON.stringify(view).length).toBeLessThan(20_000);
      const id = String(a.state.sessionId);
      const before = await observer.access.exact(f.cwd);
      expect((await observer.history.read(id, f.cwd, before)).truncated).toBe(true);
      await rename(f.cwd, f.cwd + ".original");
      await mkdir(f.cwd);
      await expect(observer.history.read(id, f.cwd, before)).rejects.toMatchObject({ code: "history_catalog_stale" });
      expect((await observer.history.loaded()).sessions).toHaveLength(0);
      expect((await observer.history.follow()).status).not.toBe("ok");
      observer.history.stop();
      expect(await observer.history.follow()).toEqual({ status: "unavailable" });
    } finally { await observer.close(); }
  } finally { await f.close(); }
}, 30000);
