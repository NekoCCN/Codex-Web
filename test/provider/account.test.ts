import { expect, test } from "bun:test";
import { join } from "node:path";
import { accountControl } from "../../src/provider/account.ts";
import { Provider } from "../../src/provider/index.ts";
import { record, type WireObject } from "../../src/protocol.ts";
import { loopback } from "./loopback.ts";

async function fixture(scenario: string, run: (
  call: (fields: WireObject) => Promise<WireObject>, events: WireObject[],
) => Promise<void>) {
  const events: WireObject[] = [];
  const provider = new Provider([process.execPath, "--no-env-file", join(import.meta.dir, "account-server.ts"), scenario],
    import.meta.dir, event => events.push(event), () => {}, {
      PATH: process.env.PATH, CODEX_WEB_LINK_SECRET: "excluded", OMO_WEB_SEND_FILE_SECRET: "excluded",
    });
  try { await run(fields => provider.request("codex_account", fields), events); }
  finally { await provider.stop(); }
}

const read = { action: "read" };
const local = { directLocal: true };
const browser = { action: "login", method: "chatgpt", ...local };
const logout = { action: "logout", confirmed: true, ...local };

test("Account endpoint rejects forged local flags, key or token input, unconfirmed logout and non-local writes", async () => {
  await fixture("signed", async call => {
    expect(accountControl.safeParse(browser).success).toBe(false);
    for (const input of [{ action: "login", method: "apiKey", apiKey: "anything" }, { ...browser, callback: "http://localhost" },
      { ...browser, directLocal: "true" }, { ...browser, accessToken: "anything" }, { ...logout, confirmed: false },
      { action: "logout" }, { action: "cancel", loginId: "forged" }, { action: "read", refreshToken: true }]) {
      await expect(call(input)).rejects.toMatchObject({ code: "invalid_account_request" });
    }
    for (const action of [browser, logout, { action: "refresh" }, { action: "cancel" }]) {
      await expect(call({ ...action, directLocal: false })).rejects.toMatchObject({ code: "local_account_only" });
    }
    await expect(call({ ...local, action: "cancel" })).rejects.toMatchObject({ code: "unknown_login" });
  });
});

test("Signed-in account projects only masked identity, usage, additional limit windows, reset count and spend controls", async () => {
  await fixture("signed", async (call, events) => {
    const data = await call(read);
    expect(data.account).toEqual({ type: "chatgpt", planType: "plus", email: "a***@***" });
    expect(data.rateLimits).toMatchObject({
      primary: { usedPercent: 17, resetsAt: 1888000000, windowDurationMins: 300 },
      secondary: { usedPercent: 33.5, resetsAt: 1888955555, windowDurationMins: 10080 },
      credits: { balance: "21.90", unlimited: false, hasCredits: true }, individualLimit: { remainingPercent: 90, unit: "credit" },
    });
    expect(data.limits).toMatchObject([{ limitId: "extra", primary: { usedPercent: 95 }, credits: { unlimited: true } }]);
    expect(data.resetCredits).toBe(2);
    expect(data.usage).toEqual({ lifetimeTokens: 400, peakDailyTokens: 120, longestRunningTurnSec: 5,
      currentStreakDays: 3, longestStreakDays: 4, daily: [{ startDate: "2026-03-04", tokens: 100 }] });
    expect(JSON.stringify(data)).not.toMatch(/PRIVATE|alice|example\.test|accessToken|workspace|accountId/u);
    await call({ action: "refresh", ...local });
    expect(events).toContainEqual({ type: "codex_account_changed" });
    const out = await call(logout);
    expect(out.account).toBeNull();
    expect(out.rateLimits).toBeUndefined();
    expect(out.usage).toBeUndefined();
    expect(events.every(frame => JSON.stringify(frame) === '{"type":"codex_account_changed"}')).toBe(true);
  });
});

test("Signed-out account returns sensitive device and browser data only to the initiating POST and supports own login cancellation", async () => {
  await fixture("pending", async (call, events) => {
    expect((await call(read)).account).toBeNull();
    const pending = await call(browser);
    expect(record(pending.login).authUrl).toContain("https://auth.openai.com/oauth/authorize?");
    expect(JSON.stringify(pending)).not.toContain("PRIVATE_LOGIN");
    expect((await call(read)).login).toEqual({ method: "chatgpt", status: "pending" });
    await expect(call(browser)).rejects.toMatchObject({ code: "account_busy" });
    await expect(call(logout)).rejects.toMatchObject({ code: "account_busy" });
    expect((await call({ action: "cancel", ...local })).login).toEqual({ method: "chatgpt", status: "canceled" });
    const device = await call({ ...browser, method: "chatgptDeviceCode" });
    expect(device.login).toEqual({ method: "chatgptDeviceCode", status: "pending",
      verificationUrl: "https://auth.openai.com/codex/device", userCode: "TEST-CODE" });
    const snapshot = await call(read);
    expect(snapshot.login).toEqual({ method: "chatgptDeviceCode", status: "pending" });
    expect(JSON.stringify([snapshot, events])).not.toMatch(/PRIVATE|authUrl|verificationUrl|TEST-CODE|loginId/u);
    await call({ action: "cancel", ...local });
  });
});

test("Login completion correlates native IDs, handles early and late notifications, and never forwards native error text", async () => {
  for (const scenario of ["complete", "early", "fail"]) {
    await fixture(scenario, async (call, events) => {
      await call(browser);
      const end = Date.now() + 2000;
      let view = await call(read);
      while (record(view.login).status === "pending" && Date.now() < end) {
        await Bun.sleep(10);
        view = await call(read);
      }
      expect(record(view.login).status).toBe(scenario === "fail" ? "failed" : "success");
      expect(!!view.account).toBe(scenario !== "fail");
      expect(JSON.stringify([view, events])).not.toMatch(/PRIVATE|loginId|authUrl|verificationUrl/u);
    });
  }
});

test("OAuth URLs outside the official origin or loopback callback are refused", async () => {
  for (const scenario of ["spoof", "remote"]) {
    await fixture(scenario, async call => {
      await expect(call(browser)).rejects.toMatchObject({ code: "invalid_engine_reply" });
      expect((await call(read)).login).toBeUndefined();
    });
  }
});

test("Optional unsupported usage and key-based auth never disclose secrets", async () => {
  for (const scenario of ["minimal", "apiKey"]) {
    await fixture(scenario, async call => {
      const data = await call(read);
      expect(data.usage).toBeUndefined();
      expect(data.rateLimits).toBeUndefined();
      expect(JSON.stringify(data)).not.toContain("PRIVATE");
      if (scenario === "apiKey") expect(data.account).toEqual({ type: "apiKey" });
    });
  }
});

test.skipIf(!Bun.which("codex"))("Native account/read on an empty isolated profile needs no session or model request", async () => {
  const f = await loopback();
  try {
    expect(await f.provider.request("codex_account", read)).toEqual({ account: null, shared: false, requiresOpenaiAuth: false });
    expect(f.requests).toHaveLength(0);
  } finally { await f.close(); }
}, 15000);

test("A turn or approval in progress blocks account changes. On success, native thread/closed retires its old Web route", async () => {
  const f = await loopback();
  try {
    f.command.splice(0, f.command.length, process.execPath, "--no-env-file", join(import.meta.dir, "account-server.ts"), "busy");
    const s = await f.open();
    const info = await f.provider.request("codex_account", { ...read, ...local });
    const id = (record(info.accounts).choices as WireObject[])[1].id;
    const change = () => f.provider.request("codex_account", { action: "switch", confirmed: true, id, ...local });
    const approval = f.next("extension_ui_request");
    await s.request("prompt", { message: "Hold approval" });
    const dialog = await approval;
    await expect(change()).rejects.toMatchObject({ code: "account_sessions_busy" });
    expect((await s.request("get_state")).pendingDialogs).toHaveLength(1);
    const settled = f.next("agent_settled");
    await s.request("extension_ui_response", { uiRequestId: dialog.id, cancelled: true });
    await settled;
    const closed = f.next("session_closed");
    await change();
    expect((await closed).sessionId).toBe(s.sessionId);
    await expect(s.request("get_state")).rejects.toMatchObject({ code: "unknown_session" });
    expect(f.requests).toHaveLength(0);
  } finally { await f.close(); }
}, 20_000);

test("A pending workspace SSO prevents new turns until the matching login finishes or is cancelled", async () => {
  const f = await loopback();
  try {
    f.command.splice(0, f.command.length, process.execPath, "--no-env-file", join(import.meta.dir, "account-server.ts"), "sso");
    const info = await f.provider.request("codex_account", { ...read, ...local });
    const id = (record(info.accounts).choices as WireObject[])[1].id;
    const result = await f.provider.request("codex_account", { action: "switch", confirmed: true, id, ...local });
    expect(result.loginPurpose).toBe("switch");
    await expect(f.open()).rejects.toMatchObject({ code: "account_busy" });
    await f.provider.request("codex_account", { action: "cancel", attempt: result.loginAttempt, ...local });
    expect((await f.open()).state.isStreaming).toBe(false);
  } finally { await f.close(); }
}, 20_000);
