import { cliTr } from "./locale.js";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, open, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const owned = "# Managed by codex-web service\n";
const execute = promisify(execFile);

function systemdQuote(value) {
  if (/[\x00-\x1f\x7f]/u.test(value)) throw new Error(cliTr(
    "服务路径含有控制字符。", "The service path contains a control character."));
  return `"${value.replace(/[\\"]/gu, "\\$&").replaceAll("%", "%%")}"`;
}

export function linuxUnit({ node, cli, args, cwd }) {
  return `${owned}[Unit]
Description=Codex Web (user service)
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=exec
WorkingDirectory=${workingDirectory(cwd)}
ExecStart=:${[node, cli, ...args].map(arg => systemdQuote(arg)).join(" ")}
Restart=on-failure
RestartSec=5s
TimeoutStopSec=15s
KillMode=mixed

[Install]
WantedBy=default.target
`;
}

function workingDirectory(value) {
  if (/[\x00-\x1f\x7f]|\s$/u.test(value)) throw new Error(cliTr(
    "工作目录末尾有空白或含有控制字符。", "The working directory ends in whitespace or contains a control character."));
  return value.replaceAll("%", "%%");
}

async function localUnit(path) {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  try {
    const stat = await handle.stat();
    const marker = Buffer.alloc(owned.length);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o022) !== 0 ||
        (await handle.read(marker)).bytesRead !== marker.length || marker.toString() !== owned) {
      throw new Error(cliTr(
        "此服务单元不由 Codex Web 管理，已保留原文件。", "A unit at this path is not managed by Codex Web. It was left untouched."));
    }
    return true;
  } finally { await handle.close(); }
}

export async function linuxService(action, target) {
  const unit = `${target.name}.service`;
  const dir = resolve(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user");
  const file = join(dir, unit);
  const systemctl = async (...args) => {
    try { return (await execute("systemctl", ["--user", ...args], { timeout: 45_000, maxBuffer: 64 * 1024 })).stdout; }
    catch (error) { throw new Error(`systemctl --user ${args[0]}: ${error.stderr?.trim() || error.code || "failed"}`); }
  };
  const properties = async () => Object.fromEntries((await systemctl("show", "--property=LoadState,FragmentPath,ActiveState,SubState,MainPID,Result,NRestarts", "--", unit))
    .trim().split("\n").map(line => line.split(/=(.*)/u, 2)));
  const registered = await localUnit(file);
  const existing = await properties();
  if (action === "register") {
    if (registered || existing.LoadState !== "not-found") throw new Error(cliTr(
      "服务名称已注册。可运行 service restart 重启，或先注销再重新注册。", "The service name is already registered. Use service restart, or unregister first to change the registration."));
    const content = linuxUnit(target);
    await mkdir(dir, { recursive: true });
    const directory = await lstat(dir);
    if (!directory.isDirectory() || directory.uid !== process.getuid() || (directory.mode & 0o022) !== 0) throw new Error(cliTr(
      "请检查 systemd 用户单元目录的所有者和权限。", "The systemd user unit directory is not owned by the current user."));
    const handle = await open(file, "wx", 0o600);
    try {
      await handle.writeFile(content);
      await handle.close();
      await systemctl("daemon-reload");
      if ((await properties()).FragmentPath !== file) throw new Error(cliTr(
        "systemd 未从预期的 XDG_CONFIG_HOME 加载新单元，服务未启动。", "The user manager did not load the new unit from the expected XDG_CONFIG_HOME. No service was started."));
    } catch (error) {
      await handle.close();
      await unlink(file);
      throw error;
    }
    await systemctl("enable", "--now", "--", unit);
    console.log(cliTr(`已注册 ${unit}。运行 codex-web service status 可查看状态。`,
      `Registered ${unit}. Use codex-web service status to check it.`));
    return;
  }
  if (!registered) throw new Error(cliTr(
    "服务尚未注册。请运行 codex-web service register。", "Service is not registered. Run codex-web service register."));
  if (existing.FragmentPath !== file && existing.LoadState !== "not-found") throw new Error(cliTr(
    "已加载的服务单元与当前注册信息不匹配，已保留原文件。", "The loaded unit does not match this registration. It was left untouched."));
  if (action === "status") {
    console.log([unit, `${existing.ActiveState ?? "unknown"}/${existing.SubState ?? "unknown"}`,
      `PID: ${existing.MainPID || "0"}`, `${cliTr("重启次数", "Restarts")}: ${existing.NRestarts || "0"}`,
      `${cliTr("结果", "Result")}: ${existing.Result || "unknown"}`].join(" · "));
    return;
  }
  if (action === "unregister") {
    if (existing.LoadState !== "not-found") await systemctl("disable", "--now", "--", unit);
    await unlink(file);
    await systemctl("daemon-reload");
  } else {
    if (existing.LoadState === "not-found") throw new Error(cliTr(
      "用户服务尚未加载。请检查 systemd 用户配置目录。", "The user manager has not loaded this registration. Check the systemd user configuration directory."));
    if ((action === "start" || action === "restart") && existing.ActiveState === "failed") await systemctl("reset-failed", "--", unit);
    await systemctl(action, "--", unit);
  }
  console.log(`${action}: ${unit}`);
}
