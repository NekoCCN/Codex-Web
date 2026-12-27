import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Orchestration } from "../../src/orchestration/index.ts";
import { digest, taskDirectory } from "../../src/orchestration/history.ts";
import { readChildTranscriptPage } from "../../src/native-runtime-child-journal.ts";
import { projectTasks } from "../../src/native-runtime-projection.ts";
import { projectTaskOutput } from "../../src/native-runtime-task-output.ts";
import { array, record, WebError, type WireObject } from "../../src/protocol.ts";
import { projectWebAcpReply, WEB_ACP_RPC, webAcpRequest } from "../../src/web-acp.ts";

export async function waitFor(condition: () => unknown | Promise<unknown>) {
  const deadline = Date.now() + 3000;
  while (!await condition()) {
    if (Date.now() >= deadline) throw new Error("Timed out: " + condition.toString());
    await Bun.sleep(5);
  }
}

export class Harness {
  readonly events: WireObject[] = [];
  readonly calls: WireObject[] = [];
  readonly root: WireObject;
  readonly children = new Map<string, WireObject>();
  readonly dataDir: string;
  readonly dir: string;
  readonly owner = "main";
  readonly env: NodeJS.ProcessEnv;
  engine: Orchestration;
  before?: (type: string, fields: WireObject) => Promise<WireObject | undefined>;

  private constructor(readonly cwd: string, manifest?: string) {
    this.dataDir = join(cwd, "workbench");
    this.env = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, WEB_ACP_MANIFEST: manifest };
    this.dir = taskDirectory(this.dataDir, cwd, this.owner);
    this.root = { cwd, sessionId: this.owner, sessionFile: join(cwd, "owner.jsonl"), model: { provider: "demo", id: "text" } };
    this.engine = this.create();
  }

  static async start(makeManifest?: (cwd: string) => WireObject | Promise<WireObject>) {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "workbench-tasks-")));
    if (!makeManifest) return new Harness(cwd);
    const file = join(cwd, "manifest.json");
    await writeFile(file, JSON.stringify(await makeManifest(cwd)), { mode: 0o600 });
    return new Harness(cwd, file);
  }

  create() {
    return new Orchestration(this, this.dataDir, frame => this.events.push(frame), this.env);
  }

  async request(type: string, fields: WireObject = {}): Promise<WireObject> {
    this.calls.push({ ...fields, type });
    const override = await this.before?.(type, fields);
    if (override) return override;
    if (type === "open_session") {
      const sessionId = crypto.randomUUID();
      const state = { cwd: this.cwd, sessionId, sessionFile: fields.sessionPath, model: { provider: "demo", id: "default" } };
      this.children.set(sessionId, state);
      return { sessionId, state };
    }
    const id = String(fields.sessionId);
    if (type === "get_child_permissions" && (this.children.has(id) || id === "parent" || id === "other")) return { mode: "plan" };
    if (type === "inherit_permissions" && this.children.has(id)) return record(fields.permissions);
    if (type === "get_state" && id === "parent") return { ...this.root };
    if (type === "get_state" && id === "other") return { ...this.root, sessionId: "other", sessionFile: join(this.cwd, "other.jsonl") };
    const child = this.children.get(id);
    if (!child) throw new Error("Unknown route");
    if (type === "get_state") return { ...child };
    if (type === "set_model") child.model = { provider: fields.provider, id: fields.modelId };
    if (type === "set_thinking_level") child.thinkingLevel = fields.level;
    if (type === "close_session") {
      this.engine.event({ type: "session_closed", sessionId: id });
      this.children.delete(id);
    }
    if (type === "abort") this.engine.event({ type: "agent_settled", sessionId: id, aborted: true });
    if (type === "prompt" || type === "steer") return { disposition: "started" };
    return {};
  }

  get prompts() { return this.calls.filter(item => item.type === "prompt"); }

  emit(index: number, frame: WireObject) {
    return this.engine.event({ ...frame, sessionId: this.prompts[index]!.sessionId });
  }

  finish(index: number, text: string, stopReason = "stop") {
    this.emit(index, { type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason } });
    this.emit(index, { type: "agent_settled" });
  }

  async extension(name: string, data: WireObject, sessionId = "parent") {
    const result = await this.engine.request("extension_request", { sessionId, name, data });
    if (!result) throw new Error("Unexpected extension passthrough");
    return result;
  }

  async acp(surface: string, input: WireObject) {
    const data = webAcpRequest.parse({ surface, input });
    const reply = projectWebAcpReply(await this.extension(WEB_ACP_RPC, data), data);
    if (!reply.ok) throw new WebError(409, reply.code, reply.code);
    return record(reply.result);
  }

  dispatch(extra: WireObject = {}) {
    return this.acp("agent", { requestId: crypto.randomUUID(), role: "explore", prompt: "Inspect this component", ...extra });
  }

  async tasks() {
    const data = await this.extension("omo.task.list", { parent_session_id: this.owner });
    const tasks = projectTasks(data, { sessionId: this.owner, taskKey: id => id });
    if (tasks.status === "empty") return [];
    if (tasks.status !== "ok") throw new Error("Invalid task payload: " + tasks.status);
    return tasks.rows;
  }

  async status(id: string) { return (await this.tasks()).find(item => item.key === id)?.status; }

  async output(id: string, mode: "tail" | "full" = "full") {
    return projectTaskOutput(await this.extension("omo.task.output", { task_id: id, mode }),
      { parent: this.owner, taskId: id, mode });
  }

  journal(taskId: string, cursor?: string) {
    return readChildTranscriptPage({ taskDir: this.dir, cwd: this.cwd, parentSessionId: this.owner,
      taskId, taskStatus: "completed", cursor, sign: (offset, identity) => digest([offset, identity, taskId]) });
  }

  async restart() {
    await this.engine.stop();
    this.engine = this.create();
  }

  async [Symbol.asyncDispose]() {
    await this.engine.stop();
    await rm(this.cwd, { recursive: true, force: true });
  }
}

export function rows(data: unknown) { return array(data).map(record); }
