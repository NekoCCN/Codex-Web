import { resolve } from "node:path";
import { nativeLaunchEnv } from "../packaging/npm/native-launcher.js";

export function nativeCommand(env: NodeJS.ProcessEnv, platform: NodeJS.Platform,
  _bun: string): [string, ...string[]] {
  const command = env.CODEX_WEB_BIN || "codex";
  if (/\.(?:m?js|cjs)$/iu.test(command)) return ["node", resolve(command)];
  if (platform === "win32") {
    const script = nativeLaunchEnv(env, platform).CODEX_WEB_NATIVE_SCRIPT;
    if (script) return ["node", script];
  }
  // The provider may change cwd to the selected workspace before spawning.
  return [/[/\\]/u.test(command) ? resolve(command) : command];
}
