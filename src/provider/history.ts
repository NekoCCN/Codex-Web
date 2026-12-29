import { createHmac } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { array, pick, record, WebError, type WireObject } from "../protocol.ts";
import { clean, redactInline } from "../native-runtime-task-output.ts";
import { inputText, itemMessages, str, Timeline, title, type Plan } from "./projection.ts";
import { busy, invalidReply, stale, type Rpc } from "./rpc.ts";

const key = z.string().max(160).regex(/^[\w-]+$/u);
const plan = z.object({ turnId: key, todos: z.array(z.object({
  content: z.string().max(2000), status: z.enum(["in_progress", "pending", "completed"]),
})).max(500) });
const binding = z.strictObject({
  type: z.literal("session"), version: z.literal(3), timestamp: z.string(), id: key, cwd: z.string(),
  updatePlan: z.boolean().optional(),
  autoCompaction: z.boolean().optional(), settled: z.boolean().optional(), memoryMode: z.enum(["enabled", "disabled"]).optional(),
  plans: z.array(plan).max(8).optional(),
});
export type Binding = z.infer<typeof binding>;
const fileError = () => new WebError(500, "invalid_store", "无法核验或保存 Codex 会话绑定，请检查 Web 数据目录。");

export function rememberPlan(binding: Binding, update: Plan) {
  if (!key.safeParse(update.turnId).success) return;
  // Large multi-byte steps must not make the Web binding unreadable or
  // prevent later metadata writes. Keep recent whole snapshots together.
  const plans = [...(binding.plans ?? []), update].slice(-8);
  let bytes = 0;
  for (let i = plans.length - 1; i >= 0; i--) {
    bytes += Buffer.byteLength(JSON.stringify(plans[i])) + 1;
    if (bytes > 4 * 1024 * 1024 - 32 * 1024) {
      plans.splice(0, i + 1);
      break;
    }
  }
  binding.plans = plans;
}

export async function savedBinding(path: string, cwd: string): Promise<Binding | undefined> {
  if (!path.endsWith(".jsonl") || resolve(path) !== path || await realpath(dirname(path)).catch(() => "") !== dirname(path)) throw fileError();
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw fileError(); });
  if (!handle) return;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024 ||
      (process.getuid && stat.uid !== process.getuid()) || await realpath(path) !== path) throw fileError();
    const data = binding.parse(JSON.parse(await handle.readFile("utf8")));
    if (data.cwd !== cwd) throw stale();
    return data;
  } catch (error) {
    throw error instanceof WebError ? error : fileError();
  } finally { await handle.close(); }
}

// Only Web metadata lives here. Codex owns its rollout files and state database.
export async function saveBinding(path: string, data: Binding, initial = false) {
  const dest = initial ? path : join(dirname(path), `.${crypto.randomUUID()}.tmp`);
  try {
    const body = JSON.stringify(data) + "\n";
    if (Buffer.byteLength(body) > 4 * 1024 * 1024) throw fileError();
    await writeFile(dest, body, { mode: 0o600, flag: "wx" });
    if (!initial) {
      const before = await savedBinding(path, data.cwd);
      if (before?.id !== data.id) throw stale();
      await rename(dest, path);
    }
  } catch (error) {
    if (!initial) await unlink(dest).catch(() => {});
    throw error instanceof WebError ? error : fileError();
  }
}

export async function readInstructions(cwd: string, path: unknown) {
  const denied = () => new WebError(403, "project_file_not_allowed", "只能读取当前工作目录的 AGENTS.md。");
  if (path !== "AGENTS.md") throw denied();
  const target = join(cwd, path);
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw denied(); });
  if (!handle) return { cwd, path, exists: false, content: null };
  try {
    const stat = await handle.stat();
    const named = await lstat(target);
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== named.ino || stat.dev !== named.dev || await realpath(target) !== target) throw denied();
    const bytes = Buffer.alloc(65537);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead >= bytes.length || stat.size >= bytes.length) throw new WebError(413, "project_file_too_large", "AGENTS.md 超过 64 KiB。");
    return { cwd, path, exists: true, content: bytes.toString("utf8", 0, bytesRead) };
  } finally { await handle.close(); }
}

export function checkThread(value: unknown, cwd: string, id?: string) {
  const thread = record(value);
  if (!key.safeParse(thread.id).success || thread.cwd !== cwd || !isAbsolute(cwd) ||
      (id !== undefined && thread.id !== id)) throw stale();
  return thread as WireObject & { id: string; cwd: string };
}

export async function readThread(rpc: Rpc, id: string, cwd: string, includeTurns = false) {
  if (!key.safeParse(id).success || !isAbsolute(cwd)) throw stale();
  const result = await rpc.request("thread/read", { threadId: id, includeTurns });
  return checkThread(result.thread, cwd, id);
}

export function historyRows(data: WireObject[], cwd: string | undefined, archived: boolean, shared: boolean) {
  return data.flatMap(row => {
    if (!key.safeParse(row.id).success || !isAbsolute(str(row.cwd)) || (cwd && row.cwd !== cwd) ||
        typeof row.updatedAt !== "number" || typeof row.createdAt !== "number" || row.ephemeral ||
        row.parentThreadId || row.attachedToThreadId || row.canAcceptDirectInput === false) return [];
    const status = record(row.status).type;
    return [{ id: row.id, cwd: row.cwd, name: title(row.name) || title(row.preview) || "Codex",
      preview: str(row.preview).slice(0, 2000), createdAt: row.createdAt * 1000, updatedAt: row.updatedAt * 1000, archived,
      ...(shared ? { shared: true, loaded: status === "active" || status === "idle", active: status === "active" } : {}) }];
  });
}

export async function listLoaded(rpc: Rpc, fields: WireObject) {
  if (!rpc.socket) throw new WebError(409, "unsupported", "当前未启用本机 Codex 共享连接。");
  const cwd = fields.cwd;
  if (cwd !== undefined && (typeof cwd !== "string" || !isAbsolute(cwd))) throw stale();
  const result = await rpc.request("thread/loaded/list", { cursor: fields.cursor, limit: 24 });
  if (!Array.isArray(result.data) || result.data.length > 24 || result.data.some(id => !key.safeParse(id).success)) throw invalidReply();
  // A newly started thread may not be in the persistent thread/list index yet.
  // Read only the loaded page, never walk the profile's complete history.
  const data: WireObject[] = [];
  for (let i = 0; i < result.data.length; i += 6) {
    const page = await Promise.all(result.data.slice(i, i + 6).map(async (id: string) => {
      const result = await rpc.request("thread/read", { threadId: id, includeTurns: false }).catch(error => {
        if (error instanceof WebError && (error.code === "resume_source_changed" || error.code === "engine_refused")) return;
        throw error;
      });
      const row = record(result?.thread);
      if (row.id !== id || !["cli", "vscode", "exec", "mcp"].includes(str(row.source)) ||
          !["idle", "active"].includes(str(record(row.status).type))) return [];
      return [row];
    }));
    data.push(...page.flat());
  }
  return { rows: historyRows(data, cwd, false, true), nextCursor: str(result.nextCursor) || undefined };
}

export async function listHistory(rpc: Rpc, fields: WireObject) {
  const cwd = fields.cwd;
  if (cwd !== undefined && (typeof cwd !== "string" || !isAbsolute(cwd))) throw stale();
  const archived = fields.archived === true;
  const response = await rpc.request("thread/list", {
    cwd, archived, limit: 100, cursor: fields.cursor, sortKey: "updated_at", modelProviders: [],
    sourceKinds: ["cli", "vscode", "exec", "appServer"],
  });
  if (!Array.isArray(response.data)) throw invalidReply();
  const rows = historyRows(response.data.map(record), cwd, archived, !!rpc.socket);
  return { rows, nextCursor: str(response.nextCursor) || undefined };
}

// Codex sends starts and deltas before a running item reaches thread/turns/list.
// Keep only unfinished display fields, and join them to a verified turn on read.
export class NativeAgentActivity {
  readonly #children = new Map<string, Map<string, { turn: string; item: WireObject }>>();

  watch(id: string) {
    if (!key.safeParse(id).success || this.#children.has(id)) return;
    if (this.#children.size >= 100) this.#children.delete(this.#children.keys().next().value!);
    this.#children.set(id, new Map());
  }

  clear() { this.#children.clear(); }

  receive(thread: string, method: string, params: WireObject) {
    const items = this.#children.get(thread);
    if (!items) return;
    if (method === "thread/closed" || method === "thread/archived") return this.#children.delete(thread);
    if (method === "turn/started") return items.clear();
    if (method === "turn/completed") {
      const turn = record(params.turn).id;
      for (const [id, live] of items) if (live.turn === turn) items.delete(id);
      return;
    }
    const turn = str(params.turnId);
    const item = record(params.item);
    const id = str(item.id ?? params.itemId);
    if (!turn || !id || id.length > 256 || turn.length > 256) return;
    if (method === "item/started" && items.size < 16) {
      if (item.type === "reasoning" || item.type === "userMessage") return;
      const fields = pick(item, ["id", "type", "text", "command", "commandActions", "tool", "server", "query", "path"]);
      if (JSON.stringify(fields).length <= 8192) items.set(id, { turn, item: fields });
    } else if (method === "item/completed" && items.get(id)?.turn === turn) {
      items.delete(id);
    } else if (method === "item/agentMessage/delta" || method === "item/plan/delta") {
      const live = items.get(id);
      if (live?.turn === turn) live.item.text = (str(live.item.text) + str(params.delta)).slice(0, 32_000);
    }
  }

  pending(thread: string, timeline: Timeline) {
    const active = timeline.active;
    if (!active) return [];
    const items = new Map(active.items.map(item => [str(item.id), item]));
    for (const [id, live] of this.#children.get(thread) ?? []) {
      if (live.turn === active.turnId && !timeline.hydratedItems.has(id)) items.set(id, live.item);
    }
    return [...items.values()].flatMap(item => itemMessages(item, 0, false));
  }
}

function commandText(call: WireObject) {
  return call.type === "toolCall" && ["bash", "read", "ls", "grep"].includes(str(call.name))
    ? str(record(call.arguments).command) : "";
}

// Older servers may ignore thread/list filters. Never accept a browser-provided native ID.
export async function nativeAgents(rpc: Rpc, parent: string, cwd: string, route: string, id?: string,
  activity = new NativeAgentActivity()): Promise<WireObject> {
  const result = await rpc.request("thread/list", { parentThreadId: parent, cwd, sourceKinds: ["subAgentThreadSpawn"],
    modelProviders: [], sortKey: "updated_at", limit: 100 });
  if (!Array.isArray(result.data) || result.data.length > 100) throw invalidReply();
  const owns = (row: WireObject) => row.cwd === cwd && row.id !== parent && key.safeParse(row.id).success &&
    row.parentThreadId === parent && !row.attachedToThreadId &&
    record(record(record(row.source).subAgent).thread_spawn).parent_thread_id === parent;
  const token = (row: WireObject) => createHmac("sha256", route).update(str(row.id)).digest("hex");
  const text = (value: unknown) => redactInline(clean(str(value))).text;
  const summary = (row: WireObject) => ({
    id: token(row), name: title(text(row.agentNickname)) || title(text(row.name)), role: title(text(row.agentRole)),
    status: title(record(row.status).type), model: title(text(row.model)), provider: title(text(row.modelProvider)),
    reasoning: title(text(row.reasoningEffort)), preview: title(text(row.preview)),
  });
  const children = result.data.map(record).filter(owns);
  for (const row of children) activity.watch(str(row.id));
  if (!id) return { rows: children.map(summary), truncated: Boolean(result.nextCursor) };
  const child = children.find(row => token(row) === id);
  if (!child) throw stale();
  const thread = await readThread(rpc, str(child.id), cwd);
  if (!owns(thread)) throw stale();
  const timeline = await readTimeline(rpc, thread, [], true);
  const messages = [];
  let remaining = 64_000, truncated = timeline.truncated;
  let status = str(record(thread.status).type);
  const rows = timeline.messages.concat(activity.pending(thread.id, timeline));
  const last = rows.at(-1);
  if (status === "idle" || status === "notLoaded") {
    if (last?.stopReason === "error") status = "failed";
    else if (last?.stopReason === "aborted") status = "interrupted";
    else if (last?.stopReason === "stop" && inputText(last.content)) status = "completed";
  }
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (!remaining || messages.length === 120) { truncated = true; break; }
    const block = record(array(row.content)[0]);
    const call = block.type === "toolCall";
    let content = inputText(row.content);
    if (call) {
      const args = record(block.arguments);
      const preview = block.name === "web_search" ? str(args.query) :
        block.name === "edit" || block.name === "view_image" ? str(args.path) : commandText(block);
      content = [block.name, preview].filter(Boolean).join("\n");
    } else if (row.role === "toolResult") {
      // Only expose terminal text for a matched command. MCP payloads and file diffs stay private.
      const source = record(array(rows[i - 1]?.content)[0]);
      if (source.id !== row.toolCallId || source.name !== row.toolName || !commandText(source)) content = "";
      content = [row.toolName, content].filter(Boolean).join("\n");
    }
    content = text(content);
    if (!content) continue;
    const body = content.slice(0, call || row.role === "toolResult" ? Math.min(remaining, 4096) : remaining);
    messages.push({ role: call ? "toolCall" : row.role, text: body, isError: row.isError === true,
      ...(call && !row.stopReason && status === "active" && { running: true }) });
    remaining -= body.length;
    truncated ||= body.length < content.length;
  }
  return { ...summary(thread), status, messages: messages.reverse(), truncated };
}

function projectTurns(timeline: Timeline, turns: WireObject[], plans: readonly Plan[]) {
  // Current app-server persists the review prompt in an interrupted synthetic
  // worker with no completion timestamp. Reunite it with its real review.
  const roots = new Map(turns.filter(t => array(t.items).some(item => record(item).type === "enteredReviewMode"))
    .map(t => [str(t.id), t]));
  const hidden = new Set<WireObject>();
  for (const turn of turns) {
    const root = roots.get(str(turn.rootTurnId));
    const items = array(turn.items).map(record);
    if (!root || root === turn || turn.status !== "interrupted" || turn.completedAt != null ||
        items.length !== 1 || items[0].type !== "userMessage") continue;
    const entered = array(root.items).map(record).find(item => item.type === "enteredReviewMode");
    if (inputText(items[0].content) !== entered?.review) continue;
    root.items = [...items, ...array(root.items)];
    hidden.add(turn);
  }
  for (const turn of turns) if (!hidden.has(turn)) timeline.turn(turn, plans);
}

export async function readTimeline(rpc: Rpc, thread: WireObject, plans: readonly Plan[] = [], follow = false) {
  const timeline = new Timeline();
  const id = str(thread.id);
  if (thread.historyMode !== "paginated") {
    const source = array(thread.turns).length ? thread : await readThread(rpc, id, str(thread.cwd), true);
    if (!Array.isArray(source.turns)) throw invalidReply();
    const turns = follow ? source.turns.slice(-120) : source.turns;
    timeline.truncated = turns.length !== source.turns.length;
    projectTurns(timeline, turns.map(record), plans);
    return timeline;
  }
  const newest: WireObject[] = [];
  const seen = new Set<string>();
  let bytes = 0;
  let cursor: string | undefined;
  do {
    const result = await rpc.request("thread/turns/list", {
      threadId: id, itemsView: "full", sortDirection: "desc", limit: 24, cursor,
    });
    if (!Array.isArray(result.data)) throw invalidReply();
    for (const turn of result.data.map(record)) {
      if (turn.itemsView !== "full" || !Array.isArray(turn.items) || !str(turn.id) || seen.has(str(turn.id))) throw invalidReply();
      seen.add(str(turn.id));
      bytes += Buffer.byteLength(JSON.stringify(turn));
      if (newest.length && (bytes > (follow ? 2 : 48) * 1024 * 1024 || newest.length >= (follow ? 120 : 10_000))) {
        timeline.truncated = true;
        break;
      }
      newest.push(turn);
    }
    cursor = str(result.nextCursor) || undefined;
    if (cursor && !result.data.length) throw invalidReply();
  } while (cursor && !timeline.truncated);
  projectTurns(timeline, newest.reverse(), plans);
  return timeline;
}

export async function branchThread(rpc: Rpc, fields: WireObject) {
  const source = await readThread(rpc, str(fields.id), str(fields.cwd));
  if (record(source.status).type === "active") throw busy();
  const selected = fields.entryId;
  const history = await readTimeline(rpc, source);
  const users = history.entries.filter(entry => entry.message?.role === "user");
  const index = selected === undefined ? users.length : users.findIndex(row => row.id === selected);
  if (index < 0 || (selected !== undefined && (history.truncated || users[index]?.turnId !== selected))) throw stale();
  const editorText = selected === undefined ? undefined : inputText(users[index]?.message?.content);
  const target = fields.targetCwd === undefined ? source.cwd : str(fields.targetCwd);
  if (!isAbsolute(target) || (target !== source.cwd && (selected !== undefined || rpc.socket))) throw stale();
  const result = await rpc.request("thread/fork", {
    threadId: source.id, beforeTurnId: selected, excludeTurns: true, deferGoalContinuation: true,
    ...(target !== source.cwd && { cwd: target, runtimeWorkspaceRoots: [target] }),
  }, 60_000);
  const fork = checkThread(result.thread, target);
  if (fork.id === source.id) throw invalidReply();
  try {
    if (target !== source.cwd && (result.cwd !== target || !Array.isArray(result.runtimeWorkspaceRoots) ||
        result.runtimeWorkspaceRoots.length !== 1 || result.runtimeWorkspaceRoots[0] !== target)) throw invalidReply();
    if (fork.forkedFromId && fork.forkedFromId !== source.id) throw invalidReply();
    // Older servers may ignore beforeTurnId. Never publish a full clone as a branch at an earlier turn.
    if (selected !== undefined) {
      const copy = await readTimeline(rpc, fork);
      const copied = copy.entries.filter(row => row.message?.role === "user");
      if (copy.truncated || history.truncated || copied.length !== index ||
          copied.some((row, i) => inputText(row.message?.content) !== inputText(users[i].message?.content))) {
        throw new WebError(409, "branch_output_invalid", "无法确认 Codex 分支起点，未将该副本加入工作台。");
      }
    }
    const name = title(fork.name) || title(source.name) || title(source.preview) || "Codex";
    if (!index) await rpc.request("thread/name/set", { threadId: fork.id, name });
    return { id: fork.id, cwd: fork.cwd, name, editorText };
  } finally {
    await rpc.request("thread/unsubscribe", { threadId: fork.id });
  }
}
