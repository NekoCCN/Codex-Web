import { file as writePeerFile, install as installPeer, theme as peerTheme } from "./peer-fixture.ts";
import { expect, spyOn, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { array, record, type WireObject } from "../../src/protocol.ts";
import * as assets from "../../src/web-assets.ts";
import { http } from "../codex-http.ts";
import { seedOpenedSessions } from "../opened-session-fixture.ts";
import { loopback, type Reply } from "./loopback.ts";
import { setupResources } from "./resources-fixture.ts";
import { addLocalPlugin, addPreviewServer, addProjectMarket, addSettings, localOAuth } from "./management-fixture.ts";

const chrome = process.env.BUN_CHROME_PATH ?? Bun.which("chromium") ?? Bun.which("google-chrome-stable");
const disabled = !chrome || typeof Bun.WebView !== "function" || process.platform === "win32";
const chromium = test.skipIf(disabled);
const native = test.skipIf(disabled || !Bun.which("codex"));
const quote = JSON.stringify;
const build = () => Bun.build({ entrypoints: ["src/web/app.ts"], target: "browser", minify: true });
let bundle: ReturnType<typeof build> | undefined;

type Fixture = Awaited<ReturnType<typeof loopback>>;
type App = Awaited<ReturnType<typeof http>>;
type Screen = { width: number; height: number; language: "zh" | "en"; theme: "light" | "dark" };
const desktop: Screen = { width: 1440, height: 910, language: "en", theme: "light" };
const phone: Screen = { width: 390, height: 810, language: "zh", theme: "dark" };
const compact: Screen = { width: 320, height: 690, language: "zh", theme: "light" };

async function eventually<T>(description: string, read: () => Promise<T | undefined>): Promise<T> {
  const end = Date.now() + 9000;
  do {
    const result = await read();
    if (result !== undefined) return result;
    await Bun.sleep(35);
  } while (Date.now() < end);
  throw new Error("Timed out waiting for " + description);
}

async function fixture(scenario: string | undefined, run: (f: Fixture, app: App) => Promise<void>, resources = false,
  prepare?: (f: Fixture) => Promise<void>) {
  const f = await loopback();
  try {
    // Account tests only ever start the local JSONL stand-in, even when a real Codex binary is installed.
    if (scenario) f.command.splice(0, f.command.length, process.execPath, "--no-env-file", join(import.meta.dir, "account-server.ts"), scenario);
    if (resources) await setupResources(f);
    await prepare?.(f);
    const app = await http(f);
    const asset = assets.webAsset;
    const override = spyOn(assets, "webAsset");
    try {
      const source = (await (bundle ??= build())).outputs[0];
      if (!source) throw new Error("Missing browser bundle");
      const script = join(f.root, "app.js");
      await Bun.write(script, source);
      override.mockImplementation(path => path === "/app.js" ? Bun.file(script) : asset(path));
      await run(f, app);
    } finally { override.mockRestore(); await app.stop(); }
  } finally { await f.close(); }
}

function launch({ width, height }: Screen) {
  return new Bun.WebView({ backend: { type: "chrome", path: chrome ?? undefined, url: false }, width, height });
}

async function open(browser: Bun.WebView, app: App, screen: Screen, session?: string, empty = false) {
  const { width, height, language, theme } = screen;
  const label = (zh: string, en: string) => language === "zh" ? zh : en;
  await seedOpenedSessions(browser, app.url, session ? [session] : []);
  await browser.cdp("Emulation.setDeviceMetricsOverride", { width, height, mobile: width < 760, deviceScaleFactor: 1 });
  await browser.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await browser.cdp("Page.enable");
  await browser.cdp("Page.addScriptToEvaluateOnNewDocument", { source:
    "window.failures=[];window.addEventListener('error',e=>failures.push(e.message));" +
    "window.addEventListener('unhandledrejection',e=>failures.push(e.reason?.message));" +
    "localStorage.setItem('codex-web-theme'," + quote(theme) + ");" +
    "localStorage.setItem('codex-web-language'," + quote(language === "zh" ? "zh-CN" : "en") + ");" });
  const confirmations: string[] = [], decisions: boolean[] = [];
  browser.addEventListener("Page.javascriptDialogOpening", event => {
    const { data } = event as unknown as MessageEvent<{ type: string; message: string }>;
    confirmations.push(data.message);
    const known = /退出当前 Codex 账号|Sign out of Codex|清除当前会话的目标|Clear the goal|移除这条排队输入|Remove this queued message|切换至 账号|Switch to Account|添加账号|Add an account|写入 Codex 用户配置|Updates the Codex profile|重新加载所有 MCP|Reload all MCP|开始 MCP 授权|Start MCP authorization|仅更改当前 Codex 进程|Updates this Codex process|确认显示当前线程|Show the memory summary|确认调用当前模型|Call the current model|将诊断包保存|关闭当前会话/u.test(data.message);
    const importing = /导入当前项目的整类资源|Import this entire project category/u.test(data.message);
    const preview = /读取这项 MCP 资源|Read this MCP resource/u.test(data.message);
    const project = /确认更新 Codex 项目或分区|Update Codex projects or sections/u.test(data.message);
    void browser.cdp("Page.handleJavaScriptDialog", { accept: data.type === "confirm" && (known || importing || preview || project) && decisions.shift() === true });
  });
  const query = (selector: string) => "document.querySelector(" + quote(selector) + ")";
  const wait = (expression: string) => eventually(expression, async () =>
    await browser.evaluate<boolean>("Boolean(" + expression + ")") ? true : undefined);
  const visible = (selector: string) => wait(query(selector) + "?.getClientRects().length");
  const text = (selector: string) => browser.evaluate<string>(query(selector) + "?.innerText || ''");
  const contains = (selector: string, value: string) => wait(query(selector) + "?.innerText?.includes(" + quote(value) + ")");
  async function click(selector: string, caption?: string) {
    const target = caption === undefined ? query(selector) : "Array.from(document.querySelectorAll(" + quote(selector) +
      ")).find(node => node.textContent.trim()===" + quote(caption) + " && node.getClientRects().length)";
    const location = await eventually(selector + " " + (caption ?? ""), async () => {
      const point = await browser.evaluate<{ x: number; y: number } | null>("(() => {" +
        "const node=" + target + "; if (!node || node.matches(':disabled')) return null;" +
        "node.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});" +
        "const r=node.getBoundingClientRect(), x=r.x+r.width/2, y=r.y+r.height/2;" +
        "return node.contains(document.elementFromPoint(x,y)) ? {x,y} : null; })()");
      return point ?? undefined;
    });
    await browser.click(location.x, location.y);
  }
  async function fill(selector: string, value: string) {
    await click(selector);
    await browser.evaluate(query(selector) + ".select()");
    await browser.type(value);
    await wait(query(selector) + ".value===" + quote(value));
  }
  async function chooseLast(selector: string, value: string) {
    await click(selector);
    await browser.press("End");
    await browser.press("Enter");
    await wait(query(selector) + ".value===" + quote(value));
  }
  const section = (key: string) => '#provider-panel details[data-panel="' + key + '"]';
  const ready = () => visible("#provider-panel fieldset:not(:disabled)");
  async function expand(key: string) {
    await ready();
    const root = section(key);
    if (!await browser.evaluate(query(root) + "?.open")) await click(root + " > summary");
    await visible(root + " .fold-body");
  }
  async function fits(root = session ? "#details-scroll" : "#account-dialog") {
    const dimensions = await browser.evaluate<number[]>("(() => { const view=" + query(root) + ";" +
      "return [document.documentElement.scrollWidth-innerWidth,view.scrollWidth-view.clientWidth]; })()");
    expect(dimensions).toEqual([0, 0]);
    expect(await browser.evaluate("window.failures")).toEqual([]);
  }
  await browser.navigate(app.url.href);
  if (width < 760) await click("#open-navigation");
  if (session === "new") {
    await click("#new-sidebar");
    await visible("#new-dialog[open] #new-plan");
  } else if (session) {
    await click('.session-link[data-session="' + session + '"]');
    await visible(empty ? "#prompt:not(:disabled)" : "#messages article");
    if (width < 760) await click("#details-button");
    await click("#runtime-open-native");
    await ready();
  } else {
    await click("#account-button");
    await visible("#account-dialog[open] #account-body fieldset:not(:disabled) strong");
  }
  return { click, fill, visible, contains, wait, query, text, chooseLast, label, section, expand, ready, fits, decisions, confirmations };
}

const body = "#account-body";
const accountButtons = body + " fieldset button";

chromium("Chromium shows account limits, reset windows and balance and confirms local sign-out on a 320px screen", async () => {
  await fixture("signed", async (_f, app) => {
    await using browser = launch(compact);
    const ui = await open(browser, app, compact);
    await ui.contains(body, "a***@***");
    const page = await ui.text(body);
    for (const part of ["plus", "5 小时", "7 天", "17%", "33.5%", "余额", "21.90", "extra", "400 tokens"]) {
      expect(page).toContain(part);
    }
    expect(page).not.toMatch(/PRIVATE|alice|example\.test|loginId|userId/u);
    expect(await browser.evaluate("Array.from(document.querySelectorAll('#account-body meter')).map(node=>node.value)")).toEqual([17, 33.5, 10, 95]);
    await ui.click("#account-body details summary");
    await ui.contains(body, "2026-03-04");
    await ui.fits();
    await ui.click(accountButtons, "刷新凭据");
    await ui.visible("#account-body fieldset:not(:disabled) strong");
    ui.decisions.push(false, true);
    await ui.click(accountButtons, "退出登录");
    await eventually("cancel sign out", async () => ui.confirmations.length === 1 ? true : undefined);
    expect((await app.api("account")).account).toMatchObject({ type: "chatgpt" });
    await ui.click(accountButtons, "退出登录");
    await ui.contains(body, "使用 ChatGPT 登录");
    expect(ui.confirmations).toHaveLength(2);
    expect((await app.api("account")).account).toBeNull();
    await ui.fits();
  });
}, 60000);

chromium("Two Chromium windows receive sign-in state, but only the initiating window receives the link and device code", async () => {
  await fixture("pending", async (f, app) => {
    await using mainBrowser = launch(phone);
    const main = await open(mainBrowser, app, phone);
    await using otherBrowser = launch(desktop);
    // The workbench synchronizes language preferences across all clients.
    const other = await open(otherBrowser, app, { ...desktop, language: phone.language });
    await main.click(accountButtons, "使用 ChatGPT 登录");
    await main.visible("#account-body a");
    const oauth = await mainBrowser.evaluate<{ href: string; target: string; rel: string }>(
      "(() => {const a=document.querySelector('#account-body a');return {href:a.href,target:a.target,rel:a.rel}})()");
    expect(oauth.href).toStartWith("https://auth.openai.com/oauth/authorize?");
    expect(oauth.target).toBe("_blank");
    expect(oauth.rel).toContain("noreferrer");
    expect(oauth.rel).toContain("noopener");
    await other.contains(body, "请在发起登录的窗口完成授权。");
    expect(await otherBrowser.evaluate("document.querySelector('#account-body a')===null")).toBe(true);
    await main.click(accountButtons, "取消登录");
    await other.contains(body, "使用设备码");
    await main.click(accountButtons, "使用设备码");
    await main.contains(body, "TEST-CODE");
    await other.contains(body, "请在发起登录的窗口完成授权。");
    expect(await mainBrowser.evaluate("document.querySelector('#account-body a').href")).toBe("https://auth.openai.com/codex/device");
    expect(await other.text(body)).not.toContain("TEST-CODE");
    expect(await mainBrowser.evaluate("JSON.stringify([sessionStorage,localStorage])")).not.toMatch(/PRIVATE_FIXTURE|TEST-CODE/u);
    await main.fits();
    await other.fits();
    await main.click(accountButtons, "取消登录");
    await other.contains(body, "使用设备码");
    await main.contains(body, "使用 ChatGPT 登录");
    expect(await main.text(body)).not.toContain("TEST-CODE");
    expect(f.requests).toHaveLength(0);
  });
}, 60000);

for (const result of ["complete", "fail"] as const) chromium("Chromium reacts to a sign-in " + result +
  " notification without retaining the device code", async () => {
  await fixture(result, async (f, app) => {
    await using browser = launch(desktop);
    const ui = await open(browser, app, desktop);
    await ui.click(accountButtons, "Use device code");
    if (result === "complete") {
      await ui.contains(body, "a***@***");
      await ui.contains(body, "Sign out");
      expect((await app.api("account")).account).toMatchObject({ type: "chatgpt" });
    } else {
      await ui.contains(body, "Authorization failed. Sign in again.");
      await ui.contains(body, "Sign in with ChatGPT");
      expect((await app.api("account")).account).toBeNull();
    }
    expect(await ui.text(body)).not.toMatch(/PRIVATE|alice|example\.test|TEST-CODE/u);
    expect(await browser.evaluate("document.querySelector('#account-body a')===null")).toBe(true);
    expect(f.requests).toHaveLength(0);
    await ui.fits();
  });
}, 60_000);

async function initialSession(f: Fixture, app: App) {
  const { api } = app;
  const session = record((await api("sessions", { cwd: f.cwd, name: "Codex fixture" })).session);
  const id = String(session.id);
  const path = "sessions/" + id;
  const send = (message: string, fields: WireObject = {}) =>
    api(path + "/actions", { action: "prompt", clientMessageId: crypto.randomUUID(), message, ...fields });
  const answer = (needle: string) => eventually(needle, async () => {
    const state = await api(path);
    if (record(state.state).isStreaming === false && JSON.stringify(state.messages).includes(needle)) return state;
  });
  const saved = (description: string, predicate: (payload: WireObject) => boolean) => eventually(description, async () => {
    const state = await api(path + "/provider");
    if (predicate(state)) return state;
  });
  f.replies.push("Seed complete");
  await send("Initial message");
  await answer("Seed complete");
  return { id, path, send, answer, saved };
}

for (const screen of [compact, desktop]) native("Chromium opens native Codex child conversations from Agents at " + screen.width + "px", async () => {
  await fixture(undefined, async (f, app) => {
    const { id, send, answer } = await initialSession(f, app);
    f.replies.push({ namespace: "multi_agent_v1", tool: "spawn_agent", args: { message: "Check formatting" } },
      "Review completed", "Review completed");
    await send("Delegate");
    await answer("Review completed");
    await using browser = launch(screen);
    const ui = await open(browser, app, screen, id);
    await ui.click("#runtime-open-subagents");
    await ui.click("#open-codex-agents");
    const panel = ui.section("nativeAgents");
    await ui.contains(panel, "Check formatting");
    await ui.fits();
    const count = f.requests.length;
    await ui.click(panel + " button", ui.label("查看对话和结果", "View transcript and result"));
    await ui.contains(panel, "Review completed");
    await ui.contains(panel, "gpt-5.4");
    await ui.contains(panel, ui.label("已完成", "Completed"));
    await ui.fits();
    await ui.click(panel + " button", ui.label("返回列表", "Back to list"));
    await ui.contains(panel, "Check formatting");
    expect(f.requests).toHaveLength(count);
  });
}, 25000);

native("Chromium follows a running native command and result without reloading or stealing focus", async () => {
  await fixture(undefined, async (f, app) => {
    const { id, send, answer } = await initialSession(f, app);
    const turns = [Promise.withResolvers<Reply>(), Promise.withResolvers<Reply>()];
    const final = Promise.withResolvers<string>();
    f.replies.push({ namespace: "multi_agent_v1", tool: "spawn_agent", args: { message: "Check command" } },
      ...turns.map(turn => turn.promise), final.promise);
    try {
      await send("Delegate");
      await eventually("parent and child", async () => f.requests.length === 4 ? true : undefined);
      const parent = f.requests.slice(2).findIndex(row => record(array(row.input).at(-1)).type === "function_call_output");
      expect(parent).toBeGreaterThanOrEqual(0);
      turns[parent].resolve("Delegated.");
      await answer("Delegated.");
      await using browser = launch(compact);
      const ui = await open(browser, app, compact, id);
      await ui.expand("nativeAgents");
      const panel = ui.section("nativeAgents");
      await ui.click(panel + " button[aria-label]");
      await ui.contains(panel, "运行中");
      turns[1 - parent].resolve({ tool: "exec_command", args: { cmd: "sleep 2; printf native-output" } });
      await ui.contains(panel, "工具运行中");
      await ui.contains(panel, "printf native-output");
      await ui.contains(panel, "工具结果");
      expect(await ui.text(panel)).toContain("bash\nnative-output");
      final.resolve("Task done");
      await ui.contains(panel, "Task done");
      expect(await browser.evaluate("document.activeElement.innerText")).toBe("返回列表");
      await ui.fits();
      await ui.click(panel + " button", "返回列表");
      await ui.wait("document.activeElement.matches('button[data-agent]')");
      await ui.click("#runtime-open-overview");
      await ui.wait("!document.querySelector('#provider-panel details[data-panel=nativeAgents]')");
      const reads = () => browser.evaluate("performance.getEntriesByType('resource').filter(row => row.name.endsWith('/provider-actions')).length");
      const count = await reads();
      await Bun.sleep(1000);
      expect(await reads()).toBe(count);
    } finally {
      for (const turn of turns) turn.resolve("Done");
      final.resolve("Done");
    }
  });
}, 25_000);

for (const screen of [compact, desktop]) native("Chromium filters, previews and resets a local Pi palette at " + screen.width + "px", async () => {
  await fixture(undefined, async (f, app) => {
    const { root } = await installPeer(f.root);
    const path = join(root, "themes", "sky.json");
    const original = await Bun.file(join(root, "settings.json")).text();
    await writePeerFile(path, JSON.stringify(peerTheme()));
    await writePeerFile(join(root, "themes", "unsafe.json"), JSON.stringify(peerTheme("url(https://invalid.test/)")));
    const session = record((await app.api("sessions", { cwd: f.cwd, name: "Pi palette" })).session);
    await using browser = launch(screen);
    const ui = await open(browser, app, screen, String(session.id), true);
    const { click, wait, query, contains, label } = ui;
    const bridge = "#plugin-bridge-dialog";
    const selector = bridge + " .bridge-filters select";
    const preview = bridge + ' .bridge-row button[aria-label$="sky.json"]';
    const apply = () => click(bridge + " button", label("应用到此浏览器", "Apply to this browser"));
    const key = "localStorage.getItem('codex-web-pi-palette')";
    const active = "document.documentElement.dataset.palette==='pi'";
    const accent = "getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()";
    await click("#details-dialog [data-close]");
    await ui.fill("#prompt", "/pi-plugins");
    await click("#send-command");
    await click(selector);
    await browser.press("End");
    await browser.press("ArrowUp");
    await browser.press("Enter");
    await wait(query(selector) + ".value==='theme'");
    await contains(bridge, "unsafe.json");
    expect(await browser.evaluate("document.querySelectorAll('.bridge-row button').length")).toBe(1);
    await click(preview);
    await contains(bridge, label("近似配色", "Approximate Web colors"));
    await ui.fits(bridge);
    expect(await browser.evaluate(active)).toBe(false);
    expect(await browser.evaluate(key)).toBeNull();
    if (screen === compact) {
      await writePeerFile(path, JSON.stringify(peerTheme("#f80")));
      await apply();
      await contains(bridge, "资源已变化");
      expect(await browser.evaluate(active)).toBe(false);
      await click(bridge + " button", "返回列表");
      await click(bridge + " .bridge-filters button");
      await click(preview);
    }
    await ui.visible(".pi-palette-preview");
    const swatches = await browser.evaluate<string[]>("Array.from(document.querySelectorAll('.pi-palette-preview code'), node => node.textContent)");
    expect(swatches).toHaveLength(2);
    expect(swatches[0]).not.toBe(swatches[1]);
    await apply();
    await wait(active);
    expect(await browser.evaluate(accent)).toBe(swatches[0]);
    expect(await browser.evaluate("JSON.parse(" + key + ")")).toEqual({
      accent: screen === compact ? "#ff8800" : "#00aaff", wash: "#00afff", base: "#334455",
    });
    await click(bridge + " [data-close]");
    await click("#preferences-button");
    await ui.chooseLast("#theme", "dark");
    await wait(accent + "===" + quote(swatches[1]));
    await ui.visible("#pi-palette-reset");
    await ui.fits("#workspace-preferences");
    await browser.navigate(app.url.href);
    await wait(active);
    await click("#preferences-button");
    if (screen === compact) await click("#pi-palette-reset");
    else await ui.chooseLast("#palette", "glacier");
    await wait("!(" + active + ")");
    expect(await browser.evaluate(key)).toBeNull();
    expect(await browser.evaluate("document.documentElement.style.getPropertyValue('--accent')")).toBe("");
    expect(await Bun.file(join(root, "settings.json")).text()).toBe(original);
    expect(f.requests).toHaveLength(0);
    await ui.fits("#workspace-preferences");
  });
}, 35_000);

native("Chromium ignores malformed title preferences and reports blocked storage", async () => {
  await fixture(undefined, async (f, app) => {
    const session = record((await app.api("sessions", { cwd: f.cwd, name: "Private name" })).session);
    await using browser = launch(compact);
    await browser.navigate("about:blank");
    await browser.cdp("Page.enable");
    await browser.cdp("Page.addScriptToEvaluateOnNewDocument", { source:
      "if(location.origin===" + quote(app.url.origin) + "){" +
      "localStorage.setItem('codex-web-status-display',JSON.stringify({label:'Unsafe',tab:['session','unknown'],line:[]}));" +
      "const save=Storage.prototype.setItem;Storage.prototype.setItem=function(k,v){" +
      "if(k==='codex-web-status-display') throw new DOMException('Blocked');return save.call(this,k,v);};}" });
    const ui = await open(browser, app, compact, String(session.id), true);
    await ui.click("#details-dialog [data-close]");
    expect(await browser.evaluate("document.title")).toBe("Codex Web · 会话工作台");
    await ui.click("#preferences-button");
    await ui.click("#display-preferences");
    await ui.fill("#display-title", "Local title");
    await ui.click("#display-apply");
    await ui.contains("#display-error", "浏览器无法保存");
    expect(await browser.evaluate("document.title")).toBe("Local title");
    await ui.fits("#display-dialog");
    expect(f.requests).toHaveLength(0);
  });
}, 25_000);

for (const screen of [desktop, compact, phone]) native("Chromium customizes private tab titles and status items at " + screen.width + "px", async () => {
  await fixture(undefined, async (f, app) => {
    const { id } = await initialSession(f, app);
    await using browser = launch(screen);
    const ui = await open(browser, app, screen, id);
    const { click, label, wait, query, contains } = ui;
    await click("#details-dialog [data-close]");
    const original = label("Codex Web · 会话工作台", "Codex Web · Session workbench");
    const heading = () => browser.evaluate<string>("document.title");
    const saved = () => browser.evaluate<string | null>("localStorage.getItem('codex-web-status-display')");
    const name = await ui.text("#session-title");
    const folder = f.cwd.split("/").at(-1)!;
    expect(await heading()).toBe(original);
    expect(await saved()).toBeNull();
    const openPanel = async (command: string) => {
      await ui.fill("#prompt", command);
      await click("#send-command");
      await ui.visible("#display-dialog[open]");
    };
    await openPanel("/title");
    await wait("document.activeElement.id==='display-title'");
    await ui.fill("#display-title", "My <b>tab</b>");
    await click("#display-tab-session");
    await click("#display-tab-folder");
    await contains("#display-preview", name);
    await ui.fits("#display-dialog");
    await click("#display-cancel");
    expect(await heading()).toBe(original);
    expect(await saved()).toBeNull();
    await openPanel("/statusline");
    await wait("document.activeElement.id==='display-line-context'");
    await ui.fill("#display-title", "My <b>tab</b>");
    for (const field of ["tab-session", "tab-folder", "line-context", "line-cache", "line-run", "line-model", "line-session"]) {
      await click("#display-" + field);
    }
    await click("#display-apply");
    expect(await heading()).toBe("My <b>tab</b> · " + folder + " · " + name);
    expect(await saved()).not.toContain(name);
    expect(await saved()).not.toContain(f.cwd);
    await contains("#extra-status", name);
    await contains("#extra-status", label("空闲", "Idle"));
    await wait(query("#context-usage") + ".hidden && " + query("#cache-usage") + ".hidden");
    await ui.fits("#composer");
    await browser.navigate(app.url.href);
    await wait("document.title.startsWith('My <b>tab</b>')");
    await click("#preferences-button");
    await click("#display-preferences");
    await ui.visible("#display-dialog[open]");
    await click("#display-reset");
    await click("#display-apply");
    expect(await heading()).toBe(original);
    expect(await saved()).toBeNull();
    expect(await browser.evaluate(query("#extra-status") + ".hidden")).toBe(true);
    expect(f.requests).toHaveLength(1);
  });
}, 35_000);

for (const screen of [desktop, compact]) native("Chromium reads local remote and voice status at " + screen.width + "px", async () => {
  await fixture(undefined, async (f, app) => {
    const session = record((await app.api("sessions", { cwd: f.cwd, name: "Status fixture" })).session);
    await using browser = launch(screen);
    const ui = await open(browser, app, screen, String(session.id), true);
    const { label, click, contains, expand, fits } = ui;
    const remote = ui.section("remote"), voice = ui.section("voice");
    await expand("remote");
    const disabled = label("当前进程 · 已关闭", "Current process · Disabled");
    await contains(remote, disabled);
    await click(remote + " button", label("刷新状态", "Refresh status"));
    await contains(remote, disabled);
    await expand("voice");
    await contains(voice, label("协议默认音色 · cove", "Protocol default · cove"));
    await contains(voice, label("暂无记录", "No records"));
    await ui.chooseLast(voice + " select", "V3");
    await contains(voice, "viola");
    await contains(voice, label("未报告", "Not reported"));
    await fits();
    expect(ui.confirmations).toEqual([]);
    expect(f.requests).toHaveLength(0);
  });
}, 35_000);

for (const screen of [desktop, compact]) native("Chromium confirms memory and cancels side questions at " + screen.width + "px", async () => {
  await fixture(undefined, async (f, app) => {
    const session = record((await app.api("sessions", { cwd: f.cwd, name: "Memory fixture" })).session);
    await using browser = launch(screen);
    const ui = await open(browser, app, screen, String(session.id), true);
    const { label, click, contains, expand, wait, query, fits } = ui;
    const memory = ui.section("memories");
    await expand("memories");
    await contains(memory, label("已整合会话数 0", "Consolidated threads 0"));
    expect(await ui.text(memory)).not.toContain("SYNTHETIC_MEMORY");
    ui.decisions.push(false, true);
    const reveal = () => click(memory + " button", label("查看记忆摘要…", "Show memory summary…"));
    await reveal();
    await eventually("decline memory", async () => ui.confirmations.length === 1 ? true : undefined);
    expect(await ui.text(memory)).not.toContain("SYNTHETIC_MEMORY");
    await reveal();
    await contains(memory + " pre", "<em>SYNTHETIC_MEMORY</em>");
    expect(await browser.evaluate("!" + query(memory + " em"))).toBe(true);
    await fits();
    await click(memory + " button", label("隐藏摘要", "Hide summary"));
    await wait("!" + query(memory + " pre"));
  }, false, async f => {
    const config = join(f.profile, "config.toml");
    await Bun.write(config, await Bun.file(config).text() + '\n[features]\nmemories=true\n[memories]\nversion="v1"\ngenerate_memories=false\nuse_memories=true\n');
    await Bun.write(join(f.profile, "memories", "memory_summary.md"), "<em>SYNTHETIC_MEMORY</em>", { createPath: true });
  });
  // Memory consolidation can independently enqueue background model requests.
  // Use a fresh default profile to count exactly the explicitly accepted calls.
  await fixture(undefined, async (f, app) => {
    const { id, path } = await initialSession(f, app);
    const original = (await app.api(path)).messages;
    await using browser = launch(screen);
    const ui = await open(browser, app, screen, id);
    const { label, click, contains, expand, wait, query, fits } = ui;
    const sample = ui.section("sample");
    ui.decisions.push(false, true, true);
    await expand("sample");
    await ui.fill(sample + " textarea", "a side question");
    const ask = () => click(sample + " button", label("确认提问…", "Ask…"));
    await ask();
    await eventually("decline sample", async () => ui.confirmations.length === 1 ? true : undefined);
    expect(f.requests).toHaveLength(1);
    f.replies.push("<strong>Side answer</strong>");
    await ask();
    await contains(sample + " pre", "<strong>Side answer</strong>");
    await contains(sample, label("输出 12", "Output 12"));
    await fits();
    const paused = Promise.withResolvers<string>();
    f.replies.push(paused.promise);
    const sent = f.next("request");
    try {
      await ask();
      await sent;
      await click(sample + " button", label("取消临时提问", "Cancel question"));
      await contains(sample, label("已取消临时提问", "Side question cancelled"));
    } finally { paused.resolve("discarded"); }
    await click(sample + " button", label("清空", "Clear"));
    await wait(query(sample + " textarea") + ".value===''");
    expect((await app.api(path)).messages).toEqual(original);
    expect(f.requests).toHaveLength(3);
    await fits();
  });
}, 35_000);

for (const screen of [desktop, compact]) native("Chromium explains deletion and opens the reversible history controls at " + screen.width + "px", async () => {
  await fixture(undefined, async (f, app) => {
    const { id, path } = await initialSession(f, app);
    await using browser = launch(screen);
    const ui = await open(browser, app, screen, id);
    const { click, fill, label, contains, visible, fits } = ui;
    await click("#details-dialog [data-close]");
    await fill("#prompt", "/delete");
    await click("#send-command");
    await contains("#compose-error", "/archive");
    await contains("#compose-error", label("子会话", "spawned threads"));
    expect(await browser.evaluate(ui.query("#prompt") + ".value")).toBe("/delete");
    await fill("#prompt", "/help");
    await click("#send-command");
    await fill("#command-search", "/delete");
    await contains("#command-list", label("仅限本机终端", "Native terminal only"));
    expect(await browser.evaluate("document.querySelector('#command-list button[data-invocation]') === null")).toBe(true);
    await fits("#command-dialog");
    await click("#command-list button", label("打开会话总览", "Open Session overview"));
    await visible("#session-overview-dialog[open]");
    await visible("#session-overview-tree .session-overview-folder");
    await contains("#session-overview-delete", label("归档", "Archive"));
    await click("#session-overview-archived");
    await contains("#session-overview-delete", label("恢复", "Restore"));
    await fits("#session-overview-dialog");
    expect(record((await app.api(path)).session).archived).toBe(false);
    expect(f.requests).toHaveLength(1);
  });
}, 25_000);

for (const screen of [desktop, compact]) native("Chromium previews, declines and confirms a project migration at " + screen.width + "px", async () => {
  await fixture(undefined, async (f, app) => {
    const product = screen.language === "zh" ? "Claude Code" : "Cursor";
    const source = product === "Cursor" ? ".cursor" : ".claude";
    const name = "example-local-document-skill";
    await mkdir(join(f.cwd, ".git"));
    const target = join(f.cwd, ".agents", "skills", name, "SKILL.md");
    await Bun.write(join(f.cwd, source, "skills", name, "SKILL.md"),
      "---\nname: " + name + "\ndescription: Example\n---\nPRIVATE_FIXTURE");
    const { id } = await initialSession(f, app);
    await using browser = launch(screen);
    const ui = await open(browser, app, screen, id);
    const { section, label, click, contains, expand, fits } = ui;
    await expand("resources");
    await expand("import");
    const view = section("import");
    const check = label("检查 ", "Check ") + product;
    const apply = label("导入整类", "Import category");
    await click(view + " button", check);
    await contains(view, ".agents/skills/" + name + "/SKILL.md").catch(async cause => {
      throw new Error("Project import preview: " + (await ui.text(view)).slice(0, 750), { cause });
    });
    expect(await ui.text(view)).not.toContain("PRIVATE_FIXTURE");
    await fits();
    ui.decisions.push(false, true);
    await click(view + " button", apply);
    await eventually("decline import", async () => ui.confirmations.length === 1 ? true : undefined);
    expect(ui.confirmations[0]).toContain(f.cwd);
    expect(await Bun.file(target).exists()).toBe(false);
    await click(view + " button", apply);
    await contains("#provider-panel > [role=status]", label("项目资源已导入", "Project resources imported"));
    expect(await Bun.file(target).text()).toContain("PRIVATE_FIXTURE");
    await click(view + " button", check);
    await contains(view, label("本项目导入记录 · 1", "Project import history · 1"));
    await contains(view, label("已有同名目标", "A target already exists"));
    await click(view + " .fold-body details > summary");
    await contains(view, label("成功 1", "Succeeded 1"));
    expect(f.requests).toHaveLength(1);
    await fits();
  });
}, 25_000);

for (const screen of [desktop, compact]) native("Chromium inspects native diagnostics, filters runtime flags and confirms the default provider at " + screen.width + "px", async () => {
  await fixture(undefined, async (f, app) => {
    await addSettings(f);
    const { id } = await initialSession(f, app);
    await using browser = launch(screen);
    const ui = await open(browser, app, screen, id);
    const { section, label, click, contains, expand, fits } = ui;
    await expand("resources");
    await expand("warnings");
    await contains(section("warnings"), label("原生服务诊断", "App Server diagnostics"));
    await contains(section("warnings"), "unrecognized configuration setting");
    await expand("hooks");
    await contains(section("hooks"), "preToolUse");
    await contains(section("hooks"), label("未信任", "Untrusted"));
    await fits();
    const flags = section("experimental");
    await expand("experimental");
    await ui.fill(flags + " input", "mentions_v2");
    await contains(flags, label("匹配功能 · 1/", "Matching features · 1/"));
    ui.decisions.push(false, true, true, false, true, true);
    const disable = label("运行时停用", "Disable at runtime");
    await click(flags + " button", disable);
    await eventually("decline runtime change", async () => ui.confirmations.length === 1 ? true : undefined);
    await click(flags + " button", disable);
    const enable = label("运行时启用", "Enable at runtime");
    await contains(flags, enable);
    expect(await browser.evaluate(ui.query(flags + " input") + ".value")).toBe("mentions_v2");
    await click(flags + " button", enable);
    await contains(flags, disable);
    await fits();
    const providers = section("providers"), toggle = label("设为新会话默认项", "Set default for new sessions");
    await expand("providers");
    await contains(providers, label("图像生成", "Image generation"));
    await click(providers + " button", toggle);
    await eventually("decline provider change", async () => ui.confirmations.length === 4 ? true : undefined);
    expect(ui.confirmations[3]).toContain("Second fixture · http://127.0.0.1:");
    await click(providers + " button", toggle);
    const preferred = (name: string) => ui.wait("Array.from(" + ui.query(providers) +
      ".querySelectorAll('section')).some(card=>card.innerText.includes(" + quote(name) +
      ")&&card.innerText.includes(" + quote(label("默认提供商", "Default provider")) + "))");
    await preferred("Second fixture");
    await click(providers + " button", toggle);
    await preferred("Local fixture");
    expect(ui.confirmations).toHaveLength(6);
    expect(await ui.text(section("resources"))).not.toMatch(/PRIVATE_FIXTURE|config\.toml|127\.0\.0\.1|unused_setting/u);
    expect(f.requests).toHaveLength(1);
    await fits();
  });
}, 35_000);

for (const screen of [desktop, compact]) native("Chromium registers and unregisters a nested marketplace without installing its plugin at " + screen.width + "px", async () => {
  await fixture(undefined, async (f, app) => {
    const source = await addProjectMarket(f);
    const config = () => Bun.file(join(f.profile, "config.toml")).text();
    const initial = await config();
    const { id } = await initialSession(f, app);
    await using browser = launch(screen);
    const ui = await open(browser, app, screen, id);
    const { expand, label, click, section, contains, fits } = ui;
    await expand("resources");
    await expand("marketplace");
    await expand("marketplace-sources");
    const picker = section("marketplace-sources");
    const scan = label("检查本地市场", "Check local marketplaces");
    const add = label("注册本地市场", "Register marketplace");
    const remove = label("取消市场注册", "Unregister marketplace");
    const result = "#provider-panel > [role=status]";
    ui.decisions.push(false, true, false, true);
    await click(picker + " button", scan);
    await contains(picker, "本机 市场");
    await fits();
    await click(picker + " button", add);
    await eventually("cancel registration", async () => ui.confirmations.length === 1 ? true : undefined);
    expect(await config()).toBe(initial);
    await click(picker + " button", add);
    await contains(result, label("本地市场已注册", "Local marketplace registered"));
    await contains(section("marketplace"), "manual-market");
    expect(await config()).toContain(source.root);
    await click(picker + " button", scan);
    await click(picker + " button", remove);
    await eventually("cancel unregister", async () => ui.confirmations.length === 3 ? true : undefined);
    expect(await config()).toContain(source.root);
    await click(picker + " button", remove);
    await contains(result, label("源目录和缓存已保留", "Source files and caches kept"));
    expect(await config()).not.toContain(source.root);
    expect(await Bun.file(source.file).text()).toBe(source.manifest);
    expect(await Bun.file(join(f.profile, "plugins/cache/manual-market/notes/0.1.0/.codex-plugin/plugin.json")).exists()).toBe(false);
    expect(f.requests).toHaveLength(1);
    await fits();
  }, true);
}, 25_000);

for (const screen of [desktop, compact]) native("Chromium manages local marketplace packages and MCP registration at " + screen.width + "px", async () => {
  await fixture(undefined, async (f, app) => {
    await addLocalPlugin(f);
    const { id } = await initialSession(f, app);
    await using browser = launch(screen);
    const ui = await open(browser, app, screen, id);
    const { section, label, click, contains, expand, fits, ready } = ui;
    await expand("resources");
    await expand("marketplace");
    const market = section("marketplace");
    const search = market + ' input[type="search"]';
    await ui.fill(search, "Demo");
    await contains(market, label("匹配插件 · 1/2", "Matching plugins · 1/2"));
    const details = async () => {
      await ready();
      await click(market + " button", label("查看详情", "Details"));
      await contains(market, "demo:example");
      expect(await browser.evaluate(ui.query(search) + ".value")).toBe("Demo");
      expect(await ui.text(market)).not.toContain("PRIVATE_FIXTURE");
      await fits();
    };
    await details();
    ui.decisions.push(false, true, true, true, true, true, true);
    const install = label("安装插件", "Install plugin");
    await click(market + " button", install);
    await eventually("decline installation", async () => ui.confirmations.length === 1 ? true : undefined);
    expect(ui.confirmations[0]).toContain(label("第三方程序", "third-party programs"));
    const disable = label("在配置中停用", "Disable in profile");
    const enable = label("在配置中启用", "Enable in profile");
    for (const [action, status] of [[install, label("已启用", "Enabled")], [disable, label("已停用", "Disabled")],
      [enable, label("已启用", "Enabled")], [label("卸载插件", "Uninstall plugin"), label("未安装", "Not installed")]]) {
      await click(market + " button", action);
      await contains(market, status);
      await details();
    }
    await contains(market, install);
    await expand("mcp");
    const mcp = section("mcp");
    await contains(mcp, "local_mock");
    await click(mcp + " button", disable);
    await contains(mcp, enable);
    await click(mcp + " button", enable);
    await contains(mcp, disable);
    expect(ui.confirmations).toHaveLength(7);
    expect(f.requests).toHaveLength(1);
    await fits();
  }, true);
}, 35_000);

for (const screen of [desktop, compact]) native("Chromium previews a confirmed MCP resource as inert text at " + screen.width + "px", async () => {
  await fixture(undefined, async (f, app) => {
    const calls = await addPreviewServer(f);
    const { id } = await initialSession(f, app);
    await using browser = launch(screen);
    const ui = await open(browser, app, screen, id);
    const { label, expand, click, contains, fits, query } = ui;
    await expand("resources");
    await expand("mcp");
    const mcp = ui.section("mcp");
    await contains(mcp, "manual");
    await click(mcp + " .fold-body summary");
    const read = label("预览文本", "Preview text");
    const output = mcp + " pre";
    await contains(mcp, "intro");
    ui.decisions.push(false, true, true);
    await click(mcp + " button", read);
    await eventually("decline MCP preview", async () => ui.confirmations.length === 1 ? true : undefined);
    expect(await calls().exists()).toBe(false);
    await click(mcp + " button", read);
    await contains(output, "<b>plain</b>");
    expect(await browser.evaluate(query(output) + ".childElementCount")).toBe(0);
    expect(await browser.evaluate("JSON.stringify([sessionStorage,localStorage])")).not.toContain("Local manual");
    expect(await ui.text(mcp)).not.toContain("manual://");
    await fits();
    await click(mcp + " button", label("清除预览", "Clear preview"));
    await ui.wait(query(output) + ".textContent===''");
    await click(mcp + " button", read);
    await contains(output, "<b>plain</b>");
    await click(mcp + " .fold-body summary");
    await ui.wait(query(output) + ".textContent===''");
    expect(await calls().text()).toBe("manual://guides/intro\nmanual://guides/intro\n");
    expect(f.requests).toHaveLength(1);
  });
}, 25_000);

native("Chromium receives a single local MCP authorization link and clears it after the native OAuth callback", async () => {
  await fixture(undefined, async (f, app) => {
    using server = await localOAuth(f);
    const { id } = await initialSession(f, app);
    await using browser = launch(phone);
    const ui = await open(browser, app, phone, id);
    const mcp = ui.section("mcp");
    await ui.expand("resources");
    await ui.expand("mcp");
    await ui.contains(mcp, server.origin);
    ui.decisions.push(false, true);
    await ui.click(mcp + " button", "登录 MCP");
    await eventually("decline login", async () => ui.confirmations.length === 1 ? true : undefined);
    expect(server.registrations).toBe(0);
    await ui.click(mcp + " button", "登录 MCP");
    await ui.visible(mcp + " a");
    expect(await browser.evaluate(ui.query(mcp + " a") + ".rel")).toBe("noopener noreferrer");
    const link = await browser.evaluate<string>(ui.query(mcp + " a") + ".href");
    await ui.fits();
    await server.complete(link);
    await ui.contains(mcp, "已授权");
    await ui.wait("!" + ui.query(mcp + " a"));
    expect(server.authorized).toBe(true);
    expect(await browser.evaluate("JSON.stringify([localStorage,sessionStorage,document.body.textContent])")).not.toMatch(/PRIVATE_FIXTURE|code_challenge|loginId/u);
    await ui.click(mcp + " button", "刷新");
    await ui.contains(mcp, "OAuth");
    await ui.fits();
  });
}, 30_000);

for (const screen of [desktop, compact]) native("Chromium filters, confirms and reverses native skill settings at " + screen.width + "px", async () => {
  await fixture(undefined, async (f, app) => {
    const { id, saved } = await initialSession(f, app);
    await using browser = launch(screen);
    const ui = await open(browser, app, screen, id);
    const { label, section } = ui;
    await ui.expand("resources");
    await ui.expand("skills");
    const search = section("skills") + " input";
    await ui.fill(search, "nonexistent");
    await ui.contains(section("skills"), label("匹配技能 · 0", "Matching skills · 0"));
    await ui.fill(search, "FIXTURE");
    await ui.contains(section("skills"), label("匹配技能 · 1", "Matching skills · 1"));
    const key = "skill-fixture:demo", controls = section(key) + " button";
    await ui.expand(key);
    await ui.contains(section(key), label("影响共用该配置的所有会话和终端", "all sessions and terminals"));
    await ui.fits();
    const active = (expected: boolean) => saved("skill", state => array(state.skills).map(record)
      .some(row => row.name === "fixture:demo" && row.enabled === expected));
    ui.decisions.push(false, true, true);
    const disable = label("在配置中停用", "Disable in profile");
    await ui.click(controls, disable);
    await eventually("decline", async () => ui.confirmations.length === 1 ? true : undefined);
    await active(true);
    await ui.click(controls, disable);
    const enable = label("在配置中启用", "Enable in profile");
    await ui.contains(section(key), enable);
    await active(false);
    expect(await browser.evaluate(ui.query(search) + ".value")).toBe("FIXTURE");
    await ui.fits();
    await ui.click(controls, enable);
    await ui.contains(section(key), disable);
    await active(true);
    await ui.click(controls, label("加入草稿", "Add to draft"));
    await ui.wait(ui.query("#prompt") + ".value==='$fixture:demo '");
    expect(ui.confirmations).toHaveLength(3);
    expect(f.requests).toHaveLength(1);
    await ui.fits("#messages");
  }, true);
}, 30_000);

native("A narrow skill search includes subsequent pages without losing the filter", async () => {
  await fixture(undefined, async (f, app) => {
    for (let i = 0; i < 258; i++) {
      const name = "example-" + String(i).padStart(3, "0");
      await Bun.write(join(f.cwd, ".agents", "skills", name, "SKILL.md"), "---\nname: " + name + "\ndescription: Example\n---\nTest");
    }
    const { id } = await initialSession(f, app);
    await using browser = launch(phone);
    const ui = await open(browser, app, phone, id);
    await ui.expand("resources");
    await ui.expand("skills");
    const skills = ui.section("skills");
    await ui.fill(skills + " input", "example-257");
    await ui.contains(skills, "匹配技能 · 0");
    await ui.click(skills + " > .fold-body > button");
    await ui.contains(skills, "匹配技能 · 1");
    await ui.expand("skill-example-257");
    await ui.fits();
    await ui.click(ui.section("skill-example-257") + " button", "加入草稿");
    await ui.wait(ui.query("#prompt") + ".value==='$example-257 '");
  });
}, 30_000);

native("Chromium completes a namespaced plugin skill and submits it to Codex at 320px", async () => {
  await fixture(undefined, async (f, app) => {
    const { id } = await initialSession(f, app);
    await using browser = launch(compact);
    const ui = await open(browser, app, compact, id);
    await ui.click("#details-dialog [data-close]");
    await ui.fill("#prompt", "$fixture:de");
    await ui.contains("#inline-commands", "$fixture:demo");
    await ui.click("#inline-command-0");
    await ui.wait(ui.query("#prompt") + ".value==='$fixture:demo '");
    f.replies.push("Plugin executed");
    await ui.click("#send-command");
    await ui.contains("#messages", "Plugin executed");
    expect(JSON.stringify(f.requests.at(-1)?.input)).toContain("<name>fixture:demo</name>");
    await ui.fits("#messages");
  }, true);
}, 30_000);

for (const screen of [desktop, compact, phone]) native("Codex permissions, goal, review, queue and patch in Chromium at " +
  screen.width + "px (" + screen.language + ", " + screen.theme + ")", async () => {
  await fixture(undefined, async (f, app) => {
    const { id, path, send, answer, saved } = await initialSession(f, app);
    // Updating a paused goal must not accidentally start an autonomous turn.
    await app.api(path + "/provider-actions", { action: "goal", status: "paused", objective: "original", tokenBudget: 2000 });
    await using browser = launch(screen);
    try {
      const ui = await open(browser, app, screen, id);
      const { label, section, expand, click, fill, ready, fits } = ui;
      const refresh = async () => {
        await click("#provider-panel > header button", label("刷新", "Refresh"));
        await ready();
      };
      const preferences = section("preferences");
      await expand("preferences");
      expect(await browser.evaluate("Array.from(document.querySelectorAll('select[name=sandbox] option')).map(item => item.value)"))
        .toEqual(["readOnly", "workspaceWrite"]);
      await ui.chooseLast(preferences + " select[name=sandbox]", "workspaceWrite");
      await ui.chooseLast(preferences + " select[name=personality]", "pragmatic");
      await click(preferences + " form button", label("保存到当前会话", "Save for this session"));
      await saved("sandbox change", v => v.sandbox === "workspaceWrite" && v.networkAccess === false && v.personality === "pragmatic");
      await ready();
      await click(preferences + " form button", label("开启记忆", "Enable memory"));
      await saved("memory", v => v.memoryMode === "enabled");
      await ui.contains(preferences, label("关闭记忆", "Disable memory"));
      await fits();

      const goal = section("goal");
      await expand("goal");
      await fill(goal + " textarea", "Browser goal");
      await fill(goal + " input[type=number]", "4200");
      await click(goal + " form button", label("保存目标", "Save goal"));
      const updated = await saved("goal", v => record(v.goal).objective === "Browser goal");
      expect(updated.goal).toMatchObject({ status: "paused", tokenBudget: 4200 });
      ui.decisions.push(true);
      await click(goal + " form button", label("清除目标", "Clear goal"));
      await saved("clear goal", v => v.goal === null);
      expect(f.requests).toHaveLength(1);
      await fits();

      const review = section("review");
      await expand("review");
      await ui.chooseLast(review + " select[name=target]", "custom");
      await fill(review + " textarea", "Review UI fixture");
      f.replies.push(JSON.stringify({ findings: [], overall_correctness: "patch is correct",
        overall_explanation: "Browser review OK", overall_confidence_score: 1 }));
      await click(review + " form button", label("开始审查", "Start review"));
      await answer("Browser review OK");
      expect(JSON.stringify(f.requests[1]?.input)).toContain("Review UI fixture");

      const gate = Promise.withResolvers<string>();
      try {
        f.replies.push(gate.promise, "Queue done");
        const first = f.next("request");
        const receipt = await send("Hold input");
        await first;
        const expectedTurnId = record(receipt.result).turnId;
        for (const message of ["Queued 1", "Queued 2"]) await send(message, { mode: "follow_up", expectedTurnId });
        await refresh();
        const queue = section("queue");
        await expand("queue");
        const queued = (v: WireObject) => array(v.queue).map(item => record(item).text);
        const firstInput = queue + " textarea";
        await ui.wait(ui.query(firstInput) + "?.value==='Queued 1'");
        await fill(firstInput, "Browser edited");
        await click(queue + " button", label("更新", "Update"));
        await saved("edited queue", v => queued(v)[0] === "Browser edited");
        await click(queue + " button", label("下移", "Move down"));
        await saved("queue reordered", v => queued(v)[1] === "Browser edited");
        await ui.wait(ui.query(firstInput) + "?.value==='Queued 2'");
        ui.decisions.push(true);
        await click(queue + " button", label("移除", "Remove"));
        const rest = await saved("queue reduced", v => queued(v).length === 1);
        expect(queued(rest)).toEqual(["Browser edited"]);
        await fits();
      } finally { gate.resolve("First done"); }
      await answer("Queue done");
      expect(JSON.stringify(f.requests.at(-1)?.input)).toContain("Browser edited");
      expect(JSON.stringify(f.requests.at(-1)?.input)).not.toContain("Queued 2");

      f.replies.push({ tool: "exec_command", args: {
        cmd: "apply_patch <<'PATCH'\n*** Begin Patch\n*** Add File: fixture.txt\n+native-ok\n*** End Patch\nPATCH",
      } }, "Patch done");
      await send("Create a fixture");
      await answer("Patch done");
      expect(await Bun.file(join(f.cwd, "fixture.txt")).text()).toContain("native-ok");
      await saved("patch", v => String(v.diff).includes("+native-ok"));
      await refresh();
      await expand("diff");
      await ui.contains(section("diff"), "+native-ok");
      await expand("resources");
      for (const key of ["skills", "plugins", "hooks"]) await expand(key);
      ui.decisions.push(true);
      await click(section("resources") + " button", label("重新加载 MCP", "Reload MCP"));
      await ui.contains("#provider-panel > [role=status]", label("操作已确认。", "Confirmed."));
      expect(ui.confirmations).toHaveLength(3);
      await fits();
    } catch (error) {
      const context = await browser.evaluate("({failures:window.failures,text:document.body.innerText.slice(-860)})").catch(() => null);
      throw new Error("Browser context " + JSON.stringify(context), { cause: error });
    }
  });
}, 60_000);

for (const enabled of [false, true]) native("320px new session honors the task plan checkbox" +
  (enabled ? " and handles live Codex questions and approvals" : " when disabled"), async () => {
  await fixture(undefined, async (f, app) => {
    await using browser = launch(compact);
    try {
      const ui = await open(browser, app, compact, "new");
      await ui.fits("#new-dialog");
      expect(await browser.evaluate(ui.query("#new-plan") + ".checked")).toBe(true);
      if (!enabled) await ui.click("#new-plan");
      const name = "Browser plan";
      await ui.fill("#new-name", name);
      await ui.click("#create");
      await ui.visible("#prompt:not(:disabled)");
      const created = array((await app.api("bootstrap")).sessions).map(record).find(row => row.name === name);
      expect(created).toBeDefined();
      const path = "sessions/" + created!.id;
      const send = async (message: string) => { await ui.fill("#prompt", message); await ui.click("#send"); };
      const details = async (section: string) => {
        await ui.click("#details-button");
        await ui.click("#runtime-open-" + section);
      };
      const close = () => ui.click("#details-dialog [data-close]");
      await details("native");
      await ui.expand("preferences");
      await ui.contains(ui.section("preferences"), enabled ? "Web 已为本会话提供待办工具" : "待办工具沿用 Codex 原生设置");
      await close();
      if (enabled) f.replies.push({ tool: "update_plan", args: { plan: [
        { step: "Outline design", status: "completed" },
      ] } }, { tool: "update_plan", args: { plan: [
        { step: "Inspect code", status: "completed" },
        { step: "Build fixture", status: "in_progress" },
        { step: "Test fixture", status: "pending" },
      ] } });
      f.replies.push("Initial answer");
      await send("Create a plan");
      await ui.contains("#messages", "Initial answer");
      const tools = array(f.requests[0]?.tools).map(record).map(item => item.name);
      expect(tools.includes("update_plan")).toBe(enabled);
      if (!enabled) return;
      await details("todo");
      await ui.contains("#runtime-todo [data-runtime-branch]", "Build fixture");
      await ui.contains("#runtime-todo [data-runtime-branch]", "Test fixture");
      await ui.click("#runtime-todo-history > summary");
      await ui.contains("#runtime-todo-history", "Outline design");
      await ui.fits();
      await close();

      const chooseMode = async (mode: string) => {
        await ui.visible("#composer-mode[data-mode]:not([aria-disabled=true])");
        await ui.click("#composer-mode");
        await ui.click("#session-mode-menu [data-mode-id=" + mode + "]");
        await ui.visible("#composer-mode[data-mode=" + mode + "]");
        expect((await app.api(path + "/provider")).mode).toBe(mode);
      };
      await chooseMode("plan");
      f.replies.push({ namespace: "message_user", tool: "request_user_input", args: { questions: [
        { id: "color", header: "颜色", question: "选哪种颜色？", options: [
          { label: "Blue", description: "蓝色主题" }, { label: "Green", description: "绿色主题" },
        ] },
      ] } }, "Question complete");
      await send("Select a theme");
      const form = '#interactions form[data-method="question"]';
      await ui.contains(form, "选哪种颜色？");
      await ui.click(form + " button[type=submit]");
      await ui.contains(form, "请至少填写一项回答");
      await ui.click(form + ' input[value="Blue"]');
      await ui.fill(form + " textarea", "Prefer blue");
      await ui.fits("#interactions");
      await ui.click(form + " button[type=submit]");
      await ui.contains("#messages", "Question complete");
      expect(JSON.stringify(f.requests.at(-1)?.input)).toContain("Blue");
      expect(JSON.stringify(f.requests.at(-1)?.input)).toContain("Prefer blue");

      await chooseMode("default");
      f.replies.push({ tool: "exec_command", args: {
        cmd: "printf fixture", sandbox_permissions: "require_escalated", justification: "Allow fixture?",
      } });
      await send("Test an approval");
      await ui.contains("#interactions", "printf fixture");
      await ui.fits("#interactions");
      await ui.click("#interactions .request-actions button", "取消请求");
      await eventually("denied command", async () => {
        const view = await app.api(path);
        if (!record(view.state).isStreaming && array(view.messages).map(record).some(row => row.toolName === "bash" && row.isError)) return true;
      });
      await ui.wait("!document.querySelector('#interactions form')");
      expect(await browser.evaluate("window.failures")).toEqual([]);
    } catch (error) {
      const context = await browser.evaluate("({failures:window.failures,text:document.body.innerText.slice(-860)})").catch(() => null);
      throw new Error("Browser context " + JSON.stringify(context), { cause: error });
    }
  });
}, 60_000);

for (const scenario of ["workspaces", "switch", "sso", "add"] as const) chromium("Chromium account picker " + scenario +
  " on a narrow screen confirms the target without exposing native identifiers", async () => {
  await fixture(scenario, async (f, app) => {
    await using browser = launch(compact);
    const ui = await open(browser, app, compact);
    const picker = body + " select[name=account-workspace]";
    const action = scenario === "add" ? "添加账号" : "切换";
    await ui.contains(body, "刷新工作区");
    if (scenario === "workspaces") {
      expect(await browser.evaluate(ui.query(picker) + "===null")).toBe(true);
      await ui.click(accountButtons, "刷新工作区");
    }
    if (scenario !== "add") {
      await ui.visible(picker);
      const id = await browser.evaluate<string>("Array.from(" + ui.query(picker) + ".options).at(-1).value");
      expect(id).toMatch(/^[a-f0-9]{64}$/u);
      await ui.chooseLast(picker, id);
    }
    expect(await browser.evaluate(ui.query(body) + ".outerHTML")).not.toMatch(/PRIVATE|alice|bob|example\.test|private company|sessionId|accountId/u);
    await ui.fits();
    ui.decisions.push(false, true);
    await ui.click(accountButtons, action);
    await eventually("cancel account change", async () => ui.confirmations.length === 1 ? true : undefined);
    const before = await app.api("account");
    expect(before.account).toMatchObject({ email: "a***@***" });
    expect(before.login).toBeUndefined();
    await ui.click(accountButtons, action);
    if (scenario === "sso" || scenario === "add") {
      await ui.visible("#account-body a");
      expect((await app.api("account")).login).toMatchObject({ method: "chatgpt", status: "pending" });
      await ui.click(accountButtons, "取消登录");
      await ui.contains(body, "刷新工作区");
      expect((await app.api("account")).account).toMatchObject({ email: "a***@***" });
    } else {
      await ui.contains(body, scenario === "switch" ? "b***@***" : "工作区 2");
      const active = array(record((await app.api("account")).accounts).choices).map(record).find(row => row.active);
      expect(active?.account).toBe(scenario === "switch" ? 2 : 1);
      expect(active?.workspace).toBe(scenario === "switch" ? 1 : 2);
    }
    expect(ui.confirmations).toHaveLength(2);
    expect(ui.confirmations.join(" ")).not.toMatch(/PRIVATE|alice|bob|example\.test|private company/u);
    await ui.fits();
    expect(f.requests).toHaveLength(0);
  });
}, 30_000);

chromium("Polling preserves the original authorization link and code nodes. Closing the panel removes both.", async () => {
  await fixture("pending", async (_f, app) => {
    await using browser = launch(desktop);
    const ui = await open(browser, app, desktop);
    await ui.click(accountButtons, "Use device code");
    await ui.contains(body, "TEST-CODE");
    const anchor = ui.query(body + " a"), code = ui.query(body + " .profile-code");
    const reads = "performance.getEntriesByName(location.origin+'/api/account').length";
    await browser.evaluate("(() => {window.keepLink=" + anchor + ";window.keepCode=" + code + ";window.initialReads=" + reads + "})()");
    await ui.wait(reads + ">window.initialReads");
    await ui.click("#account-body header button");
    await ui.visible("#account-body fieldset:not(:disabled) strong");
    expect(await browser.evaluate(anchor + "===window.keepLink && " + code + "===window.keepCode")).toBe(true);
    await ui.click("#account-close");
    await ui.wait("!window.keepCode.textContent && !window.keepLink.hasAttribute('href')");
    await ui.click("#account-button");
    await ui.contains(body, "Complete sign-in in the original window.");
    expect(await ui.text(body)).not.toContain("TEST-CODE");
    await ui.click(accountButtons, "Cancel sign-in");
    await ui.contains(body, "Use device code");
  });
}, 30_000);

chromium("A device code times out even if no completion event or manual refresh arrives", async () => {
  await fixture("pending", async (_f, app) => {
    await using browser = launch(desktop);
    const ui = await open(browser, app, desktop);
    // Shorten just the UI's 15-minute expiry timer. Account route, notifications
    // and credentials remain under the same test app-server as all other tests.
    await browser.evaluate("(() => {window.originalTimer=window.setTimeout;window.setTimeout=(fn,ms,...args)=>window.originalTimer(fn,ms>850000&&ms<=900000?350:ms,...args)})()");
    await ui.click(accountButtons, "Use device code");
    await ui.contains(body, "TEST-CODE");
    await ui.contains(body, "Sign-in details expired");
    expect(await ui.text(body)).not.toContain("TEST-CODE");
    expect(await browser.evaluate(ui.query(body + " a") + "===null")).toBe(true);
    await ui.click(accountButtons, "Cancel sign-in");
    await ui.contains(body, "Use device code");
    await ui.fits();
  });
}, 30_000);

test.skipIf(disabled || !Bun.which("codex") || !Bun.which("git"))("Narrow Codex displays Git preview and restores a stopped follow-up into an existing draft", async () => {
  await fixture(undefined, async (f, app) => {
    const name = "文件名".repeat(16) + ".md";
    const git = (...args: string[]) => {
      expect(Bun.spawnSync(["git", ...args], {
        cwd: f.cwd, env: { HOME: f.root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" },
      }).exitCode).toBe(0);
    };
    git("init", "-q");
    await Bun.write(join(f.cwd, name), "Initial text\n");
    git("add", "--", name);
    await Bun.write(join(f.cwd, name), "Updated text\n");
    const { id, send } = await initialSession(f, app);
    await using browser = launch(compact);
    const ui = await open(browser, app, compact, id);
    await ui.expand("diff");
    const root = ui.section("diff");
    await ui.wait(ui.query(root + " select") + "?.options.length===2");
    await ui.chooseLast(root + " select", name);
    await ui.contains(root, "+Updated text");
    await ui.contains(root, "+Initial text");
    await ui.fits();
    await ui.click("#details-dialog [data-close]");
    const gate = Promise.withResolvers<string>();
    try {
      f.replies.push(gate.promise);
      const first = f.next("request");
      const reply = await send("hold");
      await first;
      await send("queued prompt", { mode: "follow_up", expectedTurnId: record(reply.result).turnId });
      await ui.fill("#prompt", "keep draft");
      await ui.click("#stop");
      await ui.click("#returned-inputs");
      await ui.fits("#returned-dialog");
      await ui.click("#returned-list button", "追加到草稿");
      await ui.wait(ui.query("#prompt") + ".value==='keep draft\\n\\nqueued prompt'");
      expect(f.requests).toHaveLength(2);
    } finally { gate.resolve("done"); }
  });
}, 35_000);

for (const width of [320, 1440]) native("Chromium peer plugins preview, draft and isolated session at " + width + "px", async () => {
  const f = await loopback();
  const app = await http(f).catch(async error => { await f.close(); throw error; });
  const asset = assets.webAsset;
  const override = spyOn(assets, "webAsset");
  try {
    const script = join(f.root, "app.js");
    await Bun.write(script, (await (bundle ??= build())).outputs[0]!);
    override.mockImplementation(path => path === "/app.js" ? Bun.file(script) : asset(path));
    await installPeer(f.root);
    const id = String(record((await app.api("sessions", { cwd: f.cwd, name: "Starting tab" })).session).id);
    const height = width < 760 ? 720 : 900;
    await using browser = new Bun.WebView({ backend: { type: "chrome", path: chrome!, url: false }, width, height });
    await seedOpenedSessions(browser, app.url, [id]);
    await browser.cdp("Emulation.setDeviceMetricsOverride", { width, height, mobile: width < 760, deviceScaleFactor: 1 });
    await browser.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await browser.cdp("Page.enable");
    await browser.cdp("Page.addScriptToEvaluateOnNewDocument", { source:
      "window.failures=[]; window.addEventListener('error', e=>failures.push(e.message));" +
      "window.addEventListener('unhandledrejection', e=>failures.push(e.reason?.message));" +
      "localStorage.setItem('codex-web-theme'," + quote(width < 760 ? "dark" : "light") + ");" +
      "localStorage.setItem('codex-web-language'," + quote(width < 760 ? "zh-CN" : "en") + ");" });
    await browser.navigate(app.url.href);
    const q = (sel: string) => "document.querySelector(" + quote(sel) + ")";
    const wait = (expr: string) => eventually(expr, async () => await browser.evaluate<boolean>("Boolean(" + expr + ")") ? true : undefined);
    async function click(selector: string) {
      const coords = await eventually(selector, async () => await browser.evaluate<{ x: number; y: number } | null>("(() => {" +
        "const node=" + q(selector) + "; if (!node || node.matches(':disabled')) return null;" +
        "node.scrollIntoView({block:'center',behavior:'instant'});const r=node.getBoundingClientRect();" +
        "const x=r.x+r.width/2,y=r.y+r.height/2;return node.contains(document.elementFromPoint(x,y)) ? {x,y} : null;})()") ?? undefined);
      await browser.click(coords.x, coords.y);
    }
    const modal = "#plugin-bridge-dialog";
    async function fits() {
      expect(await browser.evaluate("(() => { const node=" + q(modal) + ";return node.scrollWidth-node.clientWidth;})()")).toBe(0);
      expect(await browser.evaluate("window.failures")).toEqual([]);
    }
    if (width < 760) await click("#open-navigation");
    await click('.session-link[data-session="' + id + '"]');
    await click("#prompt");
    await browser.type("/pi-plugins");
    await click("#send-command");
    await wait(q(modal + " .bridge-row") + "?.getClientRects().length");
    await fits();
    await click(modal + ' input[aria-label="lookup"]');
    await click(modal + " footer .button--primary");
    const confirm = modal + " .stack:not([hidden]) > .button--primary";
    await wait(q(confirm) + "?.disabled && " + q(modal) + ".innerText.includes('deferred')");
    await fits();
    await click(modal + ' .stack:not([hidden]) > label.bridge-select input');
    await wait("!" + q(confirm) + ".disabled");
    await click(modal + " .stack:not([hidden]) > .button--quiet");
    await click(modal + " footer .button--quiet");
    await click(modal + ' .bridge-row:has(input[aria-label="inspect"]) button');
    await click(modal + ' .field input');
    await browser.type('"test case" done');
    await wait(q(modal + " pre") + "?.innerText.includes('test case and done')");
    await fits();
    await click(modal + " .stack:not([hidden]) > .button--primary");
    await wait(q("#prompt") + ".value.includes('PEER_TEMPLATE_TEXT: test case and done')");
    expect(f.requests).toHaveLength(0);
    if (width < 760) await click("#details-button");
    await click("#runtime-open-capabilities");
    await wait(q("#capabilities-status") + ".classList.contains('sr-only') && " + q("#capabilities-content") + ".children.length > 1");
    await click("#peer-plugins");
    await wait(q(modal) + ".open");
    await click(modal + ' input[aria-label="visitor"]');
    await click(modal + " footer .button--primary");
    await wait(q(modal) + ".innerText.includes('$pi-visitor')");
    await fits();
    await click(modal + " .stack:not([hidden]) > .button--primary");
    await wait("!" + q(modal) + ".open && " + q("#session-title") + ".innerText !== 'Starting tab'");
    await click("#prompt");
    await browser.type("$pi-visitor");
    await click("#send-command");
    await eventually("peer skill on wire", async () => JSON.stringify(f.requests).includes("PEER_SKILL_TEXT") ? true : undefined);
    expect(await browser.evaluate("window.failures")).toEqual([]);
  } finally { override.mockRestore(); await app.stop(); await f.close(); }
}, 35_000);

native("Chromium local diagnostics and closing an idle Codex tab at 320px", async () => {
  await fixture(undefined, async (f, app) => {
    const id = String(record((await app.api("sessions", { cwd: f.cwd, name: "Archive test" })).session).id);
    await using browser = launch(compact);
    const ui = await open(browser, app, compact, id, true);
    await ui.click("#details-dialog [data-close]");
    await ui.fill("#prompt", "/feedback");
    await ui.click("#send-command");
    const { confirmations } = ui;
    ui.decisions.push(false, true, false, true);
    const report = '#provider-panel details[data-panel="report"][open]';
    await ui.visible(report + " textarea");
    await ui.fits();
    await browser.cdp("Page.setDownloadBehavior", { behavior: "allow", downloadPath: f.root });
    const archive = () => Bun.file(join(f.root, "codex-feedback.zip"));
    await ui.click(report + " button");
    await eventually("decline archive", async () => confirmations.length === 1 ? true : undefined);
    expect(await archive().exists()).toBe(false);
    expect(await browser.evaluate("document.querySelector('[data-panel=report] input').checked")).toBe(false);
    await ui.click(report + " button");
    await eventually("download completed", async () => archive().size >= 22 ? true : undefined);
    expect(Buffer.from(await archive().arrayBuffer()).readUInt32LE()).toBe(0x04034b50);
    await ui.fits();
    await ui.click("#details-dialog [data-close]");
    await ui.fill("#prompt", "/quit");
    await ui.click("#send-command");
    await eventually("cancel closure", async () => confirmations.length === 3 ? true : undefined);
    expect(await browser.evaluate("document.querySelector('#prompt').value")).toBe("/quit");
    await ui.click("#send-command");
    await ui.wait("!document.querySelector('.session-link[data-session=\"" + id + "\"]')");
    expect(confirmations).toHaveLength(4);
    expect(f.requests).toHaveLength(0);
  });
}, 35_000);

native("Chromium raw Markdown can be edited locally, downloaded and cleared without changing history", async () => {
  await fixture(undefined, async (f, app) => {
    const { id, path } = await initialSession(f, app);
    await using browser = launch(compact);
    const ui = await open(browser, app, compact, id);
    await browser.cdp("Page.setDownloadBehavior", { behavior: "allow", downloadPath: f.root });
    await ui.click("#details-dialog [data-close]");
    await ui.fill("#prompt", "/raw");
    await ui.click("#send-command");
    const root = ui.section("raw");
    await ui.click(root + " button", "准备 Markdown 正文");
    const selector = root + " textarea";
    await ui.visible(selector);
    expect(await browser.evaluate(ui.query(selector) + ".value")).toContain("Seed complete");
    await ui.fill(selector, "Reviewed excerpt");
    await ui.fits();
    await ui.click(root + " button", "下载");
    const file = join(f.root, "codex-session.md");
    await eventually("edited Markdown", async () => Bun.file(file).size ? true : undefined);
    expect(await Bun.file(file).text()).toBe("Reviewed excerpt");
    await ui.click(root + " button", "清空预览");
    expect(await browser.evaluate(ui.query(selector) + ".value")).toBe("");
    expect(JSON.stringify((await app.api(path)).messages)).toContain("Seed complete");
    expect(f.requests).toHaveLength(1);
  });
}, 35_000);

for (const screen of [desktop, compact, phone]) native("Chromium manages native projects and sections for one thread at " + screen.width + "px", async () => {
  await fixture(undefined, async (f, app) => {
    const { id, path } = await initialSession(f, app);
    await using browser = launch(screen);
    const ui = await open(browser, app, screen, id);
    const { click, expand, label, fill, contains, fits } = ui;
    const root = ui.section("projects");
    const buttons = root + " button";
    const project = label("所属项目", "Project") + " · ";
    const section = label("会话分区", "Thread section") + " · ";
    const unassigned = label("未分配", "Unassigned");
    await expand("projects");
    await contains(root, project + unassigned);
    await fill(root + ' input[name="nativeProjectName"]', "Atlas");
    const create = label("创建并加入", "Create and join");
    ui.decisions.push(false, true, true, true, true, true, true);
    await click(buttons, create);
    await eventually("cancel project creation", async () => ui.confirmations.length === 1 ? true : undefined);
    expect(ui.confirmations[0]).toContain(f.cwd);
    expect((await app.api(path + "/provider-actions", { action: "project_inventory" })).projects).toEqual([]);
    await click(buttons, create);
    await contains(root, project + "Atlas");
    await click(root + " summary", label("重命名所选项目", "Rename selected project"));
    await fill(root + ' input[name="nativeProjectRename"]', "Ocean");
    await click(buttons, label("保存名称", "Save name"));
    await contains(root, project + "Ocean");
    await fits();
    await click(buttons, label("移入分区", "Move to section"));
    await contains(root, section + label("置顶", "Pinned"));
    await click(root + " summary", label("新建会话分区", "New thread section"));
    await fill(root + ' input[name="nativeSectionName"]', "Journal");
    await click(buttons, label("创建并移入", "Create and move"));
    await contains(root, section + "Journal");
    await contains(root, project + "Ocean");
    await fits();
    await click(buttons, label("移出项目", "Leave project"));
    await contains(root, project + unassigned);
    await contains(root, section + "Journal");
    await click(buttons, label("移出分区", "Leave section"));
    await contains(root, section + unassigned);
    expect(ui.confirmations).toHaveLength(7);
    expect(f.requests).toHaveLength(1);
    await fits();
  });
}, 35_000);

for (const screen of [desktop, compact]) native("Chromium edits Codex terminal presets without executing commands at " + screen.width + "px", async () => {
  await fixture(undefined, async (f, app) => {
    const id = String(record((await app.api("sessions", { cwd: f.cwd })).session).id);
    await using browser = launch(screen);
    const ui = await open(browser, app, screen, id, true);
    const { click, fill, wait, query, label, visible, fits } = ui;
    const dialog = "#prompt-library-dialog", slot = dialog + ' [data-preset="0"]';
    const text = dialog + " textarea", controls = dialog + " button";
    if (screen.width < 760) await click("#details-dialog [data-close]");
    await fill("#prompt", "/presets");
    await click("#send-command");
    await visible(slot);
    await fits(dialog);
    await click(slot);
    await fill(dialog + ' [name="label"]', "Review");
    await fill(text, "!whoami");
    await wait(query(dialog + " .button--primary") + ".disabled");
    await fill(text, "/review");
    await fits(dialog);
    ui.decisions.push(false, true, true);
    await click(controls, label("保存", "Save"));
    await visible(text);
    await click(controls, label("保存", "Save"));
    await ui.contains(slot, "Review");
    await click(slot);
    await wait(query(text) + "?.value === '/review'");
    await click(controls, label("插入草稿", "Insert into draft"));
    await wait("!" + query(dialog) + ".open && document.activeElement === " + query("#prompt") +
      " && " + query("#prompt") + ".value === '/review'");
    expect(f.requests).toHaveLength(0);
    await fill("#prompt", "/prompts");
    await click("#send-command");
    await ui.contains(dialog, label("Codex 终端预设", "Codex terminal presets"));
    await click(controls, label("Codex 终端预设", "Codex terminal presets"));
    await click(slot);
    await click(controls, label("删除", "Delete"));
    await ui.contains(slot, label("空位", "Empty"));
    expect(ui.confirmations).toHaveLength(3);
    expect(f.requests).toHaveLength(0);
    await fits(dialog);
  });
}, 30_000);
