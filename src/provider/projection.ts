import { array, pick, record, WebError, type WireObject } from "../protocol.ts";
import { parseGenuiSurface } from "../web/genui-schema.ts";
import { parseSkillInput } from "../skill-input.ts";
import { codexError } from "./rpc.ts";

export const str = (value: unknown) => typeof value === "string" ? value : "";
const textBlock = (text: string) => ({ type: "text", text });
const line = (value: unknown) => str(value).replace(/[\p{Cc}\p{Cf}]/gu, " ").trim();
export const title = (value: unknown) => line(value).slice(0, 120);

export function inputText(value: unknown): string {
  return array(value).map(record).flatMap(block => block.type === "text" ? [str(block.text)] : []).join("\n");
}

export function markdownConversation(messages: readonly WireObject[]) {
  const parts: string[] = [];
  let size = 0;
  for (const row of messages) {
    if (row.role !== "user" && row.role !== "assistant") continue;
    const user = row.role === "user";
    let body = typeof row.content === "string" ? row.content : inputText(row.content);
    if (user) {
      body = parseSkillInput(body)?.request ?? body;
      body = body.replace(/(?:^|\n\n)Attached files on this machine \(read the indicated path to access each file\):\n- "[\s\S]*$/u, "\n\n[Attachments omitted]");
    }
    if (!body.trim()) continue;
    const block = (user ? "## User\n\n" : "## Codex\n\n") + body + "\n\n";
    size += Buffer.byteLength(block);
    if (size > 8 * 1024 * 1024) throw new WebError(413, "export_too_large", "对话正文超过 8 MiB，未导出。");
    parts.push(block);
  }
  if (!parts.length) throw new WebError(409, "empty_export", "当前会话还没有可导出的对话正文。");
  return { markdown: parts.join("") };
}

export function userInput(message: string, images?: unknown): WireObject[] {
  return [
    ...(message ? [{ ...textBlock(message), text_elements: [] }] : []),
    ...array(images).map(record).map(({ data, mimeType }) => ({ type: "image", url: `data:${mimeType};base64,${data}` })),
  ];
}

function userContent(input: unknown): WireObject[] {
  const content: WireObject[] = [];
  for (const block of array(input).map(record)) {
    if (block.type === "text") content.push(textBlock(str(block.text)));
    if (block.type === "image") {
      const image = /^data:(image\/(?:png|jpeg|gif|webp));base64,([\w+/=]+)$/u.exec(str(block.url));
      if (image) content.push({ type: "image", mimeType: image[1], data: image[2] });
      else content.push(textBlock("[Image]"));
    }
    if (block.type === "localImage") content.push(textBlock("[Image]"));
    if (block.type === "audio" || block.type === "localAudio") content.push(textBlock("[Audio]"));
  }
  return content;
}

export function toolData(item: WireObject): { name: string; args: WireObject; output: string; details?: WireObject } | undefined {
  switch (item.type) {
    case "commandExecution": {
      const actions = array(item.commandActions).map(record);
      const first = actions.length === 1 ? actions[0] : {};
      const args = pick(item, ["command", "cwd", "exitCode", "durationMs"]);
      let name = "bash";
      if (first.type === "read") { name = "read"; args.path = first.path; }
      if (first.type === "listFiles") { name = "ls"; args.path = first.path; }
      if (first.type === "search") { name = "grep"; args.pattern = first.query; args.path = first.path; }
      return { name, args, output: str(item.aggregatedOutput) };
    }
    case "fileChange": {
      const changes = array(item.changes).map(record);
      const output = changes.map(change => [line(change.path), str(change.diff)].join("\n")).join("\n");
      const args = { path: changes[0]?.path, changes };
      const patch = str(changes[0]?.diff);
      return { name: "edit", args, output,
        ...(changes.length === 1 && patch ? { details: { patch: patch.startsWith("--- ") ? patch :
          `--- ${line(args.path)}\n+++ ${line(args.path)}\n${patch}` } } : {}) };
    }
    case "mcpToolCall": {
      const result = record(item.result);
      const parts = array(result.content).map(record).filter(block => block.type === "text").map(block => str(block.text));
      return { name: `mcp__${str(item.server)}__${str(item.tool)}`, args: record(item.arguments),
        output: parts.join("\n") || (result.structuredContent != null ? JSON.stringify(result.structuredContent) : item.error ? "MCP call failed." : "") };
    }
    case "dynamicToolCall": {
      const name = str(item.tool);
      const args = record(item.arguments);
      const output = array(item.contentItems).map(record).filter(block => block.type === "inputText").map(block => str(block.text)).join("\n");
      const genui = name === "render_genui" && item.success === true && item.status === "completed" && parseGenuiSurface(args);
      return { name, args, output, ...(genui ? { details: { genui } } : {}) };
    }
    case "webSearch": return { name: "web_search", args: pick(item, ["query", "action"]),
      output: Array.isArray(item.results) ? JSON.stringify(item.results) : str(item.query) };
    case "collabAgentToolCall": return { name: str(item.tool) || "task",
      args: pick(item, ["prompt", "model", "reasoningEffort", "receiverThreadIds"]), output: JSON.stringify(item.agentsStates ?? {}) };
    case "subAgentActivity": return { name: "task", args: pick(item, ["agentPath", "model", "reasoningEffort"]), output: str(item.kind) };
    case "imageView": return { name: "view_image", args: pick(item, ["path"]), output: str(item.path) };
    case "imageGeneration": return { name: "image_generation", args: pick(item, ["revisedPrompt"]),
      output: str(item.savedPath) || str(item.status) };
    case "sleep": return { name: "sleep", args: pick(item, ["durationMs"]), output: str(item.status) };
  }
}

export function itemMessages(item: WireObject, timestamp: number, final = true): WireObject[] {
  const assistant = (content: WireObject[], stopReason = "stop") => ({ role: "assistant", content, timestamp,
    ...(final ? { stopReason } : {}) });
  switch (item.type) {
    case "userMessage": return [{ role: "user", timestamp, content: userContent(item.content) }];
    case "agentMessage": case "plan": return [assistant([textBlock(str(item.text))])];
    case "reasoning": {
      // Only the public reasoning summary belongs in the transcript.
      const thinking = array(item.summary).map(str).join("\n\n");
      return thinking || !final ? [assistant([{ type: "thinking", thinking }])] : [];
    }
    // Review markers accompany normal user and agent items. Rendering both
    // duplicates the prompt and the verdict.
    case "enteredReviewMode": case "exitedReviewMode": return [];
  }
  const tool = toolData(item);
  const id = str(item.id);
  if (!tool || !id) return [];
  const result = { role: "toolResult", toolCallId: id, toolName: tool.name,
    isError: ["declined", "failed", "cancelled", "interrupted"].includes(str(item.status)) || item.success === false ||
      (typeof item.exitCode === "number" && item.exitCode !== 0),
    content: [textBlock(tool.output)], timestamp: item.completedAtMs ?? timestamp, details: tool.details };
  return [assistant([{ type: "toolCall", id, name: tool.name, arguments: tool.args }], "toolUse"), ...(final ? [result] : [])];
}

export function failureMessage(turn: WireObject, timestamp: number): WireObject | undefined {
  if (turn.status === "interrupted") return { role: "assistant", content: [], stopReason: "aborted", timestamp };
  if (turn.status === "failed" || turn.error) return { role: "assistant", content: [], stopReason: "error", timestamp,
    errorMessage: codexError(turn.error).message };
}

export type Entry = { type: string; id: string; parentId: string | null; turnId?: string; message?: WireObject; customType?: string; data?: WireObject };
export type Plan = { turnId: string; todos: { content: string; status: "in_progress" | "completed" | "pending" }[] };
export function projectPlan(event: WireObject): Plan {
  return { turnId: str(event.turnId), todos: array(event.plan).slice(0, 500).map(record).map<Plan["todos"][number]>(step => ({
    content: line(step.step).slice(0, 2000),
    status: step.status === "inProgress" ? "in_progress" : step.status === "completed" ? "completed" : "pending",
  })).filter(task => task.content) };
}

export class Timeline {
  readonly entries: Entry[] = [];
  readonly clientIds = new Map<string, string>();
  readonly hydratedTurns = new Set<string>();
  readonly hydratedItems = new Set<string>();
  active?: { turnId: string; items: WireObject[] };
  readonly #ids = new Set<string>();
  #timestamp = 0;
  #serial = 0;
  truncated = false;

  get leafId() { return this.entries.at(-1)?.id ?? null; }

  timestamp(value: unknown) {
    return this.#timestamp = Math.max(typeof value === "number" && Number.isSafeInteger(value) ? value : Date.now(), this.#timestamp + 1);
  }

  add(type: string, itemId: string, data: Partial<Entry>) {
    let id = itemId;
    if (!/^[a-zA-Z0-9_-]{1,200}$/u.test(id) || this.#ids.has(id)) {
      do { id = `row_${++this.#serial}_${this.entries.length}`; } while (this.#ids.has(id));
    }
    this.#ids.add(id);
    this.entries.push({ id, parentId: this.leafId, type, ...data });
  }

  item(turnId: string, item: WireObject, messages: readonly WireObject[]) {
    if (item.type === "contextCompaction") this.add("compaction", str(item.id), {});
    if (item.type === "userMessage" && typeof item.clientId === "string") this.clientIds.set(item.clientId, turnId);
    for (const message of messages) {
      const id = message.role === "user" && !this.#ids.has(turnId) ? turnId :
        message.role === "toolResult" ? `result_${str(item.id)}` : str(item.id);
      this.add("message", id, { message, turnId });
    }
  }

  plan(plan: Plan) {
    this.add("custom", `plan_${plan.turnId}`, { customType: "senpi.todo-state", data: { todos: plan.todos } });
  }

  turn(turn: WireObject, plans: readonly Plan[] = []) {
    const turnId = str(turn.id);
    const active = turn.status === "inProgress";
    if (active) this.active = { turnId, items: [] };
    else this.hydratedTurns.add(turnId);
    for (const item of array(turn.items).map(record)) {
      if (active && item.status === "inProgress") {
        this.active!.items.push(item);
        continue;
      }
      if (active) this.hydratedItems.add(str(item.id));
      const timestamp = this.timestamp(item.startedAtMs ?? (typeof turn.startedAt === "number" ? turn.startedAt * 1000 : undefined));
      this.item(turnId, item, itemMessages(item, timestamp, item.status !== "inProgress"));
    }
    for (const plan of plans) if (plan.turnId === turnId) this.plan(plan);
    const error = failureMessage(turn, typeof turn.completedAt === "number" ? turn.completedAt * 1000 : Date.now());
    if (error) this.add("message", `error_${turnId}`, { message: error });
  }

  get messages() { return this.entries.flatMap(row => row.message ? [row.message] : []); }

  page(fields: WireObject): WireObject {
    const end = fields.before === undefined ? this.entries.length : this.entries.findIndex(row => row.id === fields.before);
    if (end < 0) throw new WebError(409, "tree_stale", "会话树已变化，请重新读取。");
    const limit = typeof fields.tail === "number" && fields.tail > 0 ? fields.tail : 40;
    const maxBytes = typeof fields.maxBytes === "number" ? fields.maxBytes : 262144;
    const entries: Entry[] = [];
    let size = 0;
    for (let n = end - 1; n >= 0 && entries.length < limit; n--) {
      const row = this.entries[n];
      const entry = row.message ? { ...row, message: pick(row.message, ["role", "toolName", "isError"]) } : row;
      size += Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (size > maxBytes && entries.length) break;
      entries.unshift(entry);
    }
    const hasMore = end > entries.length;
    return { entries, leafId: this.leafId, hasMore, ...(hasMore ? { next_before: entries[0].id } : {}) };
  }

  stats() {
    let userMessages = 0, assistantMessages = 0, toolCalls = 0, toolResults = 0;
    for (const { message } of this.entries) {
      if (message?.role === "user") userMessages++;
      if (message?.role === "assistant") {
        assistantMessages++;
        toolCalls += array(message.content).filter(block => record(block).type === "toolCall").length;
      }
      if (message?.role === "toolResult") toolResults++;
    }
    return { userMessages, assistantMessages, toolCalls, toolResults, totalMessages: userMessages + assistantMessages + toolResults };
  }
}

export function usageView(usage: WireObject) {
  const total = record(usage.total), last = record(usage.last);
  const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  const input = total.inputTokens, cacheRead = total.cachedInputTokens, cacheWrite = total.cacheWriteInputTokens ?? 0;
  const output = total.outputTokens, tokens = last.totalTokens, contextWindow = usage.modelContextWindow;
  if (!count(input) || !count(cacheRead) || !count(cacheWrite) || !count(output) || !count(tokens)) return;
  const lastInput = last.inputTokens, lastCached = last.cachedInputTokens;
  const hitRate = count(lastInput) && lastInput > 0 && count(lastCached) &&
    lastCached <= lastInput ? 100 * lastCached / lastInput : undefined;
  const usageTotals = { input: Math.max(0, input - cacheRead - cacheWrite), output, cacheRead, cacheWrite,
    ...(hitRate === undefined ? {} : { latestCacheHitRate: hitRate }) };
  const contextUsage = { tokens, ...(count(contextWindow) && contextWindow > 0 ?
    { contextWindow, percent: 100 * tokens / contextWindow } : {}) };
  return { usageTotals, contextUsage };
}
