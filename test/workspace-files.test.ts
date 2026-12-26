import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileQuery, workspaceFiles } from "../src/workspace-files.ts";

test("references stay in their workspace and expose only safe relative file and folder names", async () => {
  const root = await mkdtemp(join(tmpdir(), "mentions-"));
  try {
    const cwd = join(root, "project");
    const dir = join(cwd, "src");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "项目 说明.md"), "private data");
    await writeFile(join(cwd, ".env"), "secret");
    await writeFile(join(root, "outside"), "private data");
    const controller = new AbortController();
    const search = (q: string, matches?: unknown[]) => workspaceFiles(cwd, q, controller.signal, matches);
    if (process.platform !== "win32") await symlink(root, join(cwd, "linked"));
    for (const query of ["../outside", "a/../secret", "\n", "x".repeat(257)]) {
      expect(fileQuery.safeParse({ query }).success).toBe(false);
    }
    const file = { path: "src/项目 说明.md", directory: false };
    expect((await search("")).files).toEqual([{ path: "src", directory: true }]);
    expect((await search("项目")).files).toEqual([file]);
    expect((await search("src/")).files).toEqual([file]);
    expect((await search("linked/")).files).toEqual([]);
    const untrusted = [null, {}, ".env", join(root, "outside"), "linked/outside", "../outside", "bad\nfile", file.path, file.path];
    expect((await search("项目", untrusted)).files).toEqual([file]);
    controller.abort();
    expect((await search("")).files).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
