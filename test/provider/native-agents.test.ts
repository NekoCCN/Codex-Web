import { expect, test } from "bun:test";
import { record, array } from "../../src/protocol.ts";
import { providerControl, providerInspection } from "../../src/provider/controls.ts";
import { nativeAgents, NativeAgentActivity } from "../../src/provider/history.ts";
import type { Rpc } from "../../src/provider/rpc.ts";
import { loopback } from "./loopback.ts";

const action = "native_agents";

test("Codex subagent reads require a matching direct spawn, workspace and current list token", async () => {
  expect(providerInspection(action)).toBe(true);
  expect(providerControl.safeParse({ action, threadId: "child" }).success).toBe(false);
  const parent = "parent", cwd = "/workspace";
  const child = { id: "child", cwd, parentThreadId: parent, source: { subAgent: { thread_spawn: { parent_thread_id: parent } } },
    historyMode: "paginated", agentNickname: "Atlas", preview: "Read /home/other/key", status: { type: "idle" } };
  const replies = [child, { ...child, parentThreadId: "other" }, { ...child, cwd: "/elsewhere" },
    { ...child, source: { subAgent: "review" } }, { ...child, attachedToThreadId: parent }];
  let reads = 0;
  const rpc = { async request(method: string) {
    if (method === "thread/list") return { data: replies };
    reads++;
    if (method === "thread/read") return { thread: { ...child, parentThreadId: "changed" } };
    throw new Error("child content must never be read");
  } } as unknown as Rpc;
  const result = await nativeAgents(rpc, parent, cwd, "route");
  expect(result.rows).toHaveLength(1);
  expect(JSON.stringify(result)).not.toMatch(/\/home|\/workspace|parentThreadId/);
  const id = String(record(array(result.rows)[0]).id);
  await expect(nativeAgents(rpc, parent, cwd, "other", id)).rejects.toMatchObject({ code: "resume_source_changed" });
  expect(reads).toBe(0);
  await expect(nativeAgents(rpc, parent, cwd, "route", id)).rejects.toMatchObject({ code: "resume_source_changed" });
  expect(reads).toBe(1);
  const large = { async request(method: string) {
    if (method === "thread/list") return { data: [child] };
    if (method === "thread/read") return { thread: child };
    return { data: [{ id: "turn", status: "completed", itemsView: "full", items: [
      { type: "agentMessage", text: "文".repeat(80_000) }, { type: "agentMessage", text: "Result" },
    ] }] };
  } } as unknown as Rpc;
  const detail = await nativeAgents(large, parent, cwd, "route", id);
  expect(detail.truncated).toBe(true);
  expect(array(detail.messages).at(-1)).toMatchObject({ text: "Result" });
  expect(Buffer.byteLength(JSON.stringify(detail))).toBeLessThan(512 * 1024);
});

test("Live Codex child items stay scoped by thread and turn, yield to persisted results and hide private fields", async () => {
  const parent = "owner", cwd = "/workspace";
  const threads = ["first", "second"].map(id => ({
    id, parentThreadId: parent, cwd, source: { subAgent: { thread_spawn: { parent_thread_id: parent } } },
    status: { type: "active" }, historyMode: "paginated",
  }));
  const items: unknown[] = [];
  const rpc = { async request(method: string, fields: { threadId: string }) {
    if (method === "thread/list") return { data: threads };
    if (method === "thread/read") return { thread: threads.find(child => child.id === fields.threadId) };
    return { data: [{ id: "turn", status: "inProgress", itemsView: "full", items }] };
  } } as unknown as Rpc;
  const activity = new NativeAgentActivity();
  const read = (id?: string) => nativeAgents(rpc, parent, cwd, "route", id, activity);
  const [first, second] = array((await read()).rows).map(row => String(record(row).id));
  const command = { type: "commandExecution", id: "same", command: "cat first.txt /home/private/key" };
  const start = (thread: string, item: object, turnId = "turn") => activity.receive(thread, "item/started", { item, turnId });
  start("first", command);
  start("second", { type: "agentMessage", id: "same", text: "second " });
  start("first", { type: "commandExecution", id: "other", command: "cat stale.txt" }, "previous");
  start("second", { type: "reasoning", id: "private", content: ["hidden"] });
  activity.receive("second", "item/agentMessage/delta", { turnId: "turn", itemId: "same", delta: "live" });
  expect((await read(second)).messages).toEqual([expect.objectContaining({ role: "assistant", text: "second live" })]);
  const active = await read(first);
  expect(active.messages).toEqual([expect.objectContaining({ role: "toolCall", running: true, text: expect.stringContaining("first.txt") })]);
  expect(JSON.stringify(active)).not.toMatch(/private|stale|second/);
  items.push({ ...command, status: "completed", aggregatedOutput: "ok secret=NEVER_SHARE" },
    { type: "mcpToolCall", id: "private", status: "completed", server: "demo", tool: "read",
      arguments: { command: "NEVER_SHARE" }, result: { structuredContent: { token: "NEVER_SHARE" } } });
  const done = await read(first);
  expect(array(done.messages).map(row => record(row).role)).toEqual(["toolCall", "toolResult", "toolCall", "toolResult"]);
  expect(JSON.stringify(done)).not.toMatch(/running|NEVER_SHARE|private/);
  expect(JSON.stringify(done)).toContain("ok");
  items.length = 0;
  activity.receive("first", "turn/completed", { turn: { id: "turn" } });
  expect((await read(first)).messages).toEqual([]);
  expect((await read(second)).messages).toHaveLength(1);
  activity.clear();
  expect((await read(second)).messages).toEqual([]);
});

test.skipIf(!Bun.which("codex"))("Codex reads the result of its own native spawn_agent without resuming other sessions", async () => {
  const f = await loopback();
  try {
    const owner = await f.open();
    const other = await f.open();
    const settled = f.next("agent_settled");
    f.replies.push({ namespace: "multi_agent_v1", tool: "spawn_agent", args: { message: "Check example" } },
      "Review complete. token=HIDDEN_VALUE", "Review complete. token=HIDDEN_VALUE");
    await owner.request("prompt", { message: "Delegate review" });
    await settled;
    const end = Date.now() + 5_000;
    let detail, id;
    do {
      const agents = await owner.request("provider_action", { action });
      id = record(array(agents.rows)[0]).id;
      if (id) detail = await owner.request("provider_action", { action, id });
      if (detail?.status === "completed") break;
      await Bun.sleep(40);
    } while (Date.now() < end);
    expect(detail).toMatchObject({ status: "completed", model: "gpt-5.4", messages: [
      { role: "user", text: "Check example" }, { role: "assistant", text: expect.stringContaining("Review complete") },
    ] });
    expect(JSON.stringify(detail)).not.toContain(f.root);
    expect(JSON.stringify(detail)).not.toContain("HIDDEN_VALUE");
    await expect(other.request("provider_action", { action, id })).rejects.toMatchObject({ code: "resume_source_changed" });
    expect((await f.provider.request("list_sessions")).sessions).toHaveLength(2);
  } finally { await f.close(); }
}, 15000);
