import { expect, test } from "bun:test";
import { appendFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { array, record, type WireObject } from "../../src/protocol.ts";
import { inputText } from "../../src/provider/projection.ts";
import { loopback } from "./loopback.ts";

type Fixture = Awaited<ReturnType<typeof loopback>>;
type Open = Awaited<ReturnType<Fixture["open"]>>;
function native(name: string, run: (f: Fixture, s: Open) => Promise<void>) {
  test.skipIf(!Bun.which("codex"))(name, async () => {
    const f = await loopback();
    try { await run(f, await f.open()); }
    finally { await f.close(); }
  }, 25000);
}
async function send(f: Fixture, s: Open, message: string, fields: WireObject = {}) {
  const end = f.next("agent_settled");
  const receipt = await s.request("prompt", { message, ...fields });
  expect(await end).toMatchObject({ sessionId: s.sessionId, turnId: receipt.turnId });
  return receipt;
}
const messages = async (s: Open) => array((await s.request("get_messages")).messages).map(record);
const content = async (s: Open) => (await messages(s)).map(row => inputText(row.content));

native("Handshake, native session identity, empty restart, ephemeral isolation and private release", async (f, s) => {
  const welcome = await f.provider.request("get_protocol_info");
  expect(welcome).toMatchObject({ mode: "multi", protocolVersion: 1 });
  for (const feature of ["codex", "session_model_scope", "session_held", "release_caller_aware"]) {
    expect(welcome.capabilities).toContain(feature);
  }
  expect(welcome.capabilities).not.toContain("codex_shared");
  expect(s.state.sessionId).not.toBe(s.sessionId);
  expect(s.state).toMatchObject({ cwd: f.cwd, isStreaming: false, isCompacting: false, pendingMessageCount: 0 });
  const path = String(s.state.sessionFile);
  if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
  await expect(f.open({ sessionPath: path })).rejects.toMatchObject({ code: "session_busy" });
  await expect(f.open({ durableSessionId: s.state.sessionId })).rejects.toMatchObject({ code: "session_busy" });
  await expect(f.provider.request("codex_loaded")).rejects.toMatchObject({ code: "unsupported" });
  const child = await f.open({ isChild: true });
  expect((await f.provider.request("list_sessions")).sessions).toHaveLength(1);
  expect(await Bun.file(String(child.state.sessionFile)).exists()).toBe(false);
  await child.request("close_session");
  await s.request("set_session_name", { name: "持久标题" });
  await s.request("set_auto_compaction", { enabled: false });
  await s.request("set_session_settled", { settled: true });
  expect(await s.request("release_session")).toMatchObject({ released: true, session_path: path });
  await expect(s.request("get_state")).rejects.toMatchObject({ code: "unknown_session" });
  await f.stop();
  const resumed = await f.open({ sessionPath: path, auto_title: false });
  expect(resumed.state).toMatchObject({ sessionId: s.state.sessionId, sessionName: "持久标题", settled: true,
    autoCompactionEnabled: false });
  expect(resumed.sessionId).not.toBe(s.sessionId);
  expect(f.requests).toHaveLength(0);
});

for (const [mode, sandbox] of [["read-only", "readOnly"], ["workspace-write", "workspaceWrite"]]) {
  test.skipIf(!Bun.which("codex"))(`A ${mode} child stays in its project when the parent profile adds a tool directory`, async () => {
    const f = await loopback();
    try {
      const extra = join(f.root, "tmp");
      await appendFile(join(f.profile, "config.toml"), `\n[sandbox_workspace_write]\nwritable_roots = [${JSON.stringify(extra)}]\n`);
      f.command.push("-c", `sandbox_mode="${mode}"`);
      const parent = await f.open();
      const roots = () => parent.request("get_workspace_roots", { directLocal: true });
      expect(await roots()).toMatchObject({ sandbox, roots: [f.cwd, extra] });
      const permissions = await parent.request("get_child_permissions");
      expect(permissions).toEqual({ mode: "default", sandbox, approvalPolicy: "on-request", disabledPluginIds: [] });
      const child = await f.open({ isChild: true });
      expect(await child.request("inherit_permissions", { permissions })).toEqual(permissions);
      expect(await child.request("get_child_permissions")).toEqual(permissions);
      expect(await roots()).toMatchObject({ sandbox, roots: [f.cwd, extra] });
      await send(f, child, "Check the isolated child.");
      expect(f.requests).toHaveLength(1);
    } finally { await f.close(); }
  }, 25_000);
}

native("Codex skills, hooks, MCP status and effective settings stay scoped to each native thread", async (f, s) => {
  const other = await f.open({ isChild: true });
  const options = await s.request("provider_options");
  expect(options).toMatchObject({ mode: "default", sandbox: "readOnly", networkAccess: false,
    account: null, queue: [], terminals: [], plugins: [], hooks: [] });
  expect(Array.isArray(options.skills)).toBe(true);
  expect(JSON.stringify(options)).not.toContain(f.profile);
  const surfaces = await s.request("get_loaded_surfaces");
  expect(surfaces).toEqual({ extensions: [], mcpServers: [] });
  const commands = array((await s.request("get_commands")).commands).map(record);
  expect(commands.every(row => row.source === "skill" && String(row.name).startsWith("skill:"))).toBe(true);
  await expect(s.request("provider_action", { action: "mcp_reload" })).rejects.toMatchObject({ code: "invalid_request" });
  await s.request("provider_action", { action: "mcp_reload", directLocal: true, confirmProfile: true });
  for (const value of ["plan", "default", "plan", "default"]) {
    expect(await s.request("provider_mode", { value })).toEqual({ mode: value, changed: true });
    expect(await s.request("provider_mode", { value })).toEqual({ mode: value, changed: false });
  }
  await s.request("provider_configure", { sandbox: "workspaceWrite", approvalPolicy: "untrusted" });
  expect(await s.request("provider_options")).toMatchObject({ sandbox: "workspaceWrite", networkAccess: false, approvalPolicy: "untrusted" });
  await s.request("provider_configure", { sandbox: "readOnly", approvalPolicy: "on-request", summary: "concise" });
  expect(await s.request("provider_options")).toMatchObject({ sandbox: "readOnly", networkAccess: false, summary: "concise" });
  await expect(s.request("provider_configure", { sandbox: "dangerFullAccess" })).rejects.toMatchObject({ code: "invalid_request" });
  await expect(s.request("provider_configure", { approvalPolicy: "never" })).rejects.toMatchObject({ code: "invalid_request" });
  const models = array((await s.request("get_available_models")).models).map(record);
  const reasoning = models.find(row => row.fast && array(row.supportedThinkingLevels).length > 1)!;
  expect(reasoning).toBeDefined();
  const change = { provider: reasoning.provider, modelId: reasoning.id };
  await other.request("set_model", change);
  const levels = array((await other.request("get_available_thinking_levels")).levels);
  const level = levels.find(level => level !== reasoning.defaultLevel);
  await other.request("set_thinking_level", { level, scope: "turn" });
  expect(await other.request("get_model_thinking_level", change)).toMatchObject({ level, source: "session" });
  await other.request("set_fast_mode", { enabled: true });
  expect(await other.request("get_state")).toMatchObject({ fastMode: true, thinkingLevel: level, model: { id: reasoning.id, provider: "loopback" } });
  expect(await s.request("get_state")).toMatchObject({ fastMode: false, model: { id: "gpt-5.4" } });
  await expect(other.request("set_thinking_level", { level: "wrong" })).rejects.toMatchObject({ code: "invalid_request" });
  await expect(other.request("set_model", { provider: "other", modelId: reasoning.id })).rejects.toMatchObject({ code: "model_not_found" });
  expect(f.requests).toHaveLength(0);
});

native("Native metadata, goals, memory, terminals and archival respect the current workspace", async (f, s) => {
  const goal = { objective: "本机测试目标", status: "paused", tokenBudget: 5000 };
  await s.request("provider_action", { action: "goal", ...goal });
  expect((await s.request("provider_options")).goal).toMatchObject(goal);
  await s.request("provider_action", { action: "goal_clear" });
  expect((await s.request("provider_options")).goal).toBeNull();
  await s.request("provider_action", { action: "memory", enabled: false });
  expect((await s.request("provider_options")).memoryMode).toBe("disabled");
  await s.request("provider_action", { action: "terminals_clean" });
  await expect(s.request("provider_action", { action: "terminal_stop", id: "no-such-id" })).rejects.toMatchObject({ code: "stale_turn" });
  await send(f, s, "存档检查");
  expect(await s.request("set_session_archived", { archived: true })).toEqual({ archived: true });
  await expect(s.request("prompt", { message: "should not run" })).rejects.toMatchObject({ code: "session_busy" });
  expect((await s.request("get_state")).archived).toBe(true);
  expect(await s.request("set_session_archived", { archived: false })).toEqual({ archived: false });
  expect((await s.request("get_state")).archived).toBe(false);
  const original = { id: s.state.sessionId, cwd: f.cwd };
  await expect(f.provider.request("codex_read", { ...original, cwd: f.root })).rejects.toMatchObject({ code: "resume_source_changed" });
  await expect(f.provider.request("codex_archive", { ...original, archived: true })).rejects.toMatchObject({ code: "session_busy" });
  await s.request("close_session");
  expect(await f.provider.request("codex_archive", { ...original, archived: true })).toEqual({ archived: true });
  expect(await f.provider.request("codex_archive", { ...original, archived: false })).toEqual({ archived: false });
  const resumed = await f.open({ sessionPath: s.state.sessionFile });
  expect((await resumed.request("provider_options")).memoryMode).toBe("disabled");
  expect(f.requests).toHaveLength(1);
});

native("Real Responses stream calls all Web tools, yields usage and survives restart without a second delivery", async (f, s) => {
  const genui = { version: 1, title: "说明", summary: "说明内容", blocks: [{ type: "text", text: "测试" }] };
  f.replies.push({ tool: "send_file", args: { path: "sample.txt" } },
    { tool: "send_link", args: { url: "http://127.0.0.1:1181", title: "预览" } },
    { tool: "render_genui", args: genui }, "你好，Codex！");
  const id = crypto.randomUUID();
  const receipt = await send(f, s, "原始内容", { titleHint: "标题", clientMessageId: id });
  expect(f.requests).toHaveLength(4);
  expect(f.bridgeRequests).toHaveLength(2);
  for (const request of f.bridgeRequests) {
    expect(request).toMatchObject({ cwd: f.cwd, sessionId: s.state.sessionId, sessionFile: s.state.sessionFile });
  }
  expect((await s.request("get_state"))).toMatchObject({ sessionName: "标题", contextUsage: { tokens: 112 },
    usageTotals: { input: 320, output: 48, cacheRead: 80, latestCacheHitRate: 20 } });
  expect(f.events.some(frame => frame.type === "message_update")).toBe(true);
  expect(f.events.filter(frame => frame.type === "tool_execution_end")).toHaveLength(3);
  const before = await messages(s);
  expect(before).toHaveLength(8);
  expect(before[6]).toMatchObject({ role: "toolResult", details: { genui }, isError: false });
  expect(await s.request("get_last_assistant_text")).toEqual({ text: "你好，Codex！" });
  expect(await s.request("get_session_stats")).toMatchObject({ toolCalls: 3, toolResults: 3, tokens: { total: 448 } });
  expect(await s.request("prompt", { message: "原始内容", clientMessageId: id })).toMatchObject({ duplicate: true, turnId: receipt.turnId });
  await f.stop();
  const reopened = await f.open({ sessionPath: s.state.sessionFile });
  expect((await messages(reopened)).map(row => row.role)).toEqual(before.map(row => row.role));
  expect((await messages(reopened))[6]).toMatchObject({ details: { genui } });
  expect(reopened.state.contextUsage).toMatchObject({ tokens: 112 });
  expect(await reopened.request("prompt", { message: "原始内容", clientMessageId: id })).toMatchObject({ duplicate: true });
  expect(f.requests).toHaveLength(4);
  f.replies.push({ tool: "send_file", args: { path: "another.txt" } });
  await send(f, reopened, "再次发送");
  expect(f.bridgeRequests).toHaveLength(3);
  expect(f.bridgeRequests.at(-1)).toMatchObject({ path: "another.txt" });
});

test.skipIf(!Bun.which("codex"))("Subagent tools use a live Web route, never reach child sessions, and stop with their turn", async () => {
  const calls: unknown[] = [];
  const waiting = Promise.withResolvers<AbortSignal>();
  const f = await loopback(async (parent, callId, input, signal) => {
    const state = await f.provider.request("get_state", { sessionId: parent });
    calls.push({ parent, callId, input, streaming: state.isStreaming });
    if (record(input).prompt) {
      waiting.resolve(signal);
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    }
    return "subagent fixture result";
  });
  try {
    const s = await f.open();
    f.replies.push({ tool: "subagent", args: { action: "list" } }, "done");
    await send(f, s, "list agents");
    expect(array(f.requests[0]!.tools).map(record).some(row => row.name === "subagent")).toBe(true);
    expect(calls).toEqual([{ parent: s.sessionId, callId: "call_resp_1", input: { action: "list" }, streaming: true }]);
    expect(await content(s)).toContain("subagent fixture result");
    const child = await f.open({ isChild: true });
    await send(f, child, "child");
    expect(array(f.requests.at(-1)!.tools).map(record).some(row => row.name === "subagent")).toBe(false);
    await child.request("close_session");
    f.replies.push({ tool: "subagent", args: { prompt: "wait" } });
    await s.request("prompt", { message: "delegate" });
    const signal = await waiting.promise;
    expect(signal.aborted).toBe(false);
    await s.request("abort");
    expect(signal.aborted).toBe(true);
    f.replies.push({ tool: "subagent", args: { action: "list" } }, "recovered");
    await send(f, s, "next turn");
    expect(calls).toHaveLength(3);
  } finally { await f.close(); }
}, 25000);

native("History reopen, before-turn branches and whole-thread forks leave the source intact", async (f, s) => {
  const first = await send(f, s, "起点");
  const second = await send(f, s, "要编辑的后续输入");
  const source = { id: s.state.sessionId, cwd: f.cwd };
  const preview = await f.provider.request("codex_read", source);
  expect(Number(preview.updatedAt)).toBeGreaterThan(1_000_000_000_000);
  expect(preview.messages).toHaveLength(4);
  const listing = await f.provider.request("codex_history");
  expect(array(listing.rows).map(record).some(row => row.id === source.id && row.cwd === source.cwd)).toBe(true);
  expect((await f.provider.request("codex_history", { cwd: f.root })).rows).toEqual([]);
  const clone = await f.provider.request("codex_branch", source);
  expect(clone.id).not.toBe(source.id);
  expect((await f.provider.request("codex_read", clone)).messages).toHaveLength(4);
  const branch = await f.provider.request("codex_branch", { ...source, entryId: second.turnId });
  expect(branch.editorText).toBe("要编辑的后续输入");
  const reopened = await f.open({ durableSessionId: branch.id });
  expect(reopened.state.sessionId).toBe(branch.id);
  expect(await content(reopened)).toEqual(["起点", "你好，Codex！"]);
  const root = await f.provider.request("codex_branch", { ...source, entryId: first.turnId });
  expect(root.editorText).toBe("起点");
  const empty = await f.open({ durableSessionId: root.id });
  expect(await messages(empty)).toHaveLength(0);
  expect(await content(s)).toEqual(["起点", "你好，Codex！", "要编辑的后续输入", "你好，Codex！"]);
  await expect(f.provider.request("codex_branch", { ...source, entryId: "missing" })).rejects.toMatchObject({ code: "resume_source_changed" });
  await s.request("close_session");
  const path = join(f.root, "new-bookmark.jsonl");
  const alias = await f.open({ durableSessionId: source.id, sessionPath: path });
  expect(alias.state.sessionId).toBe(source.id);
  expect(await messages(alias)).toHaveLength(4);
  expect(f.requests).toHaveLength(2);
});

native("Native input mode fences, follow-up editing, reordering and steering deliver exactly once", async (f, s) => {
  const gate = Promise.withResolvers<string>();
  f.replies.push(gate.promise, "转向完成", "队列完成");
  const request = f.next("request");
  try {
    const first = await s.request("prompt", { message: "初次消息" });
    await request;
    expect((await s.request("get_state")).currentTurnId).toBe(first.turnId);
    await expect(s.request("prompt", { message: "未授权并行" })).rejects.toMatchObject({ code: "session_busy" });
    await expect(s.request("steer", { expectedTurnId: "old", message: "旧回合" })).rejects.toMatchObject({ code: "stale_turn" });
    await expect(s.request("close_session")).rejects.toMatchObject({ code: "session_busy" });
    const input = { expectedTurnId: first.turnId };
    for (const message of ["队列一", "队列二"]) {
      expect(await s.request("follow_up", { message, ...input })).toMatchObject({ disposition: "queued" });
    }
    const queue = async () => array((await s.request("provider_options")).queue).map(record);
    const rows = await queue();
    expect(rows.map(row => row.text)).toEqual(["队列一", "队列二"]);
    const ids = rows.map(row => row.id).reverse();
    await expect(s.request("provider_action", { action: "queue_reorder", ids: ["invalid"] })).rejects.toMatchObject({ code: "stale_turn" });
    await s.request("provider_action", { action: "queue_reorder", ids });
    await s.request("provider_action", { action: "queue_update", id: ids[0], text: "改写队列二" });
    await s.request("provider_action", { action: "queue_delete", id: ids[1] });
    expect(await queue()).toEqual([{ id: ids[0], text: "改写队列二" }]);
    expect((await s.request("get_pending_inputs")).inputs).toMatchObject([{ text: "改写队列二" }]);
    expect(await s.request("steer", { message: "转向", ...input })).toMatchObject({ disposition: "steered", turnId: first.turnId });
  } finally { gate.resolve("原回复"); }
  const end = Date.now() + 9000;
  const settled = () => f.events.filter(frame => frame.type === "agent_settled");
  while (settled().length < 2 && Date.now() < end) await Bun.sleep(10);
  expect(settled()).toHaveLength(2);
  const transcript = await content(s);
  expect(transcript).toContain("转向");
  expect(transcript.slice(-2)).toEqual(["改写队列二", "队列完成"]);
  expect(transcript).not.toContain("队列一");
  expect((await s.request("get_pending_inputs")).inputs).toHaveLength(0);
  const users = array((await s.request("get_tree")).entries).map(record).filter(row => record(row.message).role === "user");
  expect(users[0].turnId).toBe(users[1].turnId);
  expect(users[1].turnId).not.toBe(users[1].id);
  await expect(f.provider.request("codex_branch", {
    id: s.state.sessionId, cwd: f.cwd, entryId: users[1].id,
  })).rejects.toMatchObject({ code: "resume_source_changed" });
});

native("Interrupt clears the private queue and emits a single aborted settlement before returning", async (f, s) => {
  const gate = Promise.withResolvers<string>();
  f.replies.push(gate.promise);
  const request = f.next("request");
  try {
    const started = await s.request("prompt", { message: "等待测试" });
    await request;
    await s.request("follow_up", { message: "这条不应执行", expectedTurnId: started.turnId });
    expect(await s.request("abort")).toEqual({ returned: ["这条不应执行"] });
  } finally { gate.resolve("中止后的响应应被忽略"); }
  expect(f.events.filter(frame => frame.type === "agent_settled")).toHaveLength(1);
  expect((await messages(s)).at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
  expect(await s.request("get_state")).toMatchObject({ isStreaming: false, pendingMessageCount: 0 });
  expect(f.requests).toHaveLength(1);
  await s.request("close_session");
});

native("Plan-mode questions validate options, and command approval can be denied without executing a command", async (f, s) => {
  await s.request("provider_mode", { value: "plan" });
  const question = { header: "颜色", id: "color", question: "选哪种颜色？", options: [
    { label: "蓝色", description: "蓝色主题" }, { label: "绿色", description: "绿色主题" }] };
  f.replies.push({ namespace: "message_user", tool: "request_user_input", args: { questions: [question] } }, "已选择");
  const asked = f.next("extension_ui_request");
  await s.request("prompt", { message: "选择主题" });
  const dialog = await asked;
  expect(dialog).toMatchObject({ sessionId: s.sessionId, method: "question", questions: [question] });
  const answer = { uiRequestId: dialog.id, answers: { color: { selected: ["蓝色"] } } };
  await expect(s.request("extension_ui_response", { ...answer, answers: { color: { selected: ["未知"] } } })).rejects
    .toMatchObject({ code: "invalid_answer" });
  expect((await s.request("get_state")).pendingQuestions).toHaveLength(1);
  const settled = f.next("agent_settled");
  await s.request("extension_ui_response", answer);
  await settled;
  expect(JSON.stringify(f.requests.at(-1)?.input)).toContain("蓝色");
  await expect(s.request("extension_ui_response", answer)).rejects.toMatchObject({ code: "unknown_dialog" });
  await s.request("provider_mode", { value: "default" });
  f.replies.push({ tool: "exec_command", args: { cmd: "printf fixture", sandbox_permissions: "require_escalated", justification: "Allow fixture?" } });
  const approval = f.next("extension_ui_request");
  await s.request("prompt", { message: "测试拒绝" });
  const request = await approval;
  expect(request.message).toContain("printf fixture");
  expect((await s.request("get_state")).pendingDialogs).toHaveLength(1);
  const denied = f.next("agent_settled");
  await s.request("extension_ui_response", { uiRequestId: request.id, cancelled: true });
  await denied;
  expect((await s.request("get_state")).pendingDialogs).toHaveLength(0);
  expect((await messages(s)).some(row => row.toolName === "bash" && row.isError === true)).toBe(true);
});

native("Inline review settles the outer turn and renders the native verdict once after reopening", async (f, s) => {
  const review = { findings: [], overall_correctness: "patch is correct", overall_explanation: "测试审查通过", overall_confidence_score: 1 };
  f.replies.push(JSON.stringify(review));
  const settled = f.next("agent_settled");
  const receipt = await s.request("provider_action", { action: "review", target: "custom", value: "测试审查" });
  expect((await settled).turnId).toBe(receipt.turnId);
  expect((await s.request("get_state")).isStreaming).toBe(false);
  expect(await content(s)).toEqual(["测试审查", "测试审查通过"]);
  await f.stop();
  const resumed = await f.open({ sessionPath: s.state.sessionFile });
  expect(await content(resumed)).toEqual(["测试审查", "测试审查通过"]);
});

native("Manual compaction waits for confirmation and does not report unsupported instructions as successful", async (f, s) => {
  await send(f, s, "压缩上文");
  await expect(s.request("compact", { customInstructions: "保留内容" })).rejects.toMatchObject({ code: "unsupported" });
  expect(f.requests).toHaveLength(1);
  const gate = Promise.withResolvers<string>();
  const started = f.next("request");
  f.replies.push(gate.promise);
  const compact = s.request("compact");
  try {
    await started;
    expect((await s.request("get_state")).isCompacting).toBe(true);
    await expect(s.request("compact")).rejects.toMatchObject({ code: "session_busy" });
  } finally { gate.resolve("压缩后的上下文"); }
  expect(await compact).toEqual({ success: true, aborted: false });
  expect((await s.request("get_state")).isCompacting).toBe(false);
  expect(f.events.filter(frame => frame.type === "compaction_end")).toMatchObject([{ success: true }]);
  expect(array((await s.request("get_entries")).entries).map(record).some(row => row.type === "compaction")).toBe(true);
});
