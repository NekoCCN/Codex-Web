import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, sep } from "node:path";
import { WebError } from "../protocol.ts";
import { resourceNode, type ProfileRoot } from "./resource-profile.ts";

export type Source = "claude-code" | "cursor";
export const kinds = ["AGENTS_MD", "SKILLS", "COMMANDS", "SUBAGENTS"] as const;
export type Kind = typeof kinds[number];
const sourceDir = (source: Source) => source === "cursor" ? ".cursor" : ".claude";
const invalid = () => new WebError(409, "import_unsafe", "此项目或导入目录未通过安全检查，请在本机核对。");
const exists = () => new WebError(409, "import_exists", "已有同名目标，未覆盖任何文件。");
const maxFile = 128 * 1024;
const simple = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const sensitiveName = /(?:^|[-_])(?:credentials?|secrets?|api[-_]?keys?|passwords?|tokens?|id_rsa|id_ed25519)(?:[-_.]|$)/iu;
const protectedPart = /^\.(?:git|ssh|aws|gnupg|codex|config|kube|docker|azure|local|agents|claude|cursor|npm|secrets)$/iu;
const secret = /(?:-----BEGIN [A-Z ]*PRIVATE KEY|(?:password|api.?key|access.?token|auth(?:orization)?|secret)\s*[:=]|Bearer\s+\S+|(?:sk-|github_pat_|ghp_)[\w-]{8,})/iu;

async function checked(path: string) {
  const info = await resourceNode(path);
  if (info && await realpath(path).catch(() => "") !== path) throw invalid();
  return info;
}

// The native migration scope walks up to the first .git marker. A session
// opened in a subdirectory must never implicitly authorize that parent.
export async function checkProject(cwd: string, root: ProfileRoot) {
  if (!isAbsolute(cwd) || dirname(cwd) === cwd || !root.home || root.home === cwd ||
      cwd === root.directory || cwd.startsWith(root.directory + sep) || root.directory.startsWith(cwd + sep) ||
      root.home.startsWith(cwd + sep) || cwd.split(sep).some(part => protectedPart.test(part)) ||
      /[\p{Cc}\p{Cf}]/u.test(cwd)) throw invalid();
  const dir = await checked(cwd);
  if (!dir?.isDirectory()) throw invalid();
  for (let at = cwd;; at = dirname(at)) {
    const marker = await lstat(join(at, ".git")).catch(error => { if (error.code !== "ENOENT") throw invalid(); });
    if (marker) {
      if (at !== cwd || !marker.isFile() && !marker.isDirectory()) throw invalid();
      break;
    }
    if (at === dirname(at)) break;
  }
  return [dir.dev, dir.ino, dir.ctimeMs];
}

// Check all locations consulted by native project detection before asking it
// to read configuration. The Web client receives neither raw paths nor values.
export async function inspectInputs(cwd: string, source: Source) {
  const base = sourceDir(source);
  const dirs = [base, base + "/skills", base + "/agents", base + "/commands",
    ".agents", ".agents/skills", ".codex", ".codex/agents"];
  for (const key of dirs) {
    const info = await checked(join(cwd, key));
    if (info && !info.isDirectory()) throw invalid();
  }
  const candidates = [".codex/config.toml", ".codex/hooks.json", "AGENTS.md",
    ...(source === "cursor" ? [".cursorrules", ".cursor/mcp.json", ".cursor/hooks.json", ".cursor/cli.json"]
      : ["CLAUDE.md", ".claude/CLAUDE.md", ".mcp.json", ".claude/settings.json", ".claude/settings.local.json"])];
  for (const key of candidates) {
    const info = await checked(join(cwd, key));
    if (info && (!info.isFile() || info.size > 2 * 1024 * 1024)) throw invalid();
  }
  for (const key of [base + "/commands", base + "/agents", base + "/skills"]) {
    if (!(await checked(join(cwd, key)))) continue;
    const entries = await readdir(join(cwd, key));
    if (entries.length > 256) throw invalid();
    for (const name of entries) {
      const info = await checked(join(cwd, key, name));
      if (!info || info.isFile() && info.size > maxFile || info.isDirectory() && key.endsWith("/commands")) throw invalid();
    }
  }
}

// Reject executable files and shell substitutions. Only simple text metadata
// is accepted. In particular, no subagent permission or hook overrides.
function textPolicy(text: string, name?: string) {
  if (!text.trim() || secret.test(text) || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\p{Cf}]|!\x60|^!\s*\S/mu.test(text)) throw invalid();
  if (!text.startsWith("---\n")) {
    if (name) throw invalid();
    return;
  }
  const end = text.indexOf("\n---\n", 4);
  if (end < 0) throw invalid();
  const fields = new Map<string, string>();
  for (const line of text.slice(4, end).split("\n")) {
    if (!line.trim()) continue;
    const match = /^(name|description|model|effort|argument-hint):\s*(.+)$/u.exec(line);
    if (!match || fields.has(match[1])) throw invalid();
    fields.set(match[1], match[2].trim().replace(/^['"]|['"]$/gu, ""));
  }
  if (name && (fields.get("name") !== name || !fields.get("description"))) throw invalid();
}

export async function planProject(cwd: string, source: Source, kind: Kind) {
  const base = sourceDir(source);
  const names: string[] = [];
  const files: { from: string; to: string }[] = [];
  const hash = createHash("sha256");
  let bytes = 0, visited = 0;
  const remember = async (key: string) => {
    const info = await checked(join(cwd, key));
    hash.update(JSON.stringify([key, info?.dev, info?.ino, info?.size, info?.ctimeMs]));
    return info;
  };
  async function document(from: string, to: string, name?: string) {
    const info = await remember(from);
    if (!info?.isFile() || info.size > maxFile || info.mode & 0o111 || (bytes += info.size) > 1024 * 1024 || files.length >= 96) throw invalid();
    const handle = await open(join(cwd, from), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const current = await handle.stat();
      if (current.ino !== info.ino || current.dev !== info.dev || current.nlink !== 1 || current.size !== info.size) throw invalid();
      const buffer = Buffer.alloc(info.size + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead !== info.size) throw invalid();
      const content = buffer.subarray(0, bytesRead);
      textPolicy(new TextDecoder("utf-8", { fatal: true }).decode(content).replaceAll("\r\n", "\n"), name);
      hash.update(content);
      files.push({ from, to });
    } finally { await handle.close(); }
  }
  async function newTarget(key: string) {
    if (await remember(key)) throw exists();
  }
  async function skill(from: string, to: string, name: string, depth = 0) {
    if (depth > 4 || !(await remember(from))?.isDirectory()) throw invalid();
    const entries = (await readdir(join(cwd, from))).sort();
    if ((!depth && !entries.includes("SKILL.md")) || !entries.length || (visited += entries.length) > 128) throw invalid();
    for (const file of entries) {
      if (sensitiveName.test(file)) throw invalid();
      const src = from + "/" + file, dst = to + "/" + file;
      if (/^[A-Za-z0-9][A-Za-z0-9_-]{0,80}\.(?:md|txt)$/u.test(file)) {
        await document(src, dst, !depth && file === "SKILL.md" ? name : undefined);
      } else if (simple.test(file) && !["bin", "scripts", "hooks", "agents"].includes(file)) {
        await skill(src, dst, name, depth + 1);
      } else throw invalid();
    }
  }
  if (kind === "AGENTS_MD") {
    const sourcePath = source === "cursor" ? ".cursorrules" : (await remember("CLAUDE.md"))?.size ? "CLAUDE.md" : ".claude/CLAUDE.md";
    if (!(await remember(sourcePath))) return;
    await newTarget("AGENTS.md");
    await document(sourcePath, "AGENTS.md");
    names.push("AGENTS.md");
  } else {
    const folder = base + "/" + (kind === "SKILLS" ? "skills" : kind === "COMMANDS" ? "commands" : "agents");
    if (!(await remember(folder))) return;
    const entries = (await readdir(join(cwd, folder))).sort();
    if (!entries.length) return;
    if (entries.length > 64) throw invalid();
    const dest = kind === "SUBAGENTS" ? ".codex/agents" : ".agents/skills";
    await remember(dirname(dest));
    await remember(dest);
    for (const file of entries) {
      const from = folder + "/" + file;
      const key = kind === "SKILLS" ? file : file.endsWith(".md") ? file.slice(0, -3) : "";
      if (!simple.test(key) || sensitiveName.test(key)) throw invalid();
      const name = (kind === "COMMANDS" ? "source-command-" : "") + key;
      if (!simple.test(name)) throw invalid();
      names.push(name);
      const target = dest + "/" + name + (kind === "SUBAGENTS" ? ".toml" : "");
      await newTarget(target);
      if (kind === "SKILLS") await skill(from, target, name);
      else await document(from, target + (kind === "COMMANDS" ? "/SKILL.md" : ""), kind === "SUBAGENTS" ? name : undefined);
    }
  }
  return { kind, names, files, bytes, digest: hash.digest("hex") };
}

export type Plan = NonNullable<Awaited<ReturnType<typeof planProject>>>;

export async function verifyImported(cwd: string, plan: Plan) {
  for (const { to } of plan.files) {
    const entry = await checked(join(cwd, to));
    if (!entry?.isFile() || !entry.size || entry.size > maxFile * 2) throw invalid();
  }
}
