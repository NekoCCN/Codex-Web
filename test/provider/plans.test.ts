import { expect, test } from "bun:test";
import { join } from "node:path";
import { array, record, type WireObject } from "../../src/protocol.ts";
import { projectTodoRecord } from "../../src/runtime-branch.ts";
import { Catalog } from "../../src/provider/catalog.ts";
import type { Account } from "../../src/provider/account.ts";
import type { Rpc } from "../../src/provider/rpc.ts";
import { loopback } from "./loopback.ts";

type Fixture = Awaited<ReturnType<typeof loopback>>;
type Session = Awaited<ReturnType<Fixture["open"]>>;
const native = test.skipIf(!Bun.which("codex"));
const plan = [
  { step: "Inspect the project", status: "completed" },
  { step: "Create components", status: "in_progress" },
  { step: "Run tests", status: "pending" },
] as const;
const fixturePlan = { tool: "update_plan", args: { plan } };

async function check(f: Fixture, s: Session, source: string, tool: boolean, update = false) {
  expect((await s.request("provider_options")).updatePlanSource).toBe(source);
  const end = f.next("agent_settled");
  const index = f.requests.length;
  if (update) f.replies.push(fixturePlan);
  f.replies.push("Plan done");
  await s.request("prompt", { message: "Check native plan support" });
  await end;
  const tools = array(f.requests[index]?.tools).map(record).map(item => item.name);
  expect(tools.includes("update_plan")).toBe(tool);
  if (update) expect(JSON.stringify(f.requests[index + 1]?.input)).toContain("Plan updated");
}

async function verifyTodos(s: Session) {
  const entries = array((await s.request("get_entries")).entries).map(record);
  const entry = entries.find(item => item.customType === "senpi.todo-state");
  expect(entry).toBeDefined();
  expect(projectTodoRecord(entry!)?.phases[0].tasks).toEqual(plan.map(({ step, status }) => ({ content: step, status })));
}

native("Private Web threads enable the Codex update_plan tool and restore its todo history without changing config", async () => {
  const f = await loopback();
  try {
    const config = Bun.file(join(f.profile, "config.toml"));
    const before = await config.text();
    const s = await f.open();
    await check(f, s, "web", true, true);
    await verifyTodos(s);
    await f.stop();
    const saved = await f.open({ sessionPath: s.state.sessionFile, durableSessionId: s.state.sessionId });
    await verifyTodos(saved);
    await check(f, saved, "web", true);
    expect(await config.text()).toBe(before);
    await f.stop();

    // A changed user preference takes precedence over a prior Web default.
    const updated = "tools.update_plan.enabled = false\n" + before;
    await Bun.write(config, updated);
    const resumed = await f.open({ sessionPath: s.state.sessionFile });
    await check(f, resumed, "profile", false);
    await verifyTodos(resumed);
    expect(await config.text()).toBe(updated);
  } finally { await f.close(); }
}, 25_000);

native("Opting out, opening a CLI thread by id, or running an ephemeral child preserves native tools", async () => {
  const f = await loopback();
  try {
    const optedOut = await f.open({ updatePlan: false });
    await check(f, optedOut, "native", false);
    await check(f, await f.open({ isChild: true }), "native", false);
    await f.stop();
    await check(f, await f.open({ sessionPath: optedOut.state.sessionFile, updatePlan: true }), "native", false);
    await f.stop();
    await check(f, await f.open({ durableSessionId: optedOut.state.sessionId, updatePlan: true }), "native", false);
    await expect(f.open({ updatePlan: "true" })).rejects.toMatchObject({ code: "invalid_request" });
  } finally { await f.close(); }
}, 25_000);

native("Explicit profile settings win over the Web checkbox in both directions", async () => {
  const f = await loopback();
  try {
    const config = Bun.file(join(f.profile, "config.toml"));
    const before = await config.text();
    for (const enabled of [true, false]) {
      const explicit = "[tools.update_plan]\nenabled = " + enabled;
      const contents = before + "\n" + explicit + "\n";
      await Bun.write(config, contents);
      const s = await f.open({ updatePlan: !enabled });
      await check(f, s, "profile", enabled);
      await f.stop();
      expect(await config.text()).toBe(contents);
    }
  } finally { await f.close(); }
}, 25_000);

test.skipIf(!Bun.which("codex") || process.platform === "win32")("Shared hosts never receive the Web plan override", async () => {
  const f = await loopback();
  try {
    await f.share();
    await check(f, await f.open({ updatePlan: true }), "native", false);
  } finally { await f.close(); }
}, 25_000);

test("An unknown CLI, missing config/read or unrecognized origins cannot force tools on", async () => {
  let count = 0;
  let output: WireObject | undefined;
  const catalog = new Catalog({ request: async () => {
    count++;
    if (output) return output;
    throw new Error("unsupported");
  } } as unknown as Rpc, {} as Account);
  for (const version of [undefined, "0.145.0", "custom"]) {
    catalog.version = version;
    expect(await catalog.planSource("/", true)).toBe("native");
  }
  expect(count).toBe(0);
  catalog.version = "0.180.0";
  for (output of [undefined, {}, { config: {} }, { config: {}, origins: [] }, { origins: {} }]) {
    expect(await catalog.planSource("/", true)).toBe("native");
  }
  output = { config: { tools: { update_plan: { enabled: false } } }, origins: {} };
  expect(await catalog.planSource("/", true)).toBe("profile");
});
