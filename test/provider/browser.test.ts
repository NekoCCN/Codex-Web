import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { array, record, type WireObject } from "../../src/protocol.ts";
import * as assets from "../../src/web-assets.ts";
import { http } from "../codex-http.ts";
import { seedOpenedSessions } from "../opened-session-fixture.ts";
import { loopback } from "./loopback.ts";
import { setupResources } from "./resources-fixture.ts";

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

async function fixture(scenario: string | undefined, run: (f: Fixture, app: App) => Promise<void>, resources = false) {
  const f = await loopback();
  try {
    // Account tests only ever start the local JSONL stand-in, even when a real Codex binary is installed.
    if (scenario) f.command.splice(0, f.command.length, process.execPath, "--no-env-file", join(import.meta.dir, "account-server.ts"), scenario);
    if (resources) await setupResources(f);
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

async function open(browser: Bun.WebView, app: App, screen: Screen, session?: string) {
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
    const known = /退出当前 Codex 账号|Sign out of Codex|清除当前会话的目标|Clear the goal|移除这条排队输入|Remove this queued message|切换至 账号|Switch to Account|添加账号|Add an account|写入 Codex 用户配置|Updates the Codex profile/u.test(data.message);
    void browser.cdp("Page.handleJavaScriptDialog", { accept: data.type === "confirm" && known && decisions.shift() === true });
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
    await visible("#messages article");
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
      await click(section("resources") + " button", label("重新加载 MCP", "Reload MCP"));
      await ui.contains("#provider-panel > [role=status]", label("操作已确认。", "Confirmed."));
      expect(ui.confirmations).toHaveLength(2);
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
