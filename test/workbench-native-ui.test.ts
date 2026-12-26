import { expect, spyOn, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { record } from "../src/protocol.ts";
import * as assets from "../src/web-assets.ts";
import { http } from "./codex-http.ts";
import { loopback } from "./provider/loopback.ts";
import { seedOpenedSessions } from "./opened-session-fixture.ts";
import { setupResources } from "./provider/resources-fixture.ts";

const chrome = process.env.BUN_CHROME_PATH ?? Bun.which("chromium") ?? Bun.which("google-chrome-stable");
const native = test.skipIf(process.platform === "win32" || typeof Bun.WebView !== "function" || !chrome || !Bun.which("codex"));

native("real workspace references, editable prompt library and local MCP, plugin details and toggles", async () => {
  const f = await loopback();
  try {
    await setupResources(f);
    await mkdir(join(f.cwd, "src"));
    await writeFile(join(f.cwd, "src", "hello 文件.md"), "File body must stay private");
    const app = await http(f);
    const asset = assets.webAsset;
    const override = spyOn(assets, "webAsset");
    try {
      const built = await Bun.build({ entrypoints: ["src/web/app.ts"], target: "browser", minify: true });
      const file = join(f.root, "app.js");
      await Bun.write(file, built.outputs[0]);
      override.mockImplementation(path => path === "/app.js" ? Bun.file(file) : asset(path));
      const id = String(record((await app.api("sessions", { cwd: f.cwd, name: "Interface" })).session).id);
      const endpoint = "sessions/" + id + "/files";
      const result = await app.api(endpoint, { query: "hello" });
      expect(result.files).toContainEqual({ path: "src/hello 文件.md", directory: false });
      expect(JSON.stringify(result)).not.toMatch(/private|sessionId/);
      await app.api(endpoint, { query: "../" }, 400);
      await app.api(endpoint, { query: "hello", cwd: "/" }, 400);
      using page = new Bun.WebView({ backend: { type: "chrome", url: false, path: chrome! }, width: 1440, height: 870 });
      await seedOpenedSessions(page, app.url, [id]);
      await page.cdp("Page.enable");
      await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: [
        "localStorage.setItem('codex-web-language','en');window.errors=[];window.confirm=()=>false;",
        "addEventListener('error',e=>window.errors.push(e.message));addEventListener('unhandledrejection',e=>window.errors.push(e.reason?.message));",

      ].join("\n") });
      await page.navigate(app.url.href);
      const query = (selector: string) => "document.querySelector(" + JSON.stringify(selector) + ")";
      const wait = async (condition: string) => {
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline) {
          if (await page.evaluate<boolean>("Boolean(" + condition + ")")) return;
          await Bun.sleep(30);
        }
        throw new Error("Timeout waiting for " + condition + " " + await page.evaluate("document.body.innerText.slice(-600)"));
      };
      const click = async (selector: string, text?: string) => {
        const expression = text ? "[...document.querySelectorAll(" + JSON.stringify(selector) + ")].find(el=>el.innerText.trim()===" +
          JSON.stringify(text) + " && el.getClientRects().length)" : query(selector);
        await wait(expression + "?.matches(':not(:disabled)') && " + expression + ".getClientRects().length");
        await page.evaluate(expression + ".click()");
      };
      const fill = async (selector: string, value: string) => {
        await wait(query(selector) + "?.getClientRects().length");
        await page.evaluate("(() => {const input=" + query(selector) + "; input.focus(); input.value=" + JSON.stringify(value) +
          "; input.dispatchEvent(new Event('input',{bubbles:true}));})()");
      };
      await click('.session-link[data-session="' + id + '"]');
      await wait(query("#prompt-library-button") + "?.getClientRects().length");
      await fill("#prompt", "Check @hello");
      await wait(query("#inline-commands:not([hidden])") + "?.innerText.includes('hello 文件.md')");
      await page.press("ArrowDown");
      await page.press("Enter");
      await wait(query("#prompt") + ".value.endsWith(' ')");
      expect(await page.evaluate(query("#prompt") + ".value")).toBe('Check @"src/hello 文件.md" ');
      await fill("#prompt", "");
      await click("#prompt-library-button");
      const buttons = "#prompt-library-slot button";
      await click(buttons, "Add prompt");
      await fill("#prompt-library-slot [name=name]", "Review");
      await fill("#prompt-library-slot textarea", "Check code");
      await click(buttons, "Save");
      await click(buttons, "Disabled");
      await wait(query("#prompt-library-slot [aria-pressed=true]") + "?.innerText.includes('Enabled')");
      await click(buttons, "Edit");
      await fill("#prompt-library-slot textarea", "Check updated code");
      await click(buttons, "Delete");
      expect(await page.evaluate(query("#prompt-library-slot textarea") + ".value")).toBe("Check updated code");
      await click(buttons, "Save");
      await click(buttons, "Insert into draft");
      await wait(query("#prompt") + ".value==='Check updated code' && document.activeElement.id==='prompt'");
      expect(f.requests.length).toBe(0);
      await click("#runtime-open-native");
      const section = (name: string) => "[data-panel=" + name + "]";
      const expand = async (name: string) => {
        await wait(query(section(name)) + "?.isConnected");
        if (!await page.evaluate(query(section(name)) + ".open")) await click(section(name) + " > summary");
      };
      await expand("resources");
      await expand("mcp");
      await wait(query(section("mcp")) + ".textContent.includes('lookup_demo')");
      expect(await page.evaluate(query(section("mcp")) + ".textContent")).toContain("Demo data");
      await expand("plugins");
      const plugins = section("plugins") + " button";
      await click(plugins, "Details");
      await wait(query(section("plugins")) + ".textContent.includes('fixture:demo')");
      await click(plugins, "Disable for session");
      expect(await page.evaluate(query(section("plugins")) + ".textContent")).toContain("Disable for session");
      await page.evaluate("window.confirm=()=>true");
      await click(plugins, "Disable for session");
      await click(plugins, "Enable for session");
      await wait(query(section("plugins")) + "?.textContent.includes('Disable for session')");
      await expand("apps");
      await wait(query(section("apps")) + "?.textContent.includes('No entries.')");
      expect(await page.evaluate("window.errors")).toEqual([]);
    } finally { override.mockRestore(); await app.stop(); }
  } finally { await f.close(); }
}, 40_000);
