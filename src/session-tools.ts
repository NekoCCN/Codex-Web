import { Database } from "bun:sqlite";
import { chmodSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { HistoryRowSink } from "./bounded-messages.ts";
import { array, record, WebError, type WireObject } from "./protocol.ts";
import type { WebExtraRequest, WebContextSnapshot } from "./web-extra-management.ts";

type Native = {
  request(type: string, fields: WireObject, timeout?: number, sink?: HistoryRowSink): Promise<WireObject>;
};
type Prompt = { name: string; text: string; mode: "always" | "start-and-compact"; enabled: number };
type LibraryAction = Extract<WebExtraRequest, { surface: "prompts" }>["input"];
const failed = (code: string) => ({ ok: false, code });
const success = (result: WireObject) => ({ ok: true, result });

function modelUsage(state: WireObject) {
  const model = record(state.model), usage = record(state.contextUsage);
  const window = usage.contextWindow ?? model.contextWindow;
  if (typeof model.provider !== "string" || typeof model.id !== "string" ||
      typeof window !== "number" || !Number.isSafeInteger(window) || window <= 0) return;
  return { model: model.provider + "/" + model.id, window, tokens: usage.tokens };
}

export class SessionTools {
  readonly #db: Database;
  readonly #routes = new Map<string, string>();
  readonly #preparing = new Map<string, { input: WireObject; durable?: string; result: Promise<WireObject> }>();

  constructor(readonly native: Native, dataDir: string) {
    const file = join(dataDir, "session-tools.sqlite");
    const existing = lstatSync(file, { throwIfNoEntry: false });
    if (existing && (!existing.isFile() || existing.nlink !== 1 || process.getuid && existing.uid !== process.getuid())) {
      throw new WebError(409, "unsafe_store", "提示词数据库不安全。");
    }
    this.#db = new Database(file, { create: true, strict: true });
    if (process.platform !== "win32") chmodSync(file, 0o600);
    this.#db.exec("PRAGMA busy_timeout = 5000; CREATE TABLE IF NOT EXISTS prompts (name TEXT PRIMARY KEY, text TEXT NOT NULL, mode TEXT NOT NULL, enabled INTEGER NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS thresholds (model TEXT PRIMARY KEY, percent INTEGER NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS injected (session TEXT PRIMARY KEY)");
  }

  close() {
    this.#routes.clear();
    this.#db.close();
  }

  opened(data: WireObject) {
    const durable = record(data.state).sessionId;
    if (typeof data.sessionId === "string" && typeof durable === "string") this.#routes.set(data.sessionId, durable);
  }

  event(frame: WireObject) {
    if (typeof frame.sessionId !== "string") return;
    const durable = this.#routes.get(frame.sessionId);
    if (durable && frame.type === "compaction_end" && frame.aborted !== true && frame.success !== false && !frame.error && !frame.errorMessage) {
      this.#db.query("DELETE FROM injected WHERE session=?").run(durable);
    }
    if (["session_closed", "session_released", "session_parked"].includes(String(frame.type))) this.#routes.delete(frame.sessionId);
  }

  #library(input: LibraryAction): WireObject {
    const db = this.#db;
    if (input.action === "list") {
      const rows = db.query<Omit<Prompt, "text">, []>("SELECT name, mode, enabled FROM prompts ORDER BY rowid").all();
      return success({ prompts: rows.map(row => ({ ...row, enabled: Boolean(row.enabled) })) });
    }
    const find = db.query<Prompt, [string]>("SELECT * FROM prompts WHERE name=?");
    const prior = find.get(input.name);
    if (!prior && input.action !== "add") return failed("prompt_not_found");
    if (input.action === "get") return success({ prompt: { ...prior, enabled: Boolean(prior?.enabled) } });
    if (input.action === "remove") {
      db.query("DELETE FROM prompts WHERE name=?").run(input.name);
      return success({ removed: input.name });
    }
    const name = (input.action === "update" ? input.nextName : undefined) ?? input.name;
    if (!name.trim() || name !== name.trim() || input.text !== undefined && !input.text.trim() || /[\u0000-\u001f\u007f]/u.test(name) || input.text?.includes("\0")) return failed("invalid_prompt");
    if ((input.action === "add" || name !== input.name) && find.get(name)) return failed("duplicate_prompt");
    if (!prior && db.query<{ count: number }, []>("SELECT count(*) AS count FROM prompts").get()!.count >= 64) return failed("prompt_limit");
    const text = input.text ?? prior!.text;
    const mode = input.mode ?? prior?.mode ?? "start-and-compact";
    const enabled = input.enabled ?? Boolean(prior?.enabled);
    if (Buffer.byteLength(JSON.stringify({ name, mode, text, enabled })) > 60 * 1024) return failed("prompt_too_large");
    if (prior) db.query("UPDATE prompts SET name=?,text=?,mode=?,enabled=? WHERE name=?").run(name, text, mode, Number(enabled), input.name);
    else db.query("INSERT INTO prompts VALUES(?,?,?,?)").run(name, text, mode, Number(enabled));
    return success({ prompt: { name, text, mode, enabled } });
  }

  #threshold(model: string) {
    return this.#db.query<{ percent: number }, [string]>("SELECT percent FROM thresholds WHERE model=?").get(model)?.percent;
  }

  async manage(sessionId: string, request: WebExtraRequest): Promise<WireObject> {
    if (request.surface === "prompts") return this.#db.transaction(() => this.#library(request.input)).immediate();
    if (request.surface === "mode") return success(await this.native.request("provider_mode", { sessionId, ...request.input }));
    const state = await this.native.request("get_state", { sessionId });
    if (request.surface === "context") return this.#composition(sessionId, state);
    const usage = modelUsage(state);
    if (!usage) return failed("unsupported");
    const { model, window } = usage;
    const input = request.input;
    if (input.action === "set") this.#db.query("INSERT OR REPLACE INTO thresholds VALUES(?,?)").run(model, input.percent);
    if (input.action === "reset") this.#db.query("DELETE FROM thresholds WHERE model=?").run(model);
    const percent = input.action === "preview" ? input.percent : this.#threshold(model);
    const trigger = Math.floor(window * (percent ?? 80) / 100);
    const settings = { model, window, trigger, baseline: 80, override: percent === undefined ? null : window - trigger };
    return success({ action: input.action, ...(input.action === "preview" ? { proposed: settings } : settings) });
  }

  async #composition(sessionId: string, state: WireObject) {
    const count = () => ({ entries: 0, textBytes: 0 });
    const messages = { user: count(), assistant: count(), toolResult: count(), compactionSummary: count(),
      branchSummary: count(), custom: count(), bashExecution: count() };
    let seen = false;
    const add = (row: WireObject) => {
      seen = true;
      if (typeof row.role !== "string" || !Object.hasOwn(messages, row.role)) return;
      const bucket = messages[row.role as keyof typeof messages];
      bucket.entries++;
      for (const part of [row.content, row.command, row.output, row.summary, ...array(row.content)]) {
        const value = typeof part === "string" ? part : record(part).text ?? record(part).thinking;
        if (typeof value === "string") bucket.textBytes += Buffer.byteLength(value);
      }
    };
    const data = await this.native.request("get_messages", { sessionId }, 15_000, add);
    if (!seen) for (const row of array(data.messages)) add(record(row));
    const { id, provider } = record(state.model);
    const snapshot: WebContextSnapshot = { source: "context", capturedAt: Date.now(), messages,
      model: typeof id === "string" && typeof provider === "string" ? { id, provider } : null,
      systemPrompt: { textBytes: 0 }, activeTools: Array.isArray(state.activeTools) ? state.activeTools.length : null };
    return success({ snapshot });
  }

  async prompt(input: WireObject, timeout?: number) {
    const sessionId = String(input.sessionId);
    const pending = this.#preparing.get(sessionId);
    const durable = this.#routes.get(sessionId);
    if (pending) {
      if (!input.clientMessageId || pending.input.clientMessageId !== input.clientMessageId) {
        throw new WebError(409, "session_busy", "正在准备本轮输入。");
      }
      if (!durable || pending.durable !== durable) throw new WebError(409, "session_changed", "会话已切换，请刷新。");
      if (!isDeepStrictEqual(input, pending.input)) {
        throw new WebError(409, "client_message_id_conflict", "这条消息编号已经用于其他输入。");
      }
      return { ...await pending.result, duplicate: true };
    }
    const result = this.#prepare(sessionId, input, timeout);
    this.#preparing.set(sessionId, { input, durable, result });
    try { return await result; }
    finally { this.#preparing.delete(sessionId); }
  }

  async #prepare(sessionId: string, input: WireObject, timeout?: number) {
    const state = await this.native.request("get_state", { sessionId });
    const durable = state.sessionId;
    if (typeof durable !== "string" || this.#routes.get(sessionId) !== durable) {
      throw new WebError(409, "session_changed", "会话已切换，请刷新。");
    }
    const usage = modelUsage(state);
    if (state.autoCompactionEnabled === true && !state.isStreaming && !state.isCompacting && !state.pendingMessageCount &&
        !array(state.pendingDialogs).length && !array(state.pendingQuestions).length &&
        usage && typeof usage.tokens === "number" && usage.tokens >= Math.floor(usage.window * (this.#threshold(usage.model) ?? 80) / 100)) {
      const result = await this.native.request("compact", { sessionId }, 180_000);
      if (result.aborted || result.error || result.errorMessage || result.success === false) {
        throw new WebError(409, "compact_failed", "自动压缩未完成，消息尚未发送。");
      }
      this.#db.query("DELETE FROM injected WHERE session=?").run(durable);
    }
    if (this.#routes.get(sessionId) !== durable) throw new WebError(409, "session_changed", "会话已切换，请刷新。");
    const fresh = !this.#db.query("SELECT 1 FROM injected WHERE session=?").get(durable);
    const prompts = this.#db.query<Pick<Prompt, "name" | "text">, [number]>(
      "SELECT name, text FROM prompts WHERE enabled=1 AND (mode='always' OR ?=1) ORDER BY rowid").all(Number(fresh));
    const message = prompts.length
      ? prompts.map(row => "[" + row.name + "]\n" + row.text).join("\n\n") + "\n\n" + String(input.message ?? "")
      : input.message;
    if (typeof message === "string" && message.length > 200_000) throw new WebError(413, "prompt_too_large", "提示词与消息合计超过 20 万字符。");
    const reply = await this.native.request("prompt", { ...input, message, titleHint: input.message }, timeout);
    if (fresh && this.#routes.get(sessionId) === durable && !reply.duplicate && reply.disposition !== "handled") this.#db.query("INSERT OR IGNORE INTO injected VALUES(?)").run(durable);
    return reply;
  }
}
