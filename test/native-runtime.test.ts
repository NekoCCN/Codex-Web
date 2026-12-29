import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { bindNativeRuntime } from "../src/native-runtime.ts";
import { projectTasks } from "../src/native-runtime-projection.ts";
import { projectTaskOutput, redactInline, rememberTaskOutput, taskOutputPage, TASK_OUTPUT_PAGE_BYTES } from "../src/native-runtime-task-output.ts";
import { startApp } from "../src/server.ts";

test("explicit archive recovery can bind a matching identity without accepting archived sessions by default", () => {
  const state = { sessionId: "archived", archived: true, cwd: "/work", sessionFile: "/data/history.jsonl" };
  const expected = { route: "route", cwd: state.cwd, sessionFile: state.sessionFile, durableId: state.sessionId };
  expect(bindNativeRuntime(state, expected)).toBeUndefined();
  expect(bindNativeRuntime(state, { ...expected, allowArchived: true })).toMatchObject({ sessionId: state.sessionId });
  expect(bindNativeRuntime(state, { ...expected, allowArchived: true, durableId: "other" })).toBeUndefined();
});

test("task projection accepts configured agent IDs and rejects out-of-schema text", () => {
  const at = "2026-12-13T00:00:00.000Z";
  const known = ["image-aesthetic-reviewer", "model-worker", "plan-consultant", "plan-reviewer",
    "custom.code-reviewer", "custom_gate-reviewer", "custom-qa-executor", "delivery-worker"] as const;
  const tasks = [...known, "/private/fixture"].map(agent_type => ({
    agent_type, status: "completed", created_at: at, updated_at: at,
  }));
  const view = projectTasks({ parent_session_id: "parent", tasks }, { sessionId: "parent", taskKey: id => id });
  expect(view.status === "ok" && view.rows.map(row => row.agent)).toEqual([...known, undefined]);
});

test("task projection keeps built-in and configured categories and rejects invalid IDs", () => {
  const at = "2026-12-12T00:00:00.000Z";
  const known = ["deep", "deep-low", "deep-high", "design-3d", "memory-recall", "memory-reflection", "custom.workspace"] as const;
  const tasks = [...known, "private category"].map(category => ({
    category, status: "completed", created_at: at, updated_at: at,
  }));
  const view = projectTasks({ parent_session_id: "parent", tasks }, { sessionId: "parent", taskKey: id => id });
  expect(view.status === "ok" && view.rows.map(row => row.category)).toEqual([...known, undefined]);
});

const owned = { status: "ownership_changed" };
const unavailable = (reason: string) => ({ status: "unavailable", reason });
const all = (section: object) => ({ tasks: section });
const time = Date.parse("2026-11-25T12:34:56.000Z");
const keys = z.object({ session: z.object({ id: z.string() }) });

async function usingApp(mode: string, run: (fixture: {
  readonly app: Awaited<ReturnType<typeof startApp>>;
  readonly cwd: string;
  readonly log: string;
}) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "omo-web-native-runtime-"));
  let app: Awaited<ReturnType<typeof startApp>> | undefined;
  try {
    const cwd = join(root, "workspace");
    const log = join(root, "fixture-requests.jsonl");
    await mkdir(cwd);
    app = await startApp({ dataDir: join(root, "web"), workspaces: [cwd], port: 0,
      engineCommand: [process.execPath, fileURLToPath(new URL("./native-runtime-engine-fixture.ts", import.meta.url)), mode, log] });
    await run({ app, cwd, log });
  } finally {
    try { await app?.stop(); } finally { await rm(root, { recursive: true, force: true }); }
  }
}

async function create(app: Awaited<ReturnType<typeof startApp>>, cwd: string) {
  const bootstrap = await fetch(new URL("/api/bootstrap", app.url));
  const { token } = z.object({ token: z.string() }).parse(await bootstrap.json());
  const response = await fetch(new URL("/api/sessions", app.url), {
    method: "POST", headers: { Origin: app.url.origin, "X-OmO-Token": token, "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, name: "Synthetic session" }),
  });
  expect(response.status).toBe(201);
  const { session } = keys.parse(await response.json());
  return new URL(`/api/sessions/${session.id}/native-runtime`, app.url);
}

const taskOutput = z.object({ status: z.literal("ok"), taskStatus: z.literal("completed"),
  hostTruncated: z.literal(true), filtered: z.literal(true), coverage: z.literal("full"),
  effectiveModel: z.object({ provider: z.string(), modelId: z.string(), reasoning: z.string() }).optional(),
  rows: z.array(z.object({ kind: z.enum(["assistant", "tool", "final"]), text: z.string() })),
  previous: z.string().optional(), next: z.string().optional() });

async function childUrl(app: Awaited<ReturnType<typeof startApp>>, cwd: string) {
  const summary = await create(app, cwd);
  const { tasks: { rows: [first] } } = z.object({ tasks: z.object({ rows: z.array(z.object({ key: z.string() })) }) })
    .parse(await (await fetch(summary)).json());
  if (!first) throw new Error("fixture did not return a selectable child");
  return new URL(`${summary.pathname}/task/${first.key}/output`, app.url);
}

test("task output is opt-in, bounded, fixed-mode and projects no Native metadata or ambiguous error continuation", async () => {
  await usingApp("select-output", async ({ app, cwd, log }) => {
    const url = await childUrl(app, cwd);
    expect(await readFile(log, "utf8")).not.toContain("omo.task.output");
    const bad = new URL(url);
    bad.search = "?mode=full";
    expect((await fetch(bad)).status).toBe(400);
    const unauthorizedKey = new URL(url.href.replace(/[a-f0-9]{64}(?=\/output$)/u, "9".repeat(64)));
    expect(await (await fetch(unauthorizedKey)).json()).toEqual({ status: "not_found" });
    const { token } = z.object({ token: z.string() }).parse(await (await fetch(new URL("/api/bootstrap", app.url))).json());
    expect((await fetch(url, { method: "POST", headers: { Origin: app.url.origin, "X-OmO-Token": token } })).status).toBe(405);
    expect(await readFile(log, "utf8")).not.toContain("omo.task.output");
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    expect(Buffer.byteLength(text)).toBeLessThan(8192);
    expect(text).not.toMatch(/PRIVATE-DO-NOT-RETURN|native-private|st_12345678|requested_model|error_message/);
    const page = taskOutput.parse(JSON.parse(text));
    expect(page.effectiveModel).toEqual({ provider: "fixture", modelId: "observed", reasoning: "medium" });
    expect(page.rows.slice(0, 3)).toEqual([{ kind: "final", text: "Final fixture" },
      { kind: "assistant", text: "First progress\nSecond progress line" }, { kind: "tool", text: "read" }]);
    expect(page.next).toBeDefined();
    const second = new URL(url);
    second.searchParams.set("cursor", page.next ?? "");
    const next = taskOutput.parse(await (await fetch(second)).json());
    expect(next.previous).toBeDefined();
    const back = new URL(url);
    back.searchParams.set("cursor", next.previous ?? "");
    expect(taskOutput.parse(await (await fetch(back)).json())).toEqual(page);
    expect(next.rows).not.toEqual(page.rows);
    expect((await readFile(log, "utf8")).split("\n").filter(line => line.includes("omo.task.output")).map(line => {
      const { sessionId, data } = JSON.parse(line);
      return { sessionId, data };
    })).toEqual([{ sessionId: "rpc-private-route", data: { task_id: "st_12345678", mode: "full" } }]);
  });
});

test.each(["select-output-foreign", "select-output-other-task", "select-output-release", "select-output-missing"])(
  "task output %s discards content rather than trusting the receipt", async mode => {
    await usingApp(mode, async ({ app, cwd }) => {
      expect(await (await fetch(await childUrl(app, cwd))).json()).toEqual(owned);
    });
  });

test.each([
  ["select-output-duplicate", { status: "malformed" }],
  ["select-output-other-list", owned],
] as const)("task output %s refuses an unverifiable roster before asking for output", async (mode, result) => {
  await usingApp(mode, async ({ app, cwd, log }) => {
    expect(await (await fetch(await childUrl(app, cwd))).json()).toEqual(result);
    expect(await readFile(log, "utf8")).not.toContain("omo.task.output");
  });
});

test("cached child pages are refused after the workspace identity changes", async () => {
  await usingApp("select-output", async ({ app, cwd, log }) => {
    const url = await childUrl(app, cwd);
    const page = taskOutput.parse(await (await fetch(url)).json());
    expect(page.next).toBeDefined();
    url.searchParams.set("cursor", page.next ?? "");
    const calls = await readFile(log, "utf8");
    await rename(cwd, `${cwd}-original`);
    await mkdir(cwd);
    expect((await fetch(url)).status).toBe(403);
    expect(await readFile(log, "utf8")).toBe(calls);
  });
});

test("a child page cursor cannot mix revisions", async () => {
  await usingApp("select-output-changing", async ({ app, cwd }) => {
    const url = await childUrl(app, cwd);
    const page = taskOutput.parse(await (await fetch(url)).json());
    const updated = taskOutput.parse(await (await fetch(url)).json());
    expect(updated.rows[0]?.text).toBe("Final fixture 2");
    url.searchParams.set("cursor", page.next ?? "");
    expect(await (await fetch(url)).json()).toEqual({ status: "stale" });
  });
});

test("a running child explicitly refreshes the bounded recent Native window", async () => {
  await usingApp("select-output-running", async ({ app, cwd, log }) => {
    const url = await childUrl(app, cwd);
    for (const i of [1, 2]) {
      expect(await (await fetch(url)).json()).toEqual({ status: "ok", taskStatus: "running", coverage: "recent",
        hostTruncated: true, filtered: false,
        rows: [{ kind: "assistant", text: `Recently checked item ${i}\nProgress: verification underway` },
          { kind: "tool", text: "read" }],
      });
    }
    expect((await readFile(log, "utf8")).split("\n").filter(line => line.includes("omo.task.output"))
      .map(line => JSON.parse(line).data)).toEqual(Array(2).fill({ task_id: "st_12345678", mode: "tail", tail_lines: 12 }));
  });
});

test("native runtime GET projects nonempty data with fixed RPCs and no native strings", async () => {
  await usingApp("current", async ({ app, cwd, log }) => {
    const url = await create(app, cwd);
    url.search = "?name=other.extension&sessionId=foreign&parent_session_id=foreign&limit=9999";
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      tasks: { status: "ok", rows: [{ status: "error", createdAt: time, updatedAt: time }], omittedCount: 0 },
    });
    const calls = (await readFile(log, "utf8")).trim().split("\n").map(line =>
      z.object({ type: z.string(), sessionId: z.string().optional(), name: z.string().optional(), data: z.unknown().optional() })
        .parse(JSON.parse(line)));
    expect(calls.filter(call => call.type === "extension_request")).toEqual([
      { type: "extension_request", sessionId: "rpc-private-route", name: "omo.task.list", data: { parent_session_id: "native-private-durable" } },
    ]);
  });
});

test.each([
  ["invalid", "tasks", { status: "malformed" }],
  ["oversize", "tasks", { status: "malformed" }],
  ["configured-unavailable", "tasks", unavailable("native_unavailable")],
  ["foreign-task", "tasks", owned],
] as const)("native runtime rejects invalid or unavailable task responses for %s", async (mode, section, outcome) => {
  await usingApp(mode, async ({ app, cwd }) => {
    const response = await fetch(await create(app, cwd));
    expect(response.status).toBe(200);
    const fields = z.object({ tasks: z.object({ status: z.string() }).passthrough() }).parse(await response.json());
    expect(fields[section]).toEqual(outcome);
    expect(JSON.stringify(fields)).not.toContain("PRIVATE-DO-NOT-RETURN");
  });
});

test.each([
  ["route-change", owned], ["identity-change", owned], ["path-change", owned], ["before-change", owned], ["stale-route", owned],
  ["legacy-route", unavailable("binding_unverified")], ["legacy-no-plugin", unavailable("unsupported")],
] as const)("native runtime %s fails closed across all sections", async (mode, outcome) => {
  await usingApp(mode, async ({ app, cwd, log }) => {
    const response = await fetch(await create(app, cwd));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(all(outcome));
    if (mode === "before-change" || mode === "legacy-route" || mode === "stale-route") {
      expect(await readFile(log, "utf8")).not.toContain("extension_request");
    }
  });
});

test("native runtime keeps empty lists distinct from unavailable and refuses unknown or inactive access", async () => {
  await usingApp("empty", async ({ app, cwd, log }) => {
    const unknown = new URL("/api/sessions/11111111-1111-4111-8111-111111111111/native-runtime", app.url);
    expect((await fetch(unknown)).status).toBe(404);
    expect(await Bun.file(log).exists()).toBe(false);
    const url = await create(app, cwd);
    expect(await (await fetch(url)).json()).toEqual({
      tasks: { status: "empty" },
    });
    const { token } = z.object({ token: z.string() }).parse(await (await fetch(new URL("/api/bootstrap", app.url))).json());
    const request = (path: URL, body: unknown) => fetch(path, {
      method: "POST", headers: { Origin: app.url.origin, "X-OmO-Token": token, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect((await request(url, { name: "omo.task.cancel" })).status).toBe(404);
    const archived = await request(new URL("actions", url), { action: "archive", enabled: true });
    expect(archived.status).toBe(200);
    const before = await readFile(log, "utf8");
    expect(await (await fetch(url)).json()).toEqual(all(unavailable("inactive")));
    expect(await readFile(log, "utf8")).toBe(before);
  });
});

test.each([
  ["current", { status: "ok", currentTodo: "Review changes", pendingTodo: 1 }],
  ["todo-zero", { status: "empty" }],
  ["empty", { status: "empty" }],
  ["todo-invalid", unavailable("malformed")],
  ["todo-budget", unavailable("incomplete")],
  ["tree-current", { status: "ok", currentTodo: "Paged Todo", pendingTodo: 0 }],
  ["todo-release", unavailable("ownership_changed")],
] as const)("workbench status distinguishes %s Todo without exposing the tree", async (mode, expected) => {
  await usingApp(mode, async ({ app, cwd, log }) => {
    const url = new URL("workbench-status?sessionId=foreign", await create(app, cwd));
    const before = (await readFile(log, "utf8")).length;
    expect((await fetch(url)).status).toBe(400);
    url.search = "";
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual(expected);
    const requests = (await readFile(log, "utf8")).slice(before).trim().split("\n")
      .map(line => z.object({ type: z.string() }).parse(JSON.parse(line)).type);
    expect(requests).toEqual(mode === "todo-release" ? ["get_state", "get_entries"] :
      mode === "tree-current" ? ["get_state", "get_entries", "get_entries", "get_state"] :
        ["get_state", "get_entries", "get_state"]);
  });
});

const treePage = z.object({
  nodes: z.array(z.strictObject({ id: z.string(), parentId: z.string().nullable(), type: z.string(),
    role: z.string().optional(), label: z.string().optional(), summary: z.string().optional() })),
  leafId: z.string().nullable(), nextCursor: z.string().optional(),
});
const older = (tree: URL, cursor: string) => new URL(`?cursor=${encodeURIComponent(cursor)}`, tree);

async function postAction(url: URL, body: unknown) {
  const { token } = z.object({ token: z.string() }).parse(await (await fetch(new URL("/api/bootstrap", url))).json());
  return fetch(new URL("actions", url), { method: "POST", headers: { Origin: url.origin,
    "X-OmO-Token": token, "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

test("details overview retains metrics without requesting history, runtime or queue text", async () => {
  await usingApp("tree-current", async ({ app, cwd, log }) => {
    const url = await create(app, cwd);
    const response = await fetch(new URL("details", url));
    expect(response.status).toBe(200);
    const overview = await response.json();
    expect(overview).not.toHaveProperty("tree");
    expect(overview).not.toHaveProperty("runtime");
    expect(overview).not.toHaveProperty("queue");
    expect(overview).toMatchObject({ stats: { totalMessages: 7, failures: 0 },
      sessionMemory: { status: "unavailable" } });
    expect(await readFile(log, "utf8")).not.toMatch(/"type":"(?:get_tree|get_entries|extension_request|get_pending_inputs)"/);
  });
});

test("tree pages cover append order without exposing message bodies, label metadata, or Native cursors", async () => {
  await usingApp("tree-current", async ({ app, cwd, log }) => {
    const url = new URL("tree", await create(app, cwd));
    const response = await fetch(url);
    expect(response.status).toBe(200);
    const receipt = await response.text();
    const newest = treePage.parse(JSON.parse(receipt));
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(newest.nodes.map(node => node.id)).toEqual(Array.from({ length: 40 }, (_, i) => `entry-${i + 5}`));
    expect(newest.nodes[0]).toMatchObject({ parentId: "entry-4", role: "assistant" });
    expect(newest.leafId).toBe("entry-42");
    expect(receipt).not.toContain("PRIVATE-DO-NOT-RETURN");
    expect(newest.nextCursor).not.toBe("entry-5");
    const cursor = z.string().parse(newest.nextCursor);
    const previous = treePage.parse(await (await fetch(older(url, cursor))).json());
    expect(previous.nodes.map(node => node.id)).toEqual(["entry-0", "entry-1", "entry-2", "entry-3", "entry-4"]);
    expect(previous.nodes[3]).toMatchObject({ parentId: "entry-1", type: "custom" });
    expect(previous.leafId).toBe("entry-42");
    expect(previous.nextCursor).toBeUndefined();
    expect(JSON.stringify(previous)).not.toContain("Paged Todo");
    const calls = (await readFile(log, "utf8")).split("\n").filter(line => line.includes('"type":"get_entries"'))
      .map(line => z.object({ tail: z.number(), maxBytes: z.number(), before: z.string().optional() }).parse(JSON.parse(line)));
    expect(calls).toEqual([{ tail: 40, maxBytes: 262144 }, { tail: 40, maxBytes: 262144, before: "entry-5" }]);
    expect(await readFile(log, "utf8")).not.toContain('"type":"get_tree"');
  });
});

test("tree singleton over the Native soft byte limit remains a bounded preview", async () => {
  await usingApp("tree-giant", async ({ app, cwd }) => {
    const response = await fetch(new URL("tree", await create(app, cwd)));
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body.length).toBeLessThan(512);
    expect(body).not.toContain("PRIVATE-DO-NOT-RETURN");
    expect(treePage.parse(JSON.parse(body)).nodes.map(node => node.id)).toEqual(["entry-44"]);
  });
});

test.each(["tree-bad-id", "tree-bad-next"])("tree rejects malformed Native page %s", async mode => {
  await usingApp(mode, async ({ app, cwd }) => {
    expect((await fetch(new URL("tree", await create(app, cwd)))).status).toBe(502);
  });
});

test.each([
  ["tree-repeat", 502], ["tree-cross-duplicate", 502], ["tree-replaced", 409], ["tree-leaf-changed", 409],
] as const)("tree continuation fails closed on %s", async (mode, status) => {
  await usingApp(mode, async ({ app, cwd }) => {
    const url = new URL("tree", await create(app, cwd));
    const { nextCursor } = treePage.parse(await (await fetch(url)).json());
    const response = await fetch(older(url, z.string().parse(nextCursor)));
    expect(response.status).toBe(status);
    if (status === 409) expect(await response.clone().json()).toMatchObject({ code: "tree_stale" });
    expect(await response.text()).not.toContain("entry-10");
  });
});

test("tree rejects malformed selectors, same-host foreign sessions, foreign hosts and a rebound workspace", async () => {
  await usingApp("tree-current", async ({ app, cwd, log }) => {
    const url = new URL("tree", await create(app, cwd));
    const before = await readFile(log, "utf8");
    for (const query of ["?cursor=", "?cursor=../x", "?cursor=a&cursor=b", "?limit=10", "?cursor=a&sessionId=foreign"]) {
      expect((await fetch(new URL(query, url))).status).toBe(400);
    }
    expect(await readFile(log, "utf8")).toBe(before);
    const cursor = z.string().parse(treePage.parse(await (await fetch(url)).json()).nextCursor);
    await usingApp("tree-current", async other => {
      const foreign = new URL("tree", await create(other.app, other.cwd));
      expect((await fetch(older(foreign, cursor))).status).toBe(409);
    });
    const sibling = new URL("tree", await create(app, cwd));
    expect((await fetch(older(sibling, cursor))).status).toBe(409);
    await rename(cwd, `${cwd}-original`);
    await mkdir(cwd);
    const beforeSwap = await readFile(log, "utf8");
    expect((await fetch(older(url, cursor))).status).toBe(403);
    expect(await readFile(log, "utf8")).toBe(beforeSwap);
  });
});

test("navigate compares expected leaf, invalidates cursors, and reads legacy leaf independently of append order", async () => {
  await usingApp("tree-current", async ({ app, cwd, log }) => {
    const url = new URL("tree", await create(app, cwd));
    const cursor = z.string().parse(treePage.parse(await (await fetch(url)).json()).nextCursor);
    expect((await postAction(url, { action: "navigate", targetId: "entry-1", expectedLeafId: "entry-44" })).status).toBe(409);
    const explicit = await postAction(url, { action: "navigate", targetId: "entry-1", expectedLeafId: "entry-42" });
    expect(explicit.status).toBe(200);
    expect(await explicit.json()).toMatchObject({ result: { leafId: "entry-1" } });
    expect((await fetch(older(url, cursor))).status).toBe(409);
    const legacy = await postAction(url, { action: "navigate", targetId: "entry-42" });
    expect(legacy.status).toBe(200);
    const requests = (await readFile(log, "utf8")).trim().split("\n").map(line => z.object({
      type: z.string(), tail: z.number().optional(), expectedLeafId: z.string().optional(),
    }).parse(JSON.parse(line)));
    expect(requests.filter(call => call.type === "get_entries").map(call => call.tail)).toEqual([40, 1]);
    expect(requests.filter(call => call.type === "navigate_tree").map(call => call.expectedLeafId)).toEqual(["entry-44", "entry-42", "entry-1"]);
    expect(requests.some(call => call.type === "get_tree" || call.type === "prompt")).toBe(false);
    expect((await fetch(older(url, cursor))).status).toBe(409);
  });
});

test("navigate never writes for a pending question or a supplied foreign route", async () => {
  await usingApp("tree-busy", async ({ app, cwd, log }) => {
    const url = await create(app, cwd);
    expect((await postAction(url, { action: "navigate", targetId: "entry-1", expectedLeafId: "entry-42",
      sessionId: "foreign" })).status).toBe(400);
    expect((await postAction(url, { action: "navigate", targetId: "entry-1", expectedLeafId: "entry-42" })).status).toBe(409);
    expect(await readFile(log, "utf8")).not.toContain('"type":"navigate_tree"');
  });
});

test("explicit navigation evicts transcript cursors without rereading the old branch", async () => {
  await usingApp("tree-transcript", async ({ app, cwd, log }) => {
    const session = await create(app, cwd);
    const path = new URL(session.href.replace(/\/native-runtime$/u, ""));
    const initial = await (await fetch(path)).json();
    expect(initial.messages.at(-1).content).toBe("active leaf entry-42");
    expect((await postAction(session, { action: "navigate", targetId: "entry-1", expectedLeafId: "entry-42" })).status).toBe(200);
    const stale = new URL("transcript", session);
    stale.searchParams.set("cursor", initial.page.olderCursor);
    expect((await fetch(stale)).status).toBe(409);
    const current = await (await fetch(path)).json();
    expect(current.messages.at(-1).content).toBe("active leaf entry-1");
    expect(current.page.id).not.toBe(initial.page.id);
    const requests: { type: string }[] = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(requests.filter(call => call.type === "get_messages")).toHaveLength(2);
    expect(requests.some(call => call.type === "get_tree" || call.type === "get_snapshot")).toBe(false);
  });
});

test("navigate forwards an explicit null expected leaf rather than substituting an appended id", async () => {
  await usingApp("tree-null-leaf", async ({ app, cwd, log }) => {
    const response = await postAction(await create(app, cwd), { action: "navigate", targetId: "entry-1", expectedLeafId: null });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ result: { leafId: "entry-1" } });
    expect(await readFile(log, "utf8")).not.toContain('"type":"get_entries"');
  });
});

test.each([
  ["tree-current", { status: "ok", leafId: "entry-42", todo: { status: "ok", phases: [
    { name: "Checks", tasks: [{ content: "Paged Todo", status: "in_progress" }] },
  ] }, memory: { status: "ok", gate: { status: "skipped", consecutiveFailures: 1, candidateCount: 2 } } }, 2],
  ["tree-null-leaf", { status: "ok", leafId: null, todo: { status: "none" }, memory: { status: "none" } }, 2],
  ["tree-budget", unavailable("incomplete"), 4],
  ["tree-giant", unavailable("incomplete"), 1],
  ["tree-cross-duplicate", unavailable("malformed"), 2],
  ["tree-cycle", unavailable("malformed"), 2],
  ["tree-replaced", unavailable("ownership_changed"), 2],
  ["tree-leaf-changed", unavailable("ownership_changed"), 2],
  ["tree-unsupported", unavailable("unsupported"), 1],
] as const)("branch runtime %s requires complete bounded ancestry and no get_tree fallback", async (mode, expected, count) => {
  await usingApp(mode, async ({ app, cwd, log }) => {
    const url = new URL("branch-runtime", await create(app, cwd));
    expect((await fetch(new URL("?tail=400", url))).status).toBe(400);
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(expected);
    const trace = await readFile(log, "utf8");
    expect(trace).not.toContain('"type":"get_tree"');
    expect(trace.match(/"type":"get_entries"/g)).toHaveLength(count);
  });
});

test("current Todo stops at the newest visible list; history is bounded, deduped and branch-local", async () => {
  await usingApp("tree-todo-snapshots", async ({ app, cwd, log }) => {
    const base = await create(app, cwd);
    const current = new URL("branch-runtime?scope=todo", base);
    const history = new URL("todo-history", base);
    const calls = async () => (await readFile(log, "utf8")).match(/"type":"get_entries"/g)?.length ?? 0;
    expect(await (await fetch(current)).json()).toEqual({
      status: "ok", leafId: "entry-200", todo: { status: "ok", phases: [{ name: "Checks", tasks: [
        { content: "Current item", status: "in_progress" }, { content: "Done item", status: "completed" },
      ] }] },
    });
    expect(await calls()).toBe(1);
    expect(await (await fetch(history)).json()).toEqual({ status: "ok", leafId: "entry-200", limitReached: true, snapshots: [
      { phases: [{ name: "Checks", tasks: [{ content: "Closed item", status: "completed" }] }] },
    ] });
    expect(await calls()).toBe(5);
    expect((await postAction(base, { action: "navigate", targetId: "entry-198", expectedLeafId: "entry-200" })).status).toBe(200);
    expect(await (await fetch(current)).json()).toEqual({ status: "ok", leafId: "entry-198", todo: { status: "none" } });
    expect(await (await fetch(history)).json()).toMatchObject({ leafId: "entry-198", snapshots: [
      { phases: [{ name: "Checks", tasks: [{ content: "Closed item", status: "completed" }] }] },
    ] });
    expect((await postAction(base, { action: "navigate", targetId: "entry-199", expectedLeafId: "entry-198" })).status).toBe(200);
    expect(await (await fetch(current)).json()).toEqual({ status: "ok", leafId: "entry-199", todo: { status: "none" } });
  });
});

test.each([
  ["select-task-unavailable", unavailable("native_unavailable")],
  ["select-task-foreign", owned],
  ["select-task-duplicate", { status: "malformed" }],
  ["select-task-truncated", { status: "ok", omittedCount: 4 }],
] as const)("task membership stays isolated when identity is incomplete or unproven (%s)", async (mode, expected) => {
  await usingApp(mode, async ({ app, cwd }) => {
    const body = await (await fetch(await create(app, cwd))).json();
    expect(body).toMatchObject({ tasks: expected });
    expect(JSON.stringify(body)).not.toContain("PRIVATE-DO-NOT-RETURN");
  });
});

test("task output keeps a genuine allowlisted tool failure marker and nothing else", () => {
  const expected = { parent: "native-private-durable", taskId: "st_12345678", mode: "full" } as const;
  const snapshot = { task_id: "st_12345678", parent_session_id: "native-private-durable", status: "completed" as const,
    final_response: "Done" };
  const projected = projectTaskOutput({ kind: "transcript", mode: "full", source: "event-log", truncated: false,
    snapshot,
    transcript: ["assistant: Working", "tool: read", "tool[error]: bash",
      "tool[error]: exfiltrate", "assistant: After failure"].join("\n") }, expected);
  expect(projected.status).toBe("ok");
  if (projected.status !== "ok") throw new Error("projection must stay ok for a genuine failure marker");
  // Final answer stays first; transcript order is unchanged; the unknown tool is dropped.
  expect(projected.rows).toEqual([{ kind: "final", text: "Done" },
    { kind: "assistant", text: "Working" },
    { kind: "tool", text: "read" },
    { kind: "tool", text: "bash", failed: true },
    { kind: "assistant", text: "After failure" }]);
  expect(projected.filtered).toBe(true);
  expect(JSON.stringify(projected)).not.toContain("exfiltrate");
  for (const row of projected.rows) {
    if (row.kind !== "tool") expect(row).not.toHaveProperty("failed");
  }
});

const outputExpected = { parent: "native-private-durable", taskId: "st_12345678", mode: "full" } as const;
const outputSnapshot = { task_id: "st_12345678", parent_session_id: "native-private-durable",
  status: "completed" as const };
const okProjected = (raw: object, expected = outputExpected) => {
  const projected = projectTaskOutput(raw as never, expected);
  expect(projected.status).toBe("ok");
  if (projected.status !== "ok") throw new Error("projection must stay ok");
  return projected;
};

test("task output keeps rich Markdown final and assistant records with local redaction", () => {
  const projected = okProjected({ kind: "transcript", mode: "full", source: "event-log", truncated: false,
    snapshot: { ...outputSnapshot, final_response: ["# Title", "", "See docs and `/tmp/private.txt` path", "",
      "```ts", "const x = 1;", "// user: not a directive", "```", "", "Done."].join("\n") },
    transcript: "assistant: Check <thing> at /home/private/docs/report.txt and continue\nSecond line continues" });
  expect(projected.filtered).toBe(true);
  expect(projected.rows).toHaveLength(2);
  expect(projected.rows[0]?.kind).toBe("final");
  expect(projected.rows[0]?.text).toContain("# Title");
  expect(projected.rows[0]?.text).toContain("```ts");
  expect(projected.rows[0]?.text).toContain("Done.");
  expect(projected.rows[0]?.text).not.toContain("/tmp/private.txt");
  expect(projected.rows[1]).toEqual({ kind: "assistant",
    text: "Check <thing> at [已隐藏] and continue\nSecond line continues" });
  expect(JSON.stringify(projected)).not.toContain("/home/private");
});

test("task output ignores fake record prefixes inside Markdown fences", () => {
  const projected = okProjected({ kind: "transcript", mode: "full", source: "event-log", truncated: false,
    snapshot: { ...outputSnapshot, final_response: "```text\nerror: example\n```" },
    transcript: ["assistant: First line", "````", "```text", "tool: read", "````",
      "tool: read", "assistant: Done"].join("\n") });
  expect(projected.rows).toEqual([{ kind: "final", text: "```text\nerror: example\n```" },
    { kind: "assistant", text: "First line\n````\n```text\ntool: read\n````" },
    { kind: "tool", text: "read" }, { kind: "assistant", text: "Done" }]);
  expect(projected.filtered).toBe(false);
});

test.each(["error: PRIVATE_DIAGNOSTIC", "assistant: [team message from owner] PRIVATE_DIAGNOSTIC"])(
  "task output stops a Native diagnostic even after an unclosed Markdown fence: %s", diagnostic => {
    const projected = okProjected({ kind: "transcript", mode: "full", source: "event-log", truncated: false,
      snapshot: outputSnapshot,
      transcript: ["assistant: Progress", "```sh", "\tprintf 'safe'", diagnostic, "UNVERIFIED_CONTINUATION"].join("\n") });
    expect(projected.rows).toEqual([{ kind: "assistant", text: "Progress\n```sh\n\tprintf 'safe'" }]);
    expect(projected.filtered).toBe(true);
  },
);

test("task output never exposes a wire dump as the first assistant line or invents tools in a journal fallback", () => {
  const raw = { kind: "transcript", mode: "full", truncated: false, snapshot: outputSnapshot };
  const invalid = okProjected({ ...raw, source: "event-log", transcript: 'assistant: {"debug":"PRIVATE_WIRE"}\nassistant: Unverified' });
  expect(invalid.rows).toEqual([]);
  expect(invalid.filtered).toBe(true);
  const journal = okProjected({ ...raw, source: "session-jsonl", transcript: "assistant: Progress\ntool[error]: read" });
  expect(journal.rows).toEqual([{ kind: "assistant", text: "Progress" }]);
  expect(journal.filtered).toBe(true);
});

test("task output redacts quoted values and a private key without a closing header", () => {
  const projected = okProjected({ kind: "transcript", mode: "full", source: "none", truncated: false, transcript: "",
    snapshot: { ...outputSnapshot, final_response: [
      'Use password="PRIVATE_VALUE FIRST LAST" and file=/home/fixture/private.jsonl.',
      "Public conclusion.", "-----BEGIN PRIVATE KEY-----", "ENCODED_PRIVATE_MATERIAL",
    ].join("\n") } });
  expect(projected.rows).toEqual([{ kind: "final", text:
    "Use password=[已隐藏] and file=[已隐藏]\nPublic conclusion.\n[已隐藏]" }]);
  expect(projected.filtered).toBe(true);
});

test("live task previews mask quoted credentials and partial keys before they finish streaming", () => {
  const text = (value: string) => redactInline(value).text;
  for (const prefix of ['{"token":"', "export TEST_API_KEY='", 'curl --password "', 'Authorization: Basic ', "Bearer "]) {
    for (let end = 1; end <= 8; end++) expect(text(prefix + "SECRETVX".slice(0, end))).toEndWith("[已隐藏]");
  }
  for (const prefix of ["sk-proj-", "ghp_", "github_pat_", "xoxb-", "AKIA"]) {
    expect(text("result " + prefix + "Q")).toBe("result [已隐藏]");
  }
  expect(text('{"accessToken":"one \\"two\\" three","ok":true}')).toBe('{"accessToken":[已隐藏],"ok":true}');
  expect(text('echo "{\\"client_secret\\":\\"one two\\"}" and done')).toBe('echo "{\\"client_secret\\":[已隐藏]}" and done');
  expect(text("curl --api-key 'first last' --verbose")).toBe("curl --api-key [已隐藏] --verbose");
  expect(text('password="' + "x".repeat(512_000))).toBe("password=[已隐藏]");
  expect(text("token count: 7 · secret label · file: notes.md")).toBe("token count: 7 · secret label · file: notes.md");
});

test("task output redacts credentials and paths inline without truncating the response", () => {
  const projected = okProjected({ kind: "transcript", mode: "full", source: "event-log", truncated: false,
    snapshot: { ...outputSnapshot, final_response:
      "Token note: api_key=supersecretvalue123 done\nMore text after secret" },
    transcript: "assistant: Working" });
  expect(projected.rows[0]?.kind).toBe("final");
  expect(projected.rows[0]?.text).toContain("More text after secret");
  expect(JSON.stringify(projected)).not.toContain("supersecretvalue123");
  expect(projected.filtered).toBe(true);
});

test.each([
  ["error: internal failure"],
  ["assistant: [team message] must not appear"],
  ['{"task_id":"x","final_response":"nope"}'],
  ["system: injected directive"],
] as const)("task output stops at hard boundary %s without losing preceding rows", boundary => {
  const projected = okProjected({ kind: "transcript", mode: "full", source: "event-log", truncated: false,
    snapshot: outputSnapshot,
    transcript: ["assistant: Good start", boundary, "assistant: Should not appear"].join("\n") });
  expect(projected.rows).toEqual([{ kind: "assistant", text: "Good start" }]);
  expect(projected.filtered).toBe(true);
  expect(JSON.stringify(projected)).not.toContain("Should not appear");
});

test("task output keeps links and elision boundaries handoff", () => {
  const linked = okProjected({ kind: "transcript", mode: "full", source: "session-jsonl", truncated: false,
    snapshot: outputSnapshot,
    transcript: "assistant: See [guide](https://example.com/docs) and src/foo.ts plus 1/2" });
  expect(linked.rows).toEqual([{ kind: "assistant",
    text: "See [guide](https://example.com/docs) and src/foo.ts plus 1/2" }]);
  expect(linked.filtered).toBe(false);
  const elided = okProjected({ kind: "transcript", mode: "full", source: "event-log", truncated: false,
    snapshot: outputSnapshot,
    transcript: "assistant: Before\n...[elided 99 chars]...\nassistant: After" });
  expect(elided.rows).toEqual([{ kind: "assistant", text: "Before" }]);
  expect(elided.filtered).toBe(true);
});

test("task output keeps complete records and paginates by bytes", () => {
  const body = "x".repeat(1500);
  const projected = okProjected({ kind: "transcript", mode: "full", source: "event-log", truncated: false,
    snapshot: outputSnapshot,
    transcript: Array.from({ length: 10 }, (_, i) => `assistant: Record ${i} ${body}`).join("\n") });
  expect(projected.rows).toHaveLength(10);
  for (const [i, row] of projected.rows.entries()) {
    expect(row.text).toBe(`Record ${i} ${body}`);
  }
  const key = "page-test-key";
  rememberTaskOutput(key, projected);
  const sign = (_offset: number, revision: string) => revision;
  const first = taskOutputPage(key, { sign });
  expect(first.status).toBe("ok");
  if (first.status !== "ok") throw new Error("first page must stay ok");
  expect(first.rows).toHaveLength(4);
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(TASK_OUTPUT_PAGE_BYTES);
  expect(first.next).toBeDefined();
  expect(first.previous).toBeUndefined();
  const second = taskOutputPage(key, { cursor: first.next, sign });
  expect(second.status).toBe("ok");
  if (second.status !== "ok") throw new Error("second page must stay ok");
  expect(second.previous).toBeDefined();
  expect(taskOutputPage(key, { cursor: second.previous, sign })).toEqual(first);
  expect(taskOutputPage(key, { cursor: `5.${"0".repeat(64)}`, sign })).toEqual({ status: "stale" });
});

test("task output keeps long fenced code renderable across bounded rows", () => {
  const lines = Array.from({ length: 85 }, (_, i) => `console.log("验证第 ${i + 1} 行 Markdown 输出");`);
  const projected = okProjected({ kind: "transcript", mode: "full", source: "none", truncated: false, transcript: "",
    snapshot: { ...outputSnapshot, final_response: ["```js", ...lines, "```"].join("\n") } });
  const restored = projected.rows.flatMap(row => {
    const parts = row.text.split("\n");
    expect(parts[0]).toBe("```js");
    expect(parts.at(-1)).toBe("```");
    return parts.slice(1, -1);
  });
  expect(restored).toEqual(lines);
  expect(projected.rows.every(row => Buffer.byteLength(row.text) <= 2048)).toBe(true);
});
