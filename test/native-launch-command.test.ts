import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { expect, test } from "bun:test";
import { dirname, join, resolve } from "node:path";
import { nativeCommand } from "../src/native-launch-command.ts";

test("an explicitly selected CLI JavaScript launcher runs without an executable bit or shell", () => {
  const launcher = resolve("fixture directory", "codex-launch.mjs");
  expect(nativeCommand({ CODEX_WEB_BIN: launcher }, "linux", process.execPath))
    .toEqual(["node", launcher]);
  expect(nativeCommand({ CODEX_WEB_BIN: join("bin", "codex-custom") }, "linux", process.execPath))
    .toEqual([resolve("bin", "codex-custom")]);
  expect(nativeCommand({}, "linux", process.execPath)).toEqual(["codex"]);
});

test("only Windows consumes an npm shim's resolved script", () => {
  const script = resolve("fixture directory", "codex.js");
  const env = { CODEX_WEB_BIN: "codex", CODEX_WEB_NATIVE_SCRIPT: script };
  expect(nativeCommand(env, "win32", process.execPath)).toEqual(["node", script]);
  expect(nativeCommand(env, "linux", process.execPath)).toEqual(["codex"]);
});

test("standalone bundle resolves npm Windows shims from global and local prefixes without a shell", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-web-bin "));
  try {
    const modules = join(root, "node_modules");
    const script = join(modules, "@openai", "codex", "bin", "codex.js");
    await mkdir(dirname(script), { recursive: true });
    await mkdir(join(modules, ".bin"));
    await writeFile(script, "");
    const env = { Path: `;${join(root, "missing")};"${root}"` };
    for (const source of [env, { CODEX_WEB_BIN: "codex.cmd", ...env },
      { CODEX_WEB_BIN: join(modules, ".bin", "codex.cmd") },
      { CODEX_WEB_BIN: join(root, "codex.cmd") }]) {
      expect(nativeCommand(source, "win32", process.execPath)).toEqual(["node", script]);
    }
    const explicit = join(root, "my script.cjs");
    const stale = { CODEX_WEB_NATIVE_SCRIPT: script };
    expect(nativeCommand({ ...stale, CODEX_WEB_BIN: explicit }, "win32", process.execPath)).toEqual(["node", explicit]);
    expect(nativeCommand({ ...stale, CODEX_WEB_BIN: "custom.exe" }, "win32", process.execPath)).toEqual(["custom.exe"]);
    await writeFile(join(root, "codex.exe"), "");
    expect(nativeCommand(env, "win32", process.execPath)).toEqual(["codex"]);
    expect(nativeCommand(env, "linux", process.execPath)).toEqual(["codex"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
