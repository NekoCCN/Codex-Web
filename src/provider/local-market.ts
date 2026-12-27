import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open, opendir, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { record } from "../protocol.ts";
import type { Catalog } from "./catalog.ts";
import { str } from "./projection.ts";
import { changed, marketFolder, packageIdentity, readProfile, resourceNode, safeKey, unconfirmed, type Profile } from "./resource-profile.ts";

type Choice = { root: string; manifest: string; name: string; plugins: string[]; operation: "add" | "remove"; digest: string };
const identifier = (name: string) => safeKey(name) && !/^(?:openai|codex)(?:[-_.]|$)|(?:secret|api.?key|credential|password|token)/iu.test(name);

async function directory(path: string) {
  const info = await resourceNode(path);
  if (info && (!info.isDirectory() || await realpath(path) !== path)) throw changed();
  return info;
}

async function project(cwd: string, profile: Profile) {
  const { home, directory: config } = profile.root;
  if (!home || !isAbsolute(cwd) || dirname(cwd) === cwd || cwd === home || home.startsWith(cwd + sep) ||
      cwd === config || config.startsWith(cwd + sep) || cwd.startsWith(config + sep) || /[#\p{Cc}\p{Cf}]/u.test(cwd) ||
      cwd !== cwd.trim() || cwd.split(sep).some(part => /^\.(?:git|ssh|aws|config|gnupg|codex|kube|docker|agents|local)$/iu.test(part))) throw changed();
  const root = await directory(cwd);
  if (!root) throw changed();
  return [root.dev, root.ino];
}

async function manifest(root: string) {
  const base = join(root, ".agents", "plugins");
  if (!await directory(dirname(base)) || !await directory(base)) return;
  for (const file of ["marketplace.json", "api_marketplace.json"]) {
    const path = join(base, file);
    const info = await resourceNode(path);
    if (!info) continue;
    if (!info.isFile() || !info.size || info.size > 128 * 1024 || await realpath(path) !== path) throw changed();
    const stream = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = await stream.stat();
      if (stat.dev !== info.dev || stat.ino !== info.ino || stat.nlink !== 1 || stat.size !== info.size) throw changed();
      const bytes = Buffer.alloc(info.size + 1);
      if ((await stream.read(bytes, 0, bytes.length, 0)).bytesRead !== info.size) throw changed();
      const value = record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, info.size))));
      return { value, path, id: [path, info.dev, info.ino, info.ctimeMs, createHash("sha256").update(bytes).digest("hex")] };
    } finally { await stream.close(); }
  }
}

function registered(profile: Profile, name: string, root: string) {
  if (!profile.exclusive("marketplaces", name)) throw changed();
  const records = [profile.user, profile.config].map(config => {
    const entries = record(config.marketplaces);
    for (const [key, entry] of Object.entries(entries)) {
      if (key !== name && (key.toLowerCase() === name.toLowerCase() || record(entry).source === root)) throw changed();
    }
    return entries[name];
  });
  if (records.every(row => row == null)) return false;
  if (records.some(row => record(row).source_type !== "local" || record(row).source !== root) ||
      Object.keys(record(records[0])).some(key => !["source", "source_type"].includes(key))) throw changed();
  return true;
}

// marketplace/add may clean abandoned native staging checkouts. Do not run
// that operation against redirected paths, occupied staging or name conflicts.
async function checkCache(profile: Profile, name: string, adding: boolean) {
  for (const config of [profile.user, profile.config]) {
    if (Object.keys(record(config.plugins)).some(key => key.toLowerCase().endsWith("@" + name.toLowerCase()))) throw changed();
  }
  const base = profile.root.directory;
  const cache = join(base, "plugins", "cache", name);
  if (await directory(join(base, "plugins")) && await directory(dirname(cache)) &&
      await directory(cache) && (await readdir(cache)).length) throw changed();
  if (!adding || !await directory(join(base, ".tmp"))) return;
  const snapshots = join(base, ".tmp", "marketplaces");
  if (!await directory(snapshots)) return;
  if (await resourceNode(join(snapshots, name))) throw changed();
  const staging = join(snapshots, ".staging");
  if (await directory(staging) && (await readdir(staging)).length) throw changed();
  for (const file of [".staging.lock", ".staging-cleanup.lock"]) {
    const lock = await resourceNode(join(snapshots, file));
    if (lock && !lock.isFile()) throw changed();
  }
}

async function inspect(cwd: string, root: string, profile: Profile, budget: { left: number }): Promise<Choice | undefined> {
  const parents = root === cwd ? [] : relative(cwd, root).split(sep);
  if (parents.length > 2 || parents.some(part => !marketFolder(part))) throw changed();
  let at = cwd;
  for (const part of parents) {
    at = join(at, part);
    if (!await directory(at)) throw changed();
  }
  const data = await manifest(root);
  if (!data) return;
  const { value, id } = data;
  const name = str(value.name);
  if (!identifier(name) || !Array.isArray(value.plugins) || !value.plugins.length || value.plugins.length > 32) throw changed();
  const operation = registered(profile, name, root) ? "remove" : "add";
  await checkCache(profile, name, operation === "add");
  const plugins: string[] = [];
  const files = [];
  for (const raw of value.plugins) {
    const row = record(raw), plugin = str(row.name);
    const source = record(row.source);
    const path = typeof row.source === "string" ? row.source : source.source === "local" ? str(source.path) : "";
    const parts = path.slice(2).split("/");
    const policy = record(row.policy).installation;
    if (!identifier(plugin) || plugins.some(other => other.toLowerCase() === plugin.toLowerCase()) ||
        !path.startsWith("./") || parts.length > 5 || parts.some(part => !marketFolder(part)) ||
        policy != null && policy !== "AVAILABLE") throw changed();
    let packageRoot = root;
    for (const part of parts) {
      packageRoot = join(packageRoot, part);
      if (!await directory(packageRoot)) throw changed();
    }
    // Refuse packages with links or untrusted file ownership even though
    // registration does not install them. The source stays live after add.
    files.push(await packageIdentity(packageRoot, budget));
    plugins.push(plugin);
  }
  const digest = JSON.stringify([profile.identity, await project(cwd, profile), root, name, operation, id, files]);
  return { root, manifest: data.path, name, plugins, operation, digest };
}

export class LocalMarkets {
  readonly #offers = new Map<string, Choice & { expires: number }>();
  constructor(readonly catalog: Catalog, readonly cwd: string) {}
  #profile = () => readProfile(this.catalog.rpc, this.cwd, this.catalog.skillProfile);

  async #available() {
    // Home and project marketplaces may be automatically discovered even
    // when they have no registration in the user's config.toml.
    const result = await this.catalog.rpc.request("plugin/list", { cwds: [this.cwd], marketplaceKinds: ["local"] }, 8000);
    if (!Array.isArray(result.marketplaces) || !Array.isArray(result.marketplaceLoadErrors) ||
        result.marketplaceLoadErrors.length) throw changed();
    const known = result.marketplaces.map(record);
    return (item: Choice) => known.every(other => str(other.name).toLowerCase() !== item.name.toLowerCase() ||
      other.path === item.manifest && other.name === item.name);
  }

  async list() {
    this.#offers.clear();
    const profile = await this.#profile();
    await project(this.cwd, profile);
    const queue = [{ root: this.cwd, depth: 0 }];
    const choices: Choice[] = [];
    const budget = { left: 4096 };
    let truncated = false;
    // The browser can only choose a short-lived ticket. No source strings,
    // absolute paths, repository URLs, refs or shell commands are accepted.
    for (const { root, depth } of queue) {
      if (choices.length >= 32 || budget.left <= 0) { truncated = true; break; }
      try {
        if (!await directory(root)) continue;
        const item = await inspect(this.cwd, root, profile, budget);
        if (item) choices.push(item);
        if (depth >= 2) continue;
        let seen = 0;
        for await (const entry of await opendir(root)) {
          if (++seen > 1000 || queue.length >= 96) { truncated = true; break; }
          if (entry.isDirectory() && marketFolder(entry.name)) queue.push({ root: join(root, entry.name), depth: depth + 1 });
        }
      } catch { truncated = true; }
    }
    const available = await this.#available();
    const items = choices.flatMap(item => {
      if (!available(item) || choices.some(other => other !== item && other.name.toLowerCase() === item.name.toLowerCase())) {
        truncated = true;
        return [];
      }
      const id = randomBytes(32).toString("hex");
      this.#offers.set(id, { ...item, expires: Date.now() + 300_000 });
      return [{ id, name: item.name, plugins: item.plugins, operation: item.operation, folder: relative(this.cwd, item.root) || "." }];
    });
    return { items, truncated };
  }

  async change(id: string, operation: "add" | "remove") {
    const offer = this.#offers.get(id);
    this.#offers.delete(id);
    if (!offer || offer.expires <= Date.now() || offer.operation !== operation) throw changed();
    const available = await this.#available();
    if (!available(offer)) throw changed();
    const profile = await this.#profile();
    await project(this.cwd, profile);
    const check = await inspect(this.cwd, offer.root, profile, { left: 4096 }).catch(() => undefined);
    if (!check || check.digest !== offer.digest) throw changed();
    const { name, root } = check;
    try {
      if (operation === "add") {
        const reply = await this.catalog.rpc.request("marketplace/add", { source: root }, 15_000);
        if (reply.alreadyAdded !== false || reply.marketplaceName !== name || reply.installedRoot !== root) throw unconfirmed();
      } else {
        // marketplace/remove recursively removes a same-name native snapshot.
        // A versioned config edit unregisters only this exact local source.
        const reply = await this.catalog.rpc.request("config/value/write", {
          keyPath: "marketplaces." + JSON.stringify(name), value: null, mergeStrategy: "replace", expectedVersion: profile.version,
        }, 15_000);
        if (reply.status !== "ok" || reply.filePath !== profile.path || !str(reply.version) || reply.overriddenMetadata) throw unconfirmed();
      }
      const after = await this.#profile();
      if (registered(after, name, root) !== (operation === "add") || !await directory(root)) throw unconfirmed();
      this.catalog.refresh();
      return { ok: true };
    } catch { throw unconfirmed(); }
  }
}
