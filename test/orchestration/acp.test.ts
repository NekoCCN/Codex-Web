import { expect, test } from "bun:test";
import { readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WEB_ACP_RPC } from "../../src/web-acp.ts";
import { record, type WireObject } from "../../src/protocol.ts";
import { Harness, rows, waitFor } from "./harness.ts";

const fixture = fileURLToPath(new URL("./acp-fixture.mjs", import.meta.url));
const role = "external-demo";
const target = { kind: "native", section: "agents", name: "reviewer" };
const bound = { action: "set", ...target, field: "acpBinding", confirm: true,
  value: { backend: role, model: "local/fine", reasoning: "high" } };

async function spec(dir: string, mode: string) {
  return { command: await realpath(process.execPath), args: ["--no-env-file", fixture, join(dir, "exchange"), mode] };
}

function start(mode = "ok", extra: WireObject = {}) {
  return Harness.start(async dir => ({ version: 1, roles: { [role]: await spec(dir, mode) }, ...extra }));
}

async function exchange(h: Harness) {
  const text = await readFile(join(h.cwd, "exchange"), "utf8");
  return text.trim().split("\n").map(row => record(JSON.parse(row)));
}

test("trusted ACP preflight reads grouped options, validates overrides and only prompts for confirmed verification", async () => {
  await using h = await start();
  const result = await h.acp("backends", { action: "list" });
  expect(result).toMatchObject({ manifestConfigured: true, agents: [{ role, enabled: true, managed: true, registered: true }] });
  expect(JSON.stringify(result)).not.toContain(fixture);
  expect(JSON.stringify(result)).not.toContain(h.cwd);
  const models = await h.acp("backends", { action: "models", role });
  expect(models).toMatchObject({ status: "ready", selected: "local-default", supportsModelOverride: true });
  expect(rows(models.models)[1]).toMatchObject({ ref: "acp:external-demo/local/fine", label: "Fine", selectable: true });
  expect(await h.acp("routes", { ...target, action: "probe", backend: role, model: "local/fine" })).toMatchObject({
    supportsModelOverride: true, supportsReasoningOverride: true,
    health: { status: "ready", model: { selected: "local/fine" }, reasoning: { selected: "low" } },
  });
  expect(await h.acp("backends", { action: "set", role, model: "local/fine", confirm: true }))
    .toMatchObject({ managedModel: "local/fine", restartRequired: false });
  expect(await h.acp("backends", { action: "health", role })).toMatchObject({
    health: { verification: "not_run", status: "ready", model: { selected: "local/fine" } },
  });
  expect(await h.extension(WEB_ACP_RPC, { surface: "backends", input: { action: "health", role, verify: true } }))
    .toEqual({ ok: false, code: "invalid_arguments" });
  const preflight = await exchange(h);
  expect(preflight[0]).toMatchObject({ jsonrpc: "2.0", method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
  expect(preflight[1]).toMatchObject({ method: "session/new", params: { cwd: h.cwd, mcpServers: [] } });
  expect(preflight.some(row => row.method === "session/prompt")).toBe(false);
  expect(await h.acp("backends", { action: "health", role, verify: true, confirm: true }))
    .toMatchObject({ health: { status: "ready", verification: "passed" } });
  expect((await exchange(h)).filter(row => row.method === "session/prompt")).toHaveLength(1);
  expect(h.prompts).toHaveLength(0);
});

test("a route can follow the current adapter model with saved Thinking or pin a one-off model", async () => {
  await using h = await start("rotating");
  const value = { backend: role, model: null, reasoning: "high" };
  expect(await h.acp("routes", { ...bound, value })).toMatchObject({ acpBinding: value, changed: true });
  await h.restart();
  const run = { role: "reviewer", source: "acp" };
  await h.dispatch(run);
  await waitFor(async () => (await h.tasks())[0]?.status === "completed");
  expect((await h.tasks())[0]?.effectiveModel).toMatchObject({ modelId: "local/fine", reasoning: "high" });
  const settings = (await exchange(h)).filter(row => row.method === "session/set_config_option");
  expect(settings.map(row => record(row.params).configId)).toEqual(["effort", "effort"]);
  await h.dispatch({ ...run, model: "local-default" });
  await waitFor(async () => (await h.tasks()).filter(row => row.status === "completed").length === 2);
  expect((await h.tasks()).map(task => task.effectiveModel)).toContainEqual(
    expect.objectContaining({ modelId: "local-default", reasoning: "low" }));
  await expect(h.acp("routes", { ...bound, value: { ...value, reasoning: "unsupported" } })).rejects.toThrow("external_model_read_only");
  expect(await h.acp("routes", { action: "show", ...target })).toMatchObject({ acpBinding: value });
});

test("ACP and native tasks run independently, hot binding persists, and disabled or moved routes cannot fall back", async () => {
  await using h = await start();
  const manifest = await readFile(h.env.WEB_ACP_MANIFEST!, "utf8");
  expect(await h.acp("routes", bound)).toMatchObject({ ...target, changed: true, acpBinding: bound.value });
  await h.restart();
  expect(await h.acp("routes", { action: "show", ...target })).toMatchObject({ acpBinding: bound.value, acpBackendEnabled: true });
  expect(h.dispatch({ role: "reviewer", source: "native" })).rejects.toThrow("incompatible_route");
  await Promise.all([h.dispatch({ role: "reviewer", source: "acp" }), h.dispatch({ source: "native" })]);
  await waitFor(async () => h.prompts.length === 1 && (await h.tasks()).some(row => row.status === "completed"));
  expect(h.prompts[0]?.message).not.toContain("answer local/fine high");
  const acp = (await h.tasks()).find(row => row.agent === "reviewer")!;
  expect(acp.effectiveModel).toMatchObject({ provider: role, modelId: "local/fine", reasoning: "high" });
  h.finish(0, "combined");
  await waitFor(async () => (await h.tasks()).every(row => row.status === "completed"));
  expect(JSON.stringify(await h.output(acp.key!))).toContain("answer local/fine high");
  expect(await h.acp("backends", { role, action: "disable", confirm: true })).toMatchObject({ enabled: false });
  expect(h.dispatch({ role: "reviewer", source: "acp" })).rejects.toThrow("backend_disabled");
  expect(h.dispatch({ role })).rejects.toThrow("backend_disabled");
  expect(await h.acp("routes", { ...bound, value: null })).toMatchObject({ changed: true, acpBinding: null });
  expect(h.dispatch({ role: "reviewer", source: "acp" })).rejects.toThrow("incompatible_route");
  expect(h.prompts).toHaveLength(1);
  expect(await readFile(h.env.WEB_ACP_MANIFEST!, "utf8")).toBe(manifest);
  await h.restart();
  expect(rows((await h.acp("backends", { action: "list" })).agents)[0]?.enabled).toBe(false);
  expect(await h.acp("backends", { role, action: "enable", confirm: true })).toMatchObject({ enabled: true });
});

test("ACP matches terminal deltas by call, records silent exits and separates commentary from the answer", async () => {
  await using h = await start("terminal");
  await h.dispatch({ role });
  const id = (await h.tasks())[0]!.key!;
  await waitFor(async () => await h.status(id) === "completed");
  const page = await h.journal(id);
  if (page.status !== "ok") throw new Error("Missing transcript");
  const output = JSON.stringify(page.messages);
  expect(output).toContain("first second");
  expect(output).not.toMatch(/wrong terminal|FAKE_PRIVATE|private raw output/);
  expect(page.messages.filter(row => row.role === "toolResult").map(row => row.toolCallId)).toEqual(["call-1", "silent"]);
  expect(output).toContain("Starting now");
  expect(output.indexOf("Starting now")).toBeLessThan(output.indexOf("toolCall"));
  expect(page.messages.at(-1)).toMatchObject({ role: "assistant", content: "Done" });
});

test("ACP tools require an explicit matching decision, unsupported methods and tool output remain scoped", async () => {
  await using h = await start("interactive");
  await h.dispatch({ role });
  await waitFor(() => h.events.some(row => row.method === "select"));
  const question = h.events.find(row => row.method === "select")!;
  const task = (await h.tasks())[0]!;
  expect(task.status).toBe("paused");
  expect(question.sessionId).toBe("parent");
  expect(question.message).toContain("echo demo");
  expect(question.options).toEqual(["1. allow_once · Allow once", "2. reject_once · No"]);
  expect(await h.extension("omo.task.send", { to: task.key, message: "Check again" })).toEqual({ kind: "queued" });
  const fields = { sessionId: "parent", uiRequestId: question.id, value: "1. allow_once · Allow once" };
  await h.engine.request("extension_ui_response", fields);
  await waitFor(async () => await h.status(task.key!) === "completed");
  const wire = await exchange(h);
  expect(wire.find(row => row.id === "perm")).toMatchObject({
    result: { outcome: { outcome: "selected", optionId: "once" } },
  });
  expect(wire.find(row => row.id === "unsupported")).toMatchObject({ error: { code: -32601 } });
  expect(wire.filter(row => row.method === "session/prompt")).toHaveLength(2);
  const journal = JSON.stringify(await h.journal(task.key!));
  expect(journal).toContain("toolResult");
  expect(journal).toContain("permitted");
  expect(journal).toContain("Check again");
  expect(journal).toContain("answer local-default");
  expect(h.children.size).toBe(0);
});

test("cancelling a paused ACP agent cancels the outstanding permission, sends session/cancel and closes the dialog", async () => {
  await using h = await start("stalled");
  await h.dispatch({ role });
  await waitFor(() => h.events.some(row => row.method === "select"));
  const task = (await h.tasks())[0]!;
  expect(await h.extension("omo.task.cancel", { task_id: task.key })).toEqual({ kind: "cancelled" });
  await waitFor(async () => (await exchange(h)).some(row => row.method === "session/cancel"));
  await waitFor(async () => await h.status(task.key!) === "cancelled");
  expect((await exchange(h)).find(row => row.id === "perm")).toMatchObject({ result: { outcome: { outcome: "cancelled" } } });
  expect(h.events.filter(item => item.type === "extension_ui_resolved")).toHaveLength(1);
  expect(h.engine.augmentState({ sessionId: "parent" }, h.root)).toBe(h.root);
});

test("unknown permission choices and wrong-session requests fail closed without forwarding private fields", async () => {
  for (const mode of ["cross-session", "unsafe", "interactive"]) {
    await using h = await start(mode);
    await h.dispatch({ role });
    if (mode === "interactive") {
      await waitFor(() => h.events.some(row => row.method === "select"));
      await h.engine.request("extension_ui_response", { sessionId: "parent", uiRequestId: h.events.find(row => row.method === "select")!.id,
        value: "unrecognised label" });
    }
    await waitFor(async () => (await h.tasks())[0]?.status === "completed");
    expect(JSON.stringify(h.events)).not.toContain("FAKE_PRIVATE_VALUE");
    expect((await exchange(h)).find(row => row.id === "perm")).toMatchObject({ result: { outcome: { outcome: "cancelled" } } });
  }
});

test("ACP error and auth statuses are explicit and stale model claims never reach a prompt", async () => {
  for (const [mode, status] of [["auth", "auth_required"], ["incompatible", "unsupported"], ["broken", "unavailable"]] as const) {
    await using h = await start(mode);
    const result = await h.acp("backends", { action: "health", role });
    expect(result).toMatchObject({ health: { status } });
    expect(JSON.stringify(result)).not.toContain("/home/secret");
    expect((await exchange(h)).find(row => row.method === "session/prompt")).toBeUndefined();
  }
  for (const [mode, code] of [["mismatch", "external_model_unconfirmed"], ["readonly", "external_model_read_only"]] as const) {
    await using h = await start(mode);
    expect(h.acp("routes", bound)).rejects.toThrow(code);
    await h.dispatch({ role, model: "local/fine" });
    await waitFor(async () => (await h.tasks())[0]?.status === "error");
    expect((await exchange(h)).find(row => row.method === "session/prompt")).toBeUndefined();
    expect(h.prompts).toHaveLength(0);
  }
  await using wrong = await start("bad-nonce");
  expect(await wrong.acp("backends", { role, action: "health", verify: true, confirm: true }))
    .toMatchObject({ health: { verification: "failed" } });
});

test("an explicitly trusted v1 launch module works, malformed or symlinked local manifests cannot launch", async () => {
  await using h = await Harness.start(async dir => {
    const module = join(dir, "local.mjs");
    const launch = await spec(dir, "ok");
    await writeFile(module, "export const protocolVersion=1; export const command=" + JSON.stringify(launch.command) +
      "; export const args=" + JSON.stringify(launch.args) + "; export function buildEnv(){return {}}", { mode: 0o600 });
    return { version: 1, roles: { [role]: module } };
  });
  expect((await h.acp("backends", { action: "models", role })).status).toBe("ready");
  const link = join(h.cwd, "link.json");
  await symlink(h.env.WEB_ACP_MANIFEST!, link);
  h.env.WEB_ACP_MANIFEST = link;
  await h.restart();
  expect(h.acp("backends", { action: "list" })).rejects.toThrow("manifest_unavailable");
  await using bad = await Harness.start(() => ({ version: 1, roles: { [role]: { command: "run-me" } } }));
  expect(bad.acp("backends", { action: "list" })).rejects.toThrow("manifest_unavailable");
});
