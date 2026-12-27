import { expect, test } from "bun:test";
import { appendFile, mkdir, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { array, record, type WireObject } from "../../src/protocol.ts";
import { Catalog } from "../../src/provider/catalog.ts";
import type { Account } from "../../src/provider/account.ts";
import type { Rpc } from "../../src/provider/rpc.ts";
import { http } from "../codex-http.ts";
import { loopback } from "./loopback.ts";

const native = test.skipIf(!Bun.which("codex"));
const row = (state: WireObject) => array(state.skills).map(record).find(item => item.name === "demo")!;
const toggle = (id: unknown, enabled = false) => ({ action: "skill_toggle", confirmProfile: true, enabled, id });

async function fixture() {
  const f = await loopback();
  const dir = join(f.cwd, ".agents", "skills", "demo");
  const path = join(dir, "SKILL.md"), config = join(f.profile, "config.toml");
  const content = "---\nname: demo\ndescription: Private project guidance\n---\nPRIVATE_INSTRUCTIONS";
  await mkdir(dir, { recursive: true });
  await writeFile(path, content);
  return Object.assign(f, { path, content, config });
}

native("HTTP skill toggles use the selected profile, reject forged selectors and refresh other sessions", async () => {
  const f = await fixture();
  try {
    const original = await Bun.file(f.config).text();
    const app = await http(f);
    try {
      const create = async () => "sessions/" + record((await app.api("sessions", { cwd: f.cwd })).session).id;
      const a = await create(), b = await create();
      const lookup = async (key: string) => row(await app.api(key + "/provider"));
      const first = await lookup(a);
      expect(first).toMatchObject({ name: "demo", scope: "repo", description: "Private project guidance", enabled: true, invocation: "$demo" });
      expect(first.id).toMatch(/^[a-f0-9]{64}$/u);
      expect(JSON.stringify(first)).not.toContain(f.root);
      expect(JSON.stringify(first)).not.toContain("PRIVATE_INSTRUCTIONS");
      expect((await lookup(b)).id).not.toBe(first.id);
      const action = a + "/provider-actions";
      const disable = toggle(first.id);
      for (const input of [{ path: f.path }, { directLocal: true }, { confirmProfile: false }, { id: f.path }]) {
        await app.api(action, { ...disable, ...input }, 400);
      }
      const headers = { "Content-Type": "application/json", Origin: app.url.origin,
        "X-OmO-Token": String(app.bootstrap.token), "X-Forwarded-For": "127.0.0.1" };
      const proxied = await fetch(new URL("/api/" + a + "/provider", app.url), { headers });
      expect(row(record(await proxied.json())).id).toBeUndefined();
      expect((await fetch(new URL("/api/" + action, app.url), { method: "POST", headers, body: JSON.stringify(disable) })).status).toBe(403);
      await app.api(b + "/provider-actions", disable, 409);
      await app.api(action, toggle(first.id, true), 409);
      await app.api(action, toggle("0".repeat(64)), 409);
      expect(await Bun.file(f.config).text()).toBe(original);
      expect(await app.api(action, disable)).toEqual({ ok: true });
      expect(await Bun.file(f.config).text()).toContain("[[skills.config]]");
      const second = await lookup(b);
      expect(second.enabled).toBe(false);
      expect(second.invocation).toBeUndefined();
      await app.api(b + "/actions", { action: "command", invocation: "$demo" }, 400);
      await app.api(action, toggle(first.id, true), 409);
      expect(await app.api(b + "/provider-actions", toggle(second.id, true))).toEqual({ ok: true });
      expect((await lookup(a)).enabled).toBe(true);
      expect((await Bun.file(f.config).text()).trim()).toBe(original.trim());
      expect(await Bun.file(f.path).text()).toBe(f.content);
      expect(f.requests).toHaveLength(0);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 30_000);

native("Fresh native threads use the changed profile when resolving skill mentions", async () => {
  const f = await fixture();
  try {
    const s = await f.open();
    for (const enabled of [false, true]) {
      const skill = row(await s.request("provider_options", { directLocal: true }));
      await s.request("provider_action", { ...toggle(skill.id, enabled), directLocal: true });
      const fresh = await f.open();
      const done = f.next("agent_settled");
      await fresh.request("prompt", { message: "$demo check" });
      await done;
      expect(JSON.stringify(f.requests.at(-1)?.input).includes("PRIVATE_INSTRUCTIONS")).toBe(enabled);
    }
  } finally { await f.close(); }
}, 30_000);

native("Native skill settings are blocked by another active session, changed metadata or a name-based override", async () => {
  const f = await fixture();
  try {
    const a = await f.open(), b = await f.open();
    const local = { directLocal: true };
    const id = row(await a.request("provider_options", local)).id;
    expect(id).toBeString();
    const gate = Promise.withResolvers<string>();
    const request = f.next("request"), done = f.next("agent_settled");
    try {
      f.replies.push(gate.promise);
      await b.request("prompt", { message: "hold" });
      await request;
      await expect(a.request("provider_action", { ...toggle(id), ...local })).rejects.toMatchObject({ code: "skill_busy" });
    } finally { gate.resolve("done"); }
    await done;
    await writeFile(f.path, f.content.replace("Private", "New"));
    await expect(a.request("provider_action", { ...toggle(id), ...local })).rejects.toMatchObject({ code: "skill_unavailable" });
    await f.stop();
    await appendFile(f.config, '\n[[skills.config]]\nname = "demo"\nenabled = false\n');
    const original = await Bun.file(f.config).text();
    const reopened = await f.open();
    const skill = row(await reopened.request("provider_options", local));
    expect(skill.enabled).toBe(false);
    await expect(reopened.request("provider_action", { ...toggle(skill.id, true), ...local })).rejects.toMatchObject({ code: "skill_policy" });
    expect(await Bun.file(f.config).text()).toBe(original);
  } finally { await f.close(); }
}, 30_000);

test.skipIf(!Bun.which("codex") || process.platform === "win32")("Shared servers and linked profile files refuse skill changes", async () => {
  const f = await fixture();
  try {
    const original = await Bun.file(f.config).text();
    const local = { directLocal: true };
    const a = await f.open();
    const id = row(await a.request("provider_options", local)).id;
    await rename(f.config, f.config + ".actual");
    await symlink(f.config + ".actual", f.config);
    await expect(a.request("provider_action", { ...toggle(id), ...local })).rejects.toMatchObject({ code: "skill_unavailable" });
    await f.stop();
    await f.share();
    const b = await f.open();
    expect(row(await b.request("provider_options", local)).id).toBeUndefined();
    await expect(b.request("provider_action", { ...toggle(id), ...local })).rejects.toMatchObject({ code: "local_only" });
    expect(await Bun.file(f.config).text()).toBe(original);
  } finally { await f.close(); }
}, 30_000);

test("Skill details omit paths, icons, prompts, untrusted scopes and ambiguous selectors", async () => {
  const base = { enabled: true, scope: "repo", path: "/work/.agents/skills/demo/SKILL.md", description: "secret=PRIVATE",
    interface: { displayName: "Safe", shortDescription: "Display this", defaultPrompt: "PRIVATE", iconSmall: "/home/PRIVATE" } };
  const skills = [
    { ...base, name: "demo" }, { ...base, name: "admin", scope: "admin" },
    { ...base, name: "outside", path: "/work-other/.agents/skills/other/SKILL.md" },
    { ...base, name: "escape", path: "/work/.agents/skills/../../../outside/SKILL.md" },
    { ...base, name: "dup" }, { ...base, name: "dup" },
  ];
  const rpc = { request: async () => ({ data: [{ cwd: "/work", skills }] }) } as unknown as Rpc;
  const catalog = new Catalog(rpc, {} as Account);
  catalog.skillProfile = { directory: "/profile" };
  const { skills: options } = await catalog.skillOptions("/work", [], "test");
  expect(options[0]).toMatchObject({ name: "demo", displayName: "Safe", description: "Display this" });
  expect(JSON.stringify(options)).not.toMatch(/PRIVATE|SKILL\.md|\/work/u);
  expect(options.slice(1).every(item => !item.id)).toBe(true);
  expect(options.slice(-2).every(item => !item.invocation)).toBe(true);
});

test("Long skill lists stay below the response budget and remain reachable page by page", async () => {
  const skills = Array.from({ length: 300 }, (_, index) => ({ name: "demo-" + index, enabled: true,
    scope: "user", path: "/profile/skills/" + index + "/SKILL.md", description: "文".repeat(1999) }));
  const rpc = { request: async () => ({ data: [{ cwd: "/work", skills }] }) } as unknown as Rpc;
  const catalog = new Catalog(rpc, {} as Account);
  const names: string[] = [];
  while (names.length < skills.length) {
    const page = await catalog.skillOptions("/work", [], "test", names.length);
    expect(page.skillCount).toBe(skills.length);
    expect(page.skills.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(200_000);
    names.push(...page.skills.map(row => row.name));
  }
  expect(names).toEqual(skills.map(row => row.name));
});
