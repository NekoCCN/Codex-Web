import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { WebError } from "../protocol.ts";

export function failure(code = "dispatch_rejected") {
  return new WebError(409, code, "子任务无法执行，请检查配置、模型及工作目录。");
}

async function checkedDirectory(path: string) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || await realpath(path) !== path || process.getuid &&
    (process.getuid() !== stat.uid || stat.mode & 0o077)) throw failure("unsafe_store");
}

export async function privateDirectory(path: string) {
  // mkdir({recursive:true}) alone would create missing directories through a
  // symlink before the postcondition could reject it.
  const parent = dirname(path);
  if (parent !== path) {
    const canonical = await realpath(parent).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!canonical) await privateDirectory(parent);
    else if (canonical !== parent) throw failure("unsafe_store");
  }
  await mkdir(path, { mode: 0o700 }).catch(error => {
    if (error.code !== "EEXIST") throw error;
  });
  await checkedDirectory(path);
}

export async function trustedFile(path: string) {
  if (!isAbsolute(path) || await realpath(path) !== path) throw failure("manifest_unavailable");
  const stat = await lstat(path);
  if (!stat.isFile() || process.getuid && ((stat.uid !== process.getuid() && stat.uid !== 0) || stat.mode & 0o022)) {
    throw failure("manifest_unavailable");
  }
  for (let dir = dirname(path); process.getuid && dir !== dirname(dir); dir = dirname(dir)) {
    const parent = await lstat(dir);
    if (!parent.isDirectory() || (parent.uid !== process.getuid() && parent.uid !== 0) ||
        (parent.mode & 0o022 && !(parent.mode & 0o1000))) throw failure("manifest_unavailable");
  }
}

export async function readPrivate(path: string, limit: number, manifest = false): Promise<string | undefined> {
  if (!manifest) {
    try { await checkedDirectory(dirname(path)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    .catch(error => {
      if (!manifest && error?.code === "ENOENT") return;
      throw error;
    });
  if (!file) return;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit || stat.nlink !== 1 ||
        process.getuid && (stat.uid !== process.getuid() && !(manifest && stat.uid === 0) ||
          stat.mode & (manifest ? 0o022 : 0o077))) throw failure("unsafe_store");
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

export async function saveJson(path: string, value: unknown) {
  const temp = path + "." + crypto.randomUUID();
  try {
    await writeFile(temp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    await rename(temp, path);
  }
  catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}
