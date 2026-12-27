import { z } from "zod";
import { record, WebError, type WireObject } from "../protocol.ts";
import { busy, invalidReply, type Rpc } from "./rpc.ts";

const ticket = z.uuid();
export const threadToolRequest = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("remote-status") }),
  z.strictObject({ action: z.literal("voice-status") }),
  z.strictObject({ action: z.literal("memory-status") }),
  z.strictObject({ action: z.literal("memory-read"), confirmed: z.literal(true) }),
  z.strictObject({ action: z.literal("prepare") }),
  z.strictObject({ action: z.literal("sample"), ticket, confirmed: z.literal(true),
    prompt: z.string().trim().min(1).max(8192).refine(text => !text.includes("\0")) }),
  z.strictObject({ action: z.literal("cancel"), ticket }),
]);

type Pending = { ticket: string; requestId?: string; cancel?: Promise<unknown> };
type Prepared = { ticket: string; expires: number; source: string; version: number };
const stale = () => new WebError(409, "sample_stale", "临时提问已过期或会话发生变化，请重新确认。");
const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const textLimit = 128 * 1024;
function bounded(text: unknown) {
  if (text === null) return { text: null };
  if (typeof text !== "string") throw invalidReply();
  return { text: text.slice(0, textLimit), truncated: text.length > textLimit };
}

// RealtimeVoice in app-server 0.180.0. Project only documented, public identifiers.
const voiceIds = new Set([
  "alloy", "arbor", "ash", "aube", "ballad", "breeze", "bubbie", "cedar", "coral", "cove", "echo", "ember",
  "haetsal", "hanul", "himari", "juniper", "leher", "maple", "marin", "miko", "neer", "porto", "rindo", "rio",
  "rivage", "sage", "selva", "shimmer", "sol", "sonna", "spruce", "tinta", "vale", "verse", "viola",
]);
function publicVoices(value: unknown) {
  const voices = record(value);
  const groups = ["V1", "V2", "V3"].flatMap(version => {
    const entries = voices[version.toLowerCase()];
    if (!Array.isArray(entries)) return [];
    const names = [...new Set(entries.filter((id): id is string => typeof id === "string" && voiceIds.has(id)))];
    const choice = voices["default" + version];
    const preferred = typeof choice === "string" && names.includes(choice) ? choice : undefined;
    return names.length ? [{ version, names, preferred }] : [];
  });
  if (!groups.length) throw invalidReply();
  return groups;
}

/** One-use, per-binding tickets. The browser never supplies a native thread,
 * turn or request ID. Only the final model response is exposed. */
export class ThreadTools {
  #prepared?: Prepared;
  #pending?: Pending;
  constructor(private readonly rpc: Rpc, private readonly threadId: string) {}

  async #latest() {
    const result = await this.rpc.request("thread/turns/list", {
      threadId: this.threadId, limit: 1, sortDirection: "desc", itemsView: "summary",
    }, 8000);
    if (!Array.isArray(result.data)) throw invalidReply();
    if (!result.data.length) throw new WebError(409, "sample_no_turn", "请先完成至少一轮对话。");
    const turn = record(result.data[0]);
    if (!["completed", "failed", "interrupted"].includes(String(turn.status))) throw busy();
    if (typeof turn.id !== "string" || !turn.id) throw invalidReply();
    return turn.id;
  }

  async inspect(input: Exclude<z.infer<typeof threadToolRequest>, { action: "sample" }>, version: number) {
    switch (input.action) {
      case "remote-status": {
        const { status } = await this.rpc.request("remoteControl/status/read", {}, 8000);
        if (typeof status !== "string" || !["disabled", "connecting", "connected", "errored"].includes(status)) throw invalidReply();
        return { status };
      }
      case "voice-status": {
        const { voices } = await this.rpc.request("thread/realtime/listVoices", {}, 8000);
        const groups = publicVoices(voices);
        // One local history entry is enough to indicate presence. Never forward its contents.
        const page = await this.rpc.request("thread/realtime/list", { threadId: this.threadId, limit: 1 }, 8000).catch(() => undefined);
        const history = page?.coverage === "ready" && Array.isArray(page.data) ? (page.data.length ? "present" : "empty")
          : page?.coverage === "pending" ? "pending" : "unavailable";
        return { groups, history };
      }
      case "memory-status": {
        const data = await this.rpc.request("memory/status", {}, 10_000);
        const threads = count(data.v2ConsolidatedThreads);
        if (threads === undefined || typeof data.v2Ready !== "boolean") throw invalidReply();
        return { v2Ready: data.v2Ready, v2ConsolidatedThreads: threads };
      }
      case "memory-read": {
        const data = await this.rpc.request("thread/memory/read", { threadId: this.threadId }, 10_000);
        const { text, truncated } = bounded(data.summary);
        return { summary: text, truncated };
      }
      case "prepare": {
        if (this.#pending) throw busy();
        const source = await this.#latest();
        const ticket = crypto.randomUUID();
        this.#prepared = { source, version, ticket, expires: Date.now() + 120_000 };
        return { ticket };
      }
      case "cancel": return this.cancel(input.ticket);
    }
  }

  async cancel(ticket: string) {
    if (this.#prepared?.ticket === ticket) {
      this.#prepared = undefined;
      return { cancelled: true };
    }
    const pending = this.#pending;
    if (!pending || pending.ticket !== ticket) throw stale();
    pending.cancel ??= pending.requestId
      ? this.rpc.request("thread/sample/cancel", { requestId: pending.requestId }, 5000)
      : Promise.resolve();
    await pending.cancel;
    return { cancelled: true };
  }

  async sample(ticket: string, prompt: string, version: number): Promise<WireObject> {
    const prepared = this.#prepared;
    if (!prepared || prepared.ticket !== ticket || prepared.expires < Date.now() || prepared.version !== version) throw stale();
    this.#prepared = undefined;
    if (this.#pending) throw busy();
    const pending: Pending = { ticket };
    this.#pending = pending;
    try {
      if (await this.#latest() !== prepared.source) throw stale();
      if (pending.cancel) return { cancelled: true };
      const data = await this.rpc.request("thread/sample", {
        threadId: this.threadId, expectedTurnId: prepared.source, prompt, allowInProgressTurn: false,
        disableMcp: true, stream: false, interruptOnCancel: true,
      }, 140_000, id => { pending.requestId = id; });
      if (pending.cancel) { await pending.cancel; return { cancelled: true }; }
      if (data.sourceTurnId !== prepared.source || typeof data.responseId !== "string" || !data.responseId) throw invalidReply();
      return { ...bounded(data.text), inputTokens: count(data.inputTokens), outputTokens: count(data.outputTokens),
        cachedInputTokens: count(data.cachedInputTokens) };
    } catch (error) {
      if (pending.cancel) { await pending.cancel; return { cancelled: true }; }
      if (error instanceof WebError && error.code === "engine_timeout") await this.cancel(ticket).catch(() => {});
      throw error;
    } finally { this.#pending = undefined; }
  }
}
