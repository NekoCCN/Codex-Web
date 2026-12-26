import { array, record, type WireObject } from "../protocol.ts";
import { failureMessage, itemMessages, str, Timeline, toolData } from "./projection.ts";

type Pending = { item: WireObject; timestamp: number; output: string };
type Emit = (frame: WireObject) => void;

export class Items {
  readonly #pending = new Map<string, Pending>();
  readonly terminals = new Map<string, number>();

  constructor(readonly timeline: Timeline, readonly emit: Emit) {}

  find(id: unknown) { return this.#pending.get(str(id))?.item; }

  messages() {
    return this.timeline.messages.concat([...this.#pending.values()].flatMap(({ item, timestamp }) =>
      itemMessages(item, timestamp, false)));
  }

  start(item: WireObject) {
    const id = str(item.id);
    if (!id || this.#pending.has(id)) return;
    const timestamp = this.timeline.timestamp(item.startedAtMs);
    this.#pending.set(id, { item, timestamp, output: "" });
    const tool = toolData(item);
    if (tool) {
      this.emit({ type: "tool_execution_start", toolCallId: id, toolName: tool.name, args: tool.args });
    } else {
      const [message] = itemMessages(item, timestamp, false);
      if (message && item.type !== "reasoning") this.emit({ type: "message_start", message, streaming: true });
    }
  }

  update(method: string, params: WireObject) {
    const id = str(params.itemId);
    const live = this.#pending.get(id);
    if (!live) return;
    const { item, timestamp } = live;
    const delta = str(params.delta ?? params.message);
    if (method === "item/agentMessage/delta" || method === "item/plan/delta" || method === "item/reasoning/summaryTextDelta") {
      if (!delta) return;
      const reasoning = method === "item/reasoning/summaryTextDelta";
      if (reasoning) {
        const summary = array(item.summary).map(str);
        if (!summary.length) this.emit({ type: "message_start", message: itemMessages(item, timestamp, false)[0], streaming: true });
        const index = typeof params.summaryIndex === "number" && params.summaryIndex >= 0 && params.summaryIndex < 256 ? params.summaryIndex : 0;
        summary[index] = (summary[index] ?? "") + delta;
        item.summary = summary;
      } else item.text = str(item.text) + delta;
      this.emit({ type: "message_update", message: itemMessages(item, timestamp, false)[0],
        assistantMessageEvent: { type: reasoning ? "thinking_delta" : "text_delta", contentIndex: 0, delta } });
      return;
    }
    if (method === "item/fileChange/patchUpdated" && Array.isArray(params.changes)) item.changes = params.changes;
    const tool = toolData(item);
    if (!tool) return;
    live.output = (live.output + delta).slice(-32768);
    this.emit({ type: "tool_execution_update", toolName: tool.name, toolCallId: id, args: tool.args,
      partialResult: { content: [{ type: "text", text: live.output || tool.output }] } });
  }

  complete(turnId: string, item: WireObject) {
    const id = str(item.id);
    const live = this.#pending.get(id);
    this.#pending.delete(id);
    const timestamp = live?.timestamp ?? this.timeline.timestamp(item.startedAtMs);
    if (item.type === "commandExecution") {
      if (str(item.processId)) this.terminals.set(str(item.processId), timestamp);
      if (!item.aggregatedOutput && live?.output) item.aggregatedOutput = live.output;
    }
    const messages = itemMessages(item, timestamp);
    this.timeline.item(turnId, item, messages);
    const tool = toolData(item);
    if (tool) {
      const result = messages[1];
      if (!result) return;
      this.emit({ type: "tool_execution_end", toolCallId: id, toolName: tool.name, args: tool.args, result, isError: result.isError });
      this.emit({ type: "message_end", message: result });
    } else for (const message of messages) this.emit({ type: "message_end", message });
  }

  finish(turn: WireObject) {
    for (const item of array(turn.items).map(record)) if (this.#pending.has(str(item.id))) this.complete(str(turn.id), item);
    this.#pending.clear();
    const message = failureMessage(turn, this.timeline.timestamp(Date.now()));
    if (message) {
      this.timeline.add("message", `error_${str(turn.id)}`, { message });
      this.emit({ type: "message_end", message });
    }
  }
}
