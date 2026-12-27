import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { peerCatalog } from "./peer-catalog.ts";
import { sessionKey, WebError, type SessionKey } from "./protocol.ts";
import type { Resource } from "./peer-files.ts";

const id = z.string().regex(/^[a-f0-9]{64}$/u);
export const pluginInput = z.discriminatedUnion("action", [
  z.strictObject({ sessionId: sessionKey, action: z.literal("list"), search: z.string().trim().max(120).default(""),
    kind: z.enum(["", "skill", "prompt", "mcp", "theme", "native"]).default(""), offset: z.int().min(0).max(1024).default(0) }),
  z.strictObject({ sessionId: sessionKey, action: z.literal("preview"), id, reference: z.string().max(320).optional() }),
  z.strictObject({ sessionId: sessionKey, action: z.literal("start"), confirmed: z.literal(true),
    useCodexExposure: z.literal(true).optional(), ids: z.array(id).min(1).max(24).refine(list => new Set(list).size === list.length) }),
]);

const changed = () => new WebError(409, "plugin_changed", "资源已变化或不支持加载，请刷新后重新选择。");
const expose = ({ body, url, references, palette, ...item }: Resource) => ({
  ...item, url, preview: !!(body || url || palette), ...(references && { references: Object.keys(references) }),
});

export async function pluginBridge(env: NodeJS.ProcessEnv, input: z.infer<typeof pluginInput>, signal: AbortSignal,
  workspace: (sessionId: SessionKey) => Promise<string>, start: (cwd: string, plugins: PeerPlugins) => Promise<unknown>,
  profile?: string) {
  const cwd = await workspace(input.sessionId);
  const files = await peerCatalog(env, signal, profile);
  signal.throwIfAborted();
  if (await workspace(input.sessionId) !== cwd) throw changed();
  if (input.action === "list") {
    const term = input.search.toLowerCase();
    const rows = [...files.rows.values()].filter(item =>
      (!input.kind || (input.kind === "native" ? item.reason === "native" : input.kind === item.kind)) &&
      [item.name, item.from, item.description].some(text => text.toLowerCase().includes(term)));
    rows.sort((a, b) => Number(!!b.alias) - Number(!!a.alias) ||
      Number(a.kind === "mcp") - Number(b.kind === "mcp") || a.from.localeCompare(b.from) || a.name.localeCompare(b.name));
    const page = rows.slice(input.offset, input.offset + 48).map(expose);
    return { items: page, total: rows.length, incomplete: files.incomplete };
  }
  if (input.action === "preview") {
    const item = files.rows.get(input.id);
    if (!item || (!item.body && !item.url && !item.palette)) throw changed();
    if (input.reference !== undefined) {
      if (!item.references || !Object.hasOwn(item.references, input.reference)) throw changed();
      return { text: item.references[input.reference] };
    }
    return { item: { ...expose(item), body: item.body, url: item.url, palette: item.palette } };
  }
  const selected: Resource[] = [];
  for (const id of input.ids) {
    const item = files.rows.get(id);
    if (!item?.alias || item.reason || item.exposure && !input.useCodexExposure) throw changed();
    if (selected.some(other => other.kind === item.kind && other.alias === item.alias)) {
      throw new WebError(409, "plugin_conflict", "选中的资源重名，请保留其中一个版本。");
    }
    selected.push(item);
  }
  return { session: await start(cwd, new PeerPlugins(selected)) };
}

type Skill = { name: string; description: string; path: string; enabled: boolean; scope: string; pluginId: string; details: string };

// A private snapshot pins exactly what was confirmed. Never load a foreign package directory as a capability root.
export class PeerPlugins {
  readonly skills: Skill[] = [];
  readonly prompts = new Map<string, string>();
  readonly servers: Record<string, { url: string }> = {};
  #root?: string;
  constructor(private readonly selected: Resource[]) {}

  async stage() {
    try {
      for (const { alias, kind, body, description, url, references, explicitOnly } of this.selected) {
        if (!alias) throw changed();
        if (kind === "mcp" && url) this.servers[alias] = { url };
        else if (kind === "prompt" && body) this.prompts.set(alias, body);
        else if (kind === "skill" && body) {
          const dir = join(await this.root(), alias);
          await mkdir(dir, { mode: 0o700 });
          const path = join(dir, "SKILL.md");
          for (const [ref, text] of Object.entries(references ?? {})) {
            const target = join(dir, ref);
            await mkdir(dirname(target), { recursive: true, mode: 0o700 });
            await writeFile(target, text, { mode: 0o600, flag: "wx" });
          }
          if (explicitOnly) {
            await mkdir(join(dir, "agents"), { mode: 0o700 });
            await writeFile(join(dir, "agents", "openai.yaml"), "policy:\n  allow_implicit_invocation: false\n",
              { mode: 0o600, flag: "wx" });
          }
          const details = description || alias;
          await writeFile(path, "---\nname: " + alias + "\ndescription: " + JSON.stringify(details) + "\n---\n" + body + "\n",
            { mode: 0o600, flag: "wx" });
          this.skills.push({ name: alias, description: details, details, path, enabled: true, pluginId: "", scope: "peer" });
        } else throw changed();
      }
    } catch {
      await this.close();
      throw changed();
    }
  }

  private async root() {
    return this.#root ??= await mkdtemp(join(tmpdir(), "web-plugins-"));
  }

  async close() {
    const root = this.#root;
    this.#root = undefined;
    if (root) await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}
