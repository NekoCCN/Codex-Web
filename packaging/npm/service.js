import { spawn } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve, sep } from "node:path";
import { cliTr } from "./locale.js";
import { loadLauncherSettings } from "./launcher-settings.js";
import { nativeLaunchEnv } from "./native-launcher.js";
import { linuxService } from "./service-linux.js";
import { servicePipe, windowsService } from "./service-windows.js";
import { readWindowsPasswordFile } from "./windows-password.js";
import { stopWindowsServer } from "./tui.js";

const windows = process.platform === "win32";
const actions = new Set(["register", "start", "stop", "restart", "status", "unregister"]);
const fileKeys = [
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "BUN_INSTALL", "CODEX_HOME",
  "CODEX_WEB_CLI_AGENT_DIR", "CODEX_WEB_PASSWORD_FILE", "CODEX_WEB_TLS_CERT", "CODEX_WEB_TLS_KEY",
  "CODEX_WEB_ACP_MANIFEST", "CODEX_WEB_NATIVE_SCRIPT",
];
const envNames = [
  ...fileKeys, "PATH", "LANG", "LC_ALL", "LC_MESSAGES", "CODEX_WEB_LANG", "CODEX_WEB_DATA",
  "CODEX_WEB_HOST", "CODEX_WEB_PORT", "CODEX_WEB_ORIGIN", "CODEX_WEB_PROXY_ORIGIN",
  "CODEX_WEB_LINK_ORIGINS", "CODEX_WEB_ALLOW_UNAUTHENTICATED", "CODEX_WEB_WORKSPACES",
  "CODEX_WEB_BIN", "CODEX_WEB_ATTACHMENT_QUOTA_BYTES", "CODEX_WEB_APP_SERVER_SOCKET",
];
const serviceHelp = `codex-web service <register | start | stop | restart | status | unregister>
${cliTr("注册当前用户的后台服务，使用 TUI 全局设置。", "Register a background service for the current user, using the TUI settings.")}
${cliTr("同一位置更新后可运行 codex-web service restart。", "After updating in place, run codex-web service restart.")}`;
const dataDir = env => resolve(env.CODEX_WEB_DATA || join(homedir(), ".codex-web"));

function serviceIdentity(path) {
  const name = "codex-web-" + createHash("sha256").update(windows ? path.toLowerCase() : path).digest("hex").slice(0, 16);
  return { name, control: join(path, "launcher", `${name}.control`) };
}

async function findBun(path) {
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const executable = join(dir, windows ? "bun.exe" : "bun");
    try {
      await access(executable, constants.X_OK);
      if ((await stat(executable)).isFile()) return executable;
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(error.code)) throw error;
    }
  }
  throw new Error(cliTr("PATH 中找不到 Bun。", "Bun was not found on PATH."));
}

export async function snapshotService() {
  const cwd = process.cwd();
  const env = Object.fromEntries(envNames.flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
  env.CODEX_WEB_DATA = dataDir(env);
  env.PATH = (env.PATH ?? "").split(delimiter).filter(Boolean).map(dir => resolve(dir.replace(/^"(.*)"$/u, "$1"))).join(delimiter);
  for (const key of fileKeys) {
    if (env[key]) env[key] = resolve(env[key]);
  }
  if (env.CODEX_WEB_BIN && (env.CODEX_WEB_BIN.includes(sep) || (windows && env.CODEX_WEB_BIN.includes("/")))) {
    env.CODEX_WEB_BIN = resolve(env.CODEX_WEB_BIN);
  }
  return Buffer.from(JSON.stringify({ cwd, bun: await findBun(env.PATH), env }), "utf8").toString("base64url");
}

function loadSnapshot(payload) {
  const invalid = () => new Error(cliTr("后台服务注册参数无效。", "Invalid service registration parameters."));
  if (payload.length > 16_000 || !/^[a-zA-Z0-9_-]+$/u.test(payload)) throw invalid();
  let args;
  try { args = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw invalid();
  }
  const { cwd, bun, env } = args ?? {};
  if (typeof cwd !== "string" || !isAbsolute(cwd) || typeof bun !== "string" || !isAbsolute(bun) ||
      env === null || typeof env !== "object" || Array.isArray(env) ||
      Object.entries(env).some(([key, value]) => !envNames.includes(key) || typeof value !== "string" || value.includes("\0")) ||
      typeof env.CODEX_WEB_DATA !== "string" || !isAbsolute(env.CODEX_WEB_DATA)) throw invalid();
  return { cwd, bun, env };
}

async function runManaged(payload, entry, fromScheduler = windows) {
  const { cwd, bun, env } = loadSnapshot(payload);
  const { name, control } = serviceIdentity(env.CODEX_WEB_DATA);
  // Only the registration and private launcher settings select the service's
  // Web options. Never inherit overrides or a stale access policy from
  // the user manager, even when Windows changes the casing of a variable.
  const inherited = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !key.toUpperCase().startsWith("CODEX_WEB_")));
  const settings = await loadLauncherSettings({ ...inherited, ...env });
  if (settings.warning) throw new Error(settings.warning);
  const secret = fromScheduler ? await readWindowsPasswordFile(control) : undefined;
  let listener;
  let child;
  let stopping = false;
  let deadline;
  const sockets = new Set();
  const effective = settings.effectiveEnv();
  const childEnv = nativeLaunchEnv(effective);
  const stop = () => {
    if (stopping || !child) return;
    stopping = true;
    if (fromScheduler) {
      child.stdin.end();
      deadline = setTimeout(() => stopWindowsServer(child), 12_000);
    } else child.kill("SIGTERM");
  };
  if (secret) {
    listener = createServer(socket => {
      if (sockets.size >= 8) { socket.destroy(); return; }
      sockets.add(socket);
      socket.setTimeout(1000, () => socket.destroy());
      socket.on("error", () => socket.destroy());
      socket.on("close", () => sockets.delete(socket));
      let bytes = Buffer.alloc(0);
      socket.on("data", part => {
        if (bytes.length + part.length > secret.length) { socket.destroy(); return; }
        bytes = Buffer.concat([bytes, part]);
        if (bytes.length !== secret.length) return;
        if (!timingSafeEqual(bytes, secret)) { socket.destroy(); return; }
        socket.end("ok\n");
        stop();
      });
    });
    await new Promise((ok, fail) => listener.once("error", fail).listen(servicePipe(name, secret), ok));
  }
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    child = spawn(bun, ["--no-env-file", entry], {
      cwd, env: { ...childEnv, CODEX_WEB_MANAGED_SERVICE: "1",
        CODEX_WEB_SERVICE_STDIN: fromScheduler ? "1" : undefined },
      stdio: [fromScheduler ? "pipe" : "ignore", "inherit", "inherit"], windowsHide: true,
    });
    child.stdin?.on("error", error => { if (error.code !== "EPIPE") console.error(error.message); });
    const code = await new Promise((ok, fail) => child.once("error", fail).once("exit", (code, signal) => ok(code ?? (signal ? 1 : 0))));
    return stopping ? 0 : code;
  } finally {
    clearTimeout(deadline);
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
    for (const socket of sockets) socket.destroy();
    listener?.close();
  }
}

export async function serviceCommand(args, { cli, entry, fromScheduler } = {}) {
  if (args.length === 0 || (args.length === 1 && ["--help", "-h"].includes(args[0]))) {
    console.log(serviceHelp);
    return 0;
  }
  try {
    if (args[0] === "run" && args.length === 2) return await runManaged(args[1], entry, fromScheduler);
    if (args.length !== 1 || !actions.has(args[0])) { console.error(serviceHelp); return 2; }
    if (process.platform !== "linux" && !windows) throw new Error(cliTr(
      "仅 Windows 和 Linux 支持后台服务。", "Managed services are supported on Windows and Linux."));
    const action = args[0];
    const { name, control } = serviceIdentity(dataDir(process.env));
    let registration = [];
    if (action === "register") {
      const payload = await snapshotService();
      loadSnapshot(payload);
      const settings = await loadLauncherSettings(process.env);
      if (settings.warning) throw new Error(settings.warning);
      await access(entry, constants.R_OK);
      if (windows) await settings.prepare();
      registration = ["service", "run", payload];
    }
    await (windows ? windowsService : linuxService)(action, { name, control, node: process.execPath, cli, args: registration, cwd: process.cwd() });
    return 0;
  } catch (error) {
    console.error(`codex-web service: ${error.message}`);
    return 1;
  }
}
