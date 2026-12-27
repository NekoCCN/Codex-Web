import { expect, test } from "bun:test";
import { invocationFor, projectCommands } from "../../src/commands.ts";
import { actions, array, record, type WireObject } from "../../src/protocol.ts";
import { commandToken } from "../../src/web/command-completion.ts";
import { Resources } from "../../src/provider/resources.ts";
import { Rpc } from "../../src/provider/rpc.ts";
import { http } from "../codex-http.ts";
import { loopback } from "./loopback.ts";
import { setupResources } from "./resources-fixture.ts";

const native = test.skipIf(!Bun.which("codex"));
const first = (view: WireObject) => record(array(view.items)[0]);

native("Real MCP metadata, plugin details, thread-only plugin selection and direct-local guards over HTTP", async () => {
  const f = await loopback();
  try {
    const { config, path } = await setupResources(f);
    const app = await http(f);
    try {
      const create = async () => "sessions/" + record((await app.api("sessions", { cwd: f.cwd })).session).id + "/provider-actions";
      const a = await create(), b = await create();
      for (const kind of ["experimental", "profiles", "providers", "layers"]) {
        const result = await app.api(a, { action: "resources", kind });
        expect(array(result.items).length, kind).toBeGreaterThan(0);
        expect(JSON.stringify(result)).not.toContain(f.root);
        expect(JSON.stringify(result)).not.toMatch(/credentialFile|baseUrl|local-only|apiKey|127\.0\.0\.1/);
        if (kind === "layers") {
          expect(array(result.items).map(record)).toContainEqual(expect.objectContaining({
            name: "user", enabled: true, description: expect.stringContaining("model_provider"),
          }));
          expect(JSON.stringify(result)).not.toMatch(/PRIVATE_FIXTURE|local_mock|gpt-5|loopback|config\.toml/);
        }
        if (kind === "providers") expect(array(result.items).map(record).some(item => item.preferred)).toBe(true);
      }
      const selector = { action: "resources", kind: "plugins" };
      const lookup = async (key: string) => first(await app.api(key, selector));
      const plugin = await lookup(a);
      expect(plugin).toMatchObject({ name: "fixture", version: "1.0.0", enabled: true, sessionDisabled: false });
      const { id } = plugin;
      expect(id).toMatch(/^[a-f0-9]{64}$/u);
      expect((await lookup(b)).id).not.toBe(id);
      const details = await app.api(a, { action: "plugin_read", id });
      expect(details).toMatchObject({ name: "fixture", skills: ["fixture:demo"], description: "Local test", truncated: false });
      await app.api(b, { action: "plugin_read", id }, 409);
      await app.api(a, { action: "plugin_read", id: "fixture@local" }, 400);
      await app.api(a, { ...selector, directLocal: true }, 400);
      const mcp = await app.api(a, { action: "resources", kind: "mcp" });
      expect(first(mcp)).toMatchObject({ name: "local_mock", status: "connected", authStatus: "unsupported",
        tools: [{ name: "lookup_demo", description: "Find a test record" }],
        resources: [{ name: "Demo data", mimeType: "text/plain" }, { name: "Demo template", template: true }], truncated: false });
      expect(JSON.stringify([mcp, details, plugin])).not.toMatch(/PRIVATE_FIXTURE|test:\/\/|fixture@local|inputSchema|marketplacePath/u);
      expect(JSON.stringify([mcp, details, plugin])).not.toContain(f.root);
      expect(await app.api(a, { action: "resources", kind: "apps" })).toEqual({ items: [], truncated: false });
      const toggle = { action: "plugin_toggle", id, enabled: false };
      const proxied = async (input: WireObject) => fetch(new URL("/api/" + a, app.url), {
        method: "POST", headers: { "Content-Type": "application/json", Origin: app.url.origin,
          "X-OmO-Token": String(app.bootstrap.token), Forwarded: "for=127.0.0.1" }, body: JSON.stringify(input),
      });
      expect(first(record(await (await proxied(selector)).json())).sessionDisabled).toBeUndefined();
      expect((await proxied(toggle)).status).toBe(403);
      await app.api(b, toggle, 409);
      expect(await app.api(a, toggle)).toEqual({ ok: true });
      expect((await lookup(a)).sessionDisabled).toBe(true);
      await app.api(a.replace("provider-actions", "actions"), { action: "command", invocation: "$fixture:demo" }, 400);
      expect((await lookup(b)).sessionDisabled).toBe(false);
      await app.api(a, toggle, 409);
      expect(await app.api(a, { ...toggle, enabled: true })).toEqual({ ok: true });
      expect((await lookup(a)).sessionDisabled).toBe(false);
      expect(await Bun.file(path).text()).toBe(config);
      expect(f.requests).toHaveLength(0);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 30_000);

test.skipIf(!Bun.which("codex") || process.platform === "win32")("Shared Codex can inspect installed plugins but cannot change their selection", async () => {
  const f = await loopback();
  try {
    await setupResources(f);
    await f.share();
    const s = await f.open();
    const plugin = first(await s.request("provider_action", { action: "resources", kind: "plugins", directLocal: true }));
    expect(plugin.name).toBe("fixture");
    expect(plugin.sessionDisabled).toBeUndefined();
    await expect(s.request("provider_action", {
      action: "plugin_toggle", id: plugin.id, enabled: false, directLocal: true,
    })).rejects.toMatchObject({ code: "local_only" });
    // Changes made by the native owner still reach the read-only plugin list.
    const owner = new Rpc(f.command, f.cwd, f.env, () => {}, () => {});
    try {
      await owner.request("initialize", { clientInfo: { name: "test_owner", version: "1" }, capabilities: { experimentalApi: true } });
      owner.send({ method: "initialized" });
      const threadId = s.state.sessionId;
      await owner.request("thread/resume", { threadId, excludeTurns: true });
      expect(JSON.stringify((await s.request("get_commands")).commands)).toContain("fixture:demo");
      const update = f.next("model_changed");
      await owner.request("thread/settings/update", { threadId, disabledPluginIds: ["fixture@local"] });
      await update;
      expect(JSON.stringify((await s.request("get_commands")).commands)).not.toContain("fixture:demo");
      expect((await s.request("provider_options")).plugins).toContainEqual({ name: "fixture", enabled: false });
    } finally { await owner.stop(); }
  } finally { await f.close(); }
}, 25_000);

test("Resource projections cap counts and bytes, omit credentials, and report unavailable or changed plugins", async () => {
  const sensitive = "PRIVATE_FIXTURE_VALUE";
  const tool = { description: "token=" + sensitive, inputSchema: { password: sensitive } };
  const mcp = { name: "server", runtimeStatus: "connected", httpUrl: "https://example.invalid/" + sensitive,
    resources: [{ name: "first", uri: sensitive, description: "Bearer " + sensitive }],
    tools: Object.fromEntries(Array.from({ length: 60 }, (_, i) => ["tool" + i, tool])) };
  const item = { id: "test@fixture", name: "test", installed: true, enabled: false, interface: { shortDescription: "https://private.test/" + sensitive } };
  const rpc = { request: async (method: string) => {
    if (method === "mcpServerStatus/list") return { data: Array.from({ length: 90 }, () => mcp) };
    if (method === "app/list") return { data: [{ id: "a", name: "service", installUrl: sensitive,
      description: "/home/private/" + sensitive, isEnabled: true, isAccessible: false }] };
    if (method === "app/installed") return { apps: [{ id: "a" }] };
    if (method === "plugin/installed") return { marketplaces: [{ name: "fixture", plugins: [item] }] };
    if (method === "plugin/read") return { plugin: { summary: { id: "new-id" }, path: sensitive } };
    throw new Error("Unexpected RPC method");
  } } as unknown as Rpc;
  const resources = new Resources(rpc, "thread", "/work");
  const catalog = await resources.list("mcp");
  expect(catalog.truncated).toBe(true);
  expect(catalog.items.length).toBeLessThanOrEqual(64);
  expect(first(catalog).truncated).toBe(true);
  expect(first(catalog).tools).toHaveLength(40);
  expect(Buffer.byteLength(JSON.stringify(catalog))).toBeLessThan(200_000);
  const apps = await resources.list("apps");
  expect(first(apps)).toMatchObject({ name: "service", installed: true, enabled: true, accessible: false });
  const plugin = first(await resources.list("plugins", []));
  expect(plugin.sessionDisabled).toBeUndefined();
  await expect(resources.toggle(String(plugin.id), true, [])).rejects.toMatchObject({ code: "plugin_unavailable" });
  await expect(resources.read(String(plugin.id))).rejects.toMatchObject({ code: "plugin_unavailable" });
  expect(JSON.stringify([apps, catalog, plugin])).not.toContain(sensitive);
});

test("Only a complete one-level plugin namespace is accepted as a registered skill", () => {
  for (const name of ["fixture:demo", "plugin_one:skill-two", "a".repeat(64) + ":" + "s".repeat(64)]) {
    expect(invocationFor("skill:" + name, "skill")).toBe("$" + name);
    for (const token of ["$" + name, "/skill:" + name]) {
      expect(commandToken.test(token)).toBe(true);
      expect(actions.safeParse({ action: "command", invocation: token }).success).toBe(true);
    }
  }
  for (const bad of [":demo", "fixture:", "a:b:c", "x::x", "../file:name", "a".repeat(65) + ":demo", "x:bad name"]) {
    expect(invocationFor("skill:" + bad, "skill")).toBeUndefined();
    expect(commandToken.test("$" + bad)).toBe(false);
  }
});

native("Namespaced skills resolve through real plugin paths and remain disabled after a native cold restart", async () => {
  const f = await loopback();
  try {
    await setupResources(f);
    const s = await f.open();
    const selector = { action: "resources", kind: "plugins", directLocal: true };
    const plugin = first(await s.request("provider_action", selector));
    const skills = projectCommands((await s.request("get_commands")).commands);
    expect(skills.some(row => row.invocation === "$fixture:demo")).toBe(true);
    expect(JSON.stringify(skills)).not.toContain(f.profile);
    const end = f.next("agent_settled");
    await s.request("prompt", { message: "$fixture:demo use the skill" });
    await end;
    expect(JSON.stringify(f.requests[0].input)).toContain("<name>fixture:demo</name>");
    await s.request("provider_action", { action: "plugin_toggle", directLocal: true, id: plugin.id, enabled: false });
    expect(JSON.stringify((await s.request("get_commands")).commands)).not.toContain("fixture:demo");
    await f.stop();
    const resumed = await f.open({ sessionPath: s.state.sessionFile });
    const refreshed = first(await resumed.request("provider_action", selector));
    expect(refreshed.id).not.toBe(plugin.id);
    expect(refreshed.sessionDisabled).toBe(true);
    expect(JSON.stringify((await resumed.request("get_commands")).commands)).not.toContain("fixture:demo");
    expect(array((await resumed.request("provider_options")).skills).map(record).find(row => row.name === "fixture:demo")?.enabled).toBe(false);
  } finally { await f.close(); }
}, 25_000);
