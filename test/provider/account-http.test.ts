import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startApp } from "../../src/server.ts";
import { record, type WireObject } from "../../src/protocol.ts";
import { loopback } from "./loopback.ts";

type Http = {
  get: (headers?: Record<string, string>, suffix?: string) => Promise<Response>;
  post: (body: WireObject, headers?: Record<string, string>) => Promise<Response>;
  watch: () => Promise<ReadableStreamDefaultReader<Uint8Array>>;
};

async function serve(scenario: string, run: (http: Http) => Promise<void>) {
  const f = await loopback();
  try {
    const remote = scenario === "proxy" ? new URL("https://codex-web.example.test") : undefined;
    const password = crypto.randomUUID();
    const passwordPath = join(f.root, "private-password");
    await writeFile(passwordPath, password, { mode: 0o600 });
    if (scenario === "shared") await f.share();
    const app = await startApp({
      dataDir: join(f.root, "data"), port: 0, cliAgentDir: f.profile, workspaces: [f.cwd],
      engineCommand: scenario === "shared" ? f.command : [process.execPath, "--no-env-file", join(import.meta.dir, "account-server.ts"), scenario],
      nativeProvider: true, nativeEnv: f.env,
      webEnv: remote ? { CODEX_WEB_PROXY_ORIGIN: remote.origin, CODEX_WEB_PASSWORD_FILE: passwordPath } : {},
    });
    try {
      const origin = remote ?? app.url;
      const authorization = "Basic " + Buffer.from("omo:" + password).toString("base64");
      const request = (route: string, headers: Record<string, string> = {}, body?: WireObject) => fetch(new URL("/api/" + route, app.url), {
        method: body === undefined ? "GET" : "POST", signal: AbortSignal.timeout(10000), body: JSON.stringify(body),
        headers: { ...(remote ? { Host: remote.host, Authorization: authorization } : {}), ...headers },
      });
      const bootstrap = await request("bootstrap");
      expect(bootstrap.status).toBe(200);
      const token = String(record(await bootstrap.json()).token);
      await run({
        get: (headers, suffix = "") => request("account" + suffix, headers),
        post: (body, headers) => {
          const values: Record<string, string> = {
            Origin: origin.origin, "Content-Type": "application/json", "X-OmO-Token": token, ...headers,
          };
          if (!values.Origin) delete values.Origin;
          return request("account", values, body);
        },
        watch: async () => (await request("events")).body!.getReader(),
      });
      expect(f.requests).toHaveLength(0);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}

async function ok(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("no-store");
  return record(await response.json());
}

const logout = { action: "logout", confirmed: true };
const browser = { action: "login", method: "chatgpt" };
const device = { action: "login", method: "chatgptDeviceCode" };
const cancel = { action: "cancel" };
const refresh = { action: "refresh" };

test("GET /api/account hides raw identity without an open session. POST needs the local token, valid origin and explicit logout confirmation", async () => {
  await serve("signed", async ({ get, post }) => {
    const view = await ok(await get());
    expect(view).toMatchObject({ canManage: true, account: { type: "chatgpt", planType: "plus", email: "a***@***" },
      rateLimits: { primary: { usedPercent: 17 }, secondary: { usedPercent: 33.5 }, credits: { balance: "21.90" } } });
    expect(JSON.stringify(view)).not.toMatch(/PRIVATE|alice|example\.test|userId|accountId|workspace|accessToken/u);
    expect((await get({}, "?refreshToken=true")).status).toBe(400);
    expect((await post(logout, { "X-OmO-Token": "wrong" })).status).toBe(403);
    expect((await post(logout, { Origin: "https://wrong.example.test" })).status).toBe(403);
    expect((await post(logout, { Origin: "" })).status).toBe(403);
    for (const name of ["Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto", "X-Real-IP", "Via", "CF-Connecting-IP", "True-Client-IP", "X-Original-Host"]) {
      const forwarded = { [name]: "127.0.0.1" };
      expect((await ok(await get(forwarded))).canManage).toBe(false);
      expect((await post(logout, forwarded)).status).toBe(403);
    }
    for (const invalid of [{ action: "logout" }, { ...logout, directLocal: true }, { action: "login", method: "apiKey", apiKey: "hidden" },
      { action: "read", refreshToken: true }, { ...cancel, loginId: "stolen" }]) {
      expect((await post(invalid)).status).toBe(400);
    }
    expect((await ok(await post(refresh))).account).toMatchObject({ type: "chatgpt" });
    expect((await ok(await post(logout))).account).toBeNull();
    expect((await ok(await get())).account).toBeNull();
  });
}, 20000);

test("POST /api/account scopes the OAuth URL and device code to the initiating request and SSE carries only invalidation", async () => {
  await serve("pending", async ({ get, post, watch }) => {
    const reader = await watch();
    try {
      const opened = await ok(await post(browser));
      expect(record(opened.login).authUrl).toStartWith("https://auth.openai.com/oauth/authorize?");
      const current = await ok(await get());
      expect(current.login).toEqual({ method: "chatgpt", status: "pending" });
      expect((await post(browser)).status).toBe(409);
      expect((await ok(await post(cancel))).login).toEqual({ method: "chatgpt", status: "canceled" });
      const another = await ok(await post(device));
      expect(record(another.login).userCode).toBe("TEST-CODE");
      const replay = await ok(await get());
      expect(replay.login).toEqual({ method: "chatgptDeviceCode", status: "pending" });
      expect((await ok(await post(cancel))).login).toMatchObject({ status: "canceled" });
      let events = "";
      while (!events.includes("codex_account_changed")) {
        const { done, value } = await reader.read();
        if (done) break;
        events += new TextDecoder().decode(value);
      }
      expect(events).toContain('{"type":"codex_account_changed"}');
      expect(JSON.stringify([events, current, replay])).not.toMatch(/PRIVATE|loginId|userCode|authUrl|verificationUrl|TEST-CODE/u);
    } finally { await reader.cancel(); }
  });
}, 20000);

test("HTTP login success, early callback and failure refresh the public account without forwarding native error details", async () => {
  for (const scenario of ["complete", "early", "fail"]) {
    await serve(scenario, async ({ get, post }) => {
      await ok(await post(device));
      const end = Date.now() + 3000;
      let view = await ok(await get());
      while (record(view.login).status === "pending" && Date.now() < end) {
        await Bun.sleep(15);
        view = await ok(await get());
      }
      expect(record(view.login).status).toBe(scenario === "fail" ? "failed" : "success");
      expect(!!view.account).toBe(scenario !== "fail");
      expect(JSON.stringify(view)).not.toMatch(/PRIVATE|TEST-CODE|verificationUrl|loginId/u);
    });
  }
}, 20000);

test.skipIf(process.platform === "win32")("An authenticated reverse proxy can inspect masked status but never manage a native account", async () => {
  await serve("proxy", async ({ get, post }) => {
    expect((await get({ Authorization: "" })).status).toBe(401);
    expect(await ok(await get())).toMatchObject({ canManage: false });
    for (const body of [refresh, browser, device, cancel, logout, { ...logout, directLocal: true }]) {
      expect((await post(body)).status).toBe(403);
    }
  });
}, 20000);

test.skipIf(process.platform === "win32" || !Bun.which("codex"))("Even direct loopback requests cannot change the externally owned shared profile", async () => {
  await serve("shared", async ({ get, post }) => {
    expect(await ok(await get())).toMatchObject({ account: null, shared: true, canManage: false });
    expect((await post(refresh)).status).toBe(403);
  });
}, 20000);

test("Only direct-local clients see opaque account/workspace choices and a confirmed swap invalidates old handles", async () => {
  await serve("switch", async ({ get, post }) => {
    const data = await ok(await get());
    const list = record(data.accounts);
    expect(list.supportsAccountSwitch).toBe(true);
    const rows = (list.choices as WireObject[]);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ active: true, email: "a***@***", kind: "personal" });
    expect(rows[2]).toMatchObject({ active: false, email: "b***@***" });
    for (const row of rows) expect(row.id).toMatch(/^[0-9a-f]{64}$/u);
    expect(JSON.stringify(data)).not.toMatch(/PRIVATE|alice|bob|example\.test|private company|sessionId|accountId|accessToken/u);
    expect((await ok(await get({ "X-Forwarded-For": "127.0.0.1" }))).accounts).toBeUndefined();
    const swap = { action: "switch", id: rows[2].id, confirmed: true };
    for (const body of [{ action: "switch", id: swap.id }, { ...swap, confirmed: false },
      { ...swap, accountId: "fake" }, { ...swap, id: "PRIVATE_ACCOUNT_2" }]) expect((await post(body)).status).toBe(400);
    expect((await post(swap, { Forwarded: "for=127.0.0.1" })).status).toBe(403);
    expect((await post({ ...swap, id: "a".repeat(64) })).status).toBe(409);
    expect((await post({ ...swap, id: rows[0].id })).status).toBe(409);
    expect((await ok(await post(swap))).account).toMatchObject({ email: "b***@***" });
    expect((await post(swap)).status).toBe(409);
    expect((await ok(await get())).account).toMatchObject({ email: "b***@***" });
  });
}, 20_000);

test("Workspace-only servers permit the active login, filter unavailable workspaces and never claim a mismatched switch succeeded", async () => {
  await serve("workspaces", async ({ get, post }) => {
    const before = record((await ok(await get())).accounts);
    expect(before.supportsAccountSwitch).toBe(false);
    expect(before.choices).toHaveLength(1);
    const after = record((await ok(await post({ action: "workspaces" }))).accounts);
    const choices = after.choices as WireObject[];
    expect(choices).toHaveLength(2);
    expect(choices.every(row => row.email === "a***@***")).toBe(true);
    const target = choices[1];
    const result = await ok(await post({ action: "switch", id: target.id, confirmed: true }));
    expect((record(result.accounts).choices as WireObject[])[1].active).toBe(true);
    expect((await post({ action: "add_account", confirmed: true })).status).toBe(409);
  });
  await serve("mismatch", async ({ get, post }) => {
    const rows = record((await ok(await get())).accounts).choices as WireObject[];
    const result = await post({ action: "switch", id: rows[1].id, confirmed: true });
    expect(result.status).toBe(409);
    expect(await result.text()).not.toMatch(/PRIVATE|accountId|workspaceId/u);
  });
}, 20_000);

test("SSO and add-account routes scope callback links to the initiating window and keep the prior login on cancellation", async () => {
  for (const scenario of ["sso", "add"]) await serve(scenario, async ({ get, post }) => {
    const accounts = record((await ok(await get())).accounts);
    const rows = accounts.choices as WireObject[];
    if (scenario === "sso") expect(rows[1].requiresLogin).toBe(true);
    else expect(accounts.canAdd).toBe(true);
    const body = scenario === "sso" ? { action: "switch", id: rows[1].id } : { action: "add_account" };
    expect((await post(body)).status).toBe(400);
    const reply = await ok(await post({ ...body, confirmed: true }));
    expect(record(reply.login).authUrl).toStartWith("https://auth.openai.com/oauth/authorize?");
    const pending = await ok(await get());
    expect(pending.loginAttempt).toBe(reply.loginAttempt);
    expect(pending.accounts).toBeUndefined();
    expect(JSON.stringify(pending)).not.toMatch(/PRIVATE|authUrl|loginId|accountId/u);
    expect((await post({ action: "cancel", attempt: crypto.randomUUID() })).status).toBe(409);
    const result = await ok(await post({ action: "cancel", attempt: reply.loginAttempt }));
    expect(result.account).toMatchObject({ email: "a***@***" });
    expect(result.login).toMatchObject({ status: "canceled" });
  });
}, 20_000);
