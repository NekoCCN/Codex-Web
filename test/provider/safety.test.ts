import { expect, test } from "bun:test";
import { link, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { array, type WireObject } from "../../src/protocol.ts";
import { settingsUpdate } from "../../src/provider/catalog.ts";
import { providerControl, providerSettings } from "../../src/provider/controls.ts";
import { decline, makeDialog } from "../../src/provider/dialogs.ts";
import { readInstructions, rememberPlan, saveBinding, savedBinding, type Binding } from "../../src/provider/history.ts";
import { Items } from "../../src/provider/items.ts";
import { itemMessages, projectPlan, Timeline, usageView } from "../../src/provider/projection.ts";
import { codexError, Rpc } from "../../src/provider/rpc.ts";
import { runTool, type Tool } from "../../src/provider/tools.ts";
import { loopback } from "./loopback.ts";

const question = "item/tool/requestUserInput";
const approval = "item/commandExecution/requestApproval";
const fileApproval = "item/fileChange/requestApproval";
const permissions = "item/permissions/requestApproval";
const mcp = "mcpServer/elicitation/request";
const privateText = "PRIVATE_FIXTURE_TEXT";

test("Provider settings accept only known controls and cannot disable sandbox or allow network", () => {
  for (const fields of [{}, { sandbox: "dangerFullAccess" }, { approvalPolicy: "never" }, { personality: "friendly", networkAccess: true },
    { sandbox: "workspaceWrite", writableRoots: ["/"] }, { mode: "default", config: {} }, { disabledPluginIds: ["foo"] }]) {
    expect(providerSettings.safeParse(fields).success).toBe(false);
  }
  for (const sandbox of ["readOnly", "workspaceWrite"] as const) {
    const result = settingsUpdate({ sandbox }, { sandboxPolicy: { type: "workspaceWrite", writableRoots: ["/"], networkAccess: true } });
    expect(result.sandboxPolicy).toMatchObject({ type: sandbox, networkAccess: false });
    if (sandbox === "workspaceWrite") expect(result.sandboxPolicy).toMatchObject({
      writableRoots: [], excludeTmpdirEnvVar: true, excludeSlashTmp: true,
    });
    expect(() => settingsUpdate({ sandbox }, { sandbox: { type: "externalSandbox" } })).toThrow();
  }
  for (const input of [
    { action: "queue_update", id: "x", text: " " }, { action: "queue_reorder", ids: ["x", "x"] },
    { action: "goal" }, { action: "goal", tokenBudget: -1 }, { action: "terminal_stop", id: "../../../other" },
    { action: "review", target: "baseBranch", value: "--all" }, { action: "review", target: "baseBranch", value: "a..b" },
    { action: "review", target: "commit", value: "HEAD" }, { action: "review", target: "custom", value: "text\0text" },
  ]) expect(providerControl.safeParse(input).success).toBe(false);
});

test("Invisible operations are refused and the caller cannot broaden an approval", () => {
  expect(makeDialog(approval, { reason: "allow it?" })).toBeUndefined();
  expect(makeDialog(approval, { command: "ls\u202eother" })).toBeUndefined();
  expect(makeDialog(approval, { command: "a".repeat(131073) })).toBeUndefined();
  expect(makeDialog(fileApproval, { reason: "update" })).toBeUndefined();
  expect(makeDialog(permissions, { permissions: { unknown: true } })).toBeUndefined();
  const changes = [{ path: "note", diff: "+added" }];
  expect(makeDialog(fileApproval, {}, { changes })?.frame.message).toContain("+added");
  const availableDecisions = ["accept", "acceptForSession", "cancel"];
  const prompt = makeDialog(approval, { availableDecisions }, { command: "printf ok" })!;
  expect(prompt.frame.options).toEqual(["Allow once", "Allow for session", "Deny"]);
  expect(prompt.reply({ value: "Deny" })).toEqual({ decision: "cancel" });
  expect(() => prompt.reply({ value: "always" })).toThrow();
  const human = makeDialog(approval, { availableDecisions, kind: "humanCommand", command: "echo hello" })!;
  expect(human.frame.method).toBe("confirm");
  expect(() => human.reply({ value: "Allow for session" })).toThrow();
  const network = { enabled: true };
  const profile = makeDialog(permissions, { availableDecisions, permissions: { network, unrelated: privateText } })!;
  expect(JSON.stringify(profile.frame)).not.toContain(privateText);
  expect(profile.reply({ confirmed: true, permissions: { fileSystem: { write: ["/"] } } })).toEqual({ permissions: { network }, scope: "turn" });
  expect(profile.reply({ cancelled: true })).toEqual({ permissions: {}, scope: "turn" });
  for (const method of [fileApproval, permissions, approval, question, mcp]) {
    expect(makeDialog(method, { privateInput: true })).toBeUndefined();
    expect(decline(method)).toBeDefined();
  }
});

test("Question and MCP forms reject private or ambiguous fields, and parse typed answers locally", () => {
  const item = { id: "color", header: "Color", question: "Which color?", options: [{ label: "Blue" }] };
  for (const q of [{ ...item, id: "__proto__" }, { ...item, isSecret: true }, { ...item, question: "API key?" },
    { ...item, options: [{ label: privateText, secret: true }] }, { ...item, options: [{ label: "Enter password" }] }]) {
    expect(makeDialog(question, { questions: [q] })).toBeUndefined();
  }
  expect(makeDialog(question, { questions: [item, item] })).toBeUndefined();
  const visible = makeDialog(question, { questions: [item] })!;
  expect(visible.reply({ answers: { color: { selected: ["Blue"] } }, comment: "OK" }))
    .toEqual({ answers: { color: { answers: ["Blue", "OK"] } } });
  expect(() => visible.reply({ answers: { unknown: { text: "no" } } })).toThrow();
  const form = (properties: WireObject, required: string[] = []) => makeDialog(mcp, { mode: "form", message: "Choose settings",
    serverName: "local", requestedSchema: { type: "object", properties, required } });
  for (const rule of [{ type: "string", format: "password" }, { type: "string", privateInput: true },
    { type: "array", items: { type: "string", writeOnly: true, enum: ["one"] } },
    { type: "string", oneOf: [{ const: "one", isSecret: true }] }, { type: "object" }]) {
    expect(form({ field: rule })).toBeUndefined();
  }
  expect(form({}, ["absent"])).toBeUndefined();
  expect(form({})?.reply({ confirmed: false })).toEqual({ action: "decline", content: null, _meta: null });
  const typed = form({
    enabled: { type: "boolean" }, number: { type: "integer", minimum: 1, maximum: 3 },
    tags: { type: "array", items: { type: "string", enum: ["a", "b"] } },
    name: { type: "string", maxLength: 5 },
  }, ["number"])!;
  expect(typed.reply({ answers: { enabled: { selected: ["true"] }, number: { text: "2" },
    tags: { selected: ["a", "b"] }, name: { text: "ok" } } })).toEqual({
    action: "accept", _meta: null, content: { enabled: true, number: 2, tags: ["a", "b"], name: "ok" },
  });
  for (const answers of [{}, { number: { text: "2.1" } }, { number: { text: "4" } },
    { number: { text: "2" }, tags: { selected: ["a", "a"] } }, { number: { text: "2" }, unknown: { text: "x" } }]) {
    expect(() => typed.reply({ answers })).toThrow();
  }
  expect(typed.reply({ cancelled: true })).toEqual(decline(mcp)!);
});

test("Timeline excludes private reasoning, remote image URLs and provider error bodies, and maintains unique parent ids", () => {
  const timeline = new Timeline();
  timeline.add("message", "row_1_1", {});
  timeline.add("message", "invalid id", {});
  timeline.add("message", "row_1_1", {});
  const events: WireObject[] = [];
  const items = new Items(timeline, frame => events.push(frame));
  const reasoning = { id: "reasoning", type: "reasoning", content: [privateText], encryptedContent: privateText };
  items.start({ ...reasoning });
  items.update("item/reasoning/summaryTextDelta", { itemId: "reasoning", summaryIndex: 0, delta: "Public" });
  items.complete("turn", { ...reasoning, summary: ["Public"] });
  expect(JSON.stringify(events)).toContain("Public");
  expect(JSON.stringify(events)).not.toContain(privateText);
  expect(itemMessages(reasoning, 0)).toHaveLength(0);
  timeline.turn({ id: "second", status: "failed", error: { message: privateText }, items: [
    { id: "row_1_1", type: "userMessage", clientId: "client", content: [
      { type: "image", url: "https://example.test/" + privateText }, { type: "localImage", path: privateText },
    ] },
    { id: "call", type: "commandExecution", command: "printf ok", aggregatedOutput: "ok" },
  ] });
  expect(new Set(timeline.entries.map(row => row.id)).size).toBe(timeline.entries.length);
  expect(timeline.entries.slice(1).every((row, i) => row.parentId === timeline.entries[i].id)).toBe(true);
  expect(timeline.clientIds.get("client")).toBe("second");
  expect(timeline.stats()).toMatchObject({ userMessages: 1, toolCalls: 1, toolResults: 1 });
  expect(JSON.stringify(timeline.entries)).not.toContain(privateText);
  const page = timeline.page({ tail: 2 });
  expect(page.hasMore).toBe(true);
  const earlier = timeline.page({ before: page.next_before });
  expect(array(earlier.entries).length).toBe(timeline.entries.length - 2);
  expect(() => timeline.page({ before: "missing" })).toThrow();
});

test("Usage projection keeps cached input separate and ignores malformed counters", () => {
  const total = { inputTokens: 80, cachedInputTokens: 40, outputTokens: 20 };
  const last = { inputTokens: 20, cachedInputTokens: 16, totalTokens: 25 };
  const data = { total, last, modelContextWindow: 100 };
  expect(usageView(data)).toEqual({
    usageTotals: { input: 40, cacheRead: 40, cacheWrite: 0, output: 20, latestCacheHitRate: 80 },
    contextUsage: { tokens: 25, contextWindow: 100, percent: 25 },
  });
  for (const bad of [NaN, null, "100", -1, 0.5, Infinity, 2 ** 54]) {
    expect(usageView({ ...data, total: { ...total, inputTokens: bad } })).toBeUndefined();
    expect(usageView({ ...data, last: { ...last, totalTokens: bad } })).toBeUndefined();
  }
  expect(usageView({ ...data, modelContextWindow: 0 })?.contextUsage).toEqual({ tokens: 25 });
});

test("Dynamic Web tools are limited to an active matching turn and omit delivery diagnostics", async () => {
  let runs = 0;
  const tool: Tool = {
    name: "send_file", description: "", parameters: {},
    async execute(callId, params, _signal, _update, context) {
      runs++;
      if (params.fail) throw new Error(privateText);
      return { content: [{ type: "text", text: [callId, context.cwd, context.sessionManager.getSessionId()].join(" ") }] };
    },
  };
  const tools = new Map([[tool.name, tool]]);
  const session = { child: false, archived: false, closing: false, route: "web-id", id: "thread", cwd: "/work", currentTurnId: "turn", path: "/web" };
  const request = { threadId: "thread", turnId: "turn", callId: "call", tool: tool.name };
  const signal = new AbortController().signal;
  for (const revoked of [undefined, { ...session, child: true }, { ...session, archived: true }, { ...session, closing: true },
    { ...session, currentTurnId: undefined }, { ...session, id: "other" }]) {
    expect((await runTool(tools, revoked, request, signal)).success).toBe(false);
  }
  for (const change of [{ turnId: "stale" }, { namespace: "other" }, { tool: "other" }, { callId: "" }]) {
    expect((await runTool(tools, session, { ...request, ...change }, signal)).success).toBe(false);
  }
  expect((await runTool(tools, session, request, AbortSignal.abort())).success).toBe(false);
  expect(runs).toBe(0);
  expect((await runTool(tools, session, request, signal)).contentItems).toEqual([{ type: "inputText", text: "call /work thread" }]);
  const refused = await runTool(tools, session, { ...request, arguments: { fail: true } }, signal);
  expect(refused.success).toBe(false);
  expect(JSON.stringify(refused)).not.toContain(privateText);
  expect(runs).toBe(2);
});

test.skipIf(process.platform === "win32")("Bindings and AGENTS.md reject aliases or oversized content and preserve the original file", async () => {
  const f = await loopback();
  const path = join(f.root, "binding.jsonl"), linkPath = join(f.root, "alias.jsonl");
  const binding: Binding = { type: "session", version: 3, timestamp: "now", id: "thread", cwd: f.cwd };
  const instructions = join(f.cwd, "AGENTS.md");
  try {
    expect((await readInstructions(f.cwd, "AGENTS.md")).exists).toBe(false);
    await expect(readInstructions(f.cwd, "../AGENTS.md")).rejects.toMatchObject({ code: "project_file_not_allowed" });
    await saveBinding(path, binding, true);
    await expect(savedBinding(path, f.profile)).rejects.toMatchObject({ code: "resume_source_changed" });
    await expect(saveBinding(path, { ...binding, id: "other" })).rejects.toMatchObject({ code: "resume_source_changed" });
    for (const alias of [symlink, link]) {
      await alias(path, linkPath);
      await alias(path, instructions);
      await expect(savedBinding(linkPath, f.cwd)).rejects.toMatchObject({ code: "invalid_store" });
      await expect(saveBinding(linkPath, binding)).rejects.toMatchObject({ code: "invalid_store" });
      await expect(readInstructions(f.cwd, "AGENTS.md")).rejects.toMatchObject({ code: "project_file_not_allowed" });
      await unlink(linkPath);
      await unlink(instructions);
    }
    expect(await savedBinding(path, f.cwd)).toEqual(binding);
    await writeFile(instructions, "a".repeat(65537));
    await expect(readInstructions(f.cwd, "AGENTS.md")).rejects.toMatchObject({ code: "project_file_too_large" });
    await writeFile(instructions, "local");
    expect((await readInstructions(f.cwd, "AGENTS.md")).content).toBe("local");
    const step = "任".repeat(2000);
    for (const turnId of ["old", "new", "bad id"]) {
      rememberPlan(binding, projectPlan({ turnId, plan: Array.from({ length: 500 }, () => ({ step, status: "inProgress" })) }));
    }
    await saveBinding(path, binding);
    expect((await savedBinding(path, f.cwd))?.plans?.map(row => row.turnId)).toEqual(["new"]);
  } finally { await f.close(); }
});

test("Disconnected, malformed and delayed JSONL calls fail explicitly without replay or raw diagnostics", async () => {
  for (const [message, code] of [["401", "codex_auth"], ["403", "codex_permission_denied"], ["429", "codex_limit"],
    ["model unavailable", "model_not_found"], ["context length", "context_full"], ["stream disconnected", "codex_provider_unavailable"]]) {
    const error = codexError({ message: message + " " + privateText });
    expect(error.code).toBe(code);
    expect(error.message).not.toContain(privateText);
  }
  const script = [
    "let count = 0;",
    "for await (const line of console) {",
    "const {id, method}=JSON.parse(line); count++;",
    "if(method==='delay') await Bun.sleep(100);",
    "if(method==='exit') process.exit(1);",
    "if(method==='bad') console.log('PRIVATE_FIXTURE_TEXT');",
    "else console.log(JSON.stringify({id,result:{count}}));",
    "}",
  ].join("\n");
  for (const [last, code] of [["bad", "invalid_engine_reply"], ["exit", "engine_unavailable"]]) {
    let exits = 0;
    const rpc = new Rpc([process.execPath, "--no-env-file", "-e", script], import.meta.dir,
      { PATH: process.env.PATH }, () => {}, () => { exits++; });
    try {
      expect((await rpc.request("init")).count).toBe(1);
      await expect(rpc.request("delay", {}, 10)).rejects.toMatchObject({ code: "engine_timeout" });
      expect((await rpc.request("after")).count).toBe(3);
      const results = await Promise.allSettled([rpc.request(last), rpc.request("pending")]);
      for (const result of results) {
        expect(result).toMatchObject({ status: "rejected", reason: { code } });
        expect(JSON.stringify(result)).not.toContain(privateText);
      }
      expect(exits).toBe(1);
    } finally { await rpc.stop(); }
  }
});
