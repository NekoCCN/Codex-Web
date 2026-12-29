import { expect, test } from "bun:test";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Harness, rows, waitFor } from "./harness.ts";

function tool(h: Harness, input: unknown, id = "call-1", signal = new AbortController().signal, parent = "parent") {
  return h.engine.delegate(parent, id, input, signal).then(JSON.parse);
}

async function approval(h: Harness) {
  const dialog = () => rows(h.engine.augmentState({ sessionId: "parent" }, h.root).pendingDialogs)[0];
  await waitFor(dialog);
  expect(dialog()?.method).toBe("confirm");
  return (confirmed: boolean) => h.engine.request("extension_ui_response", {
    sessionId: "parent", uiRequestId: dialog()?.id, confirmed,
  });
}

test("role-free delegation waits for consent and returns one scoped result to a streaming parent", async () => {
  await using h = await Harness.start();
  h.root.isStreaming = true;
  await expect(h.dispatch()).rejects.toThrow("session_busy");
  const input = { prompt: "Review the change." };
  const results = Promise.all([tool(h, input), tool(h, input)]);
  const answer = await approval(h);
  expect(h.children.size).toBe(0);
  expect(await tool(h, { ...input, prompt: "Changed." })).toEqual({ error: "definition_conflict" });
  await answer(true);
  await waitFor(() => h.prompts.length === 1);
  h.finish(0, "Approved answer");
  const [first, retry] = await results;
  expect(first).toMatchObject({ status: "completed", output: "Approved answer", effective_model: { model_id: "text" } });
  expect(retry).toEqual(first);
  expect(h.prompts).toHaveLength(1);
  const read = { action: "output", task_id: first.task_id };
  expect(await tool(h, read, "read", undefined, "other")).toEqual({ error: "unknown_task" });
  await h.restart();
  expect((await tool(h, { action: "list" })).tasks).toMatchObject([{ task_id: first.task_id, status: "completed" }]);
  expect((await tool(h, { action: "list" }, "read", undefined, "other")).tasks).toEqual([]);
  expect(await tool(h, read)).toEqual(first);
  expect(await tool(h, input)).toEqual(first);
});

test("a model can discover and directly choose an ACP backend without any role or a hardcoded model", async () => {
  const fixture = fileURLToPath(new URL("./acp-fixture.mjs", import.meta.url));
  const backend = "external-demo";
  await using h = await Harness.start(async cwd => ({ version: 1,
    roles: { [backend]: { command: await realpath(process.execPath), args: ["--no-env-file", fixture, join(cwd, "exchange"), "ok"] } } }));
  const list = await tool(h, { action: "list" });
  expect(list.backends).toEqual(["native", backend]);
  expect(JSON.stringify(list)).not.toContain(h.cwd);
  expect(await tool(h, { action: "models", backend })).toMatchObject({ current: "local-default", models: ["local-default", "local/fine"] });
  const call = tool(h, { backend, prompt: "Read only." });
  await (await approval(h))(true);
  expect(await call).toMatchObject({ status: "completed", effective_model: { provider: backend, model_id: "local-default" },
    output: "answer local-default low" });
  expect(h.prompts).toHaveLength(0);
});

test("denials, interruptions, malformed arguments and background cancellation cannot start unapproved work", async () => {
  await using h = await Harness.start();
  const prompt = "Review";
  expect(await tool(h, { backend: "native", category: "quick", prompt })).toEqual({ error: "invalid_arguments" });
  expect(await tool(h, { prompt, confirm: true })).toEqual({ error: "invalid_arguments" });
  expect(await tool(h, { action: "models" })).toEqual({ error: "invalid_arguments" });
  const denied = tool(h, { subagent_type: "explore", prompt });
  await (await approval(h))(false);
  expect(await denied).toMatchObject({ status: "cancelled" });
  const abort = new AbortController();
  const interrupted = tool(h, { prompt }, "call-2", abort.signal);
  await approval(h);
  abort.abort();
  expect(await interrupted).toMatchObject({ status: "cancelled" });
  const task = await tool(h, { prompt, category: "quick", run_in_background: true }, "call-3");
  await approval(h);
  expect(await tool(h, { action: "cancel", task_id: task.task_id })).toMatchObject({ status: "cancelled" });
  expect(await h.status(task.task_id)).toBe("cancelled");
  expect(h.prompts).toHaveLength(0);
  expect(h.children.size).toBe(0);
});
