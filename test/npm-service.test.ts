import { expect, test } from "bun:test";
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const node = Bun.which("node");
const cli = fileURLToPath(new URL("../packaging/npm/codex-web.js", import.meta.url));

test.skipIf(!node)("the installed launcher advertises the user service lifecycle without running a daemon", async () => {
  if (!node) throw new Error("Node is required");
  const proc = Bun.spawn([node, cli, "service", "--help"], { env: { ...process.env, LANG: "en_US.UTF-8" }, stdout: "pipe", stderr: "pipe" });
  const [code, text] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
  expect(code).toBe(0);
  for (const action of ["register", "start", "stop", "restart", "status", "unregister"]) expect(text).toContain(action);
  expect(text).not.toContain("Codex Web: http");
});

test.skipIf(!node)("a managed launch reloads the TUI file from the same profile and uses the current package bytes", async () => {
  if (!node) throw new Error("Node is required");
  const root = await mkdtemp(join(tmpdir(), "codex-web-service-"));
  const data = join(root, "settings with spaces");
  const cwd = join(root, "project directory");
  const config = join(data, "launcher", "settings.json");
  const runLog = join(root, "receipt");
  const entry = join(root, "server.js");
  const service = new URL("../packaging/npm/service.js", import.meta.url).href;
  const manifest = join(cwd, "ACP manifest.json");
  const selectedLauncher = join(cwd, "staged Native.mjs");
  const explicitNativeScript = join(cwd, "registered Native.mjs");
  const env = { PATH: process.env.PATH, HOME: root, SystemRoot: process.env.SystemRoot,
    CODEX_WEB_DATA: data, CODEX_WEB_HOST: "0.0.0.0", CODEX_WEB_ORIGIN: "https://old.invalid",
    CODEX_WEB_PASSWORD_FILE: join(root, "old-password"), CODEX_WEB_PORT: "4318", CODEX_WEB_BIN: "codex",
    CODEX_WEB_ACP_MANIFEST: "ACP manifest.json", CODEX_HOME: "profile dir", CODEX_WEB_APP_SERVER_SOCKET: join(cwd, "private.sock"),
    CODEX_WEB_LINK_ORIGINS: "http://127.0.0.1:5173,http://192.168.1.10:8080",
    ...(process.platform === "win32" ? { CODEX_WEB_NATIVE_SCRIPT: "registered Native.mjs" } : {}) };
  const source = `import { serviceCommand } from ${JSON.stringify(service)};
    import { snapshotService } from ${JSON.stringify(service)};
    const payload = await snapshotService();
    delete process.env.CODEX_WEB_LINK_ORIGINS;
    delete process.env.CODEX_WEB_ACP_MANIFEST;
    delete process.env.CODEX_WEB_NATIVE_SCRIPT;
    delete process.env.CODEX_HOME;
    process.env.CODEX_WEB_ALLOW_UNAUTHENTICATED = '1';
    process.env.CODEX_WEB_APP_SERVER_SOCKET = "wrong.socket";
    process.exitCode = await serviceCommand(['run', payload], { cli: ${JSON.stringify(cli)}, entry: ${JSON.stringify(entry)}, fromScheduler: false });`;
  try {
    await Promise.all([mkdir(dirname(config), { recursive: true, mode: 0o700 }), mkdir(cwd)]);
    for (const [revision, host] of [["first", "127.0.0.1"], ["second", "::1"]]) {
      const overrides = revision === "second" ? { CODEX_WEB_BIN: selectedLauncher, CODEX_WEB_ACP_MANIFEST: join(cwd, "other manifest.json") } : {};
      await writeFile(config, JSON.stringify({ CODEX_WEB_HOST: host, CODEX_WEB_PASSWORD_FILE: null, httpsEnabled: "0", ...overrides }), { mode: 0o600 });
      await writeFile(entry, `import {writeFileSync} from 'node:fs';
        writeFileSync(${JSON.stringify(runLog)}, JSON.stringify({revision:${JSON.stringify(revision)}, cwd:process.cwd(), host:process.env.CODEX_WEB_HOST,
        origin:process.env.CODEX_WEB_ORIGIN??null,password:process.env.CODEX_WEB_PASSWORD_FILE??null, data:process.env.CODEX_WEB_DATA,
        manifest: process.env.CODEX_WEB_ACP_MANIFEST, native: process.env.CODEX_WEB_BIN,
        linkOrigins: process.env.CODEX_WEB_LINK_ORIGINS,
        nativeScript: process.env.CODEX_WEB_NATIVE_SCRIPT ?? null,
        profile: process.env.CODEX_HOME, allow: process.env.CODEX_WEB_ALLOW_UNAUTHENTICATED ?? null,
        socket: process.env.CODEX_WEB_APP_SERVER_SOCKET,}));`);
      const proc = Bun.spawn([node, "--input-type=module", "-e", source], { cwd, env, stdout: "ignore", stderr: "pipe", timeout: 12_000 });
      const [code, error] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
      expect(code, error).toBe(0);
      expect(JSON.parse(await readFile(runLog, "utf8"))).toEqual({ revision, cwd, host, origin: null, password: null, data,
        manifest: overrides.CODEX_WEB_ACP_MANIFEST ?? manifest, native: overrides.CODEX_WEB_BIN ?? env.CODEX_WEB_BIN,
        linkOrigins: env.CODEX_WEB_LINK_ORIGINS,
        nativeScript: process.platform === "win32" ? overrides.CODEX_WEB_BIN ?? explicitNativeScript : null,
        profile: join(cwd, "profile dir"), allow: null, socket: join(cwd, "private.sock"), });
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test.skipIf(!node)("private launcher settings preserve HTTPS authority and reject unmanaged fields", async () => {
  if (!node) throw new Error("Node is required");
  const root = await mkdtemp(join(tmpdir(), "codex-web-settings-"));
  const file = new URL("../packaging/npm/launcher-settings.js", import.meta.url).href;
  const source = `import assert from "node:assert/strict";
    import { loadLauncherSettings } from ${JSON.stringify(file)};
    const env = { CODEX_WEB_DATA: process.cwd(), CODEX_WEB_LANG: "en" };
    const settings = await loadLauncherSettings(env);
    await settings.enableGeneratedTls({ origin: "https://localhost:4318", certFile: "/cert", keyFile: "/key" });
    await assert.rejects(settings.setPort("0"), /fixed port/);
    await assert.rejects(settings.setPort("65536"), /Invalid launcher settings/);
    await settings.setPort("443");
    assert.equal(settings.effectiveEnv().CODEX_WEB_ORIGIN, "https://localhost");
    await settings.setHttpsEnabled(false);
    await settings.setPort("0");
    await assert.rejects(settings.setHttpsEnabled(true), /fixed port/);
    await settings.setPort("8443");
    await settings.setHttpsEnabled(true);
    await settings.save({ CODEX_WEB_LANG: "zh-CN" });
    await assert.rejects(settings.save({ CODEX_WEB_LANG: "fr" }), /Invalid launcher settings/);
    await assert.rejects(settings.save({ CODEX_WEB_SERVICE_STDIN: "1" }), /Invalid launcher settings/);
    const next = await loadLauncherSettings(env);
    assert.equal(next.warning, "");
    assert.equal(next.effectiveEnv().CODEX_WEB_ORIGIN, "https://localhost:8443");
    assert.equal(next.effectiveEnv().CODEX_WEB_LANG, "zh-CN");
    assert.equal(next.effectiveEnv().CODEX_WEB_SERVICE_STDIN, undefined);`;
  try {
    const child = Bun.spawn([node, "--input-type=module", "-e", source], {
      cwd: root, env: { LANG: "en_US.UTF-8", SystemRoot: process.env.SystemRoot }, stdout: "ignore", stderr: "pipe", timeout: 6000,
    });
    const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(code, error).toBe(0);
    const settings = JSON.parse(await readFile(join(root, "launcher", "settings.json"), "utf8"));
    expect(settings).not.toHaveProperty("CODEX_WEB_SERVICE_STDIN");
    expect(settings).toHaveProperty("CODEX_WEB_PORT", "8443");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "linux" || !Bun.which("systemd-analyze"))("systemd accepts the unit and escapes percent in data paths", async () => {
  const { linuxUnit } = await import("../packaging/npm/service-linux.js");
  const root = await mkdtemp(join(tmpdir(), "codex-web-unit-"));
  try {
    const cwd = join(root, "project %n \u6d4b\u8bd5");
    await mkdir(cwd);
    const file = join(root, "test-codex-web.service");
    const contents = linuxUnit({ node: node ?? process.execPath, cli: join(cwd, "$root entry.js"), args: ["service", "run", "snapshot"], cwd });
    await writeFile(file, contents);
    const proc = Bun.spawn(["systemd-analyze", "--user", "verify", file], { env: { ...process.env, XDG_RUNTIME_DIR: root }, stdout: "pipe", stderr: "pipe" });
    const [code, error] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    expect(code, error).toBe(0);
    expect(contents).toContain("WorkingDirectory=" + cwd.replaceAll("%", "%%"));
    expect(contents).toContain('ExecStart=:');
    expect(contents).toContain('%%n');
    expect(contents).toContain('$root entry.js');
    expect(contents).toContain('KillMode=mixed');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Windows task arguments retain spaces, quote marks, and a trailing backslash", async () => {
  const { windowsArguments, servicePipe } = await import("../packaging/npm/service-windows.js");
  expect(windowsArguments(["C:\\Program Files\\Codex\\web.js", "service", "", 'a"b', "C:\\dir\\"]))
    .toBe('"C:\\Program Files\\Codex\\web.js" "service" "" "a\\"b" "C:\\dir\\\\"');
  const name = "codex-web-0000000000000000";
  expect(servicePipe(name, Buffer.from("first"))).toMatch(/^\\\\\.\\pipe\\codex-web-0000000000000000-[0-9a-f]{32}$/u);
  expect(servicePipe(name, Buffer.from("first"))).not.toBe(servicePipe(name, Buffer.from("second")));
});

test.skipIf(!node)("Windows Native npm fallback accepts Path from copied launcher settings and prefers an executable", async () => {
  if (!node) throw new Error("Node is required");
  const root = await mkdtemp(join(tmpdir(), "codex-web-native-"));
  const script = join(root, "node_modules", "@openai", "codex", "bin", "codex.js");
  const helper = new URL("../packaging/npm/native-launcher.js", import.meta.url).href;
  const source = `import { writeFileSync } from 'node:fs';
    import { nativeLaunchEnv } from ${JSON.stringify(helper)};
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const env = { Path: ${JSON.stringify(`"${root}"`)} };
    const shim = nativeLaunchEnv(env).CODEX_WEB_NATIVE_SCRIPT;
    writeFileSync(${JSON.stringify(join(root, "codex.exe"))}, '');
    console.log(JSON.stringify([shim, nativeLaunchEnv(env).CODEX_WEB_NATIVE_SCRIPT]));`;
  try {
    await mkdir(dirname(script), { recursive: true });
    await writeFile(script, "");
    const proc = Bun.spawn([node, "--input-type=module", "-e", source], { env: process.env, stdout: "pipe", stderr: "pipe", timeout: 3000 });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(code, stderr).toBe(0);
    expect(JSON.parse(stdout)).toEqual([script, null]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "win32" || process.env.CODEX_WEB_TEST_WINDOWS_SERVICE !== "1")(
  "Windows Task Scheduler starts, restarts, and stops an isolated user service after an in-place update", async () => {
    if (!node) throw new Error("Node is required");
    const root = await mkdtemp(join(tmpdir(), "codex-web-scheduler-"));
    const data = join(root, "launcher profile %TEMP%");
    const bin = join(root, "install with spaces & 中文", "bin");
    const dist = join(bin, "..", "dist");
    const config = join(data, "launcher", "settings.json");
    const receipt = join(root, "listener.json");
    const shutdown = join(root, "shutdown");
    const entry = join(bin, "codex-web.js");
    const env = { ...process.env, CODEX_WEB_DATA: data, CODEX_WEB_HOST: "0.0.0.0", LANG: "en_US.UTF-8" };
    const taskName = "codex-web-" + createHash("sha256").update(data.toLowerCase()).digest("hex").slice(0, 16);
    const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const consoleProbe = fileURLToPath(new URL("../scripts/windows-service-console-probe.ps1", import.meta.url));
    const runPowerShell = async (...args: string[]) => {
      const proc = Bun.spawn([powershell, "-NoProfile", "-NonInteractive", ...args], { env: process.env, stdout: "pipe", stderr: "pipe", timeout: 15000 });
      const [code, text, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      expect(code, stderr).toBe(0);
      return text.trim();
    };
    const verifyNoConsole = async (wrapperPid: number) => {
      const visible = await runPowerShell("-File", consoleProbe, "-ProcessId", String(wrapperPid));
      expect(visible).toMatch(/^(?:no-console|hidden-console)$/u);
      // A console executable as the scheduler action could flash a window before it starts the app.
      expect(await runPowerShell("-Command", `(Get-ScheduledTask -TaskName '${taskName}').Actions.Execute`)).toMatch(/\\wscript\.exe$/iu);
    };
    let registered = false;
    const service = async (action: string) => {
      const proc = Bun.spawn([node, entry, "service", action], { cwd: root, env, stdout: "pipe", stderr: "pipe", timeout: 60_000 });
      const [code, text, error] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      if (code !== 0) throw new Error(`${action}: ${text}${error}`);
      return text;
    };
    const update = async (version: string) => {
      await writeFile(config, JSON.stringify({ CODEX_WEB_HOST: "127.0.0.1", CODEX_WEB_PROXY_ORIGIN: `https://${version}.invalid` }));
      await writeFile(join(dist, "server.js"), `import { writeFileSync } from 'node:fs';
        const info = {version:${JSON.stringify(version)}, pid:process.pid, wrapperPid:process.ppid, proxy:process.env.CODEX_WEB_PROXY_ORIGIN};
        const server = Bun.serve({hostname:process.env.CODEX_WEB_HOST, port:0, fetch:() => Response.json(info)});
        writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({url:server.url.href, ...info}));
        process.stdin.once('end', () => { writeFileSync(${JSON.stringify(shutdown)}, String(process.pid)); server.stop(true); });
        process.stdin.resume();`);
    };
    const online = async (version: string): Promise<{ readonly pid: number; readonly wrapperPid: number }> => {
      for (const until = Date.now() + 22000; Date.now() < until;) {
        try {
          const { url } = JSON.parse(await readFile(receipt, "utf8"));
          const reply = await fetch(url, { signal: AbortSignal.timeout(1000) });
          const row = await reply.json();
          if (row.version === version && row.proxy === `https://${version}.invalid`) return { pid: row.pid, wrapperPid: row.wrapperPid };
        } catch (error) { if (!(error instanceof Error)) throw error; }
        await Bun.sleep(200);
      }
      throw new Error(`The Windows test listener did not report ${version}. Scheduler: ${await service("status")}`);
    };
    try {
      await Promise.all([bin, dist, dirname(config)].map(path => mkdir(path, { recursive: true })));
      await writeFile(join(bin, "..", "package.json"), JSON.stringify({ type: "module", version: "0.0.0" }));
      await Promise.all(["codex-web.js", "launcher-settings.js", "tui.js", "launcher-tls.js", "locale.js", "windows-password.js",
        "listen-address.js", "access-policy.js", "native-launcher.js", "service.js", "service-linux.js", "service-windows.js", "service-windows.wsf"]
        .map(file => copyFile(join(dirname(cli), file), join(bin, file))));
      await update("first");
      registered = true;
      await service("register");
      const first = await online("first");
      await verifyNoConsole(first.wrapperPid);
      await update("second");
      await service("restart");
      expect(await readFile(shutdown, "utf8")).toBe(String(first.pid));
      const second = await online("second");
      expect(second.pid).not.toBe(first.pid);
      await verifyNoConsole(second.wrapperPid);
      await service("stop");
      expect(await readFile(shutdown, "utf8")).toBe(String(second.pid));
      expect(await service("status")).toContain("Disabled");
      await service("unregister");
      registered = false;
      expect(JSON.parse(await readFile(config, "utf8")).CODEX_WEB_PROXY_ORIGIN).toBe("https://second.invalid");
    } finally {
      try { if (registered) await service("unregister"); }
      finally { await rm(root, { recursive: true, force: true }); }
    }
  }, 115_000);
