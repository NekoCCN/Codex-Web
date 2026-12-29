import { expect, test } from "bun:test";
import { join } from "node:path";
import { Harness, waitFor } from "./orchestration/harness.ts";

const chrome = process.env.BUN_CHROME_PATH ?? Bun.which("chromium") ?? Bun.which("google-chrome-stable");
const browserTest = test.skipIf(!chrome || typeof Bun.WebView !== "function");

async function mount(width = 390, theme = "light", workbench?: Harness, locale = "en") {
  const targets = new Map(["agents", "categories"].map((section, index) => [section, {
    kind: "native", section, name: "reviewer", status: "ready", primary: "native/default", description: "Review changes",
    acpBackendEnabled: true, acpBinding: { backend: index ? "external-category" : "external-fixture", model: null, reasoning: "high" },
  }]));
  const [entry] = (await Bun.build({ entrypoints: ["./src/web/acp-native.ts"], target: "browser" })).outputs;
  if (!entry) throw new Error("Missing ACP browser entry");
  const html = (await Bun.file("public/index.html").text()).replace("</body>", '<script type="module" src="/fixture.js"></script></body>');
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, routes: {
    "/": new Response(html, { headers: { "Content-Type": "text/html" } }),
    "/entry.js": new Response(entry, { headers: { "Content-Type": "text/javascript" } }),
    "/fixture.js": new Response(`localStorage.setItem('codex-web-language', ${JSON.stringify(locale)});
      const { mountAcpNative } = await import('/entry.js');
      document.documentElement.dataset.theme = ${JSON.stringify(theme)};
      document.documentElement.lang = ${JSON.stringify(locale)};
      if (document.documentElement.lang === 'en') document.querySelectorAll('[data-en]').forEach(node => node.textContent = node.dataset.en);
      window.calls = []; window.accepted = []; window.viewKey = {};
      const clone = (value) => JSON.parse(JSON.stringify(value));
      window.acp = mountAcpNative({
        async request(path, body, signal) {
          calls.push({ path, body: clone(body), signal });
          if (window.hold) { window.hold = false; return new Promise(resolve => window.reply = resolve); }
          const response = await fetch(path, { method:'POST', body:JSON.stringify(body), signal });
          return response.json();
        },
        async readOptions(path, signal) {
          calls.push({ path, signal, body: { surface: 'options' } });
          if (window.holdOptions) { window.holdOptions = false; return new Promise(resolve => window.replyOptions = resolve); }
          return { models: [{ provider: 'native', id: 'vendor/override', name: 'Native override' }] };
        },
        onAccepted: (surface, id) => accepted.push([surface, id]),
      });
      const inspector = document.querySelector('#details-dialog');
      inspector.${width <= 760 ? "showModal" : "show"}();
      window.openTab = (tab, sessionId = 'session:a', availability = 'ready') => {
        for (const button of inspector.querySelectorAll('[role=tab]')) {
          const selected = button.id === 'runtime-open-' + ({agents:'subagents',tools:'capabilities'}[tab] || 'overview');
          button.setAttribute('aria-selected', String(selected));
          document.getElementById(button.getAttribute('aria-controls')).hidden = !selected;
        }
        acp.sync(tab ? { tab, sessionId, viewKey, availability } : undefined);
      };
      document.querySelector('#prompt').value = 'Original conversation draft';
      window.control = label => [...inspector.querySelectorAll('button')].find(x => !x.closest('[hidden]') && x.textContent.trim() === label);`,
    { headers: { "Content-Type": "text/javascript" } }),
    "/api/sessions/:id/acp": { async POST(request) {
      const { surface, input } = await request.json();
      if (workbench) {
        try { return Response.json({ ok: true, result: await workbench.acp(surface, input) }); }
        catch (error) { return Response.json({ ok: false, code: error instanceof Error ? error.message : "invalid_arguments" }); }
      }
      if (request.params.id === "unsupported") return Response.json({ ok: false, code: "unsupported" });
      if (request.params.id === "direct" && surface === "backends") return Response.json({ ok: true, result: {
        manifestConfigured: false, agents: [], routes: [],
      } });
      if (request.params.id === "unconfigured" && surface === "backends") return Response.json({ ok: true, result: { manifestConfigured: false, agents: [] } });
      if (surface === "routes") {
        if (request.params.id === "unconfigured") return Response.json({ ok: true, result: { routes: [
          { kind: "native", section: "categories", name: "ordinary", status: "ready", primary: "native/ordinary" },
        ] } });
        const { action, kind, section, name, field, value, confirm } = input;
        if (request.params.id !== "native-routes") return Response.json({ ok: true, result: { routes: [] } });
        if (action === "list") return Response.json({ ok: true, result: { routes: [...targets.values(), {
          kind: "native", section: "categories", name: "disabled-example", status: "disabled",
          acpBinding: { backend: "external-category", model: null }, acpBackendEnabled: true,
        }] } });
        if (action === "show") return Response.json({ ok: true, result: targets.get(section) });
        if (action === "create" && confirm === true) return Response.json({ ok: true, result: {
          kind, section, name, changed: true, scope: "user_config", restartRequired: true,
        } });
        if (action === "set" && confirm === true) return Response.json({ ok: true, result: {
          kind, section, name, field, value, changed: true, scope: "user_config",
        } });
      }
      if (surface === "agent") return Response.json({ ok: true, result: { accepted: true } });
      if (input.action === "models") return Response.json({ ok: true, result: {
        role: input.role, enabled: true, supportsModelOverride: true, selected: "provider/current",
        status: request.params.id === "adapter-default" ? "unsupported" : "ready", models: [
          { id: input.role === "external-category" ? "category/precise" : "provider/precise", label: "Precise model",
            ref: `acp:${input.role}/${input.role === "external-category" ? "category/precise" : "provider/precise"}`, selectable: true },
          { id: "read-only", label: "Read-only model", ref: `acp:${input.role}/read-only`, selectable: false },
        ],
      } });
      return Response.json({ ok: true, result: { manifestConfigured: true, agents: [
        { role: "external-fixture", enabled: true, registered: true, managed: true, managedModel: null,
          ...(request.params.id === "native-routes" ? { boundRoles: ["reviewer"] } : {}) },
        ...(request.params.id === "native-routes" ? [{ role: "external-category", enabled: true, registered: true,
          managed: true, managedModel: null, boundCategories: ["reviewer", "disabled-example"] }] : []),
        { role: "external-disabled", enabled: false, registered: false, managed: false, managedModel: null },
        { role: "external-missing", enabled: true, registered: false, managed: false, managedModel: null },
      ] } });
    } },
    "/app.js": new Response("", { headers: { "Content-Type": "text/javascript" } }),
  }, fetch(request) {
    const path = new URL(request.url).pathname;
    return /^\/[\w-]+\.(css|svg)$/u.test(path) ? new Response(Bun.file(`public${path}`)) : new Response(null, { status: 404 });
  } });
  const browser = new Bun.WebView({ backend: { type: "chrome", path: chrome ?? undefined, url: false }, width, height: width < 500 ? 740 : 900 });
  const run = <T = unknown>(code: string) => browser.evaluate<T>(`eval(${JSON.stringify(code)})`);
  const wait = (condition: string) => run(`new Promise((resolve, reject) => {
    const deadline = performance.now() + 3500;
    function check() {
      if (${condition}) return resolve(true);
      if (performance.now() > deadline) return reject(Error(${JSON.stringify(`Missing state: ${condition}`)}));
      requestAnimationFrame(check);
    }
    check();
  })`);
  const dispose = async () => { try { await browser.close(); } finally { server.stop(true); } };
  const capture = async (name: string) => {
    await run("document.fonts.ready.then(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true)))))");
    expect(await run(`(() => {
      const scroll = document.querySelector('#details-scroll');
      const controls = [...scroll.querySelectorAll('.acp-context :is(button,select,textarea,input:not([type=checkbox]),.acp-dependency)')];
      return [scroll.scrollWidth === scroll.clientWidth, controls.filter(c => c.getClientRects().length).every(c => {
        const box = c.getBoundingClientRect(); return box.height >= 44 && box.width >= 44 && box.left >= 0 && box.right <= innerWidth;
      })];
    })()`)).toEqual([true, true]);
    if (!process.env.ACP_NATIVE_CAPTURE) return;
    await Bun.write(join(process.env.ACP_NATIVE_CAPTURE, `${name}-${width}-${theme}.png`), await browser.screenshot());
  };
  try {
    await browser.navigate(server.url.href);
    await wait("window.openTab");
    return { run, wait, capture, browser, [Symbol.asyncDispose]: dispose };
  } catch (error) { await dispose(); throw error; }
}

browserTest("Agents browses routes and models while busy without saving or dispatching", async () => {
  await using fixture = await mount(320);
  const { run, wait, capture, browser } = fixture;
  const ledger = "document.querySelector('.acp-route-ledger')";
  await run("openTab('agents','unconfigured')");
  await wait(`${ledger}?.innerText.includes('native/ordinary')`);
  await wait("document.querySelector('#acp-agent-directory').innerText.includes('No ACP manifest')");
  expect(await run(`${ledger}.innerText`)).toContain("Not bound");
  await run("openTab('agents','native-routes','busy')");
  await wait(`${ledger}?.innerText.includes('external-category')`);
  expect(await run(`${ledger}.innerText`)).toContain("native/default");
  await capture("agents-ledger");
  const edit = `document.querySelector('[data-route-key="categories:reviewer"] button')`;
  await run(`${edit}.focus(); ${edit}.click()`);
  await wait("control('Edit native model')");
  expect(await run("calls.filter(c => c.body.input.action === 'show').at(-1).body.input")).toEqual({
    action: "show", kind: "native", section: "categories", name: "reviewer",
  });
  await run("control('Edit native model').click(); control('Save changes').click()");
  expect(await run("control('Save changes').getAttribute('aria-disabled')")).toBe("true");
  await browser.press("Escape");
  await browser.press("Escape");
  expect(await run(`document.activeElement === ${edit}`)).toBe(true);
  expect(await run(`(() => { const scroller = document.querySelector('#details-scroll').getBoundingClientRect();
    const focus = document.activeElement.getBoundingClientRect(); return focus.top >= scroller.top && focus.bottom <= scroller.bottom; })()`)).toBe(true);
  await run(`document.querySelector('[aria-label="Run reviewer (Category)"]').click()`);
  await wait(`document.querySelector('#acp-agent-model option[value="category/precise"]')`);
  expect(await run("document.querySelector('#acp-agent-model').selectedOptions[0].text")).toBe("Follow backend default · provider/current · high");
  await run("document.querySelector('#acp-agent-prompt').value = 'Preview this'; control('Review run').click(); control('Confirm run').click()");
  expect(await run("control('Confirm run').getAttribute('aria-disabled')")).toBe("true");
  expect(await run("[calls.filter(c => c.body.surface === 'agent' || c.body.input?.action === 'set'), document.querySelector('#prompt').value]"))
    .toEqual([[], "Original conversation draft"]);
});

browserTest("Agents opens the roster and only dispatches the selected raw model after explicit confirmation", async () => {
  await using fixture = await mount();
  const { run, wait, capture } = fixture;
  await run("openTab('agents')");
  await wait("control('Run')");
  expect(await run("calls.filter(c => c.body.surface === 'backends').map(c => [c.path,c.body])")).toEqual([["/api/sessions/session%3Aa/acp", { surface: "backends", input: { action: "list" } }]]);
  expect(await run("[...document.querySelectorAll('#acp-agent-directory li')].map(row => row.innerText.replace(/\\s+/g,' '))"))
    .toEqual([expect.stringContaining("Enabled"), expect.stringContaining("Disabled"), expect.stringContaining("Not registered")]);
  await capture("agents");
  await run("control('Run').click()");
  await wait("document.querySelector('#acp-agent-model option[value=\"provider/precise\"]')");
  expect(await run("[...document.querySelector('#acp-agent-model').options].map(x => x.value)")).toEqual(["", "provider/precise"]);
  await run("document.querySelector('#acp-agent-model').value='provider/precise'; document.querySelector('#acp-agent-prompt').value='Do the work'; control('Review run').click()");
  await wait("control('Confirm run')");
  expect(await run("document.querySelector('.acp-review').innerText")).toContain("External ACP uses separate permissions");
  await capture("agent-confirm");
  expect(await run("calls.filter(c=>c.body.surface==='agent').length")).toBe(0);
  await run("control('Confirm run').click(); control('Confirm run')?.click()");
  await wait("accepted.length === 1");
  expect(await run("calls.filter(c=>c.body.surface==='agent').map(c=>c.body.input)")).toEqual([
    { role: "external-fixture", model: "provider/precise", prompt: "Do the work", requestId: expect.any(String) },
  ]);
  expect(await run("[accepted,document.querySelector('#prompt').value]")).toEqual([[['agent', 'session:a']], "Original conversation draft"]);
  await wait("document.querySelector('#subagent-route-panel').textContent.includes('No native routes reported')");
  expect(await run("calls.filter(c => c.body.surface === 'routes').map(c => c.body.input)")).toEqual([{ action: "list", kind: "native" }]);
  await capture("routes");
  await run("openTab('tools'); document.querySelector('#acp-settings').click()");
  await wait("document.querySelector('#acp-backend-panel [data-role=external-fixture]')");
  await capture("tools");
  expect(await run("document.querySelector('#acp-agent-directory').childElementCount")).toBe(0);
});

browserTest("unsupported model discovery still allows an explicitly confirmed adapter default", async () => {
  await using fixture = await mount(320, "light");
  const { run, wait } = fixture;
  await run("openTab('agents','adapter-default')");
  await wait("control('Run')");
  await run("control('Run').click(); document.querySelector('#acp-agent-prompt').value='Check the default'");
  await wait("document.querySelector('#acp-agent-directory').textContent.includes('Adapter default only')");
  await run("control('Review run').click(); control('Confirm run').click()");
  await wait("accepted.length === 1");
  expect(await run("calls.at(-1).body.input")).toEqual({
    role: "external-fixture", prompt: "Check the default", requestId: expect.any(String),
  });
});

browserTest("fences receipts when the latest view no longer owns the request, and distinguishes missing ACP from an empty roster", async () => {
  await using fixture = await mount(320, "dark");
  const { run, wait, capture } = fixture;
  await run(`window.hold = true; openTab('agents'); window.viewKey = {}; openTab('agents','unsupported');
    reply({ok:true,result:{manifestConfigured:true,agents:[{role:'external-stale',enabled:true,registered:true}]}})`);
  await wait("document.querySelector('#acp-agent-directory').innerText.includes('does not support ACP')");
  expect(await run("[calls[0].signal.aborted,document.querySelector('#acp-agent-directory').innerText.includes('external-stale')]")).toEqual([true, false]);
  await capture("unsupported");
  await run("openTab('agents','unconfigured')");
  await wait("document.querySelector('#acp-agent-directory').innerText.includes('No ACP manifest')");
  await run("openTab('agents');");
  await wait("control('Run')");
  await run("control('Run').click(); document.querySelector('#acp-agent-prompt').value = 'Stale prompt'");
  await wait("document.querySelector('#acp-agent-model option[value=\"provider/precise\"]')");
  await run("control('Review run').click(); window.stale = control('Confirm run'); openTab(); stale.click()");
  expect(await run("[calls.filter(c=>c.body.surface==='agent').length,document.querySelector('#acp-agent-directory').childElementCount]")).toEqual([0, 0]);
});

browserTest("local dispatch needs no role or ACP manifest, fences stale options and only sends a confirmed selection", async () => {
  await using fixture = await mount(320, "dark");
  const { run, wait, capture } = fixture;
  const launch = `document.querySelector('[aria-label="Run Local subagent"]')`;
  await run("openTab('agents','direct')");
  await wait(launch);
  await run(`window.holdOptions = true; ${launch}.click()`);
  await wait("window.replyOptions");
  await run("openTab('agents','unsupported'); replyOptions({ models: [{ provider: 'stale', id: 'old' }] })");
  await wait("document.querySelector('#acp-agent-directory').innerText.includes('does not support ACP')");
  expect(await run("calls.find(c => c.body.surface === 'options').signal.aborted")).toBe(true);
  await run("openTab('agents','direct')");
  await wait(launch);
  await run(launch + ".click()");
  await wait(`document.querySelector('#acp-agent-model option[value="native/vendor/override"]')`);
  expect(await run("document.querySelector('#acp-agent-model').selectedOptions[0].text")).toContain("Follows parent");
  await run("document.querySelector('#acp-agent-model').value='native/vendor/override'; document.querySelector('#acp-agent-prompt').value='Read the summary'; control('Review run').click()");
  expect(await run("document.querySelector('.acp-review').innerText")).toContain("Finish local subtasks");
  expect(await run("calls.filter(c=>c.body.surface==='agent')")).toHaveLength(0);
  await capture("local-review");
  await run("control('Confirm run').click()");
  await wait("accepted.length === 1");
  expect(await run("calls.at(-1).body")).toEqual({ surface: "agent", input: {
    source: "native", model: "native/vendor/override", prompt: "Read the summary", requestId: expect.any(String),
  } });
  expect(await run("calls.filter(c=>c.body.surface==='backends' && c.body.input.action !== 'list')")).toHaveLength(0);
});

browserTest("ordinary Agents creates a category and edits a role only on explicit save", async () => {
  await using fixture = await mount(390, "dark");
  const { run, wait, capture } = fixture;
  await run("openTab('agents','native-routes')");
  await wait("control('New route')");
  await run(`window.editControl = (label) => [...document.querySelectorAll('#subagent-route-panel .acp-routes__page:not([hidden]) label')]
    .find(node => node.firstElementChild.textContent === label).lastElementChild;
    control('New route').click(); editControl('Type').value='categories'; editControl('Name').value='new-review';
    editControl('Description').value='A new review'; document.querySelector('.acp-native-model summary').click();
    editControl('Native model ID').value='native/precise';`);
  await capture("route-create");
  const writes = "calls.filter(c=>['create','set'].includes(c.body.input?.action)).map(c=>c.body.input)";
  expect(await run(writes)).toEqual([]);
  await run("control('Create route').click()");
  await wait("document.querySelector('#subagent-route-panel').innerText.includes('Route created')");
  await run("control('← Back').click(); document.querySelector('[data-acp-choice=\"agents:reviewer\"]').click()");
  await wait("control('Edit native model')");
  for (const [action, label, value] of [["Edit native model", "Native model ID", "native/other"],
    ["Edit native Thinking", "Native Thinking", "high"], ["Edit description", "Description", "Revised review"]]) {
    await run(`control(${JSON.stringify(action)}).click();
      if (${JSON.stringify(label)} === 'Native model ID') document.querySelector('.acp-native-model summary').click();
      editControl(${JSON.stringify(label)}).value=${JSON.stringify(value)};`);
    if (label === "Native model ID") await capture("route-edit");
    await run("control('Save changes').click()");
    await wait("control('Edit native model')");
  }
  const target = { kind: "native", name: "reviewer", section: "agents", confirm: true };
  expect(await run(writes)).toEqual([
    { action: "create", kind: "native", name: "new-review", section: "categories", description: "A new review", model: "native/precise", confirm: true },
    { action: "set", ...target, field: "model", value: "native/other" }, { action: "set", ...target, field: "reasoning", value: "high" },
    { action: "set", ...target, field: "description", value: "Revised review" },
  ]);
  expect(await run("document.querySelector('#prompt').value")).toBe("Original conversation draft");
});

browserTest("Agents distinguish equal-named bound routes and use the selected backend catalogue", async () => {
  await using fixture = await mount(320, "light");
  const { run, wait, capture } = fixture;
  await run("openTab('agents','native-routes')");
  const categoryRun = `document.querySelector('[aria-label="Run reviewer (Category)"]')`;
  await wait(categoryRun);
  await run(`${categoryRun}.click()`);
  await wait(`document.querySelector('#acp-agent-model option[value="category/precise"]')`);
  await run(`window.setField = (id, value) => { const input = document.getElementById(id); input.value = value; input.dispatchEvent(new Event('change',{bubbles:true})); };
    setField('acp-agent-model','category/precise'); setField('acp-agent-prompt','Review categories'); control('Review run').click()`);
  await capture("agent-category-review");
  expect(await run("calls.filter(c=>c.body.surface==='agent').length")).toBe(0);
  await run("control('Confirm run').click()");
  await wait("accepted.length === 1");
  expect(await run("calls.at(-1).body")).toEqual({ surface: "agent", input: { kind: "category", role: "reviewer", source: "acp", model: "category/precise",
    prompt: "Review categories", requestId: expect.any(String) } });
});

for (const [width, theme] of [[320, "dark"], [390, "light"]] as const) {
  browserTest("native role creation and dispatch without ACP at " + width + "px (" + theme + ")", async () => {
    await using h = await Harness.start();
    await using fixture = await mount(width, theme, h);
    const { run, wait } = fixture;
    await run("openTab('agents','standalone')");
    await wait("control('New route')");
    const launch = 'document.querySelector(\'[aria-label="Run custom-agent (Role)"]\')';
    await run(`window.editControl = (label) => [...document.querySelectorAll('#subagent-route-panel .acp-routes__page:not([hidden]) label')]
      .find(node => node.firstElementChild.textContent === label).lastElementChild;
      control('New route').click(); editControl('Type').value='agents'; editControl('Name').value='custom-agent';
      editControl('Description').value='Only inspect'; control('Create route').click();`);
    await wait(launch);
    await run(launch + ".click()");
    await wait(`document.querySelector('#acp-agent-model option[value="native/vendor/override"]')`);
    await run(`document.querySelector('#acp-agent-model').value='native/vendor/override';
      document.querySelector('#acp-agent-prompt').value='Check the GUI'; control('Review run').click()`);
    expect(await run("document.querySelector('.acp-review').innerText")).toContain("Finish local subtasks");
    expect(h.prompts).toHaveLength(0);
    expect(await run("document.querySelector('#details-scroll').scrollWidth <= document.querySelector('#details-scroll').clientWidth")).toBe(true);
    await run("control('Confirm run').click()");
    await wait("accepted.length === 1");
    await waitFor(() => h.prompts.length === 1);
    expect(h.prompts[0]?.message).toContain("Only inspect");
    expect(h.prompts[0]?.message).toContain("Check the GUI");
    expect((await h.tasks())[0]).toMatchObject({ agent: "custom-agent", configuredModel: "native/vendor/override" });
    expect(await run("calls.filter(c => c.body.surface === 'backends' && c.body.input.action !== 'list')")).toEqual([]);
    expect(await run("document.querySelector('#prompt').value")).toBe("Original conversation draft");
    h.finish(0, "Verified");
    await waitFor(async () => (await h.tasks())[0]?.status === "completed");
  });
}

browserTest("Chinese native and ACP panels use the correct project configuration key and fit a narrow display", async () => {
  await using h = await Harness.start();
  await using fixture = await mount(320, "dark", h, "zh-CN");
  const { run, wait } = fixture;
  const variable = (await Bun.file("package.json").json()).name.toUpperCase().replaceAll("-", "_") + "_ACP_MANIFEST";
  await run("openTab('tools','standalone'); document.querySelector('#acp-settings').click()");
  await wait("document.querySelector('#acp-backend-panel').textContent.includes('原生任务无需配置 ACP')");
  expect(await run("document.querySelector('#acp-backend-panel').innerText")).toContain(variable);
  const fits = "document.querySelector('#details-scroll').scrollWidth <= document.querySelector('#details-scroll').clientWidth";
  expect(await run(fits)).toBe(true);
  await run("openTab('agents','standalone')");
  await wait("document.querySelector('#acp-agent-directory').innerText.includes('跟随父会话')");
  expect(await run("document.querySelector('#acp-agent-heading').innerText")).toBe("单次派发");
  expect(await run("document.querySelector('#acp-agent-directory').innerText")).toContain("无需角色");
  expect(await run(fits)).toBe(true);
  await run(`document.querySelector('[aria-label="运行 本机子代理"]').click()`);
  await wait(`document.querySelector('#acp-agent-model option[value="native/vendor/override"]')`);
  await run("document.querySelector('#acp-agent-prompt').value='只读核对'; control('检查任务').click()");
  expect(await run(fits)).toBe(true);
  expect(h.prompts).toHaveLength(0);
  await run("control('确认运行').click()");
  await wait("accepted.length === 1");
  await waitFor(() => h.prompts.length === 1);
  expect(await run("calls.at(-1).body.input")).toEqual({ source: "native", prompt: "只读核对", requestId: expect.any(String) });
  expect((await h.tasks())[0]?.effectiveModel).toMatchObject({ provider: "demo", modelId: "text" });
  h.finish(0, "已核对");
  await waitFor(async () => (await h.tasks())[0]?.status === "completed");
});
