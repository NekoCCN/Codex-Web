import { spawn } from "node:child_process";
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { array, record, type WireObject } from "../protocol.ts";
import { clean, redactCredentials } from "../native-runtime-task-output.ts";
import { failure, trustedFile } from "./files.ts";

const argument = z.string().max(4096).refine(text => !text.includes("\0"));
const command = z.strictObject({
  command: argument.refine(isAbsolute), args: z.array(argument).max(64).default([]),
});
export const executable = z.union([argument.refine(isAbsolute), command]);
export type Executable = z.infer<typeof executable>;
type Launch = { command: string; args: string[]; env: NodeJS.ProcessEnv };
type Choice = { id: string; label: string };
type Option = { key?: string; selected?: string; choices: Choice[] };
export type AcpHooks = {
  message: (message: WireObject) => void;
  partial?: (text: string, call?: string) => void;
  ask: (question: WireObject, answer: (value?: string) => void) => void;
};

const inherited = ["PATH", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "TMPDIR", "TMP", "TEMP",
  "LANG", "LC_ALL", "LC_CTYPE", "TERM", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "CODEX_HOME", "PI_CODING_AGENT_DIR"];

async function resolveLaunch(spec: Executable, env: NodeJS.ProcessEnv): Promise<Launch> {
  const child = Object.fromEntries(inherited.flatMap(key => env[key] ? [[key, env[key]]] : []));
  if (typeof spec === "string" && spec.endsWith(".mjs")) {
    // Trusted OmO manifests export launch metadata. Use our own ACP permission flow.
    await trustedFile(spec);
    const adapter = await import(pathToFileURL(spec).href);
    if (adapter.protocolVersion !== 1 || typeof adapter.command !== "string") throw failure("unsupported");
    const name = adapter.command;
    const resolved = isAbsolute(name) ? name : /^[a-zA-Z0-9._-]+$/.test(name)
      ? Bun.which(name, { PATH: env.PATH }) : null;
    if (!resolved) throw failure("manifest_unavailable");
    const options = command.parse({ command: await realpath(resolved), args: adapter.args });
    await trustedFile(options.command);
    const overlay = typeof adapter.buildEnv === "function" ? adapter.buildEnv(env) : adapter.env;
    const extra = z.record(z.string(), z.string()).parse(overlay ?? {});
    for (const key of Object.keys(extra)) if (/^(?:(?:OMO|CODEX|ANOTHER_PI)_)?WEB_/iu.test(key)) delete extra[key];
    return { ...options, env: { ...child, ...extra } };
  }
  const direct = typeof spec === "string" ? { command: spec, args: [] } : spec;
  await trustedFile(direct.command);
  return { ...direct, env: child };
}

export const portableModel = z.string().max(160).regex(/^[^\s\p{Cc}\p{Cf}\p{Cs}]+$/u).refine(id => id !== "[redacted]");
function option(config: readonly unknown[], category: "model" | "thought_level"): Option {
  const rows = config.map(record).filter(row => row.type === "select");
  const row = rows.find(item => item.category === category) ?? rows.find(item => item.id === category);
  if (!row || typeof row.id !== "string") return { choices: [] };
  const choices: Choice[] = [];
  for (const entry of array(row.options)) {
    const group = record(entry);
    for (const item of (Array.isArray(group.options) ? group.options : [entry]).map(record)) {
      const id = portableModel.safeParse(item.value);
      if (id.success && !choices.some(choice => choice.id === id.data)) {
        choices.push({ id: id.data, label: typeof item.name === "string" ? item.name.slice(0, 160) : id.data });
      }
    }
  }
  return { key: row.id, selected: portableModel.safeParse(row.currentValue).data, choices };
}

const permission = z.object({
  toolCall: z.object({
    toolCallId: z.string().min(1).max(256), title: z.string().max(2000).optional(),
    kind: z.string().max(80).optional(), rawInput: z.unknown().optional(),
    locations: z.array(z.object({ path: z.string().max(4096) })).max(32).optional(),
  }),
  options: z.array(z.object({
    name: z.string().min(1).max(512), optionId: z.string().min(1).max(256),
    kind: z.enum(["allow_once", "allow_always", "reject_once", "reject_always"]),
  })).min(1).max(20),
});

const timeout = 8_000;
const turnTimeout = 30 * 60_000;
const maxUpdate = 1024 * 1024;
const toolNames: Record<string, string> = { execute: "bash", read: "read", edit: "edit", search: "grep", fetch: "webfetch" };
const sensitive = /(?:api[_ -]?key|password|passwd|credential|secret|token|authorization|cookie|private[_ -]?key)/iu;

// A user must be able to review the actual operation. Never offer approval of
// an obscured or truncated command, even if a less specific title is present.
function permissionMessage(tool: z.infer<typeof permission>["toolCall"]) {
  let hidden = false;
  const raw = JSON.stringify(tool.rawInput, (key, value: unknown) => {
    if (sensitive.test(key) || (typeof value === "string" &&
        (redactCredentials(value) !== value || clean(value) !== value))) hidden = true;
    return value;
  }, 2);
  const detail = [tool.title, ...(tool.locations ?? []).map(location => location.path), raw].filter(Boolean).join("\n");
  if (hidden || !detail.trim()) return;
  const lines = [tool.kind, detail].filter(Boolean).join("\n");
  if (lines.length > 12_000 || clean(lines) !== lines || redactCredentials(lines) !== lines) return;
  return lines;
}

/** One stdio session per child. No shell, filesystem service or client terminal capability. */
export class Acp {
  #proc;
  #seq = 0;
  #id = "";
  #config: readonly unknown[] = [];
  #pending?: { id: number; resolve: (reply: WireObject) => void; reject: (reason: Error) => void };
  #closing = false;
  #prompting = false;
  #text = "";
  #replyStart = 0;
  #tools = new Map<string, { name: string; output: string; truncated: boolean }>();
  #buffered = 0;
  #permissions = new Map<string | number, () => void>();

  private constructor(launch: Launch, readonly cwd: string, readonly hooks?: AcpHooks) {
    this.#proc = spawn(launch.command, launch.args, { cwd, env: launch.env, windowsHide: true,
      detached: process.platform !== "win32", stdio: ["pipe", "pipe", "ignore"] });
    const lost = () => this.close();
    this.#proc.once("error", lost);
    this.#proc.once("exit", lost);
    this.#proc.stdin.on("error", lost);
    this.#proc.stdout.on("error", lost);
    this.#proc.stdout.setEncoding("utf8");
    let rest = "";
    this.#proc.stdout.on("data", (chunk: string) => {
      if (this.#closing) return;
      const lines = (rest + chunk).split("\n");
      rest = lines.pop()!;
      if (rest.length > maxUpdate) return lost();
      try {
        for (const line of lines) {
          if (line.length > maxUpdate) return lost();
          if (line.trim()) this.#receive(record(JSON.parse(line)));
        }
      } catch { lost(); }
    });
  }

  static async open(spec: Executable, env: NodeJS.ProcessEnv, cwd: string,
    model?: string, reasoning?: string, hooks?: AcpHooks, signal?: AbortSignal) {
    const launch = await resolveLaunch(spec, env);
    signal?.throwIfAborted();
    const client = new Acp(launch, cwd, hooks);
    signal?.addEventListener("abort", () => client.close(), { once: true });
    try {
      const info = await client.#request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      if (info.protocolVersion !== 1) throw failure("unsupported");
      const session = await client.#request("session/new", { cwd, mcpServers: [] });
      if (typeof session.sessionId !== "string" || !session.sessionId || session.sessionId.length > 256) throw failure();
      client.#id = session.sessionId;
      client.#config = array(session.configOptions);
      if (model) await client.#set("model", model);
      if (reasoning) await client.#set("thought_level", reasoning);
      if (model && client.model.selected !== model) throw failure("external_model_unconfirmed");
      return client;
    } catch (error) {
      client.close();
      throw error;
    }
  }

  get model() { return option(this.#config, "model"); }
  get reasoning() { return option(this.#config, "thought_level"); }

  async #set(category: "model" | "thought_level", value: string) {
    const setting = option(this.#config, category);
    if (setting.selected === value) return;
    if (!setting.key || !setting.choices.some(choice => choice.id === value)) throw failure("external_model_read_only");
    const result = await this.#request("session/set_config_option", { sessionId: this.#id, configId: setting.key, value });
    this.#config = array(result.configOptions);
    if (option(this.#config, category).selected !== value) throw failure("external_model_unconfirmed");
  }

  #send(value: WireObject) {
    if (this.#closing) throw failure();
    this.#proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
  }

  #request(method: string, params: WireObject, ms = timeout) {
    if (this.#pending || this.#closing) throw failure();
    const id = ++this.#seq;
    const result = Promise.withResolvers<WireObject>();
    this.#pending = { id, resolve: result.resolve, reject: result.reject };
    const timer = setTimeout(() => this.close(), ms);
    try { this.#send({ id, method, params }); }
    catch { this.close(); }
    return result.promise.finally(() => clearTimeout(timer));
  }

  #receive(frame: WireObject) {
    if (frame.jsonrpc !== "2.0") throw failure();
    const { id, method } = frame;
    if (method === undefined) {
      const pending = this.#pending;
      if (!pending || pending.id !== id) return;
      this.#pending = undefined;
      if (frame.error != null) {
        const code = record(frame.error).code;
        pending.reject(failure(code === -32000 ? "external_auth_required" : code === -32601 ? "unsupported" : "dispatch_rejected"));
      } else pending.resolve(record(frame.result));
      return;
    }
    const params = record(frame.params);
    if (typeof id === "string" || typeof id === "number") {
      if (method === "session/request_permission") this.#permission(id, params);
      else this.#send({ id, error: { code: -32601, message: "Method not supported" } });
      return;
    }
    if (method !== "session/update" || !this.#id || params.sessionId !== this.#id) return;
    const item = record(params.update);
    if (item.sessionUpdate === "config_option_update") this.#config = array(item.configOptions);
    if (!this.#prompting) return;
    if (item.sessionUpdate === "agent_message_chunk") {
      const block = record(item.content);
      if (block.type === "text" && typeof block.text === "string") {
        if (this.#text.length + block.text.length > maxUpdate) throw failure();
        this.#text += block.text;
        this.hooks?.partial?.(this.#text.slice(this.#replyStart));
      }
    }
    if (typeof item.toolCallId !== "string" || !this.hooks ||
        (item.sessionUpdate !== "tool_call" && item.sessionUpdate !== "tool_call_update")) return;
    const call = item.toolCallId;
    if (item.sessionUpdate === "tool_call" && !this.#tools.has(call)) {
      if (!call || call.length > 1024 || this.#tools.size >= 1024) throw failure();
      const name = Object.hasOwn(toolNames, String(item.kind)) ? toolNames[String(item.kind)] : "acp";
      this.#tools.set(call, { name, output: "", truncated: false });
      const text = this.#text.slice(this.#replyStart);
      this.#replyStart = this.#text.length;
      this.hooks.message({ role: "assistant", content: [
        ...(text ? [{ type: "text", text }] : []),
        { type: "toolCall", name, id: call, arguments: record(item.rawInput) },
      ] });
    }
    const tool = this.#tools.get(call);
    if (!tool) return;
    // ACP content replaces the display. codex-acp sends terminal text separately as matched deltas.
    const chunk = record(record(item._meta).terminal_output_delta);
    const append = tool.name === "bash" && chunk.terminal_id === call && typeof chunk.data === "string";
    if (append || Array.isArray(item.content)) {
      const output = append ? tool.output + chunk.data : array(item.content).map(part => record(record(part).content))
        .filter(block => block.type === "text" && typeof block.text === "string").map(block => block.text).join("\n");
      this.#buffered -= tool.output.length;
      tool.output = output.slice(0, Math.min(128 * 1024, maxUpdate - this.#buffered));
      tool.truncated = (append && tool.truncated) || tool.output.length < output.length;
      this.#buffered += tool.output.length;
      this.hooks.partial?.(tool.output, call);
    }
    if (item.status === "completed" || item.status === "failed") {
      this.hooks.message({ role: "toolResult", toolName: tool.name, toolCallId: call,
        isError: item.status === "failed", content: tool.output, ...(tool.truncated && { truncated: true }) });
      this.#buffered -= tool.output.length;
      this.#tools.delete(call);
    }
  }

  #permission(id: string | number, params: WireObject) {
    if (this.#permissions.has(id)) throw failure();
    const parsed = permission.safeParse(params);
    const cancel = () => this.#send({ id, result: { outcome: { outcome: "cancelled" } } });
    if (!this.#prompting || !this.hooks || !parsed.success || this.#permissions.size >= 8 || !this.#id || params.sessionId !== this.#id) return cancel();
    const { toolCall, options } = parsed.data;
    if (new Set(options.map(row => row.optionId)).size !== options.length) return cancel();
    const labels = options.map((row, i) => `${i + 1}. ${row.kind} · ${row.name}`);
    const message = permissionMessage(toolCall);
    if (!message || labels.some(label => clean(label) !== label || redactCredentials(label) !== label || /[\r\n]/u.test(label))) return cancel();
    this.#permissions.set(id, cancel);
    this.hooks.ask({ method: "select", title: "ACP", message, options: labels }, value => {
      if (!this.#permissions.delete(id)) return;
      const selected = value && options[labels.indexOf(value)];
      if (!selected) return cancel();
      this.#send({ id, result: { outcome: { outcome: "selected", optionId: selected.optionId } } });
    });
  }

  async prompt(text: string, ms = turnTimeout) {
    this.#text = "";
    this.#replyStart = this.#buffered = 0;
    this.#tools.clear();
    this.#prompting = true;
    try {
      const result = await this.#request("session/prompt", { sessionId: this.#id, prompt: [{ type: "text", text }] }, ms);
      if (result.stopReason !== "end_turn" || this.#permissions.size) throw failure();
      return this.#text.slice(this.#replyStart);
    } finally { this.#prompting = false; }
  }

  close() {
    if (this.#closing) return;
    try {
      for (const cancel of this.#permissions.values()) cancel();
      if (this.#id && this.#pending) this.#send({ method: "session/cancel", params: { sessionId: this.#id } });
    } catch { /* closed stream */ }
    this.#permissions.clear();
    this.#closing = true;
    this.#pending?.reject(failure());
    this.#pending = undefined;
    this.#proc.stdin.end();
    const pid = this.#proc.pid;
    const reap = () => {
      if (this.#proc.exitCode !== null || this.#proc.signalCode !== null) return;
      try {
        if (pid && process.platform !== "win32") process.kill(-pid, "SIGKILL");
        else this.#proc.kill("SIGKILL");
      } catch { /* already gone */ }
    };
    setTimeout(reap, 750).unref();
  }
}
