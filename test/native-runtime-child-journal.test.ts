import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { appendFile, chmod, link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  projectChildMessage,
  readChildTranscriptPage,
  resolveTaskJournalPath,
  resolveNativeAbsolutePath,
} from "../src/native-runtime-child-journal.ts";
import { taskDirectory } from "../src/orchestration/history.ts";
import { startApp } from "../src/server.ts";

const parent = "01a209d5-0ee0-7a6d-b10b-04a959e9d296";
const child = "01a236b4-0e75-7d23-9cd2-1e18ca157de0";
const taskId = "st_01a236b4";
const time = Date.parse("2026-12-02T12:21:39.573Z");

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function scratch(prefix: string): Promise<string> {
  const parentDir = join(homedir(), ".cache");
  await mkdir(parentDir, { recursive: true });
  const dir = await realpath(await mkdtemp(join(parentDir, prefix)));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function sign(secret: string) {
  return (offset: number, identity: string) =>
    createHmac("sha256", secret).update(`${offset}\0${identity}`).digest("hex");
}

function journalLines(sessionCwd: string) {
  return [
    { type: "session", version: 3, id: child, timestamp: "2026-12-02T12:21:39.573Z", cwd: sessionCwd,
      spawnedBy: { parentSessionId: parent, rootSessionId: parent, taskId } },
    { type: "model_change", id: "b1e23839", parentId: null, timestamp: "2026-12-02T12:21:40.890Z",
      provider: "magpie", modelId: "nekoccapi/muse-ember-1.0" },
    { type: "message", id: "b24e2652", parentId: null, timestamp: "2026-12-02T12:21:40.000Z",
      message: { role: "user", timestamp: time, content: [{ type: "text", text: "Fix it at /home/private/secret.txt sk-proj-1234567890abcdef" }] } },
    { type: "message", id: "8e2822ec", parentId: "b24e2652", timestamp: "2026-12-02T12:21:41.000Z",
      message: { role: "assistant", timestamp: time + 1, provider: "magpie", model: "nekoccapi/muse-ember-1.0",
        stopReason: "error", errorMessage: "server_error: NekoCCApi: PRIVATE_DIAGNOSTIC",
        content: [
          { type: "text", text: "First progress" },
          { type: "thinking", thinking: "PRIVATE_THINKING" },
          { type: "toolCall", id: "call_1", name: "read", arguments: { path: "/home/private/file.ts", note: "api_key=supersecret123456" } },
        ] } },
    { type: "message", id: "cebab2f5", parentId: "8e2822ec", timestamp: "2026-12-02T12:21:42.000Z",
      message: { role: "toolResult", timestamp: time + 2, toolCallId: "call_1", toolName: "read",
        content: [{ type: "text", text: "File contents" }], isError: false, details: { secret: "tool-details-private" } } },
    { type: "custom", customType: "permission_mode", id: "0ae026cd", parentId: "cebab2f5",
      timestamp: "2026-12-02T12:21:43.000Z", data: { preset: "PRIVATE_CUSTOM" } },
    { type: "custom_message", customType: "internal.usage", display: false, id: "1bd94b57",
      parentId: "cebab2f5", timestamp: "2026-12-02T12:21:44.000Z", content: "PRIVATE_INTERNAL_TASK" },
    { type: "message", id: "aftererr01", parentId: "cebab2f5", timestamp: "2026-12-02T12:21:45.000Z",
      message: { role: "assistant", timestamp: time + 3, content: [{ type: "text", text: "After diagnostic" }], stopReason: "stop" } },
  ];
}

async function fixture(root: string, lines?: unknown[], cwd = join(root, "workspace")) {
  await mkdir(cwd, { recursive: true });
  const taskDir = taskDirectory(root, cwd, parent);
  await mkdir(taskDir, { recursive: true, mode: 0o700 });
  const journalPath = join(taskDir, taskId + ".events.jsonl");
  const payload = lines ?? journalLines(cwd);
  await writeFile(journalPath, payload.map(line => JSON.stringify(line)).join("\n") + "\n", { mode: 0o600 });
  return { taskDir, cwd, journalPath };
}

test("child journal projects structured messages with redaction and continued parsing", async () => {
  const root = await scratch("workbench-journal-");
  const { taskDir, cwd } = await fixture(root);
  const page = await readChildTranscriptPage({
    taskDir, cwd, parentSessionId: parent, taskId, taskStatus: "completed",
    sign: sign("s1"), verifyWorkspace: async () => undefined,
  });
  expect(page.status).toBe("ok");
  if (page.status !== "ok") throw new Error("expected ok");
  expect(page.source).toBe("journal");
  expect(page.coverage).toBe("full");
  // Only user/assistant/toolResult survive; diagnostic does not stop parsing.
  expect(page.messages.map((m: any) => m.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
  const text = JSON.stringify(page);
  expect(text).not.toContain("PRIVATE_THINKING");
  expect(text).not.toContain("PRIVATE_DIAGNOSTIC");
  expect(text).not.toContain("PRIVATE_CUSTOM");
  expect(text).not.toContain("PRIVATE_INTERNAL_TASK");
  expect(text).not.toContain("/home/private");
  expect(text).not.toContain("supersecret");
  expect(text).not.toContain("tool-details-private");
  expect(text).not.toContain("magpie");
  expect(text).not.toContain("errorMessage");
  expect(page.messages[1]?.content).toContainEqual(
    expect.objectContaining({ type: "toolCall", name: "read" }));
  const toolCall = (page.messages[1]?.content as any[]).find((b: any) => b.type === "toolCall");
  expect(JSON.stringify(toolCall.arguments)).not.toContain("/home/private");
  expect(JSON.stringify(toolCall.arguments)).not.toContain("supersecret123456");
  expect(text).toContain("[已隐藏]");
  expect(page.filtered).toBe(true);
});

test("projectChildMessage strips thinking, diagnostics and provider metadata", () => {
  const { row, filtered } = projectChildMessage({
    role: "assistant", timestamp: time, provider: "magpie", model: "secret-model",
    errorMessage: "PRIVATE_DIAGNOSTIC", usage: { input: 1 },
    content: [
      { type: "text", text: "Visible /tmp/secret.txt" },
      { type: "thinking", thinking: "PRIVATE_THINKING" },
    ],
  });
  expect(row?.role).toBe("assistant");
  expect(JSON.stringify(row)).not.toContain("PRIVATE_THINKING");
  expect(JSON.stringify(row)).not.toContain("/tmp/secret.txt");
  expect(row).not.toHaveProperty("provider");
  expect(row).not.toHaveProperty("model");
  expect(row).not.toHaveProperty("errorMessage");
  expect(filtered).toBe(true);
  expect(projectChildMessage({ role: "custom", display: true, content: "PRIVATE_CUSTOM" }).row).toBeUndefined();
});

test("child journal redacts sensitive argument keys, including nested", () => {
  const { row, filtered } = projectChildMessage({
    role: "assistant", timestamp: time,
    content: [{ type: "toolCall", id: "call_n", name: "write", arguments: {
      path: "relative/file.ts", note: "keep-me",
      password: "some pass", Token: "opaque", api_key: "k", ACCESS_TOKEN: "t",
      nested: { secret: "deep", userPassword: "deep2", normal: "keep-deep" },
      list: [{ token: "in-list", ok: 1 }],
      author: "keep-author",
    } }],
  });
  expect(filtered).toBe(true);
  const args = ((row?.content as any[]).find((b: any) => b.type === "toolCall").arguments);
  expect(args.password).toBe("[已隐藏]");
  expect(args.Token).toBe("[已隐藏]");
  expect(args.api_key).toBe("[已隐藏]");
  expect(args.ACCESS_TOKEN).toBe("[已隐藏]");
  expect(args.nested.secret).toBe("[已隐藏]");
  expect(args.nested.userPassword).toBe("[已隐藏]");
  expect(args.nested.normal).toBe("keep-deep");
  expect(args.list[0].token).toBe("[已隐藏]");
  expect(args.list[0].ok).toBe(1);
  expect(args.note).toBe("keep-me");
  expect(args.path).toBe("relative/file.ts");
  expect(args.author).toBe("keep-author");
  const json = JSON.stringify(row);
  expect(json).not.toContain("some pass");
  expect(json).not.toContain("opaque");
  // __proto__ must stay an own property, never pollute the prototype.
  const hostile = projectChildMessage({
    role: "assistant", timestamp: time,
    content: [{ type: "toolCall", id: "call_p", name: "read", arguments: JSON.parse('{"__proto__":{"polluted":true},"note":"safe"}') }],
  });
  expect((hostile.row?.content as any[])[0].arguments.note).toBe("safe");
  expect(({} as any).polluted).toBeUndefined();
  expect(Object.prototype).not.toHaveProperty("polluted");
  expect(Object.getPrototypeOf((hostile.row?.content as any[])[0].arguments)).toBe(Object.prototype);
  expect(Object.hasOwn((hostile.row?.content as any[])[0].arguments, "__proto__")).toBe(true);
});

test("child journal paging is bounded, grows, and stales on truncation/replacement", async () => {
  const root = await scratch("workbench-journal-");
  const cwd = join(root, "workspace");
  const header = journalLines(cwd)[0];
  const lines: any[] = [header];
  for (let i = 0; i < 90; i++) {
    lines.push({ type: "message", id: `m${i}`, parentId: null, timestamp: `2026-12-02T12:21:4${i % 10}.000Z`,
      message: { role: i % 2 === 0 ? "assistant" : "toolResult", timestamp: time + i,
        toolCallId: `call_${i}`, toolName: "read",
        content: [{ type: "text", text: `Line ${i} ${"x".repeat(120)}` }] } });
  }
  const { taskDir, journalPath } = await fixture(root, lines, cwd);
  const first = await readChildTranscriptPage({
    taskDir, cwd, parentSessionId: parent, taskId, taskStatus: "running",
    sign: sign("s1"),
  });
  expect(first.status).toBe("ok");
  if (first.status !== "ok") throw new Error("first must be ok");
  expect(first.messages.length).toBeGreaterThan(0);
  expect(first.messages.length).toBeLessThanOrEqual(40);
  expect(first.next).toBeDefined();
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(256 * 1024);

  // Growing: append while holding the cursor.
  const fresh = { type: "message", id: "appended", parentId: null, timestamp: "2026-12-02T12:22:00.000Z",
    message: { role: "assistant", timestamp: time + 999, content: [{ type: "text", text: "Appended line" }] } };
  await appendFile(journalPath, JSON.stringify(fresh) + "\n");
  const second = await readChildTranscriptPage({
    taskDir, cwd, parentSessionId: parent, taskId, taskStatus: "running",
    cursor: first.next, sign: sign("s1"),
  });
  expect(second.status).toBe("ok");
  if (second.status !== "ok") throw new Error("second must survive growth");
  expect(second.messages.map((m: any) => JSON.stringify(m)).join("\n")).not.toContain("Line 0");

  // Foreign cursor from another binding never validates.
  const foreign = await readChildTranscriptPage({
    taskDir, cwd, parentSessionId: parent, taskId, taskStatus: "running",
    cursor: first.next, sign: sign("other-binding"),
  });
  expect(foreign).toEqual({ status: "stale" });

  // Truncation below the cursor invalidates it.
  const nextOffset = Number((first.next as string).split(".", 1)[0]);
  await truncate(journalPath, Math.max(0, nextOffset - 100));
  const truncated = await readChildTranscriptPage({
    taskDir, cwd, parentSessionId: parent, taskId, taskStatus: "running",
    cursor: first.next, sign: sign("s1"),
  });
  expect(truncated).toEqual({ status: "stale" });

  // Replacement (new inode) invalidates cursors from the old generation.
  const replacement = [header,
    { type: "message", id: "new1", parentId: null, timestamp: "2026-12-02T12:23:00.000Z",
      message: { role: "assistant", timestamp: time + 1000, content: [{ type: "text", text: "Replacement" }] } }];
  const tmpPath = join(dirname(journalPath), "replacement.jsonl");
  await writeFile(tmpPath, replacement.map(l => JSON.stringify(l)).join("\n") + "\n", { mode: 0o600 });
  await rename(tmpPath, journalPath);
  const replaced = await readChildTranscriptPage({
    taskDir, cwd, parentSessionId: parent, taskId, taskStatus: "running",
    cursor: first.next, sign: sign("s1"),
  });
  expect(replaced).toEqual({ status: "stale" });
});

test("child journal first page ignores corruption beyond the page window", async () => {
  const root = await scratch("workbench-journal-");
  const cwd = join(root, "workspace");
  const header = journalLines(cwd)[0];
  const early: any[] = [header];
  for (let i = 0; i < 10; i++) {
    early.push({ type: "message", id: `e${i}`, parentId: null, timestamp: "2026-12-02T12:21:40.000Z",
      message: { role: "assistant", timestamp: time + i, content: [{ type: "text", text: `Early ${i}` }] } });
  }
  const { taskDir, journalPath } = await fixture(root, early, cwd);
  await appendFile(journalPath, "NOT_JSON_GARBAGE\n".repeat(5000));
  const page = await readChildTranscriptPage({
    taskDir, cwd, parentSessionId: parent, taskId, taskStatus: "completed", sign: sign("s1"),
  });
  expect(page.status).toBe("ok");
  if (page.status !== "ok") throw new Error("first page must ignore tail garbage");
  expect(page.messages.map((m: any) => JSON.stringify(m)).join("\n")).toContain("Early 0");
});

test("child journal scan bound stops skipped data from monopolizing one request", async () => {
  const root = await scratch("workbench-journal-");
  const cwd = join(root, "workspace");
  const header = journalLines(cwd)[0];
  const lines: any[] = [header];
  for (let i = 0; i < 10000; i++) {
    lines.push({ type: "custom", customType: "noise", id: `c${i}`, parentId: null,
      timestamp: "2026-12-02T12:21:40.000Z", data: { payload: "x".repeat(120) } });
  }
  for (let i = 0; i < 5; i++) {
    lines.push({ type: "message", id: `tail${i}`, parentId: null, timestamp: "2026-12-02T12:21:40.000Z",
      message: { role: "assistant", timestamp: time + i, content: [{ type: "text", text: `Tail ${i}` }] } });
  }
  const { taskDir } = await fixture(root, lines, cwd);
  const first = await readChildTranscriptPage({
    taskDir, cwd, parentSessionId: parent, taskId, taskStatus: "completed", sign: sign("s1"),
  });
  expect(first.status).toBe("ok");
  if (first.status !== "ok") throw new Error("scan-bound page must be ok");
  // Bounded: first page cannot reach the assistants after ~10000 skips.
  expect(first.messages).toEqual([]);
  expect(first.next).toBeDefined();
  expect(first.next).not.toContain("Tail");
  // Byte progress on every scan-bound page, eventually reaching the tail.
  const offsets = [Number((first.next as string).split(".", 1)[0])];
  let cursor = first.next as string;
  let found = false;
  for (let step = 0; step < 6; step++) {
    const page = await readChildTranscriptPage({
      taskDir, cwd, parentSessionId: parent, taskId, taskStatus: "completed",
      cursor, sign: sign("s1"),
    });
    expect(page.status).toBe("ok");
    if (page.status !== "ok") throw new Error("scan paging must stay ok");
    if (page.messages.some((m: any) => JSON.stringify(m).includes("Tail"))) { found = true; break; }
    if (page.next === undefined) break;
    const nextOffset = Number(page.next.split(".", 1)[0]);
    expect(nextOffset).toBeGreaterThan(offsets.at(-1) as number);
    offsets.push(nextOffset);
    cursor = page.next;
  }
  expect(found).toBe(true);
});

test("a signed tail follows newly completed rows without replaying the journal", async () => {
  const root = await scratch("workbench-journal-");
  const { taskDir, cwd, journalPath } = await fixture(root);
  const scope = { taskDir, cwd, parentSessionId: parent, taskId, taskStatus: "running", sign: sign("s1") };
  const first = await readChildTranscriptPage(scope);
  if (first.status !== "ok" || !first.tail) throw new Error("missing journal tail");
  expect(first.next).toBeUndefined();
  await appendFile(journalPath, JSON.stringify({ type: "message", message: { role: "assistant", content: "new reply" } }));
  const partial = await readChildTranscriptPage({ ...scope, cursor: first.tail });
  expect(partial).toMatchObject({ status: "ok", messages: [], tail: first.tail });
  await appendFile(journalPath, "\n");
  const last = await readChildTranscriptPage({ ...scope, cursor: first.tail });
  expect(last).toMatchObject({ status: "ok", messages: [{ role: "assistant", content: "new reply" }] });
});

test("child journal never emits a no-progress cursor on an unfinished line", async () => {
  const root = await scratch("workbench-journal-");
  const cwd = join(root, "workspace");
  const header = journalLines(cwd)[0];
  const complete = { type: "message", id: "done1", parentId: null, timestamp: "2026-12-02T12:21:40.000Z",
    message: { role: "assistant", timestamp: time, content: [{ type: "text", text: "Done" }] } };
  const { taskDir, journalPath } = await fixture(root, [header, complete], cwd);
  await appendFile(journalPath, '{"type":"message","id":"partial"'); // no LF
  const first = await readChildTranscriptPage({
    taskDir, cwd, parentSessionId: parent, taskId, taskStatus: "running", sign: sign("s1"),
  });
  expect(first.status).toBe("ok");
  if (first.status !== "ok") throw new Error("first page must be ok");
  expect(first.messages.map((m: any) => m.content?.[0]?.text)).toEqual(["Done"]);
  expect(first.next).toBeDefined();
  const second = await readChildTranscriptPage({
    taskDir, cwd, parentSessionId: parent, taskId, taskStatus: "running",
    cursor: first.next, sign: sign("s1"),
  });
  expect(second.status).toBe("ok");
  if (second.status !== "ok") throw new Error("second page must be ok");
  expect(second.messages).toEqual([]);
  expect(second.next).toBeUndefined(); // no infinite no-progress cursor
  expect(second.truncated).toBe(true);
  // Unfinished-only journal also terminates without a cursor.
  await writeFile(journalPath, JSON.stringify(header) + "\n" + '{"type":"message","id":"only-partial"');
  const only = await readChildTranscriptPage({
    taskDir, cwd, parentSessionId: parent, taskId, taskStatus: "running", sign: sign("s1"),
  });
  expect(only.status).toBe("ok");
  if (only.status !== "ok") throw new Error("unfinished-only page must be ok");
  expect(only.messages).toEqual([]);
  expect(only.next).toBeUndefined();
});

test("the reader never scans unrelated session files or follows a declared path", async () => {
  const root = await scratch("workbench-journal-");
  const { taskDir, cwd, journalPath } = await fixture(root);
  const other = join(taskDir, child + ".jsonl");
  await rename(journalPath, other);
  await writeFile(join(taskDir, taskId + ".json"), JSON.stringify({ session_path: other }));
  const result = await readChildTranscriptPage({ taskDir, cwd, parentSessionId: parent, taskId,
    taskStatus: "completed", sign: sign("s1") });
  expect(result).toEqual({ status: "unavailable", reason: "structured_absent" });
  expect(JSON.stringify(result)).not.toContain("First progress");
});

test("child journal refuses links, junctions, hardlinks and foreign ownership without serving content", async () => {
  const root = await scratch("workbench-journal-");
  const { taskDir, cwd, journalPath } = await fixture(root);
  const read = (parentSessionId = parent) => readChildTranscriptPage({ taskDir, cwd, parentSessionId, taskId,
    taskStatus: "completed", sign: sign("s1") });
  const original = await readFile(journalPath, "utf8");
  expect(await read("another-parent")).toEqual({ status: "ownership_changed" });
  const outside = join(root, "outside.jsonl");
  await rename(journalPath, outside);
  await link(outside, journalPath);
  expect(await read()).toEqual({ status: "ownership_changed" });
  if (process.platform !== "win32") {
    await rm(journalPath);
    await symlink(outside, journalPath);
    expect(await read()).toEqual({ status: "ownership_changed" });
    await rm(journalPath);
    await writeFile(journalPath, original, { mode: 0o644 });
    await chmod(journalPath, 0o644);
    expect(await read()).toEqual({ status: "ownership_changed" });
  }
  const outsideDir = join(root, "outside-sessions");
  await mkdir(outsideDir, { mode: 0o700 });
  await writeFile(join(outsideDir, taskId + ".events.jsonl"), original, { mode: 0o600 });
  await rm(taskDir, { recursive: true, force: true });
  await symlink(outsideDir, taskDir, process.platform === "win32" ? "junction" : "dir");
  const linked = await read();
  expect(linked.status).not.toBe("ok");
  expect(JSON.stringify(linked)).not.toContain("First progress");
});

test("child journal reports structured absence and header forgeries distinctly", async () => {
  const root = await scratch("workbench-journal-");
  const cwd = join(root, "workspace");
  await mkdir(cwd, { recursive: true });
  const absent = await readChildTranscriptPage({
    taskDir: root, cwd, parentSessionId: parent, taskId, taskStatus: "completed", sign: sign("s1"),
  });
  expect(absent).toEqual({ status: "unavailable", reason: "structured_absent" });

  const wrongCwd = journalLines(cwd);
  (wrongCwd[0] as any).cwd = join(root, "other");
  const { taskDir } = await fixture(root, wrongCwd, cwd);
  const forged = await readChildTranscriptPage({
    taskDir, cwd, parentSessionId: parent, taskId, taskStatus: "completed", sign: sign("s1"),
  });
  expect(forged).toEqual({ status: "ownership_changed" });
});

test("child journal checks its own parent, task and root before projecting any data", async () => {
  const root = await scratch("workbench-journal-");
  const cwd = join(root, "workspace");
  for (const identity of [{ parentSessionId: "foreign" }, { taskId: "st_00000000" }, { rootSessionId: "foreign" }]) {
    const lines = journalLines(cwd);
    Object.assign(lines[0]!.spawnedBy!, identity);
    const { taskDir } = await fixture(root, lines, cwd);
    const result = await readChildTranscriptPage({ taskDir, cwd, parentSessionId: parent, taskId,
      taskStatus: "completed", sign: sign("s1") });
    expect(result).toEqual({ status: "ownership_changed" });
  }
});

test("child journal rejects hostile, relative, traversal, foreign-platform paths and mid-read mutation", async () => {
  const root = await scratch("workbench-journal-");
  const { taskDir, cwd, journalPath } = await fixture(root);
  const foreignPath = process.platform === "win32" ? "/home/user/Workbench" : "C:\\Users\\Alice\\Workbench";
  const traversalPath = process.platform === "win32" ? `${cwd}\\..\\other` : `${cwd}/../other`;

  // Hostile cwd inputs must fail as malformed, never fall through to lookup.
  for (const badCwd of ["relative/workspace", "./workspace", foreignPath, traversalPath, `${cwd}\u0000x`]) {
    expect(await readChildTranscriptPage({
      taskDir, cwd: badCwd, parentSessionId: parent, taskId, taskStatus: "completed", sign: sign("s1"),
    }), badCwd).toEqual({ status: "malformed" });
  }

  // Hostile taskDir inputs fail closed as structured_absent.
  for (const badAgent of ["relative-agent", foreignPath, `${taskDir}/../agent`]) {
    expect(await readChildTranscriptPage({
      taskDir: badAgent, cwd, parentSessionId: parent, taskId, taskStatus: "completed", sign: sign("s1"),
    }), badAgent).toEqual({ status: "unavailable", reason: "structured_absent" });
  }

  // Replace the open file on POSIX. Windows denies that rename, so truncate
  // the same open file to exercise the post-read invalidation there.
  let calls = 0;
  const original = await readFile(journalPath, "utf8");
  const raced = await readChildTranscriptPage({
    taskDir, cwd, parentSessionId: parent, taskId, taskStatus: "running", sign: sign("s1"),
    verifyWorkspace: async () => {
      calls += 1;
      if (calls === 3) {
        if (process.platform === "win32") {
          await writeFile(journalPath, original.slice(0, original.indexOf("\n") + 1));
        } else {
          const replacement = join(dirname(journalPath), "mid-read-swap.jsonl");
          await writeFile(replacement, original);
          await rename(replacement, journalPath);
        }
      }
    },
  });
  expect(raced).toEqual({ status: "stale" });
});

test("portable absolute path validation and task ID containment cover Windows and hostile paths", () => {
  // Valid drive-qualified Windows paths.
  expect(resolveNativeAbsolutePath("C:\\Users\\Alice\\Workbench", "win32")).toBe("C:\\Users\\Alice\\Workbench");
  expect(resolveNativeAbsolutePath("c:\\Users\\Alice\\.workbench\\agent", "win32")).toBe("c:\\Users\\Alice\\.workbench\\agent");
  expect(resolveNativeAbsolutePath("D:/Work/Workbench/.workbench/evidence/tree", "win32")).toBe("D:\\Work\\Workbench\\.workbench\\evidence\\tree");
  expect(resolveNativeAbsolutePath("C:\\", "win32")).toBe("C:\\");

  // Hostile Windows paths are refused.
  for (const hostile of [
    "",
    "relative\\path",
    ".\\relative",
    "..\\escape",
    "C:",
    "C:relative\\path",
    "C:..\\escape",
    "\\routed\\root",
    "/home/alice/Workbench",
    "\\\\server\\share\\dir",
    "//server/share/dir",
    "\\\\?\\C:\\Users\\Alice",
    "\\\\.\\C:\\Users\\Alice",
    "C:\\Users\\Alice\\file.jsonl:stream",
    "C:\\Users\\Alice\\file.jsonl::$DATA",
    "C:\\Users\\Alice\\CON",
    "C:\\Users\\Alice\\con.jsonl",
    "C:\\Users\\Alice\\NUL .jsonl",
    "C:\\Users\\Alice\\COM1.jsonl",
    "C:\\Users\\Alice\\LPT¹.jsonl",
    "C:\\Users\\Alice\\a<b",
    "C:\\Users\\Alice\\a|b",
    "C:\\Users\\Alice\\trailing.",
    "C:\\Users\\Alice\\trailing ",
    "C:\\Users\\Alice\\..\\Bob",
    "C:\\Users\\Alice\\.\\Bob",
    "C:\\Users\\Alice\u0000\\Bob",
    "C:\\Users\\Alice\u202e\\Bob",
    `C:\\${"a".repeat(4096)}`,
  ]) {
    expect(resolveNativeAbsolutePath(hostile, "win32"), hostile).toBeUndefined();
  }

  // Valid and hostile POSIX paths.
  expect(resolveNativeAbsolutePath("/home/alice/Workbench", "posix")).toBe("/home/alice/Workbench");
  expect(resolveNativeAbsolutePath("/", "posix")).toBe("/");
  for (const hostile of [
    "",
    "relative/path",
    "./relative",
    "../escape",
    "C:\\Users\\Alice\\Workbench",
    "D:/Work/Workbench",
    "//server/share",
    "\\\\server\\share",
    "/home/alice/../bob",
    "/home/alice/./bob",
    "/home/alice\u0000/bob",
    "/home/alice\n/bob",
    `/${"a".repeat(4096)}`,
  ]) {
    expect(resolveNativeAbsolutePath(hostile, "posix"), hostile).toBeUndefined();
  }

  for (const platform of ["win32", "posix"] as const) {
    const base = platform === "win32" ? "C:\\Work\\Tasks" : "/home/alice/work/tasks";
    const sep = platform === "win32" ? "\\" : "/";
    expect(resolveTaskJournalPath(base, taskId, platform)).toBe(base + sep + taskId + ".events.jsonl");
    for (const id of ["", "..", "../" + taskId, "..\\" + taskId, "C:secret", "C:/secret", "/file.jsonl",
      ".jsonl", "foreign-thread", "st_1234567", "st_ffffffff0", taskId + ".jsonl", taskId + "/extra",
      taskId + "\\extra", taskId + "\u0000", taskId + "\u200B", taskId + ":stream", taskId + ". "]) {
      expect(resolveTaskJournalPath(base, id, platform)).toBeUndefined();
    }
  }
});

test("child transcript HTTP endpoint validates cursors and reports structured absence", async () => {
  const root = await scratch("workbench-journal-http-");
  let app: Awaited<ReturnType<typeof startApp>> | undefined;
  try {
    const workspace = join(root, "workspace");
    const log = join(root, "fixture-requests.jsonl");
    await mkdir(workspace);
    app = await startApp({ dataDir: join(root, "web"), workspaces: [workspace], port: 0,
      engineCommand: [process.execPath, fileURLToPath(new URL("./native-runtime-engine-fixture.ts", import.meta.url)), "select-output", log] });
    const bootstrap = await fetch(new URL("/api/bootstrap", app.url));
    const { token } = z.object({ token: z.string() }).parse(await bootstrap.json());
    const created = await fetch(new URL("/api/sessions", app.url), {
      method: "POST", headers: { Origin: app.url.origin, "X-OmO-Token": token, "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: workspace, name: "Synthetic session" }),
    });
    expect(created.status).toBe(201);
    const { session } = z.object({ session: z.object({ id: z.string() }) }).parse(await created.json());
    const summary = new URL(`/api/sessions/${session.id}/native-runtime`, app.url);
    const { tasks: { rows: [first] } } = z.object({ tasks: z.object({ rows: z.array(z.object({ key: z.string() })) }) })
      .parse(await (await fetch(summary)).json());
    if (!first) throw new Error("fixture did not return a selectable child");
    const url = new URL(`${summary.pathname}/task/${first.key}/transcript`, app.url);
    expect(await (await fetch(url)).json()).toEqual({ status: "unavailable", reason: "structured_absent" });
    const bad = new URL(url);
    bad.search = "?cursor=bad";
    expect((await fetch(bad)).status).toBe(400);
    const unauthorized = new URL(url.href.replace(/[a-f0-9]{64}(?=\/transcript$)/u, "9".repeat(64)));
    expect(await (await fetch(unauthorized)).json()).toEqual({ status: "not_found" });
    expect((await fetch(url, { method: "POST", headers: { Origin: app.url.origin, "X-OmO-Token": token } })).status).toBe(405);
  } finally {
    await app?.stop();
  }
});
