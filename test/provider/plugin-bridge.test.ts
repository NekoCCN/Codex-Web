import { expect, test } from "bun:test";
import { link, mkdir, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { PeerPlugins, pluginBridge } from "../../src/plugin-bridge.ts";
import { peerCatalog } from "../../src/peer-catalog.ts";
import { expandTemplate } from "../../src/plugin-template.ts";
import { array, record, sessionKey } from "../../src/protocol.ts";
import { http } from "../codex-http.ts";
import { loopback } from "./loopback.ts";
import { file, install, prefix } from "./peer-fixture.ts";

const native = test.skipIf(!Bun.which("codex"));
test("templates expand arguments once, preserve quoted text and bound expansion", () => {
  expect(expandTemplate("$1 / $2 / $@ / $ARGUMENTS", '"api v1" "$1"')).toBe("api v1 / $1 / api v1 $1 / api v1 $1");
  expect(expandTemplate("$" + "{3:-fallback} $" + "{@:2:2}", "one two three four")).toBe("three two three");
  expect(expandTemplate("$" + "{1:-default}", "")).toBe("default");
  expect(expandTemplate("$2 $FOCUS $1", "isn't FOCUS=\"new files\"")).toBe("FOCUS=new files new files isn't");
  expect(expandTemplate("$1", '"incomplete data')).toBe('"incomplete data');
  expect(() => expandTemplate("$1", "a".repeat(20_000))).toThrow();
  expect(() => expandTemplate("$@".repeat(200), "a".repeat(1000))).toThrow();
});

native("peer catalog is local, bounded, read-only and content-checked at selection time", async () => {
  const f = await loopback();
  try {
    const { root, base, skill } = await install(f.root);
    const dir = join(root, "prompts");
    await mkdir(dir);
    const other = join(f.root, "outside.md");
    await file(other, "PRIVATE_MARKDOWN");
    await symlink(other, join(dir, "outside.md"));
    await link(other, join(dir, "hard.md"));
    await file(join(dir, "long.md"), "x".repeat(100_000));
    await symlink(dir, join(base, "skills", "linked"));
    const app = await http(f);
    try {
      const sessionId = record((await app.api("sessions", { cwd: f.cwd })).session).id;
      const list = { action: "list", sessionId };
      const page = await app.api("plugin-bridge", list);
      const rows = array(page.items).map(record);
      expect(page.incomplete).toBe(true);
      expect(JSON.stringify(page)).not.toMatch(/SECRET_|PRIVATE_|outside|PEER_|"hard"|"long"/u);
      expect(JSON.stringify(page)).not.toContain(f.root);
      expect(rows.find(row => row.name === "lookup")?.alias).toStartWith(prefix + "_lookup_");
      expect(rows.find(row => row.name === "shell")?.reason).toBe("native");
      expect(rows.find(row => row.name === "login")?.reason).toBe("credentials");
      for (const name of ["blocked", "hidden", "filtered"]) {
        const item = rows.find(row => row.name === name)!;
        expect(item.reason).toBe("policy");
        expect(item.url).toBeUndefined();
      }
      expect(rows.find(row => row.name === "pathSecret")?.reason).toBe("credentials");
      expect(rows.filter(row => row.alias)).toHaveLength(3);
      expect((await app.api("plugin-bridge", { ...list, kind: "skill", search: "STUDIO" })).total).toBe(1);
      const id = rows.find(row => row.kind === "skill")!.id;
      const preview = { action: "preview", id, sessionId };
      expect(record((await app.api("plugin-bridge", preview)).item).body).toBe("PEER_SKILL_TEXT");
      const start = { action: "start", ids: [id], sessionId, confirmed: true };
      for (const input of [{ ...list, cwd: f.cwd }, { ...preview, id: skill }, { ...start, ids: [id, id] },
        { ...start, confirmed: false }, { ...start, headers: {} }, { ...start, url: "http://localhost" }]) {
        await app.api("plugin-bridge", input, 400);
      }
      await app.api("plugin-bridge", { ...start, ids: [rows.find(row => row.name === "shell")?.id] }, 409);
      const headers = { Origin: app.url.origin, "Content-Type": "application/json", "X-OmO-Token": String(app.bootstrap.token),
        "X-Forwarded-For": "127.0.0.1" };
      expect((await fetch(new URL("/api/plugin-bridge", app.url), { method: "POST", headers, body: JSON.stringify(list) })).status).toBe(403);
      await file(skill, "---\nname: visitor\ndescription: Changed\n---\nREPLACED");
      await app.api("plugin-bridge", preview, 409);
      await app.api("plugin-bridge", start, 409);
      expect(f.requests).toHaveLength(0);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 30_000);

native("confirmed skills and templates work in one fresh native session only", async () => {
  const f = await loopback();
  try {
    const { skill } = await install(f.root);
    const app = await http(f);
    try {
      const sessionId = record((await app.api("sessions", { cwd: f.cwd })).session).id;
      const page = await app.api("plugin-bridge", { action: "list", sessionId });
      const ids = array(page.items).map(record).filter(row => row.alias && row.kind !== "mcp").map(row => row.id);
      expect(ids).toHaveLength(2);
      const start = { action: "start", ids, sessionId, confirmed: true };
      const created = record((await app.api("plugin-bridge", start, 201)).session);
      const path = "sessions/" + created.id;
      const invoke = (invocation: string) => ({ action: "command", invocation, arguments: '"two words" done' });
      const skillName = "$" + prefix + "-visitor", template = "/" + prefix + "-inspect";
      expect(JSON.stringify(await app.api(path + "/options"))).toContain(skillName);
      expect(JSON.stringify(await app.api(path + "/options"))).toContain(template);
      expect(JSON.stringify(await app.api(path + "/provider"))).toContain(prefix + "-visitor");
      await file(skill, "REPLACEMENT");
      for (const id of [sessionId, record((await app.api("sessions", { cwd: f.cwd })).session).id]) {
        for (const token of [skillName, template]) await app.api("sessions/" + id + "/actions", invoke(token), 400);
      }
      expect(f.requests).toHaveLength(0);
      for (const [token, expected] of [[skillName, "PEER_SKILL_TEXT"], [template, "PEER_TEMPLATE_TEXT: two words and done"]]) {
        const received = f.next("request");
        await app.api(path + "/actions", invoke(token));
        const data = JSON.stringify(await received);
        expect(data).toContain(expected);
        expect(data).not.toContain("REPLACEMENT");
        for (let i = 0; i < 50 && record((await app.api(path)).session).running; i++) await Bun.sleep(50);
      }
      await app.api(path + "/actions", { action: "close" });
      expect(f.requests).toHaveLength(2);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 30_000);

native("manual-only skills are absent from model discovery until explicitly requested", async () => {
  const f = await loopback();
  try {
    const { base } = await install(f.root);
    const dir = join(base, "skills", "manual");
    await file(join(dir, "SKILL.md"), "---\nname: manual\ndescription: MANUAL_LABEL\ndisable-model-invocation: true\n---\nMANUAL_TEXT");
    const app = await http(f);
    try {
      const sessionId = record((await app.api("sessions", { cwd: f.cwd })).session).id;
      const page = await app.api("plugin-bridge", { action: "list", sessionId, kind: "skill" });
      const row = array(page.items).map(record).find(item => item.name === "manual")!;
      expect(row.explicitOnly).toBe(true);
      const start = { action: "start", ids: [row.id], sessionId, confirmed: true };
      const created = record((await app.api("plugin-bridge", start, 201)).session);
      const path = "sessions/" + created.id;
      const command = { action: "command", invocation: "$" + prefix + "-manual", arguments: "test" };
      expect(JSON.stringify(await app.api(path + "/options"))).toContain(command.invocation);
      const received = f.next("request");
      await app.api(path + "/actions", { action: "prompt", message: "test" });
      expect(JSON.stringify(await received)).not.toMatch(/MANUAL_LABEL|MANUAL_TEXT|(?:pi|codex)-manual/u);
      for (let i = 0; i < 80 && record((await app.api(path)).session).running; i++) await Bun.sleep(50);
      const explicit = f.next("request");
      await app.api(path + "/actions", command);
      expect(JSON.stringify(await explicit)).toContain("MANUAL_TEXT");
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 30_000);

native("portable MCP registration connects only after confirmation and carries no source credentials", async () => {
  const f = await loopback();
  const methods: string[] = [], auth: string[] = [];
  const mock = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (request.headers.has("authorization")) auth.push("unexpected");
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const { id, method, params } = await request.json() as { id?: string; method: string; params?: { protocolVersion: string } };
    methods.push(method);
    if (id === undefined) return new Response(null, { status: 202 });
    const result = method === "initialize" ? { protocolVersion: params?.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: "demo", version: "1" } } : method === "tools/list"
      ? { tools: [{ name: "peer_lookup", description: "Look up test data", inputSchema: { type: "object" } }] } : {};
    return Response.json({ jsonrpc: "2.0", id, result });
  } });
  try {
    await install(f.root, mock.url.href + "mcp");
    const app = await http(f);
    try {
      const sessionId = record((await app.api("sessions", { cwd: f.cwd })).session).id;
      const page = await app.api("plugin-bridge", { action: "list", sessionId, kind: "mcp" });
      const { id, alias, exposure } = array(page.items).map(record).find(row => row.name === "lookup")!;
      expect(exposure).toBe("deferred");
      const input = { action: "start", sessionId, confirmed: true, ids: [id] };
      await app.api("plugin-bridge", input, 409);
      expect(methods).toHaveLength(0);
      const created = record((await app.api("plugin-bridge", { ...input, useCodexExposure: true }, 201)).session);
      const path = "sessions/" + created.id;
      const status = async (path: string) => JSON.stringify(await app.api(path + "/provider-actions", { action: "resources", kind: "mcp" }));
      for (let i = 0; i < 30 && !methods.includes("tools/list"); i++) {
        await status(path);
        await Bun.sleep(100);
      }
      expect(methods).toContain("initialize");
      expect(methods).toContain("tools/list");
      expect(await status(path)).toContain(String(alias));
      expect(await status("sessions/" + sessionId)).not.toContain(String(alias));
      expect(auth).toHaveLength(0);
      expect(f.requests).toHaveLength(0);
    } finally { await app.stop(); }
  } finally { mock.stop(true); await f.close(); }
}, 30_000);

test("portable reference files are reviewed, pinned and cleaned up with the skill", async () => {
  const f = await loopback();
  try {
    const { base, skill } = await install(f.root);
    const dir = join(base, "skills", "visitor");
    const saved = join(dir, "references", "check.md");
    await file(saved, "ORIGINAL");
    await file(join(dir, "docs", "guide.txt"), "GUIDE");
    await file(join(dir, "references", "private.txt"), "NOT_REFERENCED");
    await file(join(dir, "references", "run.ts"), "NOT_CODE");
    await symlink(saved, join(dir, "references", "link.md"));
    await file(skill, "See [check](./references/check.md), docs/guide.txt and references/link.md or references/run.ts");
    const page = await peerCatalog(f.env, new AbortController().signal);
    const row = [...page.rows.values()].find(item => item.kind === "skill")!;
    expect(row.references).toEqual({ "references/check.md": "ORIGINAL", "docs/guide.txt": "GUIDE" });
    const sessionId = sessionKey.parse(crypto.randomUUID());
    const read = (reference: string) => pluginBridge(f.env, { sessionId, action: "preview", id: row.id, reference },
      new AbortController().signal, async () => f.cwd, async () => { throw new Error("not starting"); });
    expect(await read("docs/guide.txt")).toEqual({ text: "GUIDE" });
    await expect(read("references/private.txt")).rejects.toThrow();
    await expect(read("../config.toml")).rejects.toThrow();
    const snapshot = new PeerPlugins([row]);
    await snapshot.stage();
    const ref = join(dirname(snapshot.skills[0].path), "references", "check.md");
    try {
      await file(saved, "CHANGED");
      await expect(read("references/check.md")).rejects.toThrow();
      expect(await Bun.file(ref).text()).toBe("ORIGINAL");
      expect(await Bun.file(join(dirname(ref), "run.ts")).exists()).toBe(false);
    } finally { await snapshot.close(); }
    expect(await Bun.file(ref).exists()).toBe(false);
  } finally { await f.close(); }
});

test("profile restrictions and ambiguous server names never forward settings or private text", async () => {
  const f = await loopback();
  try {
    const { root, base } = await install(f.root);
    const scan = async () => [...(await peerCatalog(f.env, new AbortController().signal, f.profile)).rows.values()];
    await file(join(f.profile, "config.toml"), '[mcp_servers.shell]\ncommand="SECRET_EXEC"\nargs=["SECRET_ARG"]\nenv={TOKEN="LOCAL_SECRET"}\n[mcp_servers.lookup]\nurl="https://alternate.org/mcp"\n');
    await file(join(base, "commands", "plugins.md"), "CONFLICTING TEMPLATE");
    let rows = await scan();
    expect(rows.find(item => item.name === "shell")?.local).toBe("target");
    expect(rows.find(item => item.name === "lookup")?.local).toBe("name");
    expect(rows.find(item => item.name === "plugins")?.alias).toBeUndefined();
    expect(JSON.stringify(rows)).not.toMatch(/LOCAL_SECRET|SECRET_ARG|SECRET_EXEC|alternate\.org/u);
    await file(join(root, "settings.json"), JSON.stringify({ packages: [
      { source: "npm:@example/studio", skills: ["!visitor", "skills/**"], prompts: [] },
    ] }));
    rows = await scan();
    expect(rows.some(row => row.kind === "skill" && row.alias)).toBe(false);
    expect(JSON.stringify(rows)).not.toContain("PEER_SKILL_TEXT");
    await file(join(f.profile, "config.toml"), '[mcp_servers.lookup]\nurl="https://example.org/mcp"\nenabled=false\n');
    await file(join(root, "mcp.json"), JSON.stringify({ mcpServers: Object.fromEntries(
      ["lookup", "direct", "deferred", "codemode", "codemode-deferred", "wrong"].map(name =>
        [name, { url: "https://example.org/mcp", ...(name !== "lookup" && { exposure: name }) }])) }));
    rows = await scan();
    expect(rows.find(row => row.name === "lookup")?.reason).toBe("policy");
    expect(rows.filter(row => row.kind === "mcp" && row.alias).map(row => row.exposure).sort())
      .toEqual(["codemode", "codemode", "deferred", "direct"]);
    await file(join(root, "settings.json"), "{broken");
    expect((await scan()).some(item => item.alias || item.body)).toBe(false);
  } finally { await f.close(); }
});
