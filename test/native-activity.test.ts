import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { History } from "../src/orchestration/history.ts";
import { readActivity } from "../src/native-activity.ts";
import { renderNativeActivity } from "../src/web/native-activity.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(cleanup => cleanup()));
});

async function agentDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "activity-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

class FakeElement {
  readonly tag: string;
  className = "";
  text = "";
  children: FakeElement[] = [];

  constructor(tag: string) {
    this.tag = tag;
  }

  append(...nodes: Array<FakeElement | string>): void {
    for (const node of nodes) {
      if (typeof node === "string") this.text += node;
      else this.children.push(node);
    }
  }

  get textContent(): string {
    return this.text + this.children.map(child => child.textContent).join("");
  }

  set textContent(value: string) {
    this.children = [];
    this.text = value;
  }

  get childElementCount(): number {
    return this.children.length;
  }
}

function installDom(): void {
  const before = globalThis.document;
  cleanups.push(async () => { Object.assign(globalThis, { document: before }); });
  Object.assign(globalThis, { document: { createElement: (tag: string) => new FakeElement(tag) } });
}

function renderedText(data: unknown): string {
  installDom();
  const root = renderNativeActivity(data as Record<string, unknown>);
  if (!(root instanceof FakeElement)) throw new TypeError("Renderer returned a foreign element");
  return root.textContent;
}

describe("saved task activity", () => {
  test("empty and invalid IDs produce safe status messages", async () => {
    const root = await agentDir();
    const empty = await readActivity(root, "new", root);
    expect(empty).toEqual({ status: "unavailable", reason: "missing-projection" });
    expect(renderedText(empty)).toMatch(/没有子任务|No saved subtasks/u);
    for (const id of ["", "a".repeat(201)]) expect(await readActivity(root, id, root)).toMatchObject({ reason: "invalid-id" });
  });

  test("read-only inspection preserves running tasks without returning prompts or routing secrets", async () => {
    const root = await agentDir();
    const history = new History(root, "session-alpha", root);
    const created = "2026-11-25T08:00:00.000Z", updated = "2026-11-25T08:01:30.000Z";
    const fields = { created, updated, role: "review", kind: "agent" as const,
      digest: "f".repeat(64), requestId: crypto.randomUUID(), description: "private prompt canary",
      effective: { provider: "private-provider", model_id: "test-model" } };
    await history.add({ ...fields, id: "st_00000001", title: "检查文档", status: "completed" });
    await history.add({ ...fields, id: "st_00000002", title: "测试界面", status: "running" });
    const file = join(history.dir, "tasks.json");
    const before = await readFile(file, "utf8");
    const view = await readActivity(root, history.owner, root);
    expect(view.status).toBe("ok");
    expect(await readFile(file, "utf8")).toBe(before);
    if (view.status !== "ok") return;
    expect(view.updatedAt).toBe(Date.parse(updated));
    expect(view.tasks[0]).toMatchObject({ status: "running", agent: "review", model: "test-model", description: "测试界面" });
    expect(view.tasks[0]?.completedAt).toBeUndefined();
    expect(view.tasks[1]?.completedAt).toBe(Date.parse(updated));
    expect(JSON.stringify(view)).not.toMatch(/private|requestId|digest|session-alpha|runs/);
    const text = renderedText(view);
    for (const label of ["检查文档", "测试界面", "review", "test-model", "st_00000001"]) expect(text).toContain(label);
    expect(text).toMatch(/运行中|Running/u);
    expect(text).toMatch(/1 分钟|1 min/u);
    expect(text).not.toMatch(/DAG|private/);
  });

  test("ignores malformed, oversized and polluted snapshots without exposing details", async () => {
    const root = await agentDir();
    const history = new History(root, "session-test", root);
    await history.save();
    const file = join(history.dir, "tasks.json");
    const saved = JSON.parse(await readFile(file, "utf8"));
    for (const payload of ["incomplete", JSON.stringify({ ...saved, tasks: [{ secret: true }] }),
      JSON.stringify({ ...saved, prompt: "private input" }), "x".repeat(16 * 1024 * 1024 + 1)]) {
      await writeFile(file, payload);
      expect(await readActivity(root, history.owner, root)).toEqual({ status: "unavailable", reason: "unreadable" });
    }
  });
});
