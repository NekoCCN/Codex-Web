import { expect, test } from "bun:test";
import { chmod, mkdir, realpath, symlink } from "node:fs/promises";
import { join } from "node:path";
import { Provider } from "../../src/provider/index.ts";
import { array, record, type WebError, type WireObject } from "../../src/protocol.ts";
import { inputText } from "../../src/provider/projection.ts";
import { loopback } from "./loopback.ts";

const unix = test.skipIf(process.platform === "win32" || !Bun.which("codex"));
type Fixture = Awaited<ReturnType<typeof loopback>>;
function other(f: Fixture, env: NodeJS.ProcessEnv = f.env) {
  const events: WireObject[] = [];
  const disconnected = Promise.withResolvers<WebError>();
  // An explicit shared connection must never attempt to spawn this command.
  const peer = new Provider([join(f.root, "missing")], f.cwd, frame => events.push(frame), disconnected.resolve, env);
  return { peer, events, disconnected };
}
async function attach(f: Fixture, b: Provider, id: unknown) {
  const path = join(f.root, "remote-binding.jsonl");
  const opened = await b.request("open_session", { cwd: f.cwd, sessionPath: path, durableSessionId: id });
  const request = (type: string, fields: WireObject = {}) => b.request(type, { ...fields, sessionId: opened.sessionId });
  const messages = async () => array((await request("get_messages")).messages).map(record);
  return { opened, request, messages, path };
}
async function eventually(check: () => boolean | Promise<boolean>, timeout = 5000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await Bun.sleep(10);
  }
  throw new Error("Timed out waiting for the native host");
}

unix("Unix sharing checks private owner, permissions, canonical alias, direct socket and the handshake profile", async () => {
  const f = await loopback();
  try {
    const host = await f.share();
    const alias = join(f.root, "untrusted-link.sock");
    await symlink(host.path, alias);
    const direct = await realpath(host.path);
    const withPath = (path: string) => () => other(f, { ...f.env, CODEX_WEB_APP_SERVER_SOCKET: path });
    for (const path of ["", "relative.sock", "ws://127.0.0.1:1", "unix://" + host.path, f.profile, alias]) {
      expect(withPath(path)).toThrow();
    }
    await chmod(direct, 0o660);
    try { expect(withPath(direct)).toThrow(); }
    finally { await chmod(direct, 0o600); }
    const { peer } = withPath(direct)();
    try {
      const info = await peer.request("get_protocol_info");
      expect(info.capabilities).toContain("codex_shared");
      await expect(peer.request("codex_account", { action: "refresh", directLocal: true })).rejects.toMatchObject({ code: "local_account_only" });
    } finally { await peer.stop(); }
    const another = join(f.root, "other-profile");
    await mkdir(another);
    const mismatch = other(f, { ...f.env, CODEX_HOME: another });
    try {
      await expect(mismatch.peer.request("get_protocol_info")).rejects.toMatchObject({ code: "codex_profile_mismatch" });
    } finally { await mismatch.peer.stop(); }
    expect(host.daemon.exitCode).toBeNull();
    expect(f.requests).toHaveLength(0);
  } finally { await f.close(); }
}, 20000);

unix("Two clients join an active native turn, receive both directions, and deliver a Web tool only on the originating client", async () => {
  const f = await loopback(async () => "not available on shared hosts");
  const gate = Promise.withResolvers<string>();
  try {
    const host = await f.share();
    const owner = await f.open();
    const { peer, events } = other(f);
    try {
      expect(owner.state.shared).toBe(true);
      await expect(owner.request("get_child_permissions")).rejects.toMatchObject({ code: "invalid_engine_reply" });
      const child = await f.open({ isChild: true });
      const waiting = f.next("request");
      f.replies.push(gate.promise);
      await owner.request("prompt", { message: "终端侧输入" });
      expect(array((await waiting).tools).map(record).some(row => row.name === "subagent")).toBe(false);
      const rows = array((await peer.request("codex_loaded")).rows).map(record);
      const id = owner.state.sessionId;
      expect(rows).toMatchObject([{ id, active: true, loaded: true, shared: true, cwd: f.cwd }]);
      expect((await peer.request("codex_loaded", { cwd: f.root })).rows).toEqual([]);
      await expect(peer.request("codex_archive", { id, cwd: f.cwd, archived: true })).rejects.toMatchObject({ code: "session_busy" });
      const web = await attach(f, peer, id);
      expect(web.opened.state).toMatchObject({ isStreaming: true, shared: true,
        currentTurnId: (await owner.request("get_state")).currentTurnId });
      expect(await web.messages()).toHaveLength(1);
      await expect(web.request("prompt", { message: "不会转向其他回合" })).rejects.toMatchObject({ code: "session_busy" });
      const completed = f.next("agent_settled");
      gate.resolve("共享完成");
      await completed;
      await eventually(() => events.some(frame => frame.type === "agent_settled"));
      expect(events.some(frame => frame.type === "message_update")).toBe(true);
      expect((await web.messages()).map(row => inputText(row.content))).toEqual(["终端侧输入", "共享完成"]);
      await expect(web.request("set_session_archived", { archived: true })).rejects.toMatchObject({ code: "shared_session" });
      f.replies.push({ tool: "send_file", args: { path: "demo.txt" } }, "网页侧完成");
      const next = f.next("agent_settled");
      await web.request("prompt", { message: "网页侧输入" });
      await next;
      expect(f.bridgeRequests).toHaveLength(1);
      expect(f.bridgeRequests[0]).toMatchObject({ sessionId: id, sessionFile: web.path, path: "demo.txt" });
      expect(await owner.request("get_last_assistant_text")).toEqual({ text: "网页侧完成" });
      await child.request("close_session");
      await web.request("close_session");
    } finally { await peer.stop(); }
    expect(host.daemon.exitCode).toBeNull();
    const stillThere = f.next("agent_settled");
    await owner.request("prompt", { message: "网页断开后继续" });
    await stillThere;
    expect(await owner.request("get_last_assistant_text")).toEqual({ text: "你好，Codex！" });
    await f.stop();
    expect(host.daemon.exitCode).toBeNull();
    expect(host.daemon.signalCode).toBeNull();
  } finally { gate.resolve("cleanup"); await f.close(); }
}, 25000);

unix("Shared approval replay survives unsubscribe. The first responder retires the dialog across both clients", async () => {
  const f = await loopback();
  try {
    await f.share();
    const owner = await f.open();
    const { peer } = other(f);
    try {
      const id = owner.state.sessionId;
      f.replies.push({ tool: "exec_command", args: {
        cmd: "printf fixture", sandbox_permissions: "require_escalated", justification: "Allow fixture?",
      } });
      const question = f.next("extension_ui_request");
      await owner.request("prompt", { message: "申请一次" });
      const original = await question;
      const web = await attach(f, peer, id);
      const first = record(array(record(web.opened.state).pendingDialogs)[0]);
      expect(first.message).toContain("printf fixture");
      await web.request("close_session");
      expect((await owner.request("get_state")).pendingDialogs).toHaveLength(1);
      const resumed = await attach(f, peer, id);
      const second = record(array(record(resumed.opened.state).pendingDialogs)[0]);
      expect(second.id).not.toBe(first.id);
      await expect(resumed.request("extension_ui_response", { uiRequestId: first.id, confirmed: true })).rejects
        .toMatchObject({ code: "unknown_dialog" });
      const settled = f.next("agent_settled");
      await resumed.request("extension_ui_response", { uiRequestId: second.id, cancelled: true });
      await settled;
      expect((await owner.request("get_state")).pendingDialogs).toHaveLength(0);
      await expect(owner.request("extension_ui_response", { uiRequestId: original.id, confirmed: true })).rejects
        .toMatchObject({ code: "unknown_dialog" });
      await eventually(async () => !(await resumed.request("get_state")).isStreaming);
      expect((await resumed.messages()).filter(row => row.toolName === "bash")).toHaveLength(1);
      expect(f.requests).toHaveLength(1);
    } finally { await peer.stop(); }
  } finally { await f.close(); }
}, 25000);

unix("When the external daemon exits, the Web peer goes offline and never relaunches it", async () => {
  const f = await loopback();
  try {
    const host = await f.share();
    const { peer, disconnected } = other(f);
    try {
      await peer.request("get_protocol_info");
      await host.stop();
      expect((await disconnected.promise).code).toBe("codex_socket_unavailable");
      await expect(peer.request("codex_loaded")).rejects.toMatchObject({ code: "engine_unavailable" });
    } finally { await peer.stop(); }
  } finally { await f.close(); }
}, 20000);
