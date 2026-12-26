import { lstat, opendir, realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { z } from "zod";
import { resolveDownloadPath } from "./workspace-download.ts";

export const fileQuery = z.strictObject({
  query: z.string().max(256).refine(q => !/[\p{Cc}\p{Cf}]/u.test(q) && !isAbsolute(q) &&
    !q.split(/[\\/]/u).includes("..")),
});

const visible = (name: string) => name && !name.startsWith(".") && name !== "node_modules" &&
  !/[\p{Cc}\p{Cf}]/u.test(name);

async function candidates(cwd: string, query: string, signal: AbortSignal) {
  const folders = [cwd], rows: string[] = [];
  const split = query.lastIndexOf("/");
  if (split > 0) {
    const path = resolveDownloadPath(cwd, query.slice(0, split));
    if (!query.slice(0, split).split("/").every(visible) || await realpath(path).catch(() => "") !== path) return [];
    folders[0] = path;
  }
  const wanted = query.toLowerCase();
  const deadline = performance.now() + 400;
  let left = 8000;
  for (const dir of folders) {
    if (signal.aborted || performance.now() > deadline) break;
    if (await realpath(dir).catch(() => "") !== dir) continue;
    const reader = await opendir(dir).catch(() => undefined);
    if (!reader) continue;
    for await (const entry of reader) {
      if (signal.aborted || --left < 0 || rows.length >= 80 || performance.now() > deadline) return rows;
      if (!visible(entry.name) || !(entry.isDirectory() || entry.isFile())) continue;
      const path = relative(cwd, dir + sep + entry.name).split(sep).join("/");
      if (path.toLowerCase().includes(wanted)) rows.push(path);
      if (entry.isDirectory() && query && !query.endsWith("/") && folders.length < 300) folders.push(dir + sep + entry.name);
    }
  }
  return rows;
}

/** Return reference names only. Neither previews nor file contents leave the workspace. */
export async function workspaceFiles(cwd: string, query: string, signal: AbortSignal, matches?: readonly unknown[]) {
  const paths = matches?.length ? matches : await candidates(cwd, query, signal);
  const files = [];
  for (const value of new Set(paths.slice(0, 80))) {
    if (signal.aborted) break;
    if (typeof value !== "string" || value.length > 1024 || isAbsolute(value) || !value.split(/[\\/]/u).every(visible)) continue;
    try {
      const file = resolveDownloadPath(cwd, value);
      if (await realpath(file) !== file) continue;
      const info = await lstat(file);
      if (!info.isFile() && !info.isDirectory()) continue;
      files.push({ path: relative(cwd, file).split(sep).join("/"), directory: info.isDirectory() });
      if (files.length === 24) break;
    } catch { /* A suggestion may disappear before the user selects it. */ }
  }
  return { files: matches?.length ? files : files.sort((a, b) => Number(b.directory) - Number(a.directory) || a.path.localeCompare(b.path)) };
}
