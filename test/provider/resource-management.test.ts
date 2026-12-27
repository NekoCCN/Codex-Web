import { expect, test } from "bun:test";
import { appendFile, rename, symlink } from "node:fs/promises";
import { join } from "node:path";
import { array, record, type WireObject } from "../../src/protocol.ts";
import { McpLogin, validAuthorization } from "../../src/provider/mcp-access.ts";
import { Diagnostics } from "../../src/provider/diagnostics.ts";
import { Resources } from "../../src/provider/resources.ts";
import type { Rpc } from "../../src/provider/rpc.ts";
import { http } from "../codex-http.ts";
import { loopback } from "./loopback.ts";
import { addLocalPlugin, addPreviewServer, addProjectMarket, addSettings, localOAuth } from "./management-fixture.ts";
import { setupResources } from "./resources-fixture.ts";

const native = test.skipIf(!Bun.which("codex"));
type App = Awaited<ReturnType<typeof http>>;
async function connect(app: App, cwd: string) {
  const id = record((await app.api("sessions", { cwd })).session).id;
  const path = "sessions/" + id + "/provider-actions";
  const run = (input: WireObject, status?: number) => app.api(path, input, status);
  const forwarded = async (input: WireObject, expected = 403) => {
    const response = await fetch(new URL("/api/" + path, app.url), { method: "POST", body: JSON.stringify(input),
      headers: { Origin: app.url.origin, "Content-Type": "application/json", "X-OmO-Token": String(app.bootstrap.token), "X-Forwarded-For": "127.0.0.1" } });
    expect(response.status, String(input.action)).toBe(expected);
    return record(await response.json());
  };
  const find = async (kind: string, name: string) => {
    const result = await run({ action: "resources", kind });
    const row = array(result.items).map(record).find(item => item.name === name);
    if (!row) throw new Error("Missing " + name);
    return row;
  };
  const plugin = async (operation: string, marketplace = false, name = "demo") => {
    const row = await find(marketplace ? "marketplace" : "plugins", name);
    const { id } = row;
    const read = { action: "plugin_read", id, marketplace };
    const details = await run(read);
    const write = { action: "plugin_manage", id, marketplace, revision: details.revision, operation, confirmProfile: true };
    return { row, read, details, write };
  };
  return { run, forwarded, find, plugin };
}

native("Native startup and per-thread warnings, diagnostics, hook trust and default-provider capabilities are projected safely", async () => {
  const f = await loopback();
  try {
    await addSettings(f);
    const app = await http(f);
    try {
      const a = await connect(app, f.cwd);
      const hooks = await a.run({ action: "resources", kind: "hooks" });
      const expected = { source: "user", name: "preToolUse", handler: "command", enabled: true, managed: false,
        trust: "untrusted", hasMatcher: true, timeout: 9 };
      expect(record(array(hooks.items)[0])).toMatchObject(expected);
      expect(record(array(record(hooks.configured).items)[0])).toMatchObject(expected);
      expect(hooks.recent).toEqual([]);
      const input = { action: "resources", kind: "warnings" };
      const warnings = await a.run(input);
      const notices = array(warnings.items).map(record);
      expect(notices.some(row => row.name === "configWarning" && row.scope === "server")).toBe(true);
      expect(notices.some(row => row.name === "warning" && row.scope === "thread")).toBe(true);
      expect(notices.some(row => String(row.description).includes("unrecognized configuration setting"))).toBe(true);
      expect(record(warnings.server).threads).toBeGreaterThan(0);
      const proxied = await a.forwarded(input, 200);
      expect(proxied.server).toBeUndefined();
      expect(array(proxied.items).map(record).every(row => row.description === undefined)).toBe(true);
      const preferred = await a.find("providers", "Local fixture");
      expect(preferred).toMatchObject({ preferred: true, active: true, auth: "none", canEdit: true });
      expect(typeof preferred.imageGeneration).toBe("boolean");
      expect(typeof preferred.webSearch).toBe("boolean");
      expect(JSON.stringify([hooks, warnings, preferred])).not.toMatch(/PRIVATE_FIXTURE|127\.0\.0\.1|currentHash|envKey|unused_setting|config\.toml|Bash/u);
      expect(JSON.stringify([hooks, warnings, preferred])).not.toContain(f.root);
      expect(f.requests).toHaveLength(0);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 25_000);

native("Provider selection verifies the gateway and profile before changing the native default, leaving current threads intact", async () => {
  const f = await loopback();
  try {
    const { file, config } = await addSettings(f);
    const app = await http(f);
    try {
      const a = await connect(app, f.cwd), b = await connect(app, f.cwd);
      async function choose(name: string) {
        const row = await a.find("providers", name);
        expect(row.id).toMatch(/^[a-f0-9]{64}$/u);
        const read = { action: "provider_review", id: row.id };
        const preview = await a.run(read);
        expect(preview.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
        expect(preview.name).toBe(name);
        const write = { action: "provider_default", id: row.id, revision: preview.revision, confirmProfile: true };
        return { read, write };
      }
      const target = await choose("Second fixture");
      await a.forwarded(target.read);
      await a.forwarded(target.write);
      await b.run(target.write, 409);
      await a.run({ ...target.write, confirmProfile: false }, 400);
      await a.run({ ...target.write, providerId: "secondary" }, 400);
      await a.run({ ...target.write, revision: "f".repeat(64) }, 409);
      expect(await Bun.file(file).text()).toBe(config);
      await appendFile(file, "\n# External edit\n");
      await a.run(target.write, 409);
      expect(await a.run((await choose("Second fixture")).write)).toEqual({ ok: true });
      expect(await a.find("providers", "Second fixture")).toMatchObject({ preferred: true, active: false });
      expect(await a.find("providers", "Local fixture")).toMatchObject({ preferred: false, active: true });
      const fresh = await connect(app, f.cwd);
      expect(await fresh.find("providers", "Second fixture")).toMatchObject({ preferred: true, active: true });
      expect(await a.run((await choose("Local fixture")).write)).toEqual({ ok: true });
      expect(await Bun.file(file).text()).toContain('model_provider = "loopback"');
      expect(f.requests).toHaveLength(0);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 25_000);

native("Runtime feature switches are allowlisted, session-bound and leave user configuration unchanged", async () => {
  const f = await loopback();
  try {
    const { file, config } = await addSettings(f);
    const app = await http(f);
    try {
      const a = await connect(app, f.cwd), b = await connect(app, f.cwd);
      const query = { action: "resources", kind: "experimental" };
      const rows = array((await a.run(query)).items).map(record);
      expect(rows.filter(row => row.id).map(row => row.key).sort()).toEqual(["mentions_v2", "tool_suggest"]);
      const proxy = await a.forwarded(query, 200);
      expect(array(proxy.items).map(record).some(row => row.id)).toBe(false);
      const item = await a.find("experimental", "mentions_v2");
      const toggle = { action: "experimental_toggle", id: item.id, enabled: !item.enabled, confirmRuntime: true };
      await a.forwarded(toggle);
      await a.run({ ...toggle, confirmRuntime: undefined }, 400);
      await a.run({ ...toggle, key: "remote_control" }, 400);
      await b.run(toggle, 409);
      expect(await a.run(toggle)).toEqual({ ok: true });
      await a.run(toggle, 409);
      const other = await b.find("experimental", "mentions_v2");
      expect(other.enabled).toBe(!item.enabled);
      expect(await b.run({ ...toggle, id: other.id, enabled: item.enabled })).toEqual({ ok: true });
      expect((await a.find("experimental", "mentions_v2")).enabled).toBe(item.enabled);
      expect(await Bun.file(file).text()).toBe(config);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 25_000);

native("Managed services keep existing session controls but withhold new profile and runtime operations", async () => {
  const f = await loopback();
  try {
    f.env.CODEX_WEB_MANAGED_SERVICE = "1";
    await setupResources(f);
    await addLocalPlugin(f);
    const app = await http(f);
    try {
      const a = await connect(app, f.cwd);
      expect((await a.find("plugins", "fixture")).sessionDisabled).toBe(false);
      expect((await a.plugin("install", true)).details.revision).toBeUndefined();
      expect((await a.find("mcp", "local_mock")).id).toBeUndefined();
      expect((await a.find("experimental", "tool_suggest")).id).toBeUndefined();
      const id = "f".repeat(64);
      await a.run({ action: "experimental_toggle", id, enabled: false, confirmRuntime: true }, 403);
      await a.run({ action: "provider_review", id }, 403);
      await a.run({ action: "plugin_manage", id, marketplace: true, revision: id, operation: "install", confirmProfile: true }, 403);
      await a.run({ action: "mcp_toggle", id, enabled: true, confirmProfile: true }, 403);
      await a.run({ action: "mcp_login", id, confirmProfile: true }, 403);
      await a.run({ action: "mcp_resource_read", id, confirmRead: true }, 403);
      await a.run({ action: "marketplace_sources" }, 403);
      await a.run({ action: "marketplace_change", id, operation: "add", confirmProfile: true }, 403);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 25_000);

test("Native warning and hook histories isolate threads, cap entries and omit paths, tokens and command output", async () => {
  const rpc = { request: async (method: string) => method === "hooks/list" ? { data: [{ cwd: "/work", hooks: [], warnings: [], errors: [] }] } : {} } as unknown as Rpc;
  const diagnostics = new Diagnostics(rpc);
  diagnostics.receive("configWarning", { summary: "Summary\n/home/private/config.toml", details: "PRIVATE_FIXTURE" });
  diagnostics.receive("guardianWarning", { threadId: "a", message: "Check policy" });
  diagnostics.receive("warning", { threadId: "b", message: "Another user" });
  diagnostics.receive("deprecationNotice", { summary: "Bearer PRIVATE_FIXTURE" });
  diagnostics.receive("windows/worldWritableWarning", { samplePaths: ["/home/private"], extraCount: 8, failedScan: false });
  diagnostics.receive("hook/completed", { threadId: "a", run: { eventName: "preToolUse", handlerType: "command",
    durationMs: 17, status: "failed", entries: ["PRIVATE_FIXTURE"], sourcePath: "/home/private" } });
  const warnings = await diagnostics.warnings("a", true), hooks = await diagnostics.hooks("a", "/work");
  expect(warnings.items).toHaveLength(4);
  expect(hooks.recent[0]).toMatchObject({ name: "preToolUse", duration: 17, status: "failed", handler: "command" });
  expect((await diagnostics.hooks("b", "/work")).recent).toEqual([]);
  const text = JSON.stringify([warnings, hooks]);
  expect(text).toContain("Check policy");
  expect(text).not.toMatch(/PRIVATE_FIXTURE|Another user|home\/private/u);
  for (let i = 0; i < 600; i++) diagnostics.receive("warning", { threadId: "a", message: "Repeated " + i });
  expect((await diagnostics.warnings("a", true)).items).toHaveLength(100);
});

native("Project marketplace registration is confirmed, bound to a trusted source and removable without deleting files or snapshots", async () => {
  const f = await loopback();
  try {
    const { path, config } = await setupResources(f);
    const market = await addProjectMarket(f);
    const app = await http(f);
    try {
      const a = await connect(app, f.cwd), b = await connect(app, f.cwd);
      const scan = { action: "marketplace_sources" };
      const select = async () => {
        const data = await a.run(scan);
        expect(JSON.stringify(data)).not.toContain(f.root);
        const first = record(array(data.items)[0]);
        expect(first).toMatchObject({ name: "manual-market", folder: join("packages", "本机 市场"), plugins: ["notes"] });
        return { action: "marketplace_change", operation: first.operation, id: first.id, confirmProfile: true };
      };
      const adding = await select();
      expect(adding.operation).toBe("add");
      await a.forwarded(scan);
      await a.forwarded(adding);
      await a.run({ ...scan, source: market.root }, 400);
      await a.run({ ...adding, source: "https://example.invalid/" }, 400);
      await a.run({ ...adding, confirmProfile: false }, 400);
      await b.run(adding, 409);
      await a.run({ ...adding, operation: "remove" }, 409);
      const stale = await select();
      await appendFile(market.plugin, "\n");
      await a.run(stale, 409);
      expect(await Bun.file(path).text()).toBe(config);
      const current = await select();
      expect(await a.run(current)).toEqual({ ok: true });
      await a.run(current, 409);
      expect(await Bun.file(path).text()).toContain(market.root);
      const notes = await a.plugin("install", true, "notes");
      expect(notes.row).toMatchObject({ installed: false, location: "project", market: "manual-market" });
      expect(notes.details.revision).toMatch(/^[0-9a-f]{64}$/u);
      expect(await a.run(notes.write)).toEqual({ ok: true });
      expect(array((await a.run(scan)).items)).toHaveLength(0);
      expect(await a.run((await a.plugin("uninstall", false, "notes")).write)).toEqual({ ok: true });
      const snapshot = join(f.profile, ".tmp/marketplaces/manual-market/keep.txt");
      await Bun.write(snapshot, "retain");
      const remove = await select();
      expect(remove.operation).toBe("remove");
      await a.run({ ...remove, marketplaceName: "other" }, 400);
      expect(await a.run(remove)).toEqual({ ok: true });
      await a.run(remove, 409);
      expect(await Bun.file(path).text()).not.toContain("manual-market");
      expect(await Bun.file(path).text()).toContain("fixture@local");
      expect(await Bun.file(market.file).text()).toBe(market.manifest);
      expect(await Bun.file(market.plugin).exists()).toBe(true);
      expect(await Bun.file(snapshot).text()).toBe("retain");
      expect(array((await a.run(scan)).items)).toHaveLength(0);
      expect(f.requests).toHaveLength(0);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 25_000);

native("Marketplace registration rechecks auto-discovered home names even without a config entry", async () => {
  const f = await loopback();
  try {
    await addProjectMarket(f);
    const path = join(f.profile, "config.toml");
    const config = await Bun.file(path).text();
    const app = await http(f);
    try {
      const a = await connect(app, f.cwd);
      const scan = { action: "marketplace_sources" };
      const offer = record(array((await a.run(scan)).items)[0]);
      expect(offer.name).toBe("manual-market");
      await addProjectMarket({ ...f, cwd: f.root }, ".", "manual-market");
      await a.run({ action: "marketplace_change", operation: "add", id: offer.id, confirmProfile: true }, 409);
      expect(await a.run(scan)).toEqual({ items: [], truncated: true });
      expect(await Bun.file(path).text()).toBe(config);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 25_000);

test.skipIf(!Bun.which("codex") || process.platform === "win32")("Marketplace scan rejects linked, remote, ambiguous and out-of-project sources", async () => {
  const f = await loopback();
  try {
    const { path, config } = await setupResources(f);
    await addProjectMarket(f, "other", "same-name");
    await addProjectMarket(f, "collision", "Same-Name");
    await addProjectMarket(f, "outside", "outside", "./../other/notes");
    const remote = await addProjectMarket(f, "remote", "network");
    await Bun.write(remote.file, JSON.stringify({ name: "network", plugins: [{ name: "remote", source: { source: "url", url: "https://example.invalid/" } }] }));
    const linked = await addProjectMarket(f, "redirect", "redirect");
    await symlink(f.profile, join(linked.root, "notes", "linked"));
    await symlink(f.root, join(f.cwd, "alias"));
    const app = await http(f);
    try {
      const a = await connect(app, f.cwd);
      const scan = { action: "marketplace_sources" };
      expect(await a.run(scan)).toEqual({ items: [], truncated: true });
      const source = await addProjectMarket(f);
      const add = record(array((await a.run(scan)).items)[0]);
      expect(add.name).toBe("manual-market");
      await rename(source.root, join(f.root, "saved"));
      await symlink(join(f.root, "saved"), source.root);
      await a.run({ action: "marketplace_change", operation: "add", id: add.id, confirmProfile: true }, 409);
      expect(await Bun.file(path).text()).toBe(config);
      expect(f.requests).toHaveLength(0);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 25_000);

native("Local marketplace validates package, session and confirmed profile across install, disable, enable and uninstall", async () => {
  const f = await loopback();
  try {
    const { path, config } = await setupResources(f);
    const demo = await addLocalPlugin(f);
    const app = await http(f);
    try {
      const a = await connect(app, f.cwd), b = await connect(app, f.cwd);
      const selected = await a.plugin("install", true);
      expect(selected.row).toMatchObject({ name: "demo", source: "local", market: "local", location: "home",
        version: "0.1.0", installed: false, enabled: false, availability: "AVAILABLE", developer: "Tester" });
      expect(selected.details).toMatchObject({ description: "Local demo", skills: ["demo:example"], revision: expect.stringMatching(/^[a-f0-9]{64}$/u) });
      expect(JSON.stringify(selected)).not.toContain(f.root);
      expect(JSON.stringify(selected)).not.toMatch(/PRIVATE_FIXTURE|example\.invalid|marketplacePath|demo@local/u);
      expect((await a.forwarded(selected.read, 200)).revision).toBeUndefined();
      await a.forwarded(selected.write);
      await b.run(selected.write, 409);
      await a.run({ ...selected.write, marketplace: false }, 409);
      await a.run({ ...selected.write, operation: "uninstall" }, 409);
      await a.run({ ...selected.write, confirmProfile: false }, 400);
      await a.run({ ...selected.write, marketplacePath: demo.path }, 400);
      await a.run({ ...selected.write, revision: "1".repeat(64) }, 409);
      await appendFile(demo.skill, "\nChanged since inspection.");
      await a.run(selected.write, 409);
      expect(await Bun.file(path).text()).toBe(config);
      const install = await a.plugin("install", true);
      expect(install.details.revision).not.toBe(selected.details.revision);
      expect(await a.run(install.write)).toEqual({ ok: true });
      await a.run(install.write, 409);
      const cache = join(f.profile, "plugins", "cache", "local", "demo", "0.1.0", ".codex-plugin", "plugin.json");
      expect(await Bun.file(cache).exists()).toBe(true);
      for (const operation of ["disable", "enable", "uninstall"]) {
        const entry = await b.plugin(operation);
        expect(entry.row).toMatchObject({ installed: true, enabled: operation !== "enable" });
        await a.run(entry.write, 409);
        expect(await b.run(entry.write)).toEqual({ ok: true });
        expect((await a.find("marketplace", "demo")).installed).toBe(operation !== "uninstall");
      }
      expect(await Bun.file(cache).exists()).toBe(false);
      expect(await Bun.file(path).text()).not.toContain("demo@local");
      expect((await a.find("plugins", "fixture")).enabled).toBe(true);
      expect(f.requests).toHaveLength(0);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 30_000);

native("MCP reads exactly one confirmed listed text and refuses changed registration, credentials, binary or mismatched results", async () => {
  const f = await loopback();
  try {
    const calls = await addPreviewServer(f);
    const app = await http(f);
    try {
      const a = await connect(app, f.cwd), b = await connect(app, f.cwd);
      const mcp = await a.find("mcp", "manual");
      const entries = array(mcp.resources).map(record);
      expect(JSON.stringify(entries)).not.toMatch(/manual:|outside|PRIVATE_FIXTURE/u);
      const remote = await a.forwarded({ action: "resources", kind: "mcp" }, 200);
      expect(JSON.stringify(remote)).not.toContain('"id":');
      const item = (name: string) => entries.find(row => row.name === name)!;
      const read = (name: string) => ({ action: "mcp_resource_read", confirmRead: true, id: item(name).id });
      for (const name of ["binary", "large", "unlisted", "Section"]) expect(item(name).id).toBeUndefined();
      const input = read("intro");
      expect(input.id).toMatch(/^[a-f0-9]{64}$/u);
      await a.forwarded(input);
      await b.run(input, 409);
      await a.run({ ...input, confirmRead: false }, 400);
      await a.run({ ...input, uri: "file:///outside" }, 400);
      await a.run({ ...input, server: "manual", _meta: {} }, 400);
      await a.run({ ...input, id: mcp.id }, 409);
      expect(await calls().exists()).toBe(false);
      expect(await a.run(input)).toEqual({ text: "Notes <b>plain</b>\n# Local manual 你好" });
      expect(await calls().text()).toBe("manual://guides/intro\n");
      for (const name of ["attachment", "oversize", "sensitive", "redirected", "multiple", "format", "escape", "mixed"]) {
        const refused = await a.run(read(name), 409);
        expect(refused.code).toBe("mcp_resource_unavailable");
        expect(JSON.stringify(refused)).not.toMatch(/manual:|PRIVATE_FIXTURE|outside|plain|SGVs/u);
      }
      const before = await calls().text();
      await appendFile(join(f.profile, "config.toml"), "\n# new profile version\n");
      await a.run(read("changed"), 409);
      expect(await calls().text()).toBe(before);
      expect(f.requests).toHaveLength(0);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 25_000);

native("MCP settings are bound to a direct user registration, revalidated, persisted and reloaded only with confirmation", async () => {
  const f = await loopback();
  try {
    const { path, config } = await setupResources(f);
    const app = await http(f);
    try {
      const a = await connect(app, f.cwd), b = await connect(app, f.cwd);
      const mcp = await a.find("mcp", "local_mock");
      expect(mcp).toMatchObject({ enabled: true, transport: "stdio", status: "connected" });
      expect(mcp.id).toMatch(/^[a-f0-9]{64}$/u);
      const disable = { action: "mcp_toggle", id: mcp.id, enabled: false, confirmProfile: true };
      const reload = { action: "mcp_reload", confirmProfile: true };
      expect(array((await a.forwarded({ action: "resources", kind: "mcp" }, 200)).items).map(record)[0].id).toBeUndefined();
      await a.forwarded(disable);
      await a.forwarded(reload);
      await b.run(disable, 409);
      await a.run({ ...disable, enabled: true }, 409);
      await a.run({ ...disable, confirmProfile: undefined }, 400);
      await a.run({ ...disable, name: "local_mock" }, 400);
      await a.run({ ...disable, action: "mcp_login", enabled: undefined }, 409);
      await a.run({ action: "mcp_reload" }, 400);
      expect(await Bun.file(path).text()).toBe(config);
      await appendFile(path, '\n[mcp_servers.extra]\ncommand="false"\nenabled=false\n');
      await a.run(disable, 409);
      await a.run({ ...disable, id: (await a.find("mcp", "local_mock")).id });
      const disabled = await b.find("mcp", "local_mock");
      expect(disabled.enabled).toBe(false);
      expect(await Bun.file(path).text()).toContain("enabled = false");
      expect(await b.run({ ...disable, id: disabled.id, enabled: true })).toEqual({ ok: true });
      expect(await a.run(reload)).toEqual({ ok: true });
      expect((await a.find("mcp", "local_mock")).enabled).toBe(true);
      expect((await a.find("mcp", "extra")).enabled).toBe(false);
      expect(f.requests).toHaveLength(0);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 25_000);

native("Native MCP OAuth signs in to a loopback service and never echoes credentials or links on status requests", async () => {
  const f = await loopback();
  try {
    using server = await localOAuth(f);
    const app = await http(f);
    try {
      const a = await connect(app, f.cwd), b = await connect(app, f.cwd);
      const item = await a.find("mcp", "sample");
      expect(item).toMatchObject({ transport: "http", origin: server.origin, canLogin: true, authStatus: "notLoggedIn" });
      const input = { action: "mcp_login", id: item.id, confirmProfile: true };
      await a.forwarded(input);
      await a.run({ ...input, confirmProfile: undefined }, 400);
      await a.run({ ...input, url: "https://example.invalid" }, 400);
      await b.run(input, 409);
      expect(server.registrations).toBe(0);
      const { authorizationUrl, attempt } = await a.run(input);
      expect(validAuthorization(String(authorizationUrl), server.origin + "/mcp")).toBe(true);
      expect(server.registrations).toBe(1);
      const poll = { action: "mcp_login_status", attempt };
      await a.forwarded(poll);
      await b.run(poll, 409);
      await a.run({ ...poll, attempt: crypto.randomUUID() }, 409);
      await a.run(input, 409);
      expect(await a.run(poll)).toEqual({ status: "pending" });
      await server.complete(String(authorizationUrl));
      const end = Date.now() + 5000;
      while (Date.now() < end && ((await a.run(poll)).status === "pending" || !server.authorized)) await Bun.sleep(30);
      expect(await a.run(poll)).toEqual({ status: "success" });
      expect(server.authorized).toBe(true);
      const fresh = await a.find("mcp", "sample");
      expect(fresh).toMatchObject({ authStatus: "oAuth", canLogin: false });
      await a.run(input, 409);
      expect(JSON.stringify([item, fresh, f.events])).not.toMatch(/PRIVATE_FIXTURE|authorizationUrl|code_challenge|loginId/u);
      expect(f.requests).toHaveLength(0);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 25_000);

test.skipIf(!Bun.which("codex") || process.platform === "win32")("Linked packages, linked profiles and shared owners remain read-only", async () => {
  const f = await loopback();
  try {
    const { path } = await setupResources(f);
    const { skill } = await addLocalPlugin(f);
    const route = async () => {
      const s = await f.open();
      const run = (input: WireObject) => s.request("provider_action", { ...input, directLocal: true });
      const plugin = array((await run({ action: "resources", kind: "marketplace" })).items).map(record).find(row => row.name === "demo")!;
      const read = { action: "plugin_read", marketplace: true, id: plugin.id };
      return { run, read };
    };
    const first = await route();
    const { revision } = await first.run(first.read);
    expect(revision).toBeDefined();
    await symlink(skill, join(f.root, "demo", "linked-skill"));
    expect((await first.run(first.read)).revision).toBeUndefined();
    await expect(first.run({ ...first.read, action: "plugin_manage", operation: "install", revision, confirmProfile: true })).rejects.toMatchObject({ code: "resource_changed" });
    await rename(path, path + ".saved");
    await symlink(path + ".saved", path);
    const mcp = await first.run({ action: "resources", kind: "mcp" });
    expect(array(mcp.items).map(record)[0].id).toBeUndefined();
    await expect(first.run({ action: "mcp_reload", confirmProfile: true })).rejects.toMatchObject({ code: "resource_changed" });
    await f.stop();
    await rename(path + ".saved", path);
    await f.share();
    const shared = await route();
    expect((await shared.run(shared.read)).revision).toBeUndefined();
    await expect(shared.run({ action: "mcp_reload", confirmProfile: true })).rejects.toMatchObject({ code: "local_only" });
    await expect(shared.run({ ...shared.read, action: "plugin_manage", operation: "install", revision, confirmProfile: true })).rejects.toMatchObject({ code: "local_only" });
  } finally { await f.close(); }
}, 25_000);

test("OAuth accepts only a unique code flow for the verified origin and loopback callback, matching native completion IDs", async () => {
  const origin = "https://mcp.example.invalid", resource = origin + "/mcp";
  const url = new URL(origin + "/authorize");
  url.search = new URLSearchParams({ client_id: "example", response_type: "code", state: "a".repeat(24), resource,
    code_challenge: "z".repeat(43), code_challenge_method: "S256", redirect_uri: "http://127.0.0.1:43210/callback/token" }).toString();
  expect(validAuthorization(url.href, resource)).toBe(true);
  for (const invalid of [url.href.replace(origin, "https://elsewhere.invalid"), url.href.replace("https:", "http:"),
    url.href.replace("127.0.0.1", "external.invalid"), url.href.replace("S256", "plain"), url.href + "&state=again",
    url.href + "&access_token=PRIVATE_FIXTURE", url.href + "#code=bad"]) expect(validAuthorization(invalid, resource)).toBe(false);
  const rpc = { request: async () => ({ authorizationUrl: url.href, loginId: "native-login" }) } as unknown as Rpc;
  const login = new McpLogin();
  const { attempt } = await login.start(rpc, "thread", { name: "sample", httpUrl: resource });
  const completion = { threadId: "thread", name: "sample", loginId: "native-login", success: false, error: "PRIVATE_FIXTURE" };
  for (const change of [{ name: "unknown" }, { threadId: "wrong" }, { loginId: "wrong" }]) {
    login.completed({ ...completion, ...change });
    expect(login.status("thread", attempt)).toEqual({ status: "pending" });
  }
  login.completed(completion);
  expect(login.status("thread", attempt)).toEqual({ status: "failed" });
});

test("Marketplace pagination reaches later plugins, omits ambiguous IDs and never requests a remote refresh", async () => {
  const rows = Array.from({ length: 83 }, (_, i) => ({ installed: false, enabled: false, id: "p" + i + "@test", name: "p" + i,
    source: { type: "git", url: "https://example.invalid/PRIVATE_FIXTURE" } }));
  const rpc = { request: async (method: string, params: WireObject) => {
    expect(method).toBe("plugin/list");
    expect(params).toEqual({ cwds: ["/work"], marketplaceKinds: ["local"] });
    return { marketplaces: [{ name: "test", plugins: [...rows, rows[0]] }] };
  } } as unknown as Rpc;
  const resources = new Resources(rpc, "thread", "/work");
  const first = await resources.list("marketplace");
  expect(first.items).toHaveLength(64);
  expect(first).toMatchObject({ total: 82, truncated: true });
  const next = await resources.list("marketplace", undefined, 64);
  expect(next.items).toHaveLength(18);
  expect(record(next.items.at(-1))).toMatchObject({ name: "p82", source: "git" });
  expect(JSON.stringify([first, next])).not.toMatch(/PRIVATE_FIXTURE|"p0"/u);
});
