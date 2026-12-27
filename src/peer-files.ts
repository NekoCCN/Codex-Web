import { createHmac, randomBytes } from "node:crypto";
import { opendir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { dedicatedCommands, terminalOnlyCommands } from "./command-ownership.ts";
import { record, type WireObject } from "./protocol.ts";
import { downloadWorkspaceFile } from "./workspace-download.ts";
import { peerPalette, type PeerPalette } from "./peer-theme.ts";

const key = randomBytes(32);
const digest = (value: unknown) => createHmac("sha256", key).update(JSON.stringify(value)).digest("hex");
const clean = (value: unknown, max = 120) => typeof value === "string"
  ? value.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim().slice(0, max) : "";
const reserved = new Set<string>([...dedicatedCommands, ...terminalOnlyCommands]);
const kinds = ["skill", "prompt", "mcp", "extension", "theme", "hook", "app"] as const;
export type Kind = typeof kinds[number];
export type Resource = {
  id: string; kind: Kind; name: string; from: string; description: string;
  local?: "disabled" | "name" | "target";
  references?: Record<string, string>;
  explicitOnly?: true;
  exposure?: "direct" | "deferred" | "codemode";
  palette?: PeerPalette;
  alias?: string; body?: string; url?: string; reason?: "native" | "policy" | "credentials";
};

export function inside(root: string, path: string) {
  const local = relative(root, path);
  return !!local && local !== ".." && !local.startsWith(".." + sep) && !isAbsolute(local);
}

// A portable endpoint cannot inherit headers, auth, tool filters, disabled flags or command execution.
function portableUrl(config: WireObject) {
  if (typeof config.url !== "string" || config.url.length > 300 || (config.enabled !== undefined && config.enabled !== true) ||
      Object.keys(config).some(key => !["url", "enabled", "type", "description", "transport", "exposure"].includes(key)) ||
      [config.type, config.transport].some(v => v !== undefined && !["http", "streamable-http", "streamable_http"].includes(String(v)))) return;
  try {
    const url = new URL(config.url);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) return;
    if (url.username || url.password || url.search || url.hash || /[?#$\\@\s]/u.test(config.url) ||
        !/^\/(?:(?:(?:api\/)?v[1-9]\/|api\/)?mcp(?:-server)?\/?|v[1-9]\/?)?$/iu.test(url.pathname)) return;
    return url.href;
  } catch { return; }
}

export class PeerFiles {
  readonly rows = new Map<string, Resource>();
  localServers: WireObject = {};
  readonly #read = new Set<string>();
  #budget = 16 * 1024 * 1024;
  #entries = 12_000;
  incomplete = false;
  constructor(readonly root: string, readonly prefix: string, readonly signal: AbortSignal) {}

  get full() {
    this.signal.throwIfAborted();
    if (this.rows.size >= 1024 || this.#budget <= 0 || this.#entries <= 0) return this.incomplete = true;
    return false;
  }

  async entries(path: string) {
    const rows: { name: string; path: string; directory: boolean }[] = [];
    if (this.full || (path !== this.root && !inside(this.root, path)) ||
        await realpath(path).catch(() => "") !== path) return rows;
    try {
      for await (const item of await opendir(path)) {
        if (--this.#entries <= 0 || rows.length >= 2048) { this.incomplete = true; break; }
        if (!item.isDirectory() && !item.isFile() || /[\p{Cc}\p{Cf}]/u.test(item.name)) continue;
        rows.push({ name: item.name, path: join(path, item.name), directory: item.isDirectory() });
      }
    } catch { this.incomplete = true; }
    return rows.sort((a, b) => a.name.localeCompare(b.name));
  }

  async text(path: string, max = 512 * 1024) {
    if (this.full || !inside(this.root, path) || --this.#entries <= 0) return;
    try {
      // An absolute download path can point anywhere. Only pass checked relative names.
      const response = await downloadWorkspaceFile(this.root, relative(this.root, path), new Headers());
      const size = Number(response.headers.get("Content-Length"));
      if (!size || size > max || size > this.#budget) {
        await response.body?.cancel();
        this.incomplete = true;
        return;
      }
      this.#budget -= size;
      return new TextDecoder("utf-8", { fatal: true }).decode(await response.arrayBuffer());
    } catch (error) {
      if ((error as { status?: number }).status !== 404) this.incomplete = true;
    }
  }

  async json(path: string) {
    const text = await this.text(path);
    if (text) try {
      const value = JSON.parse(text);
      if (value && typeof value === "object" && !Array.isArray(value)) return record(value);
      this.incomplete = true;
    } catch { this.incomplete = true; }
  }

  add(kind: Kind, from: string, name: string, data: Partial<Resource> = {}) {
    name = clean(name);
    from = clean(from, 180);
    if (!name || !from || this.full) return;
    const id = digest([kind, from, name, data]);
    this.rows.set(id, { kind, name, from, description: "", ...data, id });
  }

  native(kind: Kind, from: string, name: string) {
    this.add(kind, from, name, { reason: "native" });
  }

  async theme(from: string, path: string) {
    if (this.#read.has(path) || !/\.json$/iu.test(path)) return;
    this.#read.add(path);
    const text = await this.text(path, 96 * 1024);
    if (!text) return;
    let palette: PeerPalette | undefined;
    try { palette = peerPalette(JSON.parse(text)); } catch { /* No parser details or raw theme contents in the response. */ }
    if (palette) this.add("theme", from, basename(path), { palette });
    else this.native("theme", from, basename(path));
  }

  servers(from: string, servers: unknown, disabled = false) {
    for (const [name, item] of Object.entries(record(servers))) {
      if (this.full) break;
      if (!/^[a-z0-9][a-z0-9._-]{0,79}$/iu.test(name)) continue;
      const config = record(item);
      const exposure = config.exposure === undefined || config.exposure === "codemode-deferred" ? "codemode" : config.exposure;
      const restricted = disabled || config.enabled === false || Object.hasOwn(config, "toolExposure");
      const url = portableUrl(config);
      const alias = this.prefix + "_" + name.toLowerCase().replace(/[.-]/gu, "_").slice(0, 38) + "_" + digest([from, name, url]).slice(0, 8);
      const local = record(this.localServers[name]);
      const target = typeof config.command === "string" && config.command === local.command &&
        config.cwd === local.cwd && JSON.stringify(config.args ?? []) === JSON.stringify(local.args ?? []) ||
        typeof config.url === "string" && config.url === local.url;
      const match = Object.hasOwn(this.localServers, name)
        ? local.enabled === false ? "disabled" : target ? "target" : "name" : undefined;
      if (restricted || match === "disabled" && target ||
          exposure !== "direct" && exposure !== "deferred" && exposure !== "codemode") {
        this.add("mcp", from, name, { local: match, reason: "policy" });
      } else {
        this.add("mcp", from, name, { local: match,
          ...(url ? { alias, url, exposure, description: new URL(url).origin } : { reason: config.command ? "native" : "credentials" }) });
      }
    }
  }

  async #references(path: string, body: string) {
    const files: Record<string, string> = {};
    const pattern = /(?:^|[\s(\x60\[\x22\x27])(?:\.\/)?((?:references|docs)\/(?:[a-z0-9_][\w.-]{0,60}\/){0,3}[a-z0-9_][\w.-]{0,90}\.(?:md|txt))(?=$|[#\s)\x60\]\x22\x27,])/giu;
    let left = 256 * 1024;
    const seen = new Set<string>();
    for (const [, ref] of body.matchAll(pattern)) {
      if (seen.has(ref)) continue;
      seen.add(ref);
      if (seen.size > 12 || left <= 0) { this.incomplete = true; break; }
      const text = await this.text(join(dirname(path), ref), Math.min(48 * 1024, left));
      if (!text || text.includes("\0")) { this.incomplete = true; continue; }
      files[ref] = text;
      left -= Buffer.byteLength(text);
    }
    if (Object.keys(files).length) return files;
  }

  async markdown(kind: "skill" | "prompt", from: string, path: string, disabled = false) {
    if (this.#read.has(path) || !path.endsWith(".md")) return;
    this.#read.add(path);
    const file = await this.text(path, 96 * 1024);
    if (!file || file.includes("\0")) return;
    const match = /^---\r?\n([\s\S]{0,16384}?)\r?\n---(?:\r?\n|$)/u.exec(file);
    let meta: WireObject = {};
    if (match) try { meta = record(Bun.YAML.parse(match[1])); } catch { this.incomplete = true; return; }
    else if (/^---\r?\n/u.test(file)) { this.incomplete = true; return; }
    const body = file.slice(match?.[0].length ?? 0).trim();
    if (!body || Buffer.byteLength(JSON.stringify(body)) > 160_000) { this.incomplete = true; return; }
    const name = kind === "skill" ? clean(meta.name) || basename(dirname(path)) : basename(path, ".md");
    const description = clean(meta.description, 440);
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/gu, "-").slice(0, 54).replace(/^-|-$/gu, "");
    const alias = this.prefix + "-" + (slug || digest([from, name]).slice(0, 8));
    const explicitOnly = kind === "skill" && meta["disable-model-invocation"] === true;
    const restricted = (!explicitOnly && Object.hasOwn(meta, "disable-model-invocation") && meta["disable-model-invocation"] !== false) ||
      (Object.hasOwn(meta, "user-invocable") && meta["user-invocable"] !== true) ||
      ["allowed-tools", "hooks", "context", "agent"].some(key => Object.hasOwn(meta, key));
    if (disabled || restricted) return this.add(kind, from, name, { reason: "policy" });
    const references = kind === "skill" ? await this.#references(path, body) : undefined;
    this.add(kind, from, name, { description, body, references, ...(explicitOnly && { explicitOnly: true }),
      ...(kind === "prompt" && reserved.has(alias) ? { reason: "native" as const } : { alias }) });
  }

  async documents(kind: "skill" | "prompt", from: string, root: string, depth: number,
    accept: (path: string) => boolean = () => true, disabled = false): Promise<void> {
    if (this.full || !inside(this.root, root)) return;
    if (root.endsWith(".md")) {
      if (accept(root)) await this.markdown(kind, from, root, disabled);
      return;
    }
    for (const file of await this.entries(root)) {
      if (this.full) return;
      if (file.name.startsWith(".") || file.name === "node_modules") continue;
      if (file.directory) {
        if (depth > 0) await this.documents(kind, from, file.path, depth - 1, accept, disabled);
      } else if ((kind === "skill" ? file.name === "SKILL.md" : file.name.endsWith(".md")) && accept(file.path)) {
        await this.markdown(kind, from, file.path, disabled);
      }
    }
  }
}
