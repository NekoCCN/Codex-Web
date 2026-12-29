import { expect, test } from "bun:test";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { WebError, record } from "../../src/protocol.ts";
import { WEB_ACP_RPC } from "../../src/web-acp.ts";
import { WEB_EXTRA_RPC } from "../../src/web-extra-management.ts";
import { Harness, rows, waitFor } from "./harness.ts";

test("native dispatch works without a manifest and hot role edits survive a restart", async () => {
  await using h = await Harness.start();
  const directory = await h.acp("backends", { action: "list" });
  expect(directory.manifestConfigured).toBe(false);
  expect(directory.agents).toEqual([]);
  expect(rows(directory.routes).find(row => row.name === "reviewer")).toMatchObject({ kind: "native", nativeFollowsParent: true });
  expect(await h.engine.request("extension_request", { sessionId: "parent", name: "other" })).toBeUndefined();
  expect(h.engine.event({ type: "agent_settled", sessionId: "parent" })).toBe(false);
  const target = { name: "native-custom", section: "agents", kind: "native", confirm: true };
  const create = { ...target, action: "create", description: "Test only", model: "demo/group/fast" };
  expect(await h.acp("routes", create)).toMatchObject({ changed: true, restartRequired: false });
  expect(h.acp("routes", create)).rejects.toThrow("route_exists");
  await h.acp("routes", { ...create, section: "categories", model: "demo/other" });
  await h.acp("routes", { ...target, action: "set", field: "reasoning", value: "ultra" });
  await h.restart();
  expect(await h.acp("routes", { action: "show", section: "agents", name: target.name })).toMatchObject({
    primary: "demo/group/fast", reasoning: "ultra", nativeFollowsParent: false, description: "Test only",
  });
  expect(await h.dispatch({ role: target.name, source: "native" })).toEqual({ accepted: true });
  await waitFor(() => h.prompts.length === 1);
  expect(h.prompts[0]!.message).toContain("Test only");
  const task = (await h.tasks())[0]!;
  expect(task).toMatchObject({ status: "running", agent: target.name, configuredModel: "demo/group/fast",
    effectiveModel: { provider: "demo", modelId: "group/fast", reasoning: "ultra" } });
  expect(h.calls.find(item => item.type === "open_session")).toMatchObject({
    isChild: true, cwd: h.cwd, sessionPath: join(h.dir, task.key + ".jsonl"),
  });
  h.finish(0, "done");
  await waitFor(async () => await h.status(task.key!) === "completed");
  for (const field of ["model", "reasoning"]) {
    const input = { ...target, action: "set", field, value: null };
    expect(await h.acp("routes", input)).toMatchObject({ restartRequired: false, value: null, changed: true });
    expect(await h.acp("routes", input)).toMatchObject({ changed: false });
  }
  await h.dispatch({ role: target.name });
  await h.dispatch({ role: target.name, kind: "category" });
  await waitFor(() => h.prompts.length === 3);
  const tasks = await h.tasks();
  expect(tasks.find(row => row.category === target.name)?.configuredModel).toBe("demo/other");
  expect(tasks.find(row => row.agent === target.name)?.configuredModel).toBe("demo/text");
  expect(h.root.model).toEqual({ provider: "demo", id: "text" });
});

test("queued follow-up messages survive execution, concurrent access is isolated, and replays do not duplicate work", async () => {
  await using h = await Harness.start();
  const requestId = crypto.randomUUID();
  const hold = Promise.withResolvers<void>();
  h.before = async type => {
    if (type === "open_session") await hold.promise;
    return undefined;
  };
  let id = "";
  try {
    expect(await h.dispatch({ requestId })).toEqual({ accepted: true });
    expect(await h.dispatch({ requestId })).toEqual({ accepted: true });
    expect(h.dispatch({ requestId, prompt: "other" })).rejects.toThrow("definition_conflict");
    id = (await h.tasks())[0]!.key!;
    expect(await h.extension("omo.task.send", { to: id, message: "Check types" })).toEqual({ kind: "queued" });
    expect(await h.extension("omo.task.send", { to: id, message: "Private" }, "other")).toEqual({ kind: "not_found" });
    expect(await h.extension("omo.task.list", { parent_session_id: h.owner }, "other")).toEqual({ kind: "not_found" });
    expect(await h.extension("omo.task.output", { task_id: id }, "other")).toEqual({ kind: "not_found" });
    expect(await h.extension("omo.task.cancel", { task_id: id }, "other")).toEqual({ kind: "not_found" });
  } finally { hold.resolve(); }
  await waitFor(() => h.prompts.length === 1);
  h.finish(0, "first");
  await waitFor(() => h.prompts.length === 2);
  expect(h.prompts[1]!.message).toContain("Check types");
  h.finish(1, "all done");
  await waitFor(async () => await h.status(id) === "completed");
  await h.restart();
  expect(await h.dispatch({ requestId })).toEqual({ accepted: true });
  expect(h.prompts).toHaveLength(2);
  expect(JSON.stringify(await h.journal(id))).toContain("Check types");
  expect(JSON.stringify(await h.output(id))).toContain("all done");
});

test("approval and question routing preserves ownership, handles reconnect, and fails closed for private dialogs", async () => {
  await using h = await Harness.start();
  await h.dispatch();
  await waitFor(() => h.prompts.length);
  const id = (await h.tasks())[0]!.key!;
  expect(h.emit(0, { type: "extension_ui_request", id: "hidden", method: "input", privateInput: true, title: "Never" })).toBe(true);
  expect(h.calls.at(-1)).toMatchObject({ type: "extension_ui_response", uiRequestId: "hidden", cancelled: true });
  expect(JSON.stringify(h.events)).not.toContain("Never");
  h.emit(0, { type: "extension_ui_request", id: "native-q", method: "question",
    questions: [{ id: "choice", header: "Pick", question: "What now?", options: [{ label: "Go", description: "run" }] }] });
  h.emit(0, { type: "extension_ui_request", id: "native-permission", method: "confirm", title: "Write?", message: "Edit" });
  expect(await h.status(id)).toBe("paused");
  const restore = () => h.engine.augmentState({ sessionId: "parent" }, h.root);
  const question = rows(restore().pendingQuestions)[0]!;
  const permission = rows(restore().pendingDialogs)[0]!;
  expect(question).toMatchObject({ sessionId: "parent", raisedBy: "explore · Inspect this component" });
  expect(question.id).not.toBe("native-q");
  expect(rows(question.questions)[0]?.question).toBe("What now?");
  h.emit(0, { type: "question_updated", requestId: "native-q", remainingMs: 4200 });
  expect(rows(restore().pendingQuestions)[0]).toMatchObject({ id: question.id, remainingMs: 4200 });
  expect(h.events.at(-1)).toMatchObject({ type: "question_updated", id: question.id, sessionId: "parent" });
  expect(permission.title).toContain("Write?");
  expect(h.engine.augmentState({ sessionId: "other" }, h.root)).toBe(h.root);
  const fields = { sessionId: "parent", uiRequestId: permission.id, confirmed: true };
  expect(h.engine.request("extension_ui_response", { ...fields, sessionId: "other" })).rejects.toBeInstanceOf(WebError);
  await h.engine.request("extension_ui_response", fields);
  expect(h.calls.at(-1)).toMatchObject({ type: "extension_ui_response", sessionId: h.prompts[0]!.sessionId,
    uiRequestId: "native-permission", confirmed: true });
  expect(h.engine.request("extension_ui_response", fields)).rejects.toBeInstanceOf(WebError);
  expect(await h.status(id)).toBe("paused");
  h.emit(0, { type: "question_resolved", requestId: "native-q" });
  expect(h.events.at(-1)).toMatchObject({ type: "extension_ui_resolved", id: question.id, sessionId: "parent" });
  expect(await h.status(id)).toBe("running");
  expect(restore()).toBe(h.root);
  expect(await h.extension("omo.task.send", { to: id, message: "Check this" })).toEqual({ kind: "steered" });
  expect(h.calls.at(-1)).toMatchObject({ type: "steer", sessionId: h.prompts[0]!.sessionId });
  expect(h.engine.request("close_session", { sessionId: "parent" })).rejects.toBeInstanceOf(WebError);
  expect(await h.extension("omo.task.cancel", { task_id: id })).toEqual({ kind: "cancelled" });
  await waitFor(async () => await h.status(id) === "cancelled");
  expect(h.calls.filter(item => item.type === "abort")).toHaveLength(1);
  expect(await h.extension("omo.task.cancel", { task_id: id })).toEqual({ kind: "noop" });
  expect(await h.extension("omo.task.send", { to: id, message: "late" })).toEqual({ kind: "not_continuable" });
});

test("parallel jobs are bounded and cancelling a queued task preserves its reason without starting it", async () => {
  await using h = await Harness.start();
  await Promise.all(Array.from({ length: 6 }, (_, i) => h.dispatch({ prompt: "Task " + i })));
  await waitFor(() => h.prompts.length === 4);
  expect(h.children.size).toBe(4);
  const queued = (await h.tasks()).filter(row => row.status === "pending");
  expect(queued.length).toBe(2);
  const id = queued[0]!.key!;
  expect(await h.extension("omo.task.cancel", { task_id: id, reason: "Changed plan token=FAKE_PRIVATE_VALUE" })).toEqual({ kind: "cancelled" });
  for (let i = 0; i < 4; i++) h.finish(i, "Result " + i, i ? "stop" : "error");
  await waitFor(() => h.prompts.length === 5);
  h.finish(4, "Complete");
  await waitFor(async () => (await h.tasks()).every(row => ["completed", "error", "cancelled"].includes(row.status)));
  await h.restart();
  expect(h.prompts.length).toBe(5);
  expect((await h.tasks()).filter(row => row.status === "completed")).toHaveLength(4);
  expect((await h.tasks()).filter(row => row.status === "error")).toHaveLength(1);
  expect(JSON.stringify(await h.journal(id))).toContain("Changed plan");
  expect(JSON.stringify(await h.output(id))).not.toContain("FAKE_PRIVATE_VALUE");
});

test("parallel children isolate previews, deduplicate native tool events and only persist completed text", async () => {
  await using h = await Harness.start();
  const scope = { route: "parent", sessionId: h.owner, cwd: h.cwd, sessionFile: String(h.root.sessionFile) };
  const ids: string[] = [];
  for (const i of [0, 1]) {
    await h.dispatch({ prompt: "Inspect " + i });
    await waitFor(() => h.prompts.length === i + 1);
    ids.push((await h.tasks()).find(row => !ids.includes(row.key!))!.key!);
    const call = { type: "toolCall", id: "same", name: "bash", arguments: { command: "ls", password: "FAKE_PRIVATE" } };
    if (i) h.emit(i, { type: "message_end", message: { role: "assistant", content: [call] } });
    h.emit(i, { type: "tool_execution_start", toolName: call.name, toolCallId: call.id, args: call.arguments });
    h.emit(i, { type: "tool_execution_update", toolCallId: call.id,
      partialResult: { content: [{ type: "text", text: "preview-" + i + " token=FAKE_PRIVATE" }] } });
    h.emit(i, { type: "message_update", message: { role: "assistant", content: [
      { type: "thinking", thinking: "FAKE_PRIVATE" }, { type: "text", text: "draft-" + i },
    ] } });
  }
  for (const [i, id] of ids.entries()) {
    const live = h.engine.taskProgress(scope, id);
    expect(live?.text).toBe("draft-" + i);
    expect(live?.tools).toHaveLength(1);
    expect(live?.tools[0]?.output).toContain("preview-" + i);
    expect(JSON.stringify(live)).not.toContain("FAKE_PRIVATE");
    for (const field of Object.keys(scope)) expect(h.engine.taskProgress({ ...scope, [field]: "other" }, id)).toBeUndefined();
    h.emit(i, { type: "message_end", message: { role: "toolResult", toolName: "bash", toolCallId: "same", content: "ok" } });
    h.finish(i, "finished");
    await waitFor(async () => await h.status(id) === "completed");
    expect(h.engine.taskProgress(scope, id)).toBeUndefined();
    const saved = JSON.stringify(await h.journal(id));
    expect(saved.match(/"type":"toolCall"/g)).toHaveLength(1);
    expect(saved.match(/"role":"toolResult"/g)).toHaveLength(1);
    expect(saved).not.toMatch(/FAKE_PRIVATE|preview-|draft-/);
  }
});

test("task output survives shutdown, excludes private fields and supports signed transcript pagination", async () => {
  await using h = await Harness.start();
  await h.dispatch({ prompt: "Inspect token=FAKE_PRIVATE_VALUE" });
  await waitFor(() => h.prompts.length);
  const id = (await h.tasks())[0]!.key!;
  const content = [{ type: "thinking", thinking: "FAKE_PRIVATE_VALUE" }, { type: "text", text: "step" },
    { type: "toolCall", name: "read", id: "t-1", arguments: { path: "/home/private/secret.txt", secret: "FAKE_PRIVATE_VALUE" } }];
  h.emit(0, { type: "message_end", message: { role: "assistant", content } });
  h.emit(0, { type: "message_end", message: { role: "toolResult", toolName: "read", toolCallId: "t-1",
    content: [{ type: "text", text: "safe excerpt" }] } });
  for (let i = 1; i <= 50; i++) {
    h.emit(0, { type: "message_end", message: { role: "assistant", content: "progress " + i } });
  }
  expect(await h.output(id, "tail")).toMatchObject({ status: "ok", coverage: "recent" });
  h.finish(0, "Final answer");
  await waitFor(async () => await h.status(id) === "completed");
  await h.restart();
  const page = await h.journal(id);
  expect(page.status).toBe("ok");
  if (page.status !== "ok") throw new Error("Expected transcript");
  expect(page.messages).toHaveLength(40);
  expect(JSON.stringify(page)).toContain("toolResult");
  expect(JSON.stringify(page)).not.toContain("FAKE_PRIVATE_VALUE");
  expect(JSON.stringify(await h.tasks())).not.toContain("FAKE_PRIVATE_VALUE");
  expect(await readFile(join(h.dir, id + ".events.jsonl"), "utf8")).not.toContain("FAKE_PRIVATE_VALUE");
  expect(page.next).toBeDefined();
  expect(JSON.stringify(await h.journal(id, page.next))).toContain("Final answer");
  expect((await h.journal(id, page.next!.split(".")[0] + "." + "a".repeat(64))).status).not.toBe("ok");
  expect(await h.output(id)).toMatchObject({ status: "ok", taskStatus: "completed" });
  expect(JSON.stringify(await h.output(id))).toContain("Final answer");
});

test("a changed workspace or rejected model never prompts and shutdown marks in-flight work interrupted", async () => {
  await using h = await Harness.start();
  h.before = async type => type === "set_model" ? {} : undefined;
  await h.dispatch({ model: "demo/custom" });
  await waitFor(async () => (await h.tasks())[0]?.status === "error");
  expect(h.prompts).toHaveLength(0);
  expect(JSON.stringify(await h.output((await h.tasks())[0]!.key!))).toContain("model_unavailable");
  h.before = async type => {
    if (type === "open_session") h.root.sessionFile = "replaced";
    return undefined;
  };
  await h.dispatch();
  await waitFor(async () => (await h.tasks()).every(row => row.status === "error"));
  expect(h.prompts).toHaveLength(0);
  h.before = undefined;
  const requestId = crypto.randomUUID();
  await h.dispatch({ requestId });
  await waitFor(() => h.prompts.length);
  await h.restart();
  expect((await h.tasks())[0]?.status).toBe("interrupted");
  expect(await h.dispatch({ requestId })).toEqual({ accepted: true });
  expect(h.prompts).toHaveLength(1);
  expect(h.children.size).toBe(0);
  const path = join(h.dir, "tasks.json");
  const saved = JSON.parse(await readFile(path, "utf8"));
  saved.tasks[0].status = "running";
  await writeFile(path, JSON.stringify(saved));
  await h.restart();
  expect((await h.tasks())[0]?.status).toBe("interrupted");
  expect(h.prompts).toHaveLength(1);
});

test("native jobs reject unverified permissions, stale parents and permission changes during execution", async () => {
  await using h = await Harness.start();
  h.before = async type => type === "get_child_permissions" ? {} : undefined;
  await expect(h.dispatch()).rejects.toThrow("child_permissions");
  expect(await h.tasks()).toEqual([]);
  h.before = async type => type === "inherit_permissions" ? { mode: "unexpected" } : undefined;
  await h.dispatch();
  await waitFor(async () => (await h.tasks())[0]?.status === "error");
  let changed = false;
  h.before = async type => {
    if (type === "open_session") changed = true;
    return changed && type === "get_child_permissions" ? { mode: "changed" } : undefined;
  };
  await h.dispatch();
  await waitFor(async () => (await h.tasks()).every(row => row.status === "error"));
  h.before = async (type, fields) => type === "get_child_permissions" && fields.sessionId !== "parent"
    ? { mode: "changed" } : undefined;
  await h.dispatch();
  await waitFor(async () => (await h.tasks()).every(row => row.status === "error"));
  expect(h.prompts).toHaveLength(0);
  expect(h.children.size).toBe(0);
  h.before = undefined;
  await h.dispatch();
  await waitFor(() => h.prompts.length);
  const change = { sessionId: "parent", name: WEB_EXTRA_RPC, data: { surface: "mode", input: { value: "default" } } };
  await expect(h.engine.request("extension_request", change)).rejects.toMatchObject({ code: "session_busy" });
  await expect(h.engine.request("provider_configure", { sessionId: "parent", sandbox: "readOnly" }))
    .rejects.toMatchObject({ code: "session_busy" });
  expect(await h.engine.request("extension_request", { ...change, sessionId: "other" })).toBeUndefined();
  h.finish(0, "done");
  await waitFor(async () => (await h.tasks()).some(row => row.status === "completed"));
  expect(await h.engine.request("extension_request", change)).toBeUndefined();
});

test("unsafe saved state and a browser-supplied launch spec are refused", async () => {
  await using h = await Harness.start();
  expect(await h.extension(WEB_ACP_RPC, {
    surface: "backends", input: { action: "enable", role: "external-web", confirm: true, command: process.execPath },
  })).toEqual({ ok: false, code: "invalid_arguments" });
  const outside = join(h.cwd, "elsewhere");
  await mkdir(outside, { mode: 0o700 });
  await mkdir(h.dataDir, { mode: 0o700 });
  await writeFile(join(outside, "routes.json"), JSON.stringify({ routes: [{ section: "agents", name: "untrusted" }], backends: {} }),
    { mode: 0o600 });
  await symlink(outside, join(h.dataDir, "orchestration"), "dir");
  const result = await h.extension(WEB_ACP_RPC, { surface: "routes", input: { action: "list" } });
  expect(record(result.result).routes).toBeUndefined();
  expect(result.ok).toBe(false);
  expect(h.calls.filter(item => item.type === "open_session")).toHaveLength(0);
});

test("a stale launch cannot straddle a route change, and simultaneous replay accepts one durable task", async () => {
  await using h = await Harness.start();
  const target = { section: "agents", name: "explore" };
  const before = await h.acp("routes", { ...target, action: "show" });
  expect(before.revision).toMatch(/^[a-f0-9]{64}$/u);
  expect(h.acp("routes", { ...target, action: "set", field: "model", value: "bare", confirm: true }))
    .rejects.toThrow("model_unavailable");
  await h.acp("routes", { ...target, action: "set", field: "description", value: "Inspect only", confirm: true });
  expect(h.dispatch({ revision: before.revision })).rejects.toThrow("incompatible_route");
  expect(await h.tasks()).toHaveLength(0);
  const current = await h.acp("routes", { ...target, action: "show" });
  expect(current.revision).not.toBe(before.revision);
  const input = { revision: current.revision, requestId: crypto.randomUUID() };
  const accepted = await Promise.all(Array.from({ length: 6 }, () => h.dispatch(input)));
  expect(accepted.every(row => row.accepted === true)).toBe(true);
  await waitFor(() => h.prompts.length);
  expect(await h.tasks()).toHaveLength(1);
  const saved = JSON.parse(await readFile(join(h.dir, "tasks.json"), "utf8"));
  expect(saved.tasks).toHaveLength(1);
  h.emit(0, { type: "message_end", message: { role: "assistant", content: "", stopReason: "error" } });
  h.emit(0, { type: "auto_retry_start" });
  h.emit(0, { type: "auto_retry_end" });
  h.finish(0, "Recovered");
  await waitFor(async () => (await h.tasks())[0]?.status === "completed");
  expect(h.prompts).toHaveLength(1);
});

test("child close waits for the abort receipt even if the CLI publishes settlement first", async () => {
  await using h = await Harness.start();
  const ack = Promise.withResolvers<void>();
  h.before = async (type, data) => {
    if (type === "abort") {
      h.engine.event({ type: "agent_settled", sessionId: data.sessionId, aborted: true });
      await ack.promise;
      return {};
    }
    return undefined;
  };
  await h.dispatch();
  await waitFor(() => h.prompts.length);
  const id = (await h.tasks())[0]!.key!;
  const cancelling = h.extension("omo.task.cancel", { task_id: id });
  try {
    await waitFor(() => h.calls.some(item => item.type === "abort"));
    expect(h.calls.some(item => item.type === "close_session")).toBe(false);
    expect(await h.extension("omo.task.send", { to: id, message: "Too late" })).toEqual({ kind: "not_continuable" });
  } finally { ack.resolve(); }
  expect(await cancelling).toEqual({ kind: "cancelled" });
  await waitFor(async () => await h.status(id) === "cancelled");
  expect(h.children.size).toBe(0);
});
