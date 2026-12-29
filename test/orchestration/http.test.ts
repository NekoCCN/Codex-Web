import { expect, test } from "bun:test";
import { realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { record, type WireObject } from "../../src/protocol.ts";
import { startApp } from "../../src/server.ts";
import { loopback } from "../provider/loopback.ts";
import { rows } from "./harness.ts";

const pi = (await Bun.file(new URL("../../package.json", import.meta.url)).json()).name === "another-pi-web";
const cli = pi ? "pi" : "codex";

async function workbench() {
  // The provider fixture supplies a fresh HOME, a new CLI profile, and only a
  // local model endpoint. Never inherit the user's model, login or ACP config.
  const f = await loopback();
  const manifest = join(f.root, "manifest.json");
  const fixture = fileURLToPath(new URL("./acp-fixture.mjs", import.meta.url));
  await writeFile(manifest, JSON.stringify({ version: 1, roles: {
    "external-demo": { command: await realpath(process.execPath), args: ["--no-env-file", fixture, join(f.root, "exchange"), "interactive"] },
  } }), { mode: 0o600 });
  const app = await startApp({ dataDir: join(f.root, "workbench"), workspaces: [f.cwd], port: 0, cliAgentDir: f.profile,
    engineCommand: pi ? [f.command[0], "--mode", "rpc", "--no-approve"] : f.command, nativeProvider: true,
    nativeEnv: f.env, webEnv: { [pi ? "ANOTHER_PI_WEB_ACP_MANIFEST" : "CODEX_WEB_ACP_MANIFEST"]: manifest },
  }).catch(async error => { await f.close(); throw error; });
  let token = "";
  async function api(path: string, body?: WireObject) {
    const response = await fetch(new URL("/api/" + path, app.url), { signal: AbortSignal.timeout(12_000),
      ...(body && { method: "POST", body: JSON.stringify(body),
        headers: { Origin: app.url.origin, "Content-Type": "application/json", "X-OmO-Token": token } }),
    });
    const value = record(await response.json());
    if (!response.ok) throw new Error(path + " returned HTTP " + response.status + " " + JSON.stringify(value));
    return value;
  }
  async function until(path: string, ready: (data: WireObject) => boolean) {
    const deadline = Date.now() + 12_000;
    for (;;) {
      const data = await api(path);
      if (ready(data)) return data;
      if (Date.now() >= deadline) throw new Error("Missing state: " + path + " " + JSON.stringify(data).slice(0, 1500));
      await Bun.sleep(50);
    }
  }
  const close = async () => { await app.stop(); await f.close(); };
  try {
    const boot = await api("bootstrap");
    token = String(boot.token);
    expect(boot.provider).toBe(cli);
    const { session } = await api("sessions", { cwd: f.cwd });
    const path = "sessions/" + String(record(session).id);
    const runtime = path + "/native-runtime";
    return { f, api, until, path, runtime, [Symbol.asyncDispose]: close };
  } catch (error) { await close(); throw error; }
}

const testCli = test.skipIf(!Bun.which(cli));
const tasks = (data: WireObject) => rows(record(data.tasks).rows);

testCli("HTTP child prompts use the parent's Codex mode, approval and restricted sandbox", async () => {
  await using app = await workbench();
  const { f, api, until, path, runtime } = app;
  await api(path + "/provider-settings", { mode: "plan", sandbox: "workspaceWrite", approvalPolicy: "untrusted" });
  await api(path + "/acp", { surface: "agent", input: {
    requestId: crypto.randomUUID(), role: "explore", source: "native", prompt: "Inspect only",
  } });
  await until(runtime, data => tasks(data).some(row => row.status === "completed"));
  const content = rows(f.requests[0]?.input).flatMap(message => rows(message.content).map(row => row.text)).join("\n");
  expect(content).toContain("<collaboration_mode># Plan Mode");
  expect(content).toContain("unless-trusted");
  expect(content).toContain('<entry access="write"><path>' + f.cwd + '</path>');
  expect(content).not.toContain('<entry access="write"><path>/tmp</path>');
}, 20_000);

testCli("HTTP runs parallel CLI sessions, isolates results, projects transcripts and cancels a live child", async () => {
  await using app = await workbench();
  const { f, api, until, path, runtime } = app;
  const request = (surface: string, input: WireObject) => api(path + "/acp", { surface, input });
  const target = { action: "create", section: "agents", name: "local-inspect", description: "Inspect this fixture", confirm: true };
  expect(await request("routes", target)).toMatchObject({ ok: true, result: { changed: true } });
  const first = Promise.withResolvers<string>();
  const definition = { requestId: crypto.randomUUID(), source: "native", role: target.name, prompt: "Inspect" };
  try {
    const started = f.next("request");
    f.replies.push(first.promise, "final-result");
    expect(await request("agent", definition)).toMatchObject({ ok: true, result: { accepted: true } });
    await started;
    expect(await request("agent", { role: "reviewer", source: "native", requestId: crypto.randomUUID(), prompt: "Review" }))
      .toMatchObject({ ok: true, result: { accepted: true } });
    const parallel = await until(runtime, data => tasks(data).some(row => row.status === "completed"));
    expect(tasks(parallel).map(row => row.status)).toEqual(["running", "completed"]);
  } finally { first.resolve("inspection-result"); }
  const summary = await until(runtime, data => tasks(data).length === 2 &&
    tasks(data).every(item => !["pending", "running", "paused"].includes(String(item.status))));
  expect(tasks(summary).map(row => row.status)).toEqual(["completed", "completed"]);
  expect(summary.childTranscript).toBe(true);
  expect(f.requests).toHaveLength(2);
  expect(JSON.stringify(f.requests[0])).toContain("Inspect this fixture");
  expect(JSON.stringify(f.requests[1])).not.toContain("Inspect this fixture");
  expect(JSON.stringify(await api(path))).not.toContain("final-result");
  expect(rows((await api("sessions")).sessions)).toHaveLength(1);
  const key = tasks(summary).find(item => item.agent === "reviewer")?.key;
  expect(key).toMatch(/^[a-f0-9]{64}$/u);
  expect(JSON.stringify(await api(runtime + "/task/" + key + "/output"))).toContain("final-result");
  const journal = await api(runtime + "/task/" + key + "/transcript");
  expect(journal.status).toBe("ok");
  expect(JSON.stringify(journal)).toContain("final-result");
  expect(JSON.stringify(journal)).not.toContain("inspection-result");
  expect(await request("agent", definition)).toMatchObject({ ok: true });
  expect(f.requests).toHaveLength(2);

  const hold = Promise.withResolvers<string>();
  f.replies.push(hold.promise);
  try {
    const received = f.next("request");
    expect(await request("agent", { role: "explore", source: "native", prompt: "Wait here", requestId: crypto.randomUUID() }))
      .toMatchObject({ ok: true });
    await received;
    const current = await until(runtime, data => tasks(data).some(item => item.status === "running"));
    const running = tasks(current).find(item => item.status === "running")!;
    const cancel = await api(path + "/background/actions", { action: "cancel", key: running.key, reason: "fixture" });
    expect(cancel).toMatchObject({ action: "cancel", key: running.key, kind: "cancelled" });
    await until(runtime, data => tasks(data).some(item => item.key === running.key && item.status === "cancelled"));
    expect(f.requests).toHaveLength(3);
  } finally { hold.resolve("cancelled"); }
}, 45_000);

testCli("HTTP rehydrates ACP permission on the parent session and keeps provider conversation untouched", async () => {
  await using app = await workbench();
  const { f, api, until, path, runtime } = app;
  const accepted = await api(path + "/acp", {
    surface: "agent", input: { role: "external-demo", prompt: "Ask for permission", requestId: crypto.randomUUID() },
  });
  expect(accepted).toMatchObject({ ok: true });
  const current = await until(runtime, data => tasks(data).some(item => item.status === "paused"));
  const transcript = runtime + "/task/" + tasks(current)[0]?.key + "/transcript";
  expect(await api(transcript)).toMatchObject({ live: { tools: [{ id: "call-1", output: "awaiting approval" }] } });
  const snapshot = await api(path);
  expect(JSON.stringify(snapshot)).toContain("echo demo");
  const pending = rows(record(snapshot.state).pendingDialogs)[0]!;
  expect(pending).toMatchObject({ method: "select" });
  await api(path + "/actions", { action: "answer", requestId: pending.id, value: "1. allow_once · Allow once" });
  await until(runtime, data => tasks(data).some(item => item.status === "completed"));
  const completed = await api(transcript);
  expect(completed.live).toBeUndefined();
  expect(JSON.stringify(completed)).toContain("permitted");
  expect(JSON.stringify(completed)).not.toContain("awaiting approval");
  expect(f.requests).toHaveLength(0);
  expect(JSON.stringify(await api(path))).not.toContain("echo demo");
}, 30_000);
