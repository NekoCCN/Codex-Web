import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import { z } from "zod";
import { WebError } from "./protocol.ts";
import type { WorkspaceAccess } from "./workspace-access.ts";
import { workspaceGit } from "./workspace-diff.ts";

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const unsafe = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\uFFFD]/u;
const validPath = (path: string) => isAbsolute(path) && resolve(path) === path && !unsafe.test(path) &&
  !path.split(sep).some(part => part.toLowerCase() === ".git");
const directory = z.string().min(1).max(4096).refine(validPath);
const createQuery = z.strictObject({
  action: z.literal("create"), parent: directory, head: z.string().regex(oid), confirmed: z.literal(true),
  name: z.string().min(1).max(80).regex(/^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u).refine(name => Buffer.byteLength(name) <= 240),
});
export const treeQuery = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list") }),
  z.strictObject({ action: z.literal("roots") }),
  z.strictObject({ action: z.literal("set-roots"), selection: z.string().regex(/^[0-9a-f]{64}$/u), confirmed: z.literal(true) }),
  createQuery,
  z.strictObject({ action: z.literal("continue"), cwd: directory, confirmed: z.literal(true) }),
]);

type Git = ReturnType<typeof workspaceGit>;
const refused = () => new WebError(403, "workspace_refused", "目录未获授权或已变化，请刷新。");
const unavailable = () => new WebError(409, "worktree_unavailable", "仅支持在本机普通 Git 主工作树中创建，请检查目录所有者、权限与仓库配置。");
const changed = () => new WebError(409, "worktree_changed", "Git 状态已改变，请刷新后再试。");
const trimmed = (text: string) => text.replace(/\r?\n$/u, "");

async function owned(path: string, kind: "dir" | "file" | "optional-dir" = "dir") {
  try {
    const stat = await lstat(path);
    return stat.uid === process.getuid?.() && !(stat.mode & 0o022) &&
      (kind === "file" ? stat.isFile() && stat.nlink === 1 : stat.isDirectory()) && await realpath(path) === path;
  } catch (error) {
    return kind === "optional-dir" && error instanceof Error && "code" in error && error.code === "ENOENT";
  }
}

async function safeHead(cwd: string, git: Git) {
  // A linked worktree can point at an external common dir. Only write metadata in
  // a normal, user-owned main checkout, never through a gitfile or a symlink.
  const admin = join(cwd, ".git");
  if (process.platform !== "linux" || !validPath(cwd) || !await owned(cwd) || !await owned(admin) ||
      !await owned(join(admin, "config"), "file") || !await owned(join(admin, "worktrees"), "optional-dir")) throw unavailable();
  // No include chains, external checkout filters, worktree-specific config,
  // partial clones or paths that redirect a checkout outside the chosen tree.
  const config = await git("config", "--no-includes", "--file", ".git/config", "--null", "--name-only", "--list");
  if (config.split("\0").some(key => /^(?:include(?:if)?\.|filter\.|extensions\.(?:worktreeconfig|partialclone)|remote\..*\.promisor|core\.(?:worktree|sparsecheckout))/iu.test(key))) throw unavailable();
  const info = await git("rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "--verify", "HEAD^{commit}");
  const [root, dir, head] = trimmed(info).split(/\r?\n/u);
  if (root !== cwd || dir !== admin || !head || !oid.test(head)) throw unavailable();
  return head;
}

async function readTrees(git: Git, roots: readonly string[]) {
  const data = await git("worktree", "list", "--porcelain", "-z");
  const trees = [];
  let omitted = false;
  for (const item of data.split("\0\0")) {
    if (!item) continue;
    const [first, ...fields] = item.split("\0");
    const path = first.slice("worktree ".length);
    // A Git registry can mention other projects and private paths. Only return
    // paths already browsable under a live workspace, with no symlink traversal.
    if (!first.startsWith("worktree ") || fields.includes("bare") || fields.some(row => /^prunable(?: |$)/u.test(row)) ||
        !validPath(path) || trees.length >= 256 || !roots.some(root => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)) ||
        await realpath(path).catch(() => "") !== path) {
      omitted = true;
      continue;
    }
    const branch = fields.find(row => row.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length);
    const head = fields.find(row => row.startsWith("HEAD "))?.slice(5);
    trees.push({ path, head: head && oid.test(head) && !/^0+$/u.test(head) ? head : undefined,
      branch: branch && !unsafe.test(branch) ? branch : undefined, detached: fields.includes("detached"),
      locked: fields.some(row => /^locked(?: |$)/u.test(row)) });
  }
  return { trees, omitted };
}

export async function workspaceTrees(cwd: string, access: WorkspaceAccess, local: boolean, signal: AbortSignal) {
  const roots = (await access.paths()).filter(validPath);
  const git = workspaceGit(cwd, signal);
  const result = await readTrees(git, roots).catch(() => undefined);
  const head = local && result ? await safeHead(cwd, git).catch(() => undefined) : undefined;
  const parents = [];
  if (head) for (const root of roots) if (await owned(root)) parents.push(root);
  const live = await access.paths();
  if (roots.some(root => !live.includes(root))) throw refused();
  return { ...result, roots, parents, local, head };
}

export async function createWorktree(cwd: string, access: WorkspaceAccess, input: z.infer<typeof createQuery>, signal: AbortSignal) {
  const { parent, name, head } = createQuery.parse(input);
  const path = join(parent, name);
  const git = workspaceGit(cwd, signal);
  const source = await access.exact(cwd);
  const target = await access.exact(parent);
  if (!source || !target || !await owned(parent)) throw refused();
  if (await safeHead(cwd, git) !== head) throw changed();
  const verify = async () => {
    if (source !== await access.exact(cwd) || target !== await access.exact(parent)) throw refused();
  };
  // Reserve an entirely new directory. Git itself accepts existing empty
  // directories, which would not meet the UI's no-overwrite promise.
  await using handle = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const identity = await handle.stat({ bigint: true });
  if (target !== [identity.dev, identity.ino, identity.birthtimeNs].join(":")) throw refused();
  await verify();
  await mkdir(join("/proc/self/fd", String(handle.fd), name), { mode: 0o700 }).catch(error => {
    if (error.code === "EEXIST") throw new WebError(409, "folder_exists", "同名路径已存在，请换一个文件夹名。");
    throw new WebError(403, "folder_denied", "无法创建工作树目录。");
  });
  try {
    await verify();
    if (!await owned(path) || await safeHead(cwd, git) !== head) throw changed();
    await workspaceGit(cwd, signal, 35_000)("worktree", "add", "--quiet", "--detach", "--", path, head);
    await verify();
    const registered = (await readTrees(git, [path])).trees.find(tree => tree.path === path);
    if (!registered?.detached || registered.head !== head || !await owned(path)) throw changed();
    return { path, head };
  } catch {
    // Never remove a user path or prune Git metadata on failure or timeout.
    throw new WebError(409, "worktree_incomplete", "未确认工作树创建完成，请刷新列表并在本机检查目标目录。");
  }
}
