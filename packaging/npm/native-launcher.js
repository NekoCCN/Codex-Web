import { statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

function regularFile(path) {
  try { return statSync(path).isFile(); }
  catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
}

// The npm launcher and standalone Bun bundle share this resolution logic.
// A Windows .cmd shim is never passed through a shell.
export function nativeLaunchEnv(env, platform = process.platform) {
  if (platform !== "win32") return env;
  const command = env.CODEX_WEB_BIN || "codex";
  if (/\.(?:m?js|cjs)$/iu.test(command)) return { ...env, CODEX_WEB_NATIVE_SCRIPT: resolve(command) };
  const search = /^codex(?:\.cmd)?$/iu.test(command);
  if (!search && basename(command).toLowerCase() !== "codex.cmd") {
    if (!env.CODEX_WEB_NATIVE_SCRIPT) return env;
    const { CODEX_WEB_NATIVE_SCRIPT, ...explicit } = env;
    return explicit;
  }
  if (env.CODEX_WEB_NATIVE_SCRIPT) return env;
  // A spread copy of process.env may spell PATH as Path on Windows.
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === "PATH");
  const candidates = search ? (env[pathKey] ?? "").split(";") : [dirname(resolve(command))];
  for (const candidate of candidates) {
    const dir = candidate.replace(/^"(.*)"$/u, "$1");
    if (!dir) continue;
    if (/^codex$/iu.test(command) && regularFile(join(dir, "codex.exe"))) return env;
    const modules = basename(dir).toLowerCase() === ".bin" ? dirname(dir) : join(dir, "node_modules");
    const npmEntry = resolve(modules, "@openai", "codex", "bin", "codex.js");
    if (regularFile(npmEntry)) return { ...env, CODEX_WEB_NATIVE_SCRIPT: npmEntry };
  }
  return env;
}
