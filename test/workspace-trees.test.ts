import { expect, spyOn, test } from "bun:test";
import { chmod, mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { array, record } from "../src/protocol.ts";
import * as assets from "../src/web-assets.ts";
import { http } from "./codex-http.ts";
import { seedOpenedSessions } from "./opened-session-fixture.ts";
import { loopback } from "./provider/loopback.ts";

const available = process.platform === "linux" && !!Bun.which("codex") && !!Bun.which("git");
const real = test.skipIf(!available);
const chrome = process.env.BUN_CHROME_PATH ?? Bun.which("chromium") ?? Bun.which("google-chrome-stable");
type Fixture = Awaited<ReturnType<typeof loopback>>;
function git(f: Fixture, ...args: string[]) {
  const result = Bun.spawnSync(["git", "-c", "user.name=Fixture", "-c", "user.email=test@example.com", ...args],
    { cwd: f.cwd, env: { HOME: f.root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" } });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString().trim();
}

async function fixture() {
  const f = await loopback();
  try {
    git(f, "init", "-q");
    await writeFile(join(f.cwd, "test.txt"), "committed");
    git(f, "add", "test.txt");
    git(f, "commit", "-qm", "base");
    const app = await http(f);
    try {
      const { api } = app;
      const session = record((await api("sessions", { cwd: f.cwd, name: "工作树测试" })).session);
      const base = "sessions/" + session.id;
      const path = base + "/worktrees";
      const create = { action: "create", name: "新分支-1", parent: f.cwd, head: git(f, "rev-parse", "HEAD"), confirmed: true };
      const send = async () => {
        f.replies.push("本机回环已完成");
        await api(base + "/actions", { action: "prompt", message: "工作树验证", clientMessageId: crypto.randomUUID() });
        for (let i = 0; i < 160; i++) {
          const state = await api(base);
          if (!record(state.state).isStreaming && JSON.stringify(state.messages).includes("本机回环已完成")) return;
          await Bun.sleep(30);
        }
        throw new Error("No reply");
      };
      return { f, app, api, session, base, path, create, send, async [Symbol.asyncDispose]() { await app.stop(); await f.close(); } };
    } catch (e) { await app.stop(); throw e; }
  } catch (e) { await f.close(); throw e; }
}

real("worktree creation is local, exclusive and detached, with no hooks, implicit grants or external paths", async () => {
  await using ctx = await fixture();
  const { f, app, api, path, create } = ctx;
  const outside = join(f.root, "private");
  git(f, "worktree", "add", "--detach", "--quiet", "--", outside, create.head);
  const initial = await api(path, { action: "list" });
  expect(initial).toMatchObject({ head: create.head, trees: [{ path: f.cwd }], local: true, omitted: true });
  expect(JSON.stringify(initial)).not.toContain(outside);
  await api(path, undefined, 405);
  await api(path + "?path=evil", create, 400);
  await api(path, { ...create, confirmed: false }, 400);
  await api(path, { ...create, force: true }, 400);
  await api(path, { ...create, parent: f.root }, 403);
  await api(path, { ...create, head: "0".repeat(40) }, 409);
  for (const name of ["../bad", "/bad", ".git", "space here", "-f", "a\\b", "a\u202eb"]) {
    await api(path, { ...create, name }, 400);
  }
  const proxied = await fetch(new URL("/api/" + path, app.url), { method: "POST", body: JSON.stringify(create), headers: {
    Origin: app.url.origin, "X-OmO-Token": String(app.bootstrap.token), "Content-Type": "application/json", "X-Forwarded-For": "127.0.0.1",
  } });
  expect(proxied.status).toBe(403);
  await mkdir(join(f.cwd, "empty"));
  await symlink(outside, join(f.cwd, "link"));
  for (const name of ["empty", "link"]) await api(path, { ...create, name }, 409);
  const hook = join(f.cwd, ".git", "hooks", "post-checkout");
  const marker = join(f.root, "hook-ran");
  await writeFile(hook, "#!/bin/sh\ntouch '" + marker + "'\n");
  await chmod(hook, 0o700);
  await writeFile(join(f.cwd, "test.txt"), "dirty");
  const tree = join(f.cwd, create.name);
  expect(await api(path, create, 201)).toEqual({ path: tree, head: create.head });
  expect(await Bun.file(marker).exists()).toBe(false);
  expect(await readFile(join(tree, "test.txt"), "utf8")).toBe("committed");
  expect(await readFile(join(f.cwd, "test.txt"), "utf8")).toBe("dirty");
  expect(git(f, "-C", tree, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
  const listed = await api(path, { action: "list" });
  expect(listed.roots).toEqual([f.cwd]);
  expect(array(listed.trees)).toContainEqual({ head: create.head, path: tree, detached: true, locked: false });
  await api(path, create, 409);
  await api(path, { action: "continue", cwd: tree, confirmed: true }, 403);
  await api("sessions", { cwd: tree }, 403);
  expect(f.requests).toHaveLength(0);
}, 30_000);

real("unsafe Git checkout config and replaced target directories are rejected", async () => {
  await using ctx = await fixture();
  const { f, api, path, create } = ctx;
  const other = join(f.root, "parent");
  await mkdir(other);
  const approval = await api("workspaces/prepare", { path: other });
  await api("workspaces/confirm", { confirmation: approval.confirmation, allow: true });
  await rename(other, other + "-old");
  await mkdir(other);
  await api(path, { ...create, parent: other }, 403);
  for (const [key, value] of [["filter.custom.smudge", "false"], ["filter.custom.process", "false"],
    ["include.path", "nonexistent"], ["extensions.worktreeConfig", "true"]]) {
    git(f, "config", key, value);
    expect((await api(path, { action: "list" })).head).toBeUndefined();
    await api(path, create, 409);
    git(f, "config", "--unset", key);
  }
  await symlink(other, join(f.cwd, ".git", "worktrees"));
  await api(path, create, 409);
  expect(f.requests).toHaveLength(0);
}, 30_000);

real("native thread/fork continues a copy in a separately authorized worktree and preserves the original", async () => {
  await using ctx = await fixture();
  const { f, api, path, create, send, session } = ctx;
  const { path: cwd } = await api(path, create);
  const auth = await api("workspaces/prepare", { path: cwd, purpose: "workspace" });
  await api("workspaces/confirm", { confirmation: auth.confirmation, allow: true });
  const copy = { action: "continue", cwd, confirmed: true };
  await api(path, copy, 409);
  await send();
  await api(path, { ...copy, confirmed: false }, 400);
  const fork = record((await api(path, copy, 201)).session);
  expect(fork.id).not.toBe(session.id);
  expect(fork.cwd).toBe(cwd);
  expect(JSON.stringify((await api("sessions/" + fork.id)).messages)).toContain("本机回环已完成");
  expect(JSON.stringify((await api("sessions/" + session.id)).messages)).toContain("本机回环已完成");
  expect((await api(path, { action: "list" })).head).toBe(create.head);
  expect((await api("sessions/" + fork.id + "/worktrees", { action: "list" })).head).toBeUndefined();
  await ctx.app.stop();
  const restarted = await http(f);
  try {
    expect(restarted.bootstrap.workspaces).toEqual([f.cwd, cwd]);
    await restarted.api("sessions/" + fork.id + "/actions", { action: "resume" });
    const reopened = await restarted.api("sessions/" + fork.id);
    expect(JSON.stringify(reopened.messages)).toContain("本机回环已完成");
    expect(record(reopened.session).cwd).toBe(cwd);
  } finally { await restarted.stop(); }
  expect(f.requests).toHaveLength(1);
}, 30_000);

real("folders without Git still support an explicit new session and a conversation copy", async () => {
  await using ctx = await fixture();
  const { f, api, path, send } = ctx;
  const cwd = join(f.root, "another folder");
  await mkdir(cwd);
  const pending = await api("workspaces/prepare", { path: cwd });
  await api("workspaces/confirm", { confirmation: pending.confirmation, allow: true });
  const blank = record((await api("sessions", { cwd })).session);
  const list = await api("sessions/" + blank.id + "/worktrees", { action: "list" });
  expect(list).toMatchObject({ roots: [f.cwd, cwd], parents: [], local: true });
  expect(list.trees).toBeUndefined();
  await send();
  const fork = record((await api(path, { action: "continue", cwd, confirmed: true })).session);
  expect(fork.cwd).toBe(cwd);
  expect(fork.id).not.toBe(blank.id);
  expect(JSON.stringify((await api("sessions/" + fork.id)).messages)).toContain("本机回环已完成");
  expect(f.requests).toHaveLength(1);
}, 30_000);

real("native /add-dir is local, bound to the session and explicit, preserves sandbox policy and revokes stale directories", async () => {
  await using ctx = await fixture();
  const { api, app, base, f, path } = ctx;
  const roots = () => api(path, { action: "roots" });
  const update = (selection: unknown, status = 200) => api(path, { action: "set-roots", selection, confirmed: true }, status);
  const other = join(f.root, "other");
  const second = join(f.root, "第二个项目");
  for (const dir of [other, second, join(f.root, ".ssh"), join(f.root, ".codex"), join(f.root, "group-writable"), f.profile]) {
    if (dir !== f.profile) await mkdir(dir);
    const pending = await api("workspaces/prepare", { path: dir });
    await api("workspaces/confirm", { confirmation: pending.confirmation, allow: true });
  }
  await chmod(join(f.root, "group-writable"), 0o777);
  expect(await roots()).toMatchObject({ sandbox: "readOnly", candidates: [], extra: [] });
  await api(path, { action: "set-roots", cwd: other, confirmed: true }, 400);
  await update(other, 400);
  await update("0".repeat(64), 409);
  await api(base + "/provider-settings", { sandbox: "workspaceWrite", approvalPolicy: "untrusted" });
  const first = await roots();
  expect(first).toMatchObject({ sandbox: "workspaceWrite", idle: true, candidates: [{ path: other }, { path: second }] });
  const token = record(array(first.candidates)[0]).add;
  await api(path, { action: "set-roots", selection: token, confirmed: false }, 400);
  const proxy = await fetch(new URL("/api/" + path, app.url), { method: "POST",
    body: JSON.stringify({ action: "set-roots", selection: token, confirmed: true }),
    headers: { "Content-Type": "application/json", Origin: app.url.origin, "X-OmO-Token": String(app.bootstrap.token), Via: "proxy" } });
  expect(proxy.status).toBe(403);
  const otherSession = record((await api("sessions", { cwd: f.cwd })).session);
  await api("sessions/" + otherSession.id + "/provider-settings", { sandbox: "workspaceWrite" });
  await api("sessions/" + otherSession.id + "/worktrees", { action: "set-roots", confirmed: true, selection: token }, 409);
  await api(base + "/provider-settings", { mode: "plan" });
  await update(token, 409);
  await update(record(array((await roots()).candidates)[0]).add);
  const added = await roots();
  expect(added).toMatchObject({ sandbox: "workspaceWrite", extra: [{ path: other }], candidates: [{ path: second }] });
  expect(await api(base + "/provider-settings", { sandbox: "workspaceWrite" })).toMatchObject({ changed: false });
  expect(await api(base + "/provider")).toMatchObject({ mode: "plan", approvalPolicy: "untrusted", sandbox: "workspaceWrite", networkAccess: false });
  expect((await api("sessions/" + otherSession.id + "/worktrees", { action: "roots" })).extra).toEqual([]);
  await api("workspaces/remove", { path: other }, 409);
  const next = record(array(added.candidates)[0]).add;
  await update(next);
  await update(next, 409);
  const both = await roots();
  expect(array(both.extra)).toHaveLength(2);
  await update(record(array(both.extra)[1]).remove);
  expect(await roots()).toMatchObject({ extra: [{ path: other }] });
  await chmod(other, 0o777);
  const unsafe = await api(base + "/actions", { action: "prompt", message: "changed permissions", clientMessageId: crypto.randomUUID() }, 409);
  expect(unsafe.code).toBe("roots_changed");
  await chmod(other, 0o700);
  await rename(other, other + "-old");
  await mkdir(other);
  const refused = await api(base + "/actions", { action: "prompt", message: "stale directory", clientMessageId: crypto.randomUUID() }, 409);
  expect(refused.code).toBe("roots_changed");
  const stale = await roots();
  expect(stale).toMatchObject({ stale: true, extra: [], candidates: [] });
  await update(stale.reset);
  expect(await roots()).toMatchObject({ extra: [], stale: false });
  await update(record(array((await roots()).candidates)[0]).add);
  await api(base + "/provider-settings", { sandbox: "readOnly" });
  expect(await roots()).toMatchObject({ sandbox: "readOnly", extra: [], candidates: [] });
  await api(base + "/provider-settings", { sandbox: "workspaceWrite" });
  expect((await roots()).extra).toEqual([]);
  expect(f.requests).toHaveLength(0);
}, 30_000);

real("extra roots survive a turn but are not automatically granted to a restarted thread", async () => {
  await using ctx = await fixture();
  const { api, app, base, path, f, send } = ctx;
  const other = join(f.root, "other");
  await mkdir(other);
  const pending = await api("workspaces/prepare", { path: other });
  await api("workspaces/confirm", { confirmation: pending.confirmation, allow: true });
  await api(base + "/provider-settings", { sandbox: "workspaceWrite" });
  const choices = await api(path, { action: "roots" });
  await api(path, { action: "set-roots", confirmed: true, selection: record(array(choices.candidates)[0]).add });
  await send();
  expect(await api(path, { action: "roots" })).toMatchObject({ extra: [{ path: other }] });
  await app.stop();
  const restored = await http(f);
  try {
    await restored.api(base + "/actions", { action: "resume" });
    expect(await restored.api(path, { action: "roots" })).toMatchObject({ sandbox: "readOnly", extra: [] });
  } finally { await restored.stop(); }
  expect(f.requests).toHaveLength(1);
}, 30_000);

const browserTest = test.skipIf(!available || !chrome || typeof Bun.WebView !== "function");
for (const [width, theme, lang, command] of [[320, "dark", "zh-CN", "/cd"], [1440, "light", "en", "/worktree"],
  [390, "light", "zh-CN", "/add-dir"]] as const) {
  browserTest("Chrome " + command + " " + width + " " + theme + " " + lang, async () => {
    await using ctx = await fixture();
    const { f, app, session, path, send, api } = ctx;
    await send();
    const script = join(f.root, "app.js");
    const bundle = await Bun.build({ entrypoints: ["src/web/app.ts"], target: "browser", minify: true });
    await Bun.write(script, bundle.outputs[0]!);
    const asset = assets.webAsset;
    const override = spyOn(assets, "webAsset");
    override.mockImplementation(path => path === "/app.js" ? Bun.file(script) : asset(path));
    try {
      await using browser = new Bun.WebView({ backend: { type: "chrome", path: chrome ?? undefined, url: false }, width, height: 850 });
      const q = JSON.stringify;
      const label = (zh: string, en: string) => lang === "en" ? en : zh;
      const panel = command === "/add-dir" ? '[data-panel="workspaceRoots"]' : '[data-panel="worktrees"]';
      const folder = join(f.cwd, "codex-check");
      if (command === "/add-dir") {
        await mkdir(folder);
        const pending = await api("workspaces/prepare", { path: folder });
        await api("workspaces/confirm", { confirmation: pending.confirmation, allow: true });
        await api(ctx.base + "/provider-settings", { sandbox: "workspaceWrite" });
      }
      await seedOpenedSessions(browser, app.url, [String(session.id)]);
      await browser.cdp("Emulation.setDeviceMetricsOverride", { width, height: 850, mobile: width < 760, deviceScaleFactor: 1 });
      await browser.cdp("Page.enable");
      await browser.cdp("Page.addScriptToEvaluateOnNewDocument", { source:
        "window.failures=[];window.addEventListener('error',e=>failures.push(e.message));" +
        "window.addEventListener('unhandledrejection',e=>failures.push(e.reason?.message));" +
        "localStorage.setItem('codex-web-theme'," + q(theme) + ");localStorage.setItem('codex-web-language'," + q(lang) + ");" });
      const decisions = [false, true, false, true, true];
      const questions: string[] = [];
      browser.addEventListener("Page.javascriptDialogOpening", event => {
        const { data } = event as unknown as MessageEvent<{ message: string; type: string }>;
        questions.push(data.message);
        void browser.cdp("Page.handleJavaScriptDialog", { accept: data.type === "confirm" && data.message.includes(folder) && decisions.shift() === true });
      });
      const query = (selector: string) => "document.querySelector(" + q(selector) + ")";
      const wait = async (expression: string) => {
        const end = Date.now() + 8000;
        while (Date.now() < end) {
          if (await browser.evaluate("Boolean(" + expression + ")")) return;
          await Bun.sleep(40);
        }
        throw new Error("Timed out waiting for " + expression + " " + await browser.evaluate(query(panel) + "?.innerText"));
      };
      const click = async (selector: string, text?: string) => {
        const node = text ? "Array.from(document.querySelectorAll(" + q(selector) + ")).find(e=>e.textContent.trim()===" + q(text) + ")" : query(selector);
        await wait(node + "?.getClientRects().length && !" + node + ".matches(':disabled')");
        await browser.evaluate(node + ".scrollIntoView({block:'center',behavior:'instant'})");
        await browser.evaluate(node + ".click()");
      };
      const press = (zh: string, en: string) => click(panel + " button", label(zh, en));
      await browser.navigate(app.url.href);
      if (width < 760) await click("#open-navigation");
      await click('.session-link[data-session="' + session.id + '"]');
      await wait(query("#messages article") + "?.getClientRects().length");
      await wait(query("#prompt:not(:disabled)") + "?.getClientRects().length");
      await browser.evaluate(query("#prompt") + ".value=" + q(command));
      await browser.evaluate(query("#prompt") + ".dispatchEvent(new Event('input', { bubbles: true }))");
      await click("#send-command");
      await wait(query(panel) + "?.open");
      if (command === "/add-dir") {
        await press("添加可写目录…", "Add writable folder…");
        expect((await api(path, { action: "roots" })).extra).toEqual([]);
        await press("添加可写目录…", "Add writable folder…");
        await press("移除此附加目录", "Remove extra folder");
        expect(await api(path, { action: "roots" })).toMatchObject({ extra: [{ path: folder }] });
        await press("移除此附加目录", "Remove extra folder");
        await wait(query('[name="additional-workspace"]') + "?.getClientRects().length");
        expect((await api(path, { action: "roots" })).extra).toEqual([]);
        expect(questions).toHaveLength(4);
        expect(await browser.evaluate("[document.documentElement.scrollWidth-innerWidth," + query("#details-scroll") +
          ".scrollWidth-" + query("#details-scroll") + ".clientWidth]")).toEqual([0, 0]);
        expect(await browser.evaluate("window.failures")).toEqual([]);
        expect(f.requests).toHaveLength(1);
        return;
      }
      const name = query('[name="worktree-name"]');
      await wait(name + "?.getClientRects().length");
      await browser.evaluate(name + ".value='codex-check'");
      await press("创建工作树…", "Create worktree…");
      expect(array((await api(path, { action: "list" })).trees)).toHaveLength(1);
      await press("创建工作树…", "Create worktree…");
      await press("授权此目录", "Authorize folder");
      expect((await api(path, { action: "list" })).roots).toEqual([f.cwd]);
      await press("授权此目录", "Authorize folder");
      await wait(query('[name="workspace-target"]') + "?.value===" + q(folder));
      expect(await browser.evaluate("[document.documentElement.scrollWidth-innerWidth," + query("#details-scroll") +
        ".scrollWidth-" + query("#details-scroll") + ".clientWidth]")).toEqual([0, 0]);
      if (width === 320) {
        await press("新建空白会话", "New blank session");
        await wait(query("#new-dialog") + ".open");
        expect(await browser.evaluate(query("#new-cwd") + ".value")).toBe(folder);
        await click("#create");
        await wait("!" + query("#new-dialog") + ".open");
      } else {
        await press("复制当前对话继续", "Continue in a copy");
        await wait("document.querySelectorAll('.session-link[data-session]').length >= 2");
        await wait(query("#messages") + ".innerText.includes('本机回环已完成')");
      }
      expect(questions).toHaveLength(width === 320 ? 4 : 5);
      expect(await browser.evaluate("window.failures")).toEqual([]);
      expect(f.requests).toHaveLength(1);
    } finally { override.mockRestore(); }
  }, 45_000);
}
