// Local JSONL stand-in for account mutations. Never starts a real login or calls any service.
const scenario = process.argv[2];
const privateValue = "PRIVATE_FIXTURE_VALUE";
const browserUrl = "https://auth.openai.com/oauth/authorize?response_type=code&state=PRIVATE_FIXTURE_STATE" +
  "&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback";
const rateLimits = {
  limitId: "codex", limitName: "Codex", planType: "plus", primary: { usedPercent: 17, resetsAt: 1888000000, windowDurationMins: 300 },
  secondary: { usedPercent: 33.5, resetsAt: 1888955555, windowDurationMins: 10080 },
  credits: { hasCredits: true, unlimited: false, balance: "21.90", internal: privateValue },
  individualLimit: { unit: "credit", limit: "250", used: "25", remainingPercent: 90, resetsAt: 1888955555 },
  spendControlReached: false, rateLimitReachedType: null, internal: privateValue,
};
const sessionsMode = ["workspaces", "switch", "sso", "mismatch", "add", "busy"].includes(scenario);
let signedIn = sessionsMode || scenario === "signed" || scenario === "minimal" || scenario === "apiKey";
const account = (index: number) => "PRIVATE_ACCOUNT_" + index;
const workspace = (index: number) => "PRIVATE_WORKSPACE_" + index;
let active = account(1), selected = workspace(1);
let loaded = false;
let expanded = scenario !== "workspaces";
function available() {
  const team = (i: number, flags: Record<string, unknown> = {}) => ({
    accountId: workspace(i), name: i === 1 ? "Personal" : "Example private company", kind: i === 1 ? "personal" : "workspace",
    imageUrl: privateValue, isDeactivated: false, isFedrampCompliantWorkspace: false,
    canAccessWithSession: !(scenario === "sso" && i === 2), ...flags,
  });
  const sessions = (scenario === "add" ? [1] : [1, 2]).map(i => ({
    sessionId: account(i), email: i === 1 ? "alice@example.test" : "bob@example.test", userId: privateValue,
    displayName: privateValue, imageUrl: privateValue, isActive: account(i) === active,
    selectedWorkspaceAccountId: account(i) === active ? selected : workspace(i === 1 ? 1 : 5),
    workspaces: i === 1 ? [team(1), ...(expanded ? [team(2)] : []), team(3, { isDeactivated: true }),
      team(4, { isFedrampCompliantWorkspace: true })] : [team(5)],
  }));
  return { sessions, activeSessionId: active, supportsChatgptAccountSwitching: ["add", "switch", "busy"].includes(scenario) };
}
let loginId = "";
let started = 0;
const send = (frame: object) => console.log(JSON.stringify(frame));
function complete(success: boolean) {
  if (!sessionsMode) signedIn = success;
  send({ method: "account/login/completed", params: { loginId, success, error: success ? null : privateValue } });
  loginId = "";
  send({ method: "account/updated", params: { userId: privateValue, email: privateValue } });
}

for await (const line of console) {
  const { method, id, params } = JSON.parse(line);
  if (id === "pending-approval" && !method) {
    send({ method: "turn/completed", params: { threadId: "fixture-thread", turn: { id: "fixture-turn", status: "completed" } } });
    continue;
  }
  if (method === "initialized") continue;
  const result = (value: object) => send({ id, result: value });
  const failure = () => send({ id, error: { code: -32601, message: privateValue } });
  switch (method) {
    case "initialize":
      if (process.env.OMO_WEB_SEND_FILE_SECRET || process.env.CODEX_WEB_LINK_SECRET) process.exit(7);
      result({ userAgent: "codex_web/0.180.0" });
      break;
    case "account/read":
      if (typeof params.refreshToken !== "boolean") throw new Error("missing refreshToken");
      if (params.refreshToken) send({ method: "account/rateLimits/updated", params: { rateLimits } });
      result({ account: !signedIn ? null : scenario === "apiKey" ? { type: "apiKey", apiKey: privateValue } : {
        type: "chatgpt", email: active === account(1) ? "alice@example.test" : "bob@example.test",
        workspaceName: privateValue, planType: "plus", accessToken: privateValue,
      }, requiresOpenaiAuth: true, userId: privateValue, workspaceRouting: { backendOrigin: privateValue } });
      break;
    case "accountSession/list":
      if (!sessionsMode) { failure(); break; }
      if (scenario === "workspaces") expanded = params.refreshWorkspaceMetadata === true || selected === workspace(2);
      result(available());
      break;
    case "accountSession/add":
      if (scenario !== "add" || params.switchToAddedAccount !== false) throw new Error("unexpected account addition");
      loginId = "PRIVATE_LOGIN_" + ++started;
      result({ loginId, authUrl: browserUrl });
      break;
    case "accountSession/switch": {
      const state = available();
      const target = state.sessions.find(row => row.sessionId === params.sessionId);
      const team = target?.workspaces.find(row => row.accountId === params.accountId);
      if (!target || !team || team.isDeactivated || team.isFedrampCompliantWorkspace || !params.allowBrowserLogin ||
          (!state.supportsChatgptAccountSwitching && active !== params.sessionId)) throw new Error("unexpected switch");
      if (scenario === "sso") {
        loginId = "PRIVATE_LOGIN_" + ++started;
        result({ loginId, authUrl: browserUrl });
        break;
      }
      if (scenario !== "mismatch") {
        active = params.sessionId;
        selected = params.accountId;
      }
      if (loaded) send({ method: "thread/closed", params: { threadId: "fixture-thread" } });
      send({ method: "account/updated", params: { userId: privateValue } });
      result(available());
      break;
    }
    case "thread/start":
      loaded = true;
      result({ thread: { id: "fixture-thread", cwd: params.cwd }, cwd: params.cwd, model: "fixture", modelProvider: "openai" });
      break;
    case "thread/name/set":
      result({});
      break;
    case "turn/start":
      result({ turn: { id: "fixture-turn" } });
      send({ method: "turn/started", params: { threadId: "fixture-thread", turn: { id: "fixture-turn" } } });
      send({ method: "item/commandExecution/requestApproval", id: "pending-approval",
        params: { threadId: "fixture-thread", turnId: "fixture-turn", command: "printf fixture" } });
      break;
    case "account/rateLimits/read":
      if (scenario === "minimal") failure();
      else result({ rateLimits, rateLimitsByLimitId: { codex: rateLimits, extra: {
        limitId: "extra", primary: { usedPercent: 95 }, credits: { hasCredits: false, unlimited: true, balance: null },
      } }, ordinaryUsageAllowed: true, rateLimitResetCredits: { availableCount: 2, credits: [privateValue] }, accountId: privateValue });
      break;
    case "account/usage/read":
      if (scenario === "minimal") failure();
      else result({ summary: { lifetimeTokens: 400, peakDailyTokens: 120, longestRunningTurnSec: 5,
        currentStreakDays: 3, longestStreakDays: 4, secret: privateValue },
      dailyUsageBuckets: [{ startDate: "2026-03-04", tokens: 100, raw: privateValue }, { startDate: privateValue, tokens: -3 }] });
      break;
    case "account/login/start": {
      loginId = "PRIVATE_LOGIN_" + ++started;
      const response = params.type === "chatgpt" ? { type: params.type, loginId,
        authUrl: scenario === "spoof" ? browserUrl.replace("auth.openai.com", "auth.openai.com.invalid") :
          scenario === "remote" ? browserUrl.replace("127.0.0.1", "example.test") : browserUrl } :
        { type: params.type, loginId, verificationUrl: "https://auth.openai.com/codex/device", userCode: "TEST-CODE" };
      if (scenario === "early") complete(true);
      result(response);
      if (scenario === "complete" || scenario === "fail") {
        send({ method: "account/login/completed", params: { loginId: "unrelated", success: false } });
        complete(scenario === "complete");
      }
      break;
    }
    case "account/login/cancel":
      if (!loginId || params.loginId !== loginId) throw new Error("cancelling someone else's login");
      complete(false);
      result({ status: "canceled" });
      break;
    case "account/logout":
      signedIn = false;
      result({});
      send({ method: "account/updated", params: { authMode: null } });
      break;
    default: failure();
  }
}
export {};
