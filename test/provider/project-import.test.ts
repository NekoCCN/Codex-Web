import { expect, test } from "bun:test";
import { appendFile, link, mkdir, rename, symlink } from "node:fs/promises";
import { join } from "node:path";
import { array, record, type WireObject } from "../../src/protocol.ts";
import { http } from "../codex-http.ts";
import { loopback } from "./loopback.ts";

const native = test.skipIf(!Bun.which("codex"));
type Fixture = Awaited<ReturnType<typeof loopback>>;
const source = "claude-code";
const scan = { action: "import_inventory", source };
const first = (data: WireObject, kind: string) => array(data.items).map(record).find(row => row.kind === kind)!;
const apply = (id: unknown, product = source) => ({ action: "import_project", source: product, id, confirmProject: true });
async function client(app: Awaited<ReturnType<typeof http>>, cwd: string) {
  const path = "sessions/" + record((await app.api("sessions", { cwd })).session).id + "/provider-actions";
  const run = (input: WireObject, status?: number) => app.api(path, input, status);
  const forwarded = async (input: WireObject) => {
    const reply = await fetch(new URL("/api/" + path, app.url), { method: "POST", body: JSON.stringify(input),
      headers: { Origin: app.url.origin, "Content-Type": "application/json", "X-OmO-Token": String(app.bootstrap.token), Forwarded: "for=127.0.0.1" } });
    expect(reply.status).toBe(403);
  };
  return { run, forwarded };
}

async function seed(f: Fixture, cursor: boolean) {
  // Some sandboxes expose a .git marker above TMPDIR. Pin the test scope.
  await mkdir(join(f.cwd, ".git"));
  const dir = cursor ? ".cursor" : ".claude";
  const file = (name: string, body: string) => Bun.write(join(f.cwd, name), body);
  await file(cursor ? ".cursorrules" : "CLAUDE.md", "Local project instructions");
  await file(dir + "/commands/hello.md", "---\ndescription: Greeting\n---\nHello from local command");
  for (const name of ["alfa", "beta"]) {
    await file(dir + "/skills/" + name + "/SKILL.md", "---\nname: " + name + "\ndescription: Local skill\n---\nHello");
    await file(dir + "/skills/" + name + "/references/notes.md", "Local text");
  }
  await file(dir + "/agents/reader.md", "---\nname: reader\ndescription: Read project\n---\nUse read-only operations.");
  await file(cursor ? dir + "/mcp.json" : ".mcp.json", JSON.stringify({ mcpServers: { hidden: { command: "false", args: ["PRIVATE_FIXTURE"] } } }));
  await Bun.write(join(f.root, dir, "skills", "private", "SKILL.md"), "PRIVATE_FIXTURE");
}

for (const product of [source, "cursor"]) native("Codex imports project-only documentation, whole skill groups, commands and subagents from " + product, async () => {
  const f = await loopback();
  try {
    await seed(f, product === "cursor");
    const before = await Bun.file(join(f.profile, "config.toml")).text();
    const app = await http(f);
    try {
      const a = await client(app, f.cwd), b = await client(app, f.cwd);
      const input = { ...scan, source: product };
      const view = await a.run(input);
      expect(JSON.stringify(view)).not.toMatch(/PRIVATE_FIXTURE|hidden|private|externalAgentConfig|description|Local text/u);
      expect(JSON.stringify(view)).not.toContain(f.root);
      expect(first(view, "MCP_SERVER_CONFIG")).toMatchObject({ blocked: "manual" });
      expect(first(view, "SKILLS")).toMatchObject({ count: 2 });
      expect(first(view, "SKILLS").files).toHaveLength(4);
      expect(view.history).toEqual([]);
      const chosen = apply(first(view, "SKILLS").id, product);
      await a.forwarded(input);
      await a.forwarded(chosen);
      await b.run(chosen, 409);
      await a.run({ ...chosen, confirmProject: false }, 400);
      await a.run({ ...chosen, cwd: f.root }, 400);
      await a.run({ ...chosen, source: product === source ? "cursor" : source }, 409);
      await a.run({ ...chosen, id: "0".repeat(64) }, 409);
      await a.run({ ...input, includeHome: true }, 400);
      await a.run({ ...chosen, migrationItems: [] }, 400);
      expect(await Bun.file(join(f.cwd, ".agents/skills/alfa/SKILL.md")).exists()).toBe(false);
      for (const kind of ["SKILLS", "COMMANDS", "SUBAGENTS", "AGENTS_MD"]) {
        const current = first(await a.run(input), kind);
        expect(current.id, JSON.stringify(current)).toMatch(/^[a-f0-9]{64}$/u);
        const write = apply(current.id, product);
        expect(await a.run(write)).toMatchObject({ ok: true, imported: kind === "SKILLS" ? 2 : 1 });
        await a.run(write, 409);
      }
      expect(await Bun.file(join(f.cwd, "AGENTS.md")).text()).toContain("Local project instructions");
      expect(await Bun.file(join(f.cwd, ".agents/skills/alfa/references/notes.md")).text()).toBe("Local text");
      expect(await Bun.file(join(f.cwd, ".agents/skills/beta/SKILL.md")).text()).toContain("Local skill");
      expect(await Bun.file(join(f.cwd, ".agents/skills/source-command-hello/SKILL.md")).text()).toContain("Hello from local command");
      expect(await Bun.file(join(f.cwd, ".codex/agents/reader.toml")).text()).toContain("developer_instructions");
      expect(await Bun.file(join(f.cwd, ".codex/config.toml")).exists()).toBe(false);
      expect(await Bun.file(join(f.profile, "config.toml")).text()).toBe(before);
      expect(await Bun.file(join(f.root, ".agents/skills/private/SKILL.md")).exists()).toBe(false);
      const after = await a.run(input);
      expect(array(after.history)).toHaveLength(4);
      expect(JSON.stringify(after)).not.toContain(f.root);
      expect(first(after, "SKILLS").blocked).toBe("exists");
      expect(f.requests).toHaveLength(0);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 30_000);

native("Import refuses changed sources, executable content, permission overrides, existing empty targets and a parent Git scope", async () => {
  const f = await loopback();
  try {
    await seed(f, false);
    const app = await http(f);
    try {
      const { run } = await client(app, f.cwd);
      const firstView = await run(scan);
      await appendFile(join(f.cwd, ".claude/skills/beta/SKILL.md"), "\nChanged");
      await run(apply(first(firstView, "SKILLS").id), 409);
      await Bun.write(join(f.cwd, ".claude/skills/alfa/more.sh"), "false");
      await Bun.write(join(f.cwd, ".claude/commands/hello.md"), "! echo PRIVATE_FIXTURE");
      await Bun.write(join(f.cwd, ".claude/agents/reader.md"), "---\nname: reader\ndescription: demo\npermissionMode: acceptEdits\n---\nRead");
      await Bun.write(join(f.cwd, "AGENTS.md"), "");
      await run(apply(first(firstView, "AGENTS_MD").id), 409);
      const blocked = await run(scan);
      for (const key of ["SKILLS", "COMMANDS", "SUBAGENTS"]) expect(first(blocked, key)).toEqual({ kind: key, blocked: "unsafe" });
      expect(first(blocked, "AGENTS_MD").blocked).toBe("exists");
      expect(await Bun.file(join(f.cwd, "AGENTS.md")).text()).toBe("");
      await rename(join(f.cwd, ".git"), join(f.root, ".git"));
      await run(scan, 409);
      expect(await Bun.file(join(f.cwd, ".agents/skills/alfa/SKILL.md")).exists()).toBe(false);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 20_000);

test.skipIf(!Bun.which("codex") || process.platform === "win32")("A linked source, linked destination or shared host cannot redirect an import", async () => {
  const f = await loopback();
  try {
    await seed(f, false);
    const app = await http(f);
    try {
      const { run } = await client(app, f.cwd);
      await run(scan);
      await link(join(f.cwd, "CLAUDE.md"), join(f.root, "linked.md"));
      await run(scan, 409);
      await rename(join(f.cwd, "CLAUDE.md"), join(f.root, "copy.md"));
      await Bun.write(join(f.cwd, "CLAUDE.md"), "Local project instructions");
      await mkdir(join(f.cwd, ".cursor"));
      await symlink(join(f.profile, "config.toml"), join(f.cwd, ".cursor/cli.json"));
      await run({ ...scan, source: "cursor" }, 409);
      const view = await run(scan);
      expect(first(view, "SKILLS").id).toMatch(/^[a-f0-9]{64}$/u);
      await symlink(f.profile, join(f.cwd, ".agents"));
      await run(scan, 409);
      await run(apply(first(view, "SKILLS").id), 409);
      expect(await Bun.file(join(f.profile, "skills/alfa/SKILL.md")).exists()).toBe(false);
    } finally { await app.stop(); }
    await f.share();
    const s = await f.open();
    await expect(s.request("provider_action", { ...scan, directLocal: true })).rejects.toMatchObject({ code: "local_only" });
  } finally { await f.close(); }
}, 20_000);
