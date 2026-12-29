import { expect, onTestFinished, test } from "bun:test";
import { chmod, link, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { HistoryRowSink } from "../src/bounded-messages.ts";
import { record, type WireObject } from "../src/protocol.ts";
import { SessionTools } from "../src/session-tools.ts";
import { projectWebExtraReply, webExtraRequest } from "../src/web-extra-management.ts";

async function temporary() {
  const root = await mkdtemp(join(tmpdir(), "session-tools-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function setup() {
  const root = await temporary();
  const state: WireObject = {
    sessionId: "durable", model: { provider: "local", id: "demo", contextWindow: 10_000 },
    contextUsage: { tokens: 5200 }, autoCompactionEnabled: true, isStreaming: false, activeTools: ["read", "edit"],
  };
  const calls: WireObject[] = [], replies: Record<string, WireObject | Promise<WireObject>> = {};
  let stream = false;
  const native = {
    async request(type: string, fields: WireObject, _timeout?: number, sink?: HistoryRowSink) {
      calls.push({ type, ...fields });
      if (type === "get_state") return state;
      if (type === "get_messages") {
        const messages = [{ role: "user", content: "中文" }, { role: "assistant", content: [{ text: "abc" }, { thinking: "x" }] },
          { role: "toolResult", content: [{ type: "image", data: "private" }, { text: "return" }] },
          { role: "compactionSummary", summary: "brief" }, { role: "__proto__", content: "private" }];
        if (stream) messages.forEach(row => sink?.(row));
        return { messages };
      }
      return await replies[type] ?? { disposition: "started" };
    },
  };
  let tools = new SessionTools(native, root);
  const opened = (sessionId = "route") => tools.opened({ sessionId, state });
  opened();
  onTestFinished(() => tools.close());
  return {
    root, state, calls, replies, opened, stream() { stream = true; },
    reopen() { tools.close(); tools = new SessionTools(native, root); opened(); },
    event: (fields: WireObject) => tools.event({ sessionId: "route", ...fields }),
    prompt: (message = "Hello", clientMessageId?: string) => tools.prompt({ message, clientMessageId, sessionId: "route" }),
    async manage(input: WireObject, surface = "prompts") {
      const parsed = webExtraRequest.parse({ surface, input });
      return projectWebExtraReply(await tools.manage("route", parsed), parsed);
    },
  };
}

test("library uses exact names, private storage, explicit confirmation and bounded visible lists", async () => {
  const f = await setup();
  const name = "/work/要求", text = "Echo /a/b token=demo";
  const add = { action: "add", name, text };
  expect(await f.manage(add)).toMatchObject({ result: { prompt: { name, text, enabled: false, mode: "start-and-compact" } } });
  expect(await f.manage(add)).toMatchObject({ ok: false, code: "duplicate_prompt" });
  expect(await f.manage({ ...add, name: " " })).toMatchObject({ ok: false, code: "invalid_prompt" });
  expect(await f.manage({ ...add, name: "big", text: "中".repeat(21_000) })).toMatchObject({ ok: false, code: "prompt_too_large" });
  f.reopen();
  if (process.getuid) expect((await stat(join(f.root, "session-tools.sqlite"))).mode & 0o777).toBe(0o600);
  const list = await f.manage({ action: "list" });
  expect(list).toMatchObject({ result: { prompts: [{ name, enabled: false }] } });
  expect(JSON.stringify(list)).not.toContain(text);
  expect(await f.manage({ action: "get", name })).toMatchObject({ result: { prompt: { name, text } } });
  expect(await f.manage({ action: "update", name, nextName: "renamed", enabled: true }))
    .toMatchObject({ result: { prompt: { name: "renamed", text, enabled: true } } });
  expect(await f.manage({ action: "get", name })).toMatchObject({ code: "prompt_not_found" });
  await expect(f.manage({ action: "remove", name: "renamed" })).rejects.toThrow();
  expect(await f.manage({ action: "remove", name: "renamed", confirm: true })).toMatchObject({ ok: true });
  for (let i = 0; i < 64; i++) expect(await f.manage({ ...add, name: String(i) })).toMatchObject({ ok: true });
  expect(await f.manage(add)).toMatchObject({ code: "prompt_limit" });
});

test("prompt modes track accepted inputs per durable session through reconnect and compaction", async () => {
  const f = await setup();
  await f.manage({ action: "add", name: "first", text: "One", enabled: true });
  await f.manage({ action: "add", name: "always", text: "Two", enabled: true, mode: "always" });
  await f.manage({ action: "add", name: "off", text: "Never" });
  const first = "[first]\nOne\n\n[always]\nTwo\n\nHello", later = "[always]\nTwo\n\nHello";
  const submitted = async (message: string) => {
    await f.prompt();
    expect(f.calls.at(-1)).toMatchObject({ type: "prompt", message, titleHint: "Hello" });
  };
  f.replies.prompt = { duplicate: true };
  await submitted(first);
  f.replies.prompt = { disposition: "handled" };
  await submitted(first);
  delete f.replies.prompt;
  await submitted(first);
  f.reopen();
  await submitted(later);
  for (const fields of [{ aborted: true }, { errorMessage: "failed" }, { success: false }, { sessionId: "foreign" }]) {
    f.event({ type: "compaction_end", ...fields });
    await submitted(later);
  }
  f.event({ type: "compaction_end", success: true });
  await submitted(first);
  f.state.sessionId = "other";
  await expect(f.prompt()).rejects.toMatchObject({ code: "session_changed" });
  f.opened();
  await submitted(first);
  f.event({ type: "session_released" });
  await expect(f.prompt()).rejects.toMatchObject({ code: "session_changed" });
});

test("threshold preview is read-only, scoped to model, and never sends after failed compaction", async () => {
  const f = await setup();
  const update = (input: WireObject) => f.manage(input, "auto-compact");
  expect(await update({ action: "preview", percent: 50 })).toMatchObject({ result: { proposed: { trigger: 5000 } } });
  expect(await update({ action: "show" })).toMatchObject({ result: { trigger: 8000, override: null } });
  await expect(update({ action: "set", percent: 19, confirm: true })).rejects.toThrow();
  await expect(update({ action: "set", percent: 50 })).rejects.toThrow();
  await update({ action: "set", percent: 50, confirm: true });
  f.reopen();
  expect(await update({ action: "show" })).toMatchObject({ result: { trigger: 5000, override: 5000 } });
  f.replies.compact = { aborted: true };
  await expect(f.prompt()).rejects.toMatchObject({ code: "compact_failed" });
  expect(f.calls.some(call => call.type === "prompt")).toBe(false);
  f.replies.compact = { success: true };
  await f.prompt();
  expect(f.calls.slice(-3).map(row => row.type)).toEqual(["get_state", "compact", "prompt"]);
  f.state.autoCompactionEnabled = false;
  await f.prompt();
  expect(f.calls.at(-2)?.type).toBe("get_state");
  f.state.autoCompactionEnabled = true;
  f.state.pendingMessageCount = 1;
  await f.prompt();
  expect(f.calls.at(-2)?.type).toBe("get_state");
  const model = f.state.model;
  f.state.model = { ...record(model), id: "other" };
  expect(await update({ action: "show" })).toMatchObject({ result: { trigger: 8000 } });
  f.state.model = model;
  expect(await update({ action: "reset", confirm: true })).toMatchObject({ result: { trigger: 8000, override: null } });
});

test("concurrent retries share one preparation and native receipt only for the identical input", async () => {
  const f = await setup();
  f.state.contextUsage = { tokens: 9000 };
  const compact = Promise.withResolvers<WireObject>();
  f.replies.compact = compact.promise;
  const id = crypto.randomUUID();
  const first = f.prompt("same", id);
  const retry = f.prompt("same", id);
  await expect(f.prompt("different", id)).rejects.toMatchObject({ code: "client_message_id_conflict" });
  await expect(f.prompt("same", crypto.randomUUID())).rejects.toMatchObject({ code: "session_busy" });
  compact.resolve({ success: true });
  expect(await first).toEqual({ disposition: "started" });
  expect(await retry).toEqual({ disposition: "started", duplicate: true });
  expect(f.calls.map(row => row.type)).toEqual(["get_state", "compact", "prompt"]);
});

test("failed preparation rejects all matching retries and permits a new attempt", async () => {
  const f = await setup();
  f.state.contextUsage = { tokens: 9000 };
  f.replies.compact = { aborted: true };
  const id = crypto.randomUUID();
  const send = () => f.prompt("retry", id);
  expect(await Promise.allSettled([send(), send()])).toMatchObject([
    { status: "rejected", reason: { code: "compact_failed" } },
    { status: "rejected", reason: { code: "compact_failed" } },
  ]);
  f.replies.compact = { success: true };
  expect(await send()).toEqual({ disposition: "started" });
  expect(f.calls.filter(row => row.type === "prompt")).toHaveLength(1);
});

test("duplicate preparations and changed sessions are rejected even while compacting", async () => {
  const f = await setup();
  f.state.contextUsage = { tokens: 9000 };
  const wait = Promise.withResolvers<WireObject>();
  f.replies.compact = wait.promise;
  const pending = f.prompt();
  await expect(f.prompt()).rejects.toMatchObject({ code: "session_busy" });
  f.event({ type: "session_closed" });
  wait.resolve({ success: true });
  await expect(pending).rejects.toMatchObject({ code: "session_changed" });
  expect(f.calls.some(row => row.type === "prompt")).toBe(false);
});

test("context totals count UTF-8 exactly once with streaming and buffered histories", async () => {
  const f = await setup();
  for (let i = 0; i < 2; i++) {
    const snapshot = await f.manage({ action: "show" }, "context");
    expect(snapshot).toMatchObject({ result: { snapshot: { activeTools: 2, messages: {
      user: { entries: 1, textBytes: 6 }, assistant: { entries: 1, textBytes: 4 },
      toolResult: { entries: 1, textBytes: 6 }, compactionSummary: { entries: 1, textBytes: 5 },
    } } } });
    expect(JSON.stringify(snapshot)).not.toMatch(/private|中文|brief|abc/);
    f.stream();
  }
});

test.skipIf(process.platform === "win32")("refuses linked prompt databases without chmod or modifying the target", async () => {
  const root = await temporary(), file = join(root, "session-tools.sqlite"), target = join(root, "target");
  await writeFile(target, "private data");
  await chmod(target, 0o640);
  for (const makeLink of [symlink, link]) {
    await makeLink(target, file);
    expect(() => new SessionTools({ request: async () => ({}) }, root)).toThrow();
    expect((await stat(target)).mode & 0o777).toBe(0o640);
    expect(await readFile(target, "utf8")).toBe("private data");
    await rm(file);
  }
});
