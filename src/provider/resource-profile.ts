import { createHash } from "node:crypto";
import { lstat, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";
import { array, record, WebError, type WireObject } from "../protocol.ts";
import { str } from "./projection.ts";
import type { Rpc } from "./rpc.ts";

export type ProfileRoot = { directory: string; home?: string };
export type Profile = Awaited<ReturnType<typeof readProfile>>;
export const changed = () => new WebError(409, "resource_changed", "配置、来源或组件状态已改变，请刷新后核对。");
export const unconfirmed = () => new WebError(409, "resource_unconfirmed", "操作可能已生效。请刷新并检查本机 Codex 设置，避免重复提交。");
export const safeKey = (key: string) => /^[a-z0-9_-][a-z0-9_.-]{0,127}$/iu.test(key) &&
  !["__proto__", "constructor", "prototype"].includes(key) && !key.includes("..");
export const marketFolder = (name: string) => /^[\p{L}\p{N}_-][\p{L}\p{N}_ .-]{0,99}$/u.test(name) &&
  name.trim() === name && !name.includes("..") && !/^(?:node_modules|dist|target|vendor|build|credentials?|secrets?|keys?|private|tokens?)$/iu.test(name);

async function stat(path: string) {
  const info = await lstat(path).catch(error => {
    if (error.code !== "ENOENT") throw changed();
  });
  if (info && ((!info.isDirectory() && (!info.isFile() || info.nlink !== 1)) ||
      process.platform !== "win32" && ((info.mode & 0o022) || info.uid !== process.getuid?.()))) throw changed();
  return info;
}
export { stat as resourceNode };

export async function readProfile(rpc: Rpc, cwd: string, root?: ProfileRoot) {
  if (!root || rpc.socket || !isAbsolute(root.directory) || await realpath(root.directory).catch(() => "") !== root.directory ||
      !(await stat(root.directory))?.isDirectory()) throw changed();
  const path = join(root.directory, "config.toml");
  const file = await stat(path);
  if (file && !file.isFile()) throw changed();
  // Keep raw layers local. Only their identity and the selected entry are used.
  const result = await rpc.request("config/read", { cwd, includeLayers: true, excludeOrigins: true }, 5000);
  const layers = array(result.layers).map(record).filter(layer => layer.disabledReason == null);
  const users = layers.filter(layer => record(layer.name).type === "user");
  const layer = users[0];
  if (users.length !== 1 || !layer || record(layer.name).file !== path || record(layer.name).profile !== null ||
      !str(layer.version) || record(result.config).profile != null) throw changed();
  const user = record(layer.config);
  const exclusive = (group: "plugins" | "mcp_servers" | "features" | "model_providers" | "marketplaces" | "tui", key: string) => layers.every(other =>
    other === layer || (group === "marketplaces"
      ? !Object.keys(record(record(other.config)[group])).some(name => name.toLowerCase() === key.toLowerCase())
      : !Object.hasOwn(record(record(other.config)[group]), key)));
  const exclusiveDefault = layers.every(other => other === layer || !Object.hasOwn(record(other.config), "model_provider"));
  const identity = [layer.version, file?.dev, file?.ino, file?.size, file?.ctimeMs];
  return { root, path, version: str(layer.version), identity, user, config: record(result.config), exclusive, exclusiveDefault };
}

export async function setEnabled(rpc: Rpc, profile: Profile, group: "plugins" | "mcp_servers", key: string, enabled: boolean) {
  const result = await rpc.request("config/value/write", {
    keyPath: group + "." + JSON.stringify(key) + ".enabled", mergeStrategy: "replace", value: enabled, expectedVersion: profile.version,
  }, 15_000);
  if (result.status !== "ok" || result.filePath !== profile.path || !str(result.version) || result.overriddenMetadata) throw unconfirmed();
}

// Pin the local files the user inspected, including nested scripts and hooks.
export async function packageIdentity(root: string, budget = { left: 8192 }) {
  if (await realpath(root).catch(() => "") !== root) throw changed();
  const pending = [root];
  const hash = createHash("sha256");
  while (pending.length) {
    const path = pending.pop()!;
    const info = await stat(path);
    if (!info || --budget.left < 0) throw changed();
    hash.update(JSON.stringify([path, info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs]));
    if (info.isDirectory()) {
      const entries = await readdir(path);
      if (entries.length + pending.length > budget.left) throw changed();
      for (const name of entries.sort()) pending.push(join(path, name));
    }
  }
  return hash.digest("hex");
}

export type Plugin = { id: string; name: string; market: string; path: string; nativeId: string; data: WireObject };

export function marketLocation(path: string, cwd: string, profile?: ProfileRoot) {
  if (!path || normalize(path) !== path) return;
  const root = dirname(dirname(dirname(path)));
  if (![join(root, ".agents", "plugins", "marketplace.json"), join(root, ".agents", "plugins", "api_marketplace.json")].includes(path)) return;
  if (root === profile?.home) return { root, type: "home" };
  if (root === cwd || root.startsWith(cwd + sep)) return { root, type: "project" };
  if (profile && (root.startsWith(join(profile.directory, "marketplaces") + sep) ||
      root === join(profile.directory, ".tmp", "plugins"))) return { root, type: "profile" };
}

export async function pluginIdentity(item: Plugin, cwd: string, profile: Profile) {
  const { name, market, path, nativeId, data } = item;
  const location = marketLocation(path, cwd, profile.root);
  if (!location || !safeKey(name) || !safeKey(market) || nativeId !== name + "@" + market ||
      data.remotePluginId != null || data.shareContext != null || data.mustShowInstallationInterstitial === true ||
      data.installPolicy !== "AVAILABLE" || data.availability !== "AVAILABLE" || data.disabledReason != null ||
      !profile.exclusive("plugins", nativeId) || await realpath(path).catch(() => "") !== path) throw changed();
  const file = await stat(path);
  if (!file?.isFile()) throw changed();
  if (location.type === "project" && location.root !== cwd) {
    const entry = record(record(profile.user.marketplaces)[market]);
    if (entry.source_type !== "local" || entry.source !== location.root || !profile.exclusive("marketplaces", market)) throw changed();
    const parents = location.root.slice(cwd.length + 1).split(sep);
    if (parents.length > 2 || parents.some(part => !marketFolder(part))) throw changed();
    let parent = cwd;
    for (const part of parents) {
      parent = join(parent, part);
      if (!(await stat(parent))?.isDirectory()) throw changed();
    }
  }
  const src = record(data.source);
  const local = str(src.path);
  if (src.type !== "local" || normalize(local) !== local || !local.startsWith(location.root + sep)) throw changed();
  const cache = join(profile.root.directory, "plugins", "cache", market, name);
  for (const folder of [dirname(dirname(dirname(cache))), dirname(dirname(cache)), dirname(cache), cache]) {
    const info = await stat(folder);
    if (info && !info.isDirectory()) throw changed();
  }
  const cached = !!(await stat(cache));
  if (cached !== data.installed || (!cached && Object.hasOwn(record(profile.user.plugins), nativeId))) throw changed();
  if (cached && (!str(data.localVersion) || !safeKey(str(data.localVersion)) ||
      !(await stat(join(cache, str(data.localVersion))))?.isDirectory())) throw changed();
  const source = await packageIdentity(local);
  const installed = cached ? await packageIdentity(cache) : undefined;
  return { source, installed, version: profile.identity, file: [file.dev, file.ino, file.size, file.ctimeMs] };
}
