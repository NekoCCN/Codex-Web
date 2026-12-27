import { createHash, createHmac, randomBytes } from "node:crypto";
import { lstat } from "node:fs/promises";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { array, record, WebError, type WireObject } from "./protocol.ts";
import type { WorkspaceAccess } from "./workspace-access.ts";

export const rootsChanged = () => new WebError(409, "roots_changed", "工作区或权限已变化，请刷新后重新确认。");
export const validWorkspaceRoot = (path: unknown): path is string => typeof path === "string" && path.length <= 4096 &&
  isAbsolute(path) && resolve(path) === path && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\uFFFD]/u.test(path);
const digest = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex");
const equal = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((v, i) => b[i] === v);

export const localEnvironment = (cwd: string, roots: string[]) => [{ environmentId: "local", cwd, runtimeWorkspaceRoots: roots }];

/** Only one real, local environment and a representable built-in permission
 * policy can be edited. Ignore any paths outside this projection. */
export function nativeWorkspaceRoots(cwd: string, settings: WireObject, route: string, version: number) {
  const { approvalPolicy, approvalsReviewer, activePermissionProfile } = settings;
  const { writableRoots, ...sandbox } = record(settings.sandboxPolicy ?? settings.sandbox);
  const { type } = sandbox;
  const profile = record(activePermissionProfile);
  const environment = record(array(settings.environments)[0]);
  const roots = array(environment.runtimeWorkspaceRoots).filter(validWorkspaceRoot);
  const local = roots[0] === cwd && roots.length === new Set(roots).size &&
    isDeepStrictEqual(settings.environments, localEnvironment(cwd, roots));
  const supported = local && approvalsReviewer === "user" && ["on-request", "untrusted"].includes(String(approvalPolicy)) &&
    (activePermissionProfile === null || (profile.extends === null && profile.id === (type === "readOnly" ? ":read-only" : ":workspace"))) &&
    (type === "readOnly" || (type === "workspaceWrite" && isDeepStrictEqual(writableRoots, roots.slice(1))));
  const policy = digest({ sandbox, approvalPolicy, approvalsReviewer, activePermissionProfile });
  return { sandbox: supported ? type : "unsupported", roots: local ? roots : [cwd],
    policy, revision: digest([route, version, roots, policy]) };
}

const inside = (parent: string, path: string) => parent === path || path.startsWith(parent + sep);
function candidate(path: string, protectedPaths: string[], cwd: string) {
  if (!validWorkspaceRoot(path) || dirname(path) === path || inside(path, cwd) || path === process.env.HOME || path === process.env.USERPROFILE ||
      path.split(sep).some(part => /^\.(?:git|ssh|aws|gnupg|codex|config|kube|docker|azure|local)$/iu.test(part))) return false;
  return !protectedPaths.some(dir => inside(path, dir) || inside(dir, path));
}

async function authorizedKey(access: WorkspaceAccess, path: string) {
  const key = await access.exact(path);
  if (!key) return;
  const folder = await lstat(path, { bigint: true }).catch(() => undefined);
  if (folder?.isDirectory() && process.getuid && folder.uid === BigInt(process.getuid()) && !(folder.mode & 0o022n) &&
      key === [folder.dev, folder.ino, folder.birthtimeNs].join(":")) return key;
}

type Request = (method: "get_workspace_roots" | "set_workspace_roots", fields?: WireObject) => Promise<WireObject>;

/** Only in-memory Web additions belong to this binding. No profile, saved
 * session, file browser or download scope is extended by a native root. */
export class SessionWorkspaceRoots {
  readonly #secret = randomBytes(32);
  #keys = new Map<string, string>();
  #pending?: Map<string, string>;

  has(path: string) { return this.#keys.has(path) || this.#pending?.has(path); }
  clear() { this.#keys.clear(); }

  async verify(access: WorkspaceAccess) {
    if (this.#pending) throw rootsChanged();
    for (const [path, key] of this.#keys) if (await authorizedKey(access, path) !== key) throw rootsChanged();
  }

  async inspect(cwd: string, access: WorkspaceAccess, protectedPaths: string[], request: Request, selection?: string) {
    if (this.#pending) throw rootsChanged();
    const data = await request("get_workspace_roots");
    const roots = array(data.roots).filter(validWorkspaceRoot);
    if (roots[0] !== cwd || typeof data.revision !== "string") throw rootsChanged();
    const current = roots.slice(1);
    const known = equal(current, [...this.#keys.keys()]);
    const writable = known && data.sandbox === "workspaceWrite" && data.idle === true;
    const allowed = new Map<string, string>();
    for (const dir of await access.paths()) {
      if (!candidate(dir, protectedPaths, cwd)) continue;
      const key = await authorizedKey(access, dir);
      if (key) allowed.set(dir, key);
    }
    const stale = [...this.#keys].some(([path, key]) => allowed.get(path) !== key);
    const choices = new Map<string, Map<string, string>>();
    const choice = (next: Map<string, string>) => {
      const id = createHmac("sha256", this.#secret).update(JSON.stringify([data.revision, [...this.#keys], [...next]])).digest("hex");
      choices.set(id, next);
      return id;
    };
    const extra = current.flatMap(path => {
      if (!allowed.has(path)) return [];
      const next = new Map(this.#keys);
      next.delete(path);
      return [{ path, remove: writable && !stale ? choice(next) : undefined }];
    });
    const candidates = writable && !stale && current.length < 16
      ? [...allowed].flatMap(([path, key]) => this.#keys.has(path) ? [] : [{ path, add: choice(new Map(this.#keys).set(path, key)) }]) : [];
    const reset = writable && current.length > 0 ? choice(new Map()) : undefined;
    if (!selection) return { sandbox: known ? data.sandbox : "unsupported", idle: data.idle === true, stale, extra, candidates, reset };
    const next = choices.get(selection);
    if (!next || this.#pending) throw rootsChanged();
    this.#pending = next;
    try {
      for (const [path, key] of next) if (await authorizedKey(access, path) !== key) throw rootsChanged();
      const result = await request("set_workspace_roots", { expected: data.revision, roots: [cwd, ...next.keys()] });
      if (result.changed !== true) throw rootsChanged();
      this.#keys = next;
      for (const [path, key] of next) if (await authorizedKey(access, path) !== key) throw rootsChanged();
      return { changed: true };
    } finally { this.#pending = undefined; }
  }
}
