import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { cliTr } from "../packaging/npm/locale.js";
import { startApp } from "./server.ts";
import { WebError } from "./protocol.ts";
import { WebAccessConfigError } from "./web-access.ts";
import { missingWebAssets } from "./web-assets.ts";
import { nativeCommand } from "./native-launch-command.ts";

const port = Number(process.env.CODEX_WEB_PORT ?? "4318");
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`Codex Web config: CODEX_WEB_PORT: ${cliTr("端口必须是 0–65535 的整数。", "Expected an integer from 0 to 65535.")}`);
  process.exit(1);
}
const missing = await missingWebAssets();
if (missing.length) {
  console.error(cliTr(
    `Codex Web 无法启动：缺少静态资源 ${missing.join("、")}。源码运行 bun run build；发行包重新校验并解压。`,
    `Codex Web cannot start: missing assets ${missing.join(", ")}. Run bun run build in a source checkout, or verify and re-extract the release.`,
  ));
  process.exit(1);
}
const configured = process.env.CODEX_WEB_WORKSPACES;
const workspaces = configured ? configured.split(delimiter).filter(Boolean).map(path => resolve(path)) : [process.cwd()];
const cliAgentDir = resolve(process.env.CODEX_WEB_CLI_AGENT_DIR || process.env.CODEX_HOME || join(homedir(), ".codex"));
const native = nativeCommand(process.env, process.platform, process.execPath);
const app = await startApp({
  port, webEnv: process.env, workspaces, cliAgentDir,
  dataDir: resolve(process.env.CODEX_WEB_DATA || join(homedir(), ".codex-web")),
  sendFile: true, renderGenui: true,
  nativeProvider: true,
  engineCommand: [...native, "app-server"],
}).catch(error => {
  if (error instanceof WebAccessConfigError) {
    console.error(`Codex Web config: ${error.message}`);
    process.exit(1);
  }
  if (error instanceof WebError) {
    console.error(cliTr(`Codex Web 无法启动：${error.message}`, `Codex Web cannot start: ${error.message}`));
    process.exit(1);
  }
  throw error;
});
if (app.unprotected) console.warn(cliTr(
  "警告：非本机入口未设密码。能访问此地址的人都能读取会话并通过 Codex 操作本机。仅在受限私网或 VPN 内使用。",
  "Warning: remote access without a password. Anyone who can reach this address can read sessions and run tools through Codex. Use only on a restricted private network or VPN.",
));
if (app.weakPassword) console.warn(cliTr(
  "Codex Web warning: 密码较短，建议使用至少 20 个字符。",
  "Codex Web warning: short password. Use at least 20 characters for better protection.",
));
if (app.remotePlaintext) console.warn(cliTr(
  "Codex Web warning: HTTPS 已关闭，远程连接使用明文 HTTP。",
  "Codex Web warning: HTTPS is off. Remote connections use plain HTTP.",
));
console.log(`Codex Web: ${app.url.href}`);
if (app.proxyOrigin) console.log(`${cliTr("代理入口", "Proxy origin")}: ${app.proxyOrigin}`);
console.log(`${cliTr("工作目录", "Working directories")}: ${workspaces.join(", ")}`);
const managedStdin = process.env.CODEX_WEB_SERVICE_STDIN === "1";
let stopping = false;
const halt = () => {
  if (stopping) return;
  stopping = true;
  if (managedStdin) process.stdin.pause();
  void app.stop().catch(error => { console.error(error); process.exitCode = 1; });
};
process.once("SIGINT", halt);
process.once("SIGTERM", halt);
if (managedStdin) {
  process.stdin.once("end", halt);
  process.stdin.resume();
}
