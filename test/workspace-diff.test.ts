import { expect, test } from "bun:test";
import { link, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workspaceDiff } from "../src/workspace-diff.ts";
import { http } from "./codex-http.ts";
import { loopback } from "./provider/loopback.ts";
import { record } from "../src/protocol.ts";

const gitTest = test.skipIf(!Bun.which("git") || process.platform === "win32");
function run(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", "-c", "user.name=Fixture", "-c", "user.email=test@example.com", ...args],
    { cwd, env: { HOME: cwd, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" } });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
}

gitTest("Git previews respect the session subdirectory, literals, staging, ignores and file identity", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-web-diff-"));
  const cwd = join(root, "project space");
  const diff = (name?: string) => workspaceDiff(cwd, name, AbortSignal.timeout(8000));
  try {
    await mkdir(cwd);
    await expect(diff()).rejects.toMatchObject({ code: "git_unavailable" });
    run(root, "init", "-q");
    const file = join(cwd, "-[中文].md");
    await writeFile(file, "original\n");
    await writeFile(join(root, ".gitignore"), "*.secret\n");
    run(root, "add", ".");
    run(root, "commit", "-qm", "base");
    expect(await diff()).toEqual({ files: [], truncated: false });
    await writeFile(file, "stage one\n");
    run(root, "add", ".");
    await writeFile(file, "edited\n");
    await writeFile(join(root, "sibling.txt"), "outside");
    await writeFile(join(cwd, "ignore.secret"), "ignored");
    await writeFile(join(cwd, "new.txt"), "a new file\n");
    const index = Bun.file(join(root, ".git", "index"));
    const original = await index.bytes();
    expect(await diff()).toEqual({ files: [{ path: "-[中文].md", status: "MM" }, { path: "new.txt", status: "??" }], truncated: false });
    const change = await diff("-[中文].md");
    expect(change.staged).toContain("-original\n+stage one");
    expect(change.unstaged).toContain("-stage one\n+edited");
    expect(change.staged).toContain("+++ b/-[中文].md");
    expect(change.unstaged).toContain("--- a/-[中文].md");
    expect(await index.bytes()).toEqual(original);
    expect(await diff("new.txt")).toEqual({ untracked: "a new file\n" });
    for (const path of ["ignore.secret", "sibling.txt", "../sibling.txt", ":(top)*"]) {
      await expect(diff(path)).rejects.toMatchObject({ code: "git_changed" });
    }
    await unlink(file);
    expect(await diff("-[中文].md")).toMatchObject({ unstaged: expect.stringContaining("-stage one") });
    await link(join(root, "sibling.txt"), file);
    await expect(diff("-[中文].md")).rejects.toMatchObject({ code: "download_refused" });
    await unlink(file);
    await writeFile(join(cwd, "binary"), "x\0y");
    expect(await diff("binary")).toEqual({ binary: true });
    await writeFile(join(cwd, "large"), "x".repeat(300_000));
    await expect(diff("large")).rejects.toMatchObject({ code: "git_too_large" });
    await symlink(join(root, "sibling.txt"), join(cwd, "linked"));
    await link(join(root, "sibling.txt"), join(cwd, "other"));
    for (const path of ["linked", "other"]) await expect(diff(path)).rejects.toMatchObject({ code: "download_refused" });
    run(root, "config", "filter.example.clean", "false");
    await expect(diff()).rejects.toMatchObject({ code: "git_config_unsupported" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test.skipIf(!Bun.which("git") || !Bun.which("codex"))("HTTP returns a path list before reading a selected Git change", async () => {
  const f = await loopback();
  const app = await http(f).catch(async error => { await f.close(); throw error; });
  try {
    run(f.cwd, "init", "-q");
    await writeFile(join(f.cwd, "new.md"), "secret text");
    const session = record((await app.api("sessions", { cwd: f.cwd })).session);
    const path = "sessions/" + session.id + "/changes";
    expect(await app.api(path, {})).toEqual({ files: [{ path: "new.md", status: "??" }], truncated: false });
    expect(await app.api(path, { path: "new.md" })).toEqual({ untracked: "secret text" });
    for (const data of [{ path: "../new.md" }, { path: f.cwd }, { path: ".git/config" }, { cwd: f.root }]) {
      await app.api(path, data, 400);
    }
    await app.api(path, undefined, 405);
    expect(f.requests).toHaveLength(0);
  } finally { await app.stop(); await f.close(); }
}, 20_000);
