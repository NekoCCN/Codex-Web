// Deterministic, offline ACP agent. All communication uses stdio.
import { appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";

const [file, mode] = process.argv.slice(2);
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
const reply = (id, result) => send({ id, result });
const log = event => appendFileSync(file, JSON.stringify(event) + "\n", { mode: 0o600 });
const sessionId = "alpha";
const update = update => send({ method: "session/update", params: { sessionId, update } });
let selected = mode === "rotating" && existsSync(file) ? "local/fine" : "local-default", effort = "low", pending;
const config = () => mode === "readonly" ? [] : [
  { id: "deployment", category: "model", type: "select", name: "Deployment", currentValue: selected,
    options: [{ group: "demo", name: "Demo", options: [
      { value: "local-default", name: "Default" }, { value: "local/fine", name: "Fine" },
    ] }] },
  { id: "effort", category: "thought_level", type: "select", name: "Effort", currentValue: effort,
    options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
];
const permission = {
  sessionId, toolCall: { toolCallId: "call-1", kind: "execute", title: "Review action", rawInput: { command: "echo demo" } },
  options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }, { optionId: "deny", name: "No", kind: "reject_once" }],
};
function done(text) {
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: text.slice(0, 4) } });
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: text.slice(4) } });
  reply(pending, { stopReason: mode === "failed" ? "max_tokens" : "end_turn" });
  pending = undefined;
}

for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  const { method, id, params } = frame;
  log({ ...frame, pid: process.pid });
  if (method === "initialize") {
    if (mode === "broken") process.stdout.write("bad frame\n");
    else reply(id, { protocolVersion: mode === "incompatible" ? 9 : 1, agentCapabilities: {} });
  } else if (method === "session/new") {
    if (mode === "auth") send({ id, error: { code: -32000, message: "untrusted /home/secret" } });
    else reply(id, { sessionId, configOptions: config() });
  } else if (method === "session/set_config_option") {
    if (mode !== "mismatch") {
      if (params.configId === "deployment") selected = params.value;
      if (params.configId === "effort") effort = params.value;
    }
    reply(id, { configOptions: config() });
  } else if (method === "session/prompt") {
    pending = id;
    const text = params.prompt[0].text;
    if (text.startsWith("Reply with exactly ")) {
      done(mode === "bad-nonce" ? "bad" : text.split(" ")[3].slice(0, -1));
    } else if (mode === "terminal") {
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Starting now" } });
      update({ sessionUpdate: "tool_call", ...permission.toolCall, status: "in_progress" });
      for (const [terminal_id, data] of [["other", "wrong terminal"], ["call-1", "first "], ["call-1", "second token=FAKE_PRIVATE"]]) {
        update({ sessionUpdate: "tool_call_update", toolCallId: "call-1", _meta: { terminal_output_delta: { terminal_id, data } } });
      }
      update({ sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "completed", rawOutput: "private raw output" });
      update({ sessionUpdate: "tool_call", ...permission.toolCall, toolCallId: "silent", status: "completed", content: [] });
      done("Done");
    } else if (mode === "stalled") {
      send({ method: "session/request_permission", id: "perm", params: permission });
    } else if (mode === "interactive" && !text.startsWith("Follow-up")) {
      update({ sessionUpdate: "tool_call", ...permission.toolCall, status: "pending" });
      update({ sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "in_progress",
        content: [{ type: "content", content: { type: "text", text: "awaiting approval" } }] });
      update({ sessionUpdate: "agent_thought_chunk", toolCallId: "call-1",
        content: [{ type: "content", content: { type: "text", text: "private" } }] });
      send({ method: "fs/read_text_file", id: "unsupported", params: { sessionId, path: "/discard" } });
      send({ method: "session/request_permission", id: "perm", params: permission });
    } else if (mode === "unsafe") {
      send({ method: "session/request_permission", id: "perm", params: { ...permission,
        toolCall: { ...permission.toolCall, rawInput: { command: "env TOKEN=FAKE_PRIVATE_VALUE" } } } });
    } else if (mode === "cross-session") {
      send({ method: "session/request_permission", id: "perm", params: { ...permission, sessionId: "different" } });
    } else done("answer " + selected + " " + effort);
  } else if (method === "session/cancel") {
    if (pending) reply(pending, { stopReason: "cancelled" });
  } else if (id === "perm" && mode !== "stalled") {
    const outcome = frame.result.outcome;
    const accepted = outcome.outcome === "selected" && outcome.optionId === "once";
    update({ sessionUpdate: "tool_call_update", toolCallId: "call-1", status: accepted ? "completed" : "failed",
      content: [{ type: "content", content: { type: "text", text: "demo" } }] });
    done(accepted ? "permitted" : "refused");
  }
}
