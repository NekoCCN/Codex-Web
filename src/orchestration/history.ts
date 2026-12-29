import { createHash } from "node:crypto";
import { join } from "node:path";
import { open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { z } from "zod";
import { RUNTIME_LIST_LIMIT } from "../native-runtime-projection.ts";
import { projectChildMessage } from "../native-runtime-child-journal.ts";
import { clean, redactInline } from "../native-runtime-task-output.ts";
import { array, record, type WireObject } from "../protocol.ts";
import { failure, privateDirectory, readPrivate, saveJson } from "./files.ts";

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/u);
const time = z.iso.datetime();
const task = z.strictObject({
  id: z.string().regex(/^st_[0-9a-f]{8}$/u), requestId: z.uuid(), digest: z.string().regex(/^[a-f0-9]{64}$/u),
  call: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  created: time, kind: z.enum(["category", "agent"]), role: id,
  status: z.enum(["pending", "running", "paused", "completed", "error", "cancelled", "interrupted"]),
  started: time.optional(), updated: time, title: z.string().max(128),
  description: z.string().max(320), model: z.string().max(512).optional(),
  effective: z.object({ provider: z.string().max(160), model_id: z.string().max(512), reasoning: z.string().max(64).optional() }).optional(),
});
const stored = z.strictObject({ version: z.literal(1), owner: z.string(), cwd: z.string(), tasks: z.array(task).max(RUNTIME_LIST_LIMIT) });
export type Task = z.infer<typeof task>;
export const active = (task: Task) => ["pending", "running", "paused"].includes(task.status);
export const now = () => new Date().toISOString();
export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const taskDirectory = (root: string, cwd: string, id: string) => join(root, "orchestration", digest([cwd, id]));

export function summary(input: string, limit: number) {
  const output = redactInline(clean(input)).text.replace(/\s+/gu, " ").replace(/[<>]/g, "").trim();
  return Buffer.from(output).subarray(0, limit).toString("utf8").replace(/\uFFFD$/u, "");
}

export function textContent(message: WireObject) {
  if (typeof message.content === "string") return message.content;
  return array(message.content).map(record).flatMap(block =>
    block.type === "text" && typeof block.text === "string" ? [block.text] : []).join("\n");
}

function taskRow(entry: Task) {
  return {
    task_id: entry.id, created_at: entry.created, updated_at: entry.updated, status: entry.status,
    [entry.kind === "agent" ? "agent_type" : "category"]: entry.role, execution_mode: "process",
    task_summary: entry.title, description: entry.description, model: entry.model, effective_model: entry.effective,
  };
}

export class History {
  readonly dir: string;
  readonly entries: Task[] = [];
  #saving = Promise.resolve();

  constructor(root: string, readonly owner: string, readonly cwd: string) {
    this.dir = taskDirectory(root, cwd, owner);
  }

  async snapshot(): Promise<Task[]> {
    const raw = await readPrivate(join(this.dir, "tasks.json"), 16 * 1024 * 1024);
    if (!raw) return [];
    const data = stored.parse(JSON.parse(raw));
    if (data.owner !== this.owner || data.cwd !== this.cwd) throw failure("session_changed");
    return data.tasks;
  }

  async load() {
    this.entries.push(...await this.snapshot());
    // A retained prompt is never submitted twice after a process restart.
    let changed = false;
    for (const item of this.entries) {
      if (!active(item)) continue;
      item.status = "interrupted";
      item.updated = now();
      changed = true;
    }
    if (changed) await this.save();
    return this;
  }

  save() {
    const write = async () => {
      await privateDirectory(this.dir);
      await saveJson(join(this.dir, "tasks.json"), { version: 1, owner: this.owner, cwd: this.cwd, tasks: this.entries });
    };
    this.#saving = this.#saving.then(write, write);
    return this.#saving;
  }

  async add(item: Task) {
    // Keep live tasks selectable even if a long-running task is the oldest.
    const retired = this.entries.length >= RUNTIME_LIST_LIMIT ? this.entries.findLastIndex(row => !active(row)) : -1;
    if (retired === -1 && this.entries.length >= RUNTIME_LIST_LIMIT) throw failure("session_busy");
    const previous = retired >= 0 ? this.entries.splice(retired, 1)[0] : undefined;
    this.entries.unshift(item);
    try { await this.save(); }
    catch (error) {
      this.entries.splice(this.entries.indexOf(item), 1);
      if (previous) this.entries.splice(retired, 0, previous);
      throw error;
    }
  }

  tasks() {
    const tasks = [...this.entries].sort((a, b) => Number(active(b)) - Number(active(a))).map(taskRow);
    return { parent_session_id: this.owner, tasks, truncated_tasks: 0 };
  }

  async output(item: Task, mode: unknown) {
    const data = await readPrivate(join(this.dir, item.id + ".summary"), 512 * 1024);
    const { text = "", final = "", truncated = false } = data ? z.object({
      text: z.string().max(32_000), final: z.string().max(32_000), truncated: z.boolean(),
    }).parse(JSON.parse(data)) : {};
    return { kind: "transcript", source: "event-log", mode,
      transcript: mode === "tail" ? text.split("\n").slice(-12).join("\n") : text, truncated,
      snapshot: { task_id: item.id, parent_session_id: this.owner, status: item.status,
        effective_model: item.effective, final_response: final } };
  }
}

export class Journal {
  #handle?: FileHandle;
  #writing = Promise.resolve();
  #size = 0;
  #text = "";
  #final = "";
  #truncated = false;
  #failed = false;
  #overflow = false;
  #tools = new Set<string>();
  #running = new Map<string, { name: string; output?: string }>();
  #reply = "";
  constructor(private readonly history: History, private readonly task: Task) {}

  // Deltas are snapshots. Persist only finished messages, never each intermediate token.
  partial(text: string, call?: string) {
    if (call === undefined) this.#reply = text.slice(0, 16_384);
    else {
      const tool = this.#running.get(call);
      if (tool && this.#running.size <= 32) tool.output = text.slice(0, 16_384);
    }
  }

  progress() {
    if (!this.#handle || !active(this.task) || (!this.#reply && !this.#running.size)) return;
    const preview = (text: string) => redactInline(clean(text)).text.slice(0, 4096);
    return { text: preview(this.#reply), tools: [...this.#running].slice(-32).map(([id, { name, output }]) =>
      ({ id, name, output: output && preview(output) })) };
  }

  async begin() {
    await privateDirectory(this.history.dir);
    const { owner, cwd, dir } = this.history;
    const handle = await open(join(dir, this.task.id + ".events.jsonl"), "wx", 0o600);
    const header = { type: "session", version: 3, id: crypto.randomUUID(), cwd,
      spawnedBy: { taskId: this.task.id, parentSessionId: owner, rootSessionId: owner } };
    try { await handle.writeFile(JSON.stringify(header) + "\n"); }
    catch (error) { await handle.close(); throw error; }
    this.#handle = handle;
  }

  message(value: WireObject) {
    if (value.role === "assistant") this.#reply = "";
    const { row, filtered } = projectChildMessage(value);
    if (!row || !this.#handle) return;
    // Pi announces calls in its assistant message. Codex sends only a tool start and a result.
    if (row.role === "assistant" && Array.isArray(row.content)) {
      const content = row.content.filter(part => {
        if (part.type !== "toolCall") return true;
        if (this.#running.has(part.id) || this.#tools.has(part.id)) return false;
        this.#running.set(part.id, { name: part.name });
        return true;
      });
      if (!content.length) return;
      row.content = content;
    }
    if (row.role === "toolResult" && typeof row.toolCallId === "string") {
      if (this.#tools.has(row.toolCallId)) return;
      this.#running.delete(row.toolCallId);
      this.#tools.add(row.toolCallId);
    }
    let line = JSON.stringify({ type: "message", message: row, ...(filtered && { filtered }) }) + "\n";
    const size = Buffer.byteLength(line);
    if (this.#size + size > 31 * 1024 * 1024) {
      this.#truncated = true;
      line = this.#overflow ? "" : JSON.stringify({ type: "overflow" }) + "\n";
      this.#overflow = true;
    }
    this.#size += Buffer.byteLength(line);
    const handle = this.#handle;
    if (row.role === "assistant") {
      const text = textContent(row);
      if (text) {
        if (this.#final) this.#text += "assistant: " + this.#final + "\n";
        this.#final = text.slice(0, 32_000);
        this.#truncated ||= text.length > 32_000;
      }
    }
    if (row.role === "toolResult" && typeof row.toolName === "string") {
      this.#text += (row.isError ? "tool[error]: " : "tool: ") + row.toolName + "\n";
    }
    if (this.#text.length > 32_000) { this.#text = this.#text.slice(-32_000); this.#truncated = true; }
    if (line) this.#writing = this.#writing.then(() => handle.writeFile(line)).catch(() => { this.#failed = true; });
  }

  async finish() {
    await this.#writing;
    await this.#handle?.close();
    this.#handle = undefined;
    if (this.#failed) throw failure("history_unavailable");
    await saveJson(join(this.history.dir, this.task.id + ".summary"),
      { text: this.#text, final: this.#final, truncated: this.#truncated });
  }

  output(mode: unknown) {
    const complete = !active(this.task);
    const transcript = this.#final && !complete ? this.#text + "assistant: " + this.#final : this.#text;
    return { kind: "transcript", source: "event-log", mode,
      transcript: (mode === "tail" ? transcript.split("\n").slice(-12).join("\n") : transcript).slice(-32_000),
      truncated: this.#truncated || transcript.length > 32_000,
      snapshot: { task_id: this.task.id, parent_session_id: this.history.owner,
        effective_model: this.task.effective, status: this.task.status, ...(complete && { final_response: this.#final }) } };
  }
}
