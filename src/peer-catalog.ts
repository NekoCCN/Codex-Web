import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { realpath } from "node:fs/promises";
import { array, record, type WireObject } from "./protocol.ts";
import { inside, PeerFiles } from "./peer-files.ts";

function resourcePath(base: string, value: string) {
  if (!value || isAbsolute(value) || value.includes("\\") || /[\p{Cc}\p{Cf}:]/u.test(value)) return;
  const path = resolve(base, value);
  if (inside(base, path)) return path;
}

function filter(value: unknown, local: string, path: string) {
  if (value === undefined) return true;
  const rules = array(value);
  if (!rules.length || rules.length > 256) return false;
  const rel = local.replace(/\/SKILL\.md$/u, "");
  const full = path.split(sep).join("/");
  const candidates = [local, basename(local), full, rel, basename(rel), full.replace(/\/SKILL\.md$/u, "")];
  let include = false, positive = false, exclude = false, exact = false;
  for (const rule of rules) {
    if (typeof rule !== "string" || !rule || rule.length > 320) return false;
    const spec = rule.replace(/^[!+-]/u, "").replace(/^\.\//u, "").replace(/\/+$/u, "");
    if (!spec) return false;
    if (rule.startsWith("-") || rule.startsWith("+")) {
      if (candidates.includes(spec)) {
        if (rule.startsWith("-")) return false;
        exact = true;
      }
      continue;
    }
    try {
      const glob = new Bun.Glob(spec);
      const matched = candidates.some(name => name === spec || name.startsWith(spec + "/") || glob.match(name));
      if (rule.startsWith("!")) exclude ||= matched;
      else { positive = true; include ||= matched; }
    } catch { return false; }
  }
  return exact || !exclude && (!positive || include);
}

async function resources(files: PeerFiles, base: string, from: string, manifest?: WireObject, filters?: WireObject) {
  for (const key of ["skills", "prompts", "extensions", "themes"] as const) {
    const entries = array(manifest?.[key]);
    if (manifest?.[key] !== undefined && !Array.isArray(manifest[key]) ||
        entries.some(v => typeof v !== "string" || !v.length || v.length > 320) || entries.length > 80) {
      files.incomplete = true;
      continue;
    }
    const patterns = [...(!filters || !entries.length ? [key] : []), ...entries as string[]];
    for (const spec of patterns.slice(0, 80)) {
      if (files.full || /^[!-]/u.test(spec)) continue;
      const glob = spec.search(/[?*[{]/u);
      const head = glob < 0 ? spec : spec.slice(0, spec.lastIndexOf("/", glob) + 1);
      const root = resourcePath(base, head.replace(/^\+/u, ""));
      if (!root) { files.incomplete = true; continue; }
      const accept = (path: string) => {
        const local = relative(base, path).split(sep).join("/");
        return filter(patterns, local, path) && filter(filters?.[key], local, path);
      };
      if (key === "skills" || key === "prompts") {
        await files.documents(key === "skills" ? "skill" : "prompt", from, root, key === "skills" || glob >= 0 ? 7 : 0, accept);
      } else {
        const kind = key === "extensions" ? "extension" : "theme";
        const pattern = kind === "theme" ? /\.json$/iu : /\.[mc]?[jt]s$/iu;
        const add = async (path: string) => kind === "theme" ? files.theme(from, path) : files.native(kind, from, basename(path));
        if (pattern.test(root)) {
          if (accept(root) && await realpath(root).catch(() => "") === root) await add(root);
        } else for (const item of await files.entries(root)) {
          if (item.name.startsWith(".") || !accept(item.path)) continue;
          if ((kind === "extension" && item.directory) || (!item.directory && pattern.test(item.name))) await add(item.path);
        }
      }
    }
  }
}

function packageRoot(root: string, source: string) {
  const npm = /^npm:((?:@[a-z0-9_-][\w.-]*\/)?[a-z0-9_-][\w.-]*)(?:@[^/]+)?$/iu.exec(source);
  if (npm) return join(root, "npm", "node_modules", npm[1]);
  const git = /^(?:git:|https:\/\/)([a-z0-9.-]+\/[\w.-]+\/[\w.-]+?)(?:\.git)?(?:@[^@]+)?$/iu.exec(source);
  if (git && !git[1].split("/").some(p => p === "." || p === "..")) return join(root, "git", git[1]);
  if (source.startsWith("./")) return resourcePath(root, source);
}

export async function peerCatalog(env: NodeJS.ProcessEnv, signal: AbortSignal, profile?: string) {
  const home = env.HOME || env.USERPROFILE;
  const configured = env.ANOTHER_PI_WEB_CLI_AGENT_DIR || env.PI_CODING_AGENT_DIR || (home && join(home, ".pi", "agent"));
  const root = configured && isAbsolute(configured) ? resolve(configured) : "";
  const files = new PeerFiles(root, "pi", signal);
  if (!root || await realpath(root).catch(() => "") !== root) return files;
  if (profile && isAbsolute(profile) && await realpath(profile).catch(() => "") === profile) {
    const local = new PeerFiles(profile, "", signal);
    const config = await local.text(join(profile, "config.toml"));
    if (config) try { files.localServers = record(record(Bun.TOML.parse(config)).mcp_servers); } catch { /* No verified match. */ }
  }
  const settings = await files.json(join(root, "settings.json"));
  if (files.incomplete) return files;
  await resources(files, root, "Pi", settings);
  files.servers("Pi", (await files.json(join(root, "mcp.json")))?.mcpServers);
  const packages = array(settings?.packages);
  if (packages.length > 160) files.incomplete = true;
  for (const item of packages.slice(0, 160)) {
    const filters = record(item);
    const source = typeof item === "string" ? item : filters.source;
    if (files.full || typeof source !== "string" || source.length > 512) continue;
    const base = packageRoot(root, source);
    if (!base || !inside(root, base)) { files.incomplete = true; continue; }
    const manifest = await files.json(join(base, "package.json"));
    if (!manifest || manifest.pi !== undefined && (!manifest.pi || typeof manifest.pi !== "object" || Array.isArray(manifest.pi))) {
      files.incomplete = true;
      continue;
    }
    const name = typeof manifest?.name === "string" ? manifest.name : basename(base);
    const from = name + (typeof manifest?.version === "string" ? "@" + manifest.version : "");
    await resources(files, base, from, manifest?.pi === undefined ? undefined : record(manifest.pi), filters);
  }
  return files;
}
