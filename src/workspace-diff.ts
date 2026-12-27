import { execFile } from "node:child_process";
import { delimiter, isAbsolute } from "node:path";
import { z } from "zod";
import { WebError } from "./protocol.ts";
import { downloadWorkspaceFile, resolveDownloadPath } from "./workspace-download.ts";

const limit = 256 * 1024;
const safePath = (path: string) => !isAbsolute(path) && !/[\\\p{Cc}\p{Cf}\uFFFD]/u.test(path) &&
  path.split("/").every(part => part && part !== ".." && part !== "." && part.toLowerCase() !== ".git");
export const diffQuery = z.strictObject({ path: z.string().min(1).max(4096).refine(safePath).optional() });
const unavailable = () => new WebError(409, "git_unavailable", "无法读取此目录的 Git 更改。");
const tooLarge = () => new WebError(413, "git_too_large", "更改过大，请在本机 Git 查看。");

export function workspaceGit(cwd: string, signal: AbortSignal, timeout = 5000) {
  const { PATH, HOME, SystemRoot, USERPROFILE } = process.env;
  const env = { PATH: PATH?.split(delimiter).filter(isAbsolute).join(delimiter) || "/usr/bin:/bin",
    HOME, SystemRoot, USERPROFILE, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "", GIT_NO_REPLACE_OBJECTS: "1" };
  return (...args: string[]) => new Promise<string>((resolve, reject) => {
    const proc = execFile("git", ["--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false",
      "-c", "core.hooksPath=/dev/null", "-c", "submodule.recurse=false", "-c", "maintenance.auto=false",
      "-c", "gc.auto=0", ...args], { cwd, env, signal, windowsHide: true, timeout, maxBuffer: limit },
    (error, stdout) => {
      if (!error) resolve(stdout);
      else reject(error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? tooLarge() : unavailable());
    });
    proc.stdin?.end();
  });
}

export async function workspaceDiff(cwd: string, path: string | undefined, signal: AbortSignal) {
  const git = workspaceGit(cwd, signal);
  // Even a status read can launch repository-defined clean filters.
  const config = await git("config", "--null", "--name-only", "--list");
  if (config.split("\0").some(key => /^(?:filter\..*\.(?:clean|process)|core\.worktree)$/iu.test(key))) {
    throw new WebError(409, "git_config_unsupported", "仓库配置了外部过滤器或工作树路径，请在本机 Git 查看。");
  }
  const prefix = (await git("rev-parse", "--show-prefix")).replace(/\r?\n$/u, "");
  if (prefix && (!prefix.endsWith("/") || !safePath(prefix.slice(0, -1)))) throw unavailable();
  const status = await git("status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=all", "--", ".");
  const files = [];
  let truncated = false;
  for (const row of status.split("\0")) {
    if (!row) continue;
    const full = row.slice(3);
    const name = full.slice(prefix.length);
    if (!full.startsWith(prefix) || !safePath(name) || name.length > 4096 || files.length >= 1000) {
      truncated = true;
      continue;
    }
    files.push({ path: name, status: row.slice(0, 2) });
  }
  if (path === undefined) return { files, truncated };
  const file = files.find(item => item.path === path);
  if (!file) throw new WebError(409, "git_changed", "文件状态已变化，请刷新。");
  resolveDownloadPath(cwd, path);
  if (file.status === "??") {
    const response = await downloadWorkspaceFile(cwd, path, new Headers());
    if (Number(response.headers.get("Content-Length")) > limit) {
      await response.body?.cancel();
      throw tooLarge();
    }
    const text = await response.text();
    if (text.includes("\0") || text.includes("\uFFFD")) return { binary: true };
    return { untracked: text };
  }
  if (file.status[1] !== " " && file.status[1] !== "D") {
    await downloadWorkspaceFile(cwd, path, new Headers(), true);
  }
  const diff = (...flags: string[]) => git("-c", "core.quotePath=false", "diff", "--relative", "--no-color", "--no-ext-diff", "--no-textconv",
    "--ignore-submodules=all", "--no-renames", ...flags, "--", path);
  const staged = file.status[0] !== " " ? await diff("--cached") : "";
  const unstaged = file.status[1] !== " " ? await diff() : "";
  return { staged, unstaged };
}
