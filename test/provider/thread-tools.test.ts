import { expect, test } from "bun:test";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { record, type WireObject } from "../../src/protocol.ts";
import { ThreadTools } from "../../src/provider/thread-tools.ts";
import type { Rpc } from "../../src/provider/rpc.ts";
import { http } from "../codex-http.ts";
import { loopback } from "./loopback.ts";

const real = test.skipIf(!Bun.which("codex"));
const summary = "synthetic local memory\n<em>plain text</em>";
async function tools(remember = false) {
  const f = await loopback();
  try {
    if (remember) {
      await appendFile(join(f.profile, "config.toml"),
        '\n[features]\nmemories=true\n[memories]\nversion="v1"\ngenerate_memories=false\nuse_memories=true\n');
      await mkdir(join(f.profile, "memories"), { recursive: true });
      await writeFile(join(f.profile, "memories", "memory_summary.md"), summary);
    }
    const app = await http(f);
    try {
      const session = record((await app.api("sessions", { cwd: f.cwd })).session);
      const base = "sessions/" + session.id;
      const path = base + "/thread-tools";
      const run = (body: WireObject, status?: number) => app.api(path, body, status);
      async function send(message: string) {
        const reply = message + " received";
        f.replies.push(reply);
        await app.api(base + "/actions", { action: "prompt", message, clientMessageId: crypto.randomUUID() });
        for (let i = 0; i < 150; i++) {
          const current = await app.api(base);
          if (!record(current.state).isStreaming && JSON.stringify(current.messages).includes(reply)) return current.messages;
          await Bun.sleep(40);
        }
        throw new Error("No baseline reply");
      }
      return { f, app, base, path, run, send, async [Symbol.asyncDispose]() { await app.stop(); await f.close(); } };
    } catch (error) { await app.stop(); throw error; }
  } catch (error) { await f.close(); throw error; }
}

test("connection views allow only local RPC methods and public fields", async () => {
  const calls: unknown[] = [];
  let status = "connected", coverage = "ready";
  const rpc = { async request(method: string, input: unknown) {
    calls.push([method, input]);
    if (method === "remoteControl/status/read") return { status, serverName: "hidden", installationId: "hidden", environmentId: "hidden" };
    if (method === "thread/realtime/listVoices") return { voices: {
      v1: ["cove", "hidden", "cove"], v2: ["marin"], defaultV1: "cove", defaultV2: "hidden", previewUrl: "hidden",
    } };
    if (method === "thread/realtime/list" && coverage !== "error") return { coverage, data: [{ item: "hidden" }], nextCursor: "hidden" };
    throw new Error("hidden");
  } };
  const tools = new ThreadTools(rpc as unknown as Rpc, "current");
  const remote = () => tools.inspect({ action: "remote-status" }, 0);
  const voice = () => tools.inspect({ action: "voice-status" }, 0);
  expect(await remote()).toEqual({ status });
  const groups = [{ version: "V1", names: ["cove"], preferred: "cove" }, { version: "V2", names: ["marin"], preferred: undefined }];
  expect(await voice()).toEqual({ groups, history: "present" });
  expect(calls).toEqual([["remoteControl/status/read", {}], ["thread/realtime/listVoices", {}],
    ["thread/realtime/list", { threadId: "current", limit: 1 }]]);
  status = "hidden";
  await expect(remote()).rejects.toMatchObject({ code: "invalid_engine_reply" });
  coverage = "pending";
  expect(await voice()).toEqual({ groups, history: "pending" });
  coverage = "error";
  expect(await voice()).toEqual({ groups, history: "unavailable" });
});

real("native remote and voice status stay local and do not change the session", async () => {
  await using ctx = await tools();
  const { app, f, run } = ctx;
  const before = (await app.api(ctx.base)).messages;
  expect(await run({ action: "remote-status" })).toEqual({ status: "disabled" });
  const { groups, history } = await run({ action: "voice-status" });
  expect(groups).toMatchObject([{ version: "V1", preferred: "cove" }, { version: "V2", preferred: "marin" }, { version: "V3" }]);
  expect(history).toBe("empty");
  for (const body of [
    { action: "remote-enable" }, { action: "remote-status", enabled: true }, { action: "remote-status", environmentId: "secret" },
    { action: "voice-status", threadId: "another" }, { action: "voice-status", voice: "marin" }, { action: "voice-settings" },
  ]) await run(body, 400);
  expect(await run({ action: "remote-status" })).toEqual({ status: "disabled" });
  expect((await app.api(ctx.base)).messages).toEqual(before);
  expect(f.requests).toHaveLength(0);
}, 25_000);

real("memory status is separate from the loaded thread's explicitly confirmed summary", async () => {
  await using ctx = await tools(true);
  const { app, f, run, path } = ctx;
  const before = (await app.api(ctx.base)).messages;
  const status = await run({ action: "memory-status" });
  expect(status).toEqual({ v2Ready: false, v2ConsolidatedThreads: 0 });
  const read = { action: "memory-read", confirmed: true };
  expect(await run(read)).toEqual({ summary, truncated: false });
  await app.api(path, undefined, 405);
  await app.api(path + "?threadId=1", read, 400);
  for (const body of [{ action: "memory-reset" }, { action: "memory-read" }, { ...read, confirmed: false },
    { ...read, threadId: "anything" }, { ...read, path: f.profile }, { action: "memory-status", minConsolidatedThreads: 1 }]) {
    await run(body, 400);
  }
  for (const body of [read, { action: "prepare" }, { action: "memory-status" }, { action: "voice-status" }, { action: "remote-status" }]) {
    const response = await fetch(new URL("/api/" + path, app.url), {
      method: "POST", body: JSON.stringify(body),
      headers: { Origin: app.url.origin, "Content-Type": "application/json", "X-OmO-Token": String(app.bootstrap.token), "X-Real-IP": "127.0.0.1" },
    });
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain(summary);
  }
  expect(JSON.stringify(await app.api(ctx.base + "/provider"))).not.toContain("synthetic local memory");
  // Codex can independently schedule consolidation when the memory feature is enabled.
  expect((await app.api(ctx.base)).messages).toEqual(before);
}, 25_000);

real("a side question uses prior context, adds no turn and never silently retries or executes a model tool", async () => {
  await using ctx = await tools();
  const { f, app, base, run, send } = ctx;
  expect(await run({ action: "memory-read", confirmed: true })).toEqual({ summary: null });
  expect((await run({ action: "prepare" }, 409)).code).toBe("sample_no_turn");
  const before = await send("baseline");
  const { ticket } = await run({ action: "prepare" });
  const input = { action: "sample", ticket, prompt: "private side question", confirmed: true };
  for (const body of [{ ...input, confirmed: false }, { ...input, prompt: "" }, { ...input, prompt: "x".repeat(8193) },
    { ...input, expectedTurnId: "spoof" }, { ...input, model: "other" }, { ...input, stream: true }, { action: "cancel", requestId: "web-1" }]) {
    await run(body, 400);
  }
  const other = record((await app.api("sessions", { cwd: f.cwd })).session);
  await app.api("sessions/" + other.id + "/thread-tools", input, 409);
  expect(f.requests).toHaveLength(1);
  f.replies.push("side answer");
  expect(await run(input)).toEqual({ text: "side answer", inputTokens: 100, outputTokens: 12, cachedInputTokens: 20, truncated: false });
  expect(JSON.stringify(f.requests[1].input)).toContain("baseline received");
  expect(JSON.stringify(f.requests[1].input)).toContain(input.prompt);
  expect((await app.api(base)).messages).toEqual(before);
  expect((await run(input, 409)).code).toBe("sample_stale");
  expect(f.requests).toHaveLength(2);
  f.replies.push({ tool: "send_file", args: { path: "nothing" } });
  const tool = await run({ ...input, ticket: (await run({ action: "prepare" })).ticket });
  expect(tool.text).toBeNull();
  expect(JSON.stringify(f.requests[2].input)).not.toContain("side answer");
  expect(f.bridgeRequests).toHaveLength(0);
  expect((await app.api(base)).messages).toEqual(before);
  const stale = await run({ action: "prepare" });
  await send("ordinary next turn");
  expect(JSON.stringify(f.requests.at(-1)?.input)).not.toContain(input.prompt);
  expect((await run({ ...input, ticket: stale.ticket }, 409)).code).toBe("sample_stale");
  expect(f.requests).toHaveLength(4);
}, 30_000);

real("a side question cancels its own sample by an opaque ticket without interrupting the conversation", async () => {
  await using ctx = await tools();
  const { f, app, base, run, send } = ctx;
  const before = await send("before cancellation");
  const prepared = await run({ action: "prepare" });
  expect(await run({ action: "cancel", ticket: prepared.ticket })).toEqual({ cancelled: true });
  const { ticket } = await run({ action: "prepare" });
  const wait = Promise.withResolvers<string>();
  f.replies.push(wait.promise);
  const started = f.next("request");
  const pending = run({ action: "sample", prompt: "cancel next", confirmed: true, ticket });
  try {
    await started;
    await run({ action: "prepare" }, 409);
    await run({ action: "cancel", ticket: crypto.randomUUID() }, 409);
    expect(await run({ action: "cancel", ticket })).toEqual({ cancelled: true });
    expect(await pending).toEqual({ cancelled: true });
  } finally { wait.resolve("late output"); }
  expect((await app.api(base)).messages).toEqual(before);
  await run({ action: "cancel", ticket }, 409);
  await send("after cancellation");
  expect(f.requests).toHaveLength(3);
}, 30_000);
