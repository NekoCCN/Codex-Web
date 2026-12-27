import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { record, WebError, type WireObject } from "../protocol.ts";
import { SharedSocket } from "./socket.ts";

const maxFrame = 48 * 1024 * 1024;
type Pending = {
  method: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (value: WireObject) => void;
  reject: (error: WebError) => void;
};

export const disconnected = () => new WebError(503, "engine_unavailable", "Codex 已断开，未确认的请求不会自动重发。");
export const invalidReply = () => new WebError(502, "invalid_engine_reply", "Codex 未返回可核验的结果，请先刷新状态。");
export const busy = () => new WebError(409, "session_busy", "当前回合尚未结束，或仍有待处理的请求。");
export const stale = () => new WebError(409, "resume_source_changed", "Codex 会话记录或工作目录已变化，请刷新后重试。");

// RPC errors can contain provider payloads, local file paths and bearer tokens.
export function codexError(value: unknown, method = ""): WebError {
  const error = record(value);
  const message = String(error.message ?? "");
  const info = error.codexErrorInfo ?? record(error.data).codexErrorInfo;
  const hint = String(typeof info === "object" ? Object.keys(record(info))[0] : info) + " " + message;
  if (error.code === -32601 || /unknown method|method not found/iu.test(message)) {
    return new WebError(409, "unsupported", "当前 Codex 版本不支持此操作，请检查 app-server 版本。");
  }
  if (/unauthorized|login required|not authenticated|auth(entication)? (required|failed)|api.?key (is )?(missing|required)|401\b/iu.test(hint)) {
    return new WebError(409, "codex_auth", "请在本机登录 Codex，或检查模型服务的凭据。");
  }
  if (/rateLimit|usageLimit|SpendLimit|budgetExceeded|quota|too many requests|429\b/iu.test(hint)) {
    return new WebError(429, "codex_limit", "Codex 或模型服务已达到用量、预算或速率限制。");
  }
  if (/modelNotFound|model.*(not (found|supported|available)|unavailable|unsupported)|unsupported model/iu.test(hint)) {
    return new WebError(409, "model_not_found", "此模型不可用，请检查服务商配置或切换模型。");
  }
  if (/contextWindowExceeded|context (window|length)/iu.test(hint)) {
    return new WebError(409, "context_full", "上下文已满，请压缩或新建会话。");
  }
  if (/sandbox|permission denied|not permitted|forbidden|approval policy|403\b/iu.test(hint)) {
    return new WebError(403, "codex_permission_denied", "Codex 沙箱、访问权限或受管策略拒绝了此次操作。");
  }
  if (/thread.*(not found|does not exist)|no rollout found|rollout.*not found/iu.test(hint)) return stale();
  if (/activeTurnNotSteerable|turn.*(already|in progress|not active)|thread.*busy/iu.test(hint)) return busy();
  if (/httpConnectionFailed|responseStream|serverOverloaded|connect.*(failed|refused)|stream disconnected/iu.test(hint)) {
    return new WebError(502, "codex_provider_unavailable", "模型服务连接失败或响应中断，请核对当前回合状态。");
  }
  if (method === "initialize") return new WebError(503, "incompatible_engine", "Codex 握手失败，请检查 CLI 版本与配置。");
  return new WebError(409, "engine_refused", "Codex 未接受此次操作，请检查模型配置、权限和当前会话状态。");
}

export class Rpc {
  readonly #proc?: ChildProcessWithoutNullStreams;
  readonly socket?: SharedSocket;
  readonly #pending = new Map<string, Pending>();
  readonly #closed?: Promise<void>;
  #failed?: WebError;
  #stop?: Promise<void>;
  #counter = 0;

  constructor(command: readonly [string, ...string[]], cwd: string, env: NodeJS.ProcessEnv,
    readonly receive: (method: string, params: WireObject, id?: string | number) => void,
    readonly onExit: (error: WebError) => void) {
    if (env.CODEX_WEB_APP_SERVER_SOCKET !== undefined) {
      this.socket = new SharedSocket(env.CODEX_WEB_APP_SERVER_SOCKET, env,
        line => this.#frame(line), error => this.#fail(error));
      return;
    }
    // Bridge credentials are only for this process. Codex and its spawned tools must not inherit them.
    const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
      !/^(?:CODEX_WEB_|OMO_WEB_|WEB_ACP_MANIFEST$|CODEX_THREAD_ID$|CODEX_SESSION_ID$)/iu.test(key)));
    const [program, ...args] = command;
    const proc = this.#proc = spawn(program, args, {
      cwd, env: childEnv, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32",
    });
    proc.stderr.resume();
    const fail = () => this.#fail(disconnected());
    this.#closed = new Promise(resolve => {
      proc.once("error", error => {
        this.#fail("code" in error && error.code === "ENOENT"
          ? new WebError(503, "engine_unavailable", "找不到 codex 命令，请安装 Codex CLI 或配置 CODEX_WEB_BIN。")
          : disconnected());
        resolve();
      });
      proc.once("exit", () => { fail(); resolve(); });
    });
    proc.stdin.on("error", fail);
    proc.stdout.on("error", fail);
    proc.stderr.on("error", () => {});
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    proc.stdout.on("data", (chunk: Buffer) => {
      if (this.#failed) return;
      const text = decoder.write(chunk);
      for (let offset = 0; offset < text.length;) {
        const newline = text.indexOf("\n", offset);
        const part = text.slice(offset, newline < 0 ? undefined : newline);
        if (buffer.length + part.length > maxFrame) {
          this.#fail(new WebError(502, "engine_frame_too_large", "Codex 响应过大，连接已关闭。请先确认操作结果。"));
          return;
        }
        buffer += part;
        if (newline < 0) return;
        const line = buffer;
        buffer = "";
        offset = newline + 1;
        if (!line.trim()) continue;
        this.#frame(line);
        if (this.#failed) return;
      }
    });
  }

  #frame(line: string) {
    if (this.#failed) return;
    if (Buffer.byteLength(line) > maxFrame) {
      return this.#fail(new WebError(502, "engine_frame_too_large", "Codex 响应过大，连接已关闭。请先确认操作结果。"));
    }
    try {
      const frame = record(JSON.parse(line));
      const { method, id } = frame;
      if (typeof method === "string") {
        if (id !== undefined && typeof id !== "string" && typeof id !== "number") return this.#fail(invalidReply());
        this.receive(method, record(frame.params), id);
      } else if (typeof id === "string") {
        const pending = this.#pending.get(id);
        if (!pending) return;
        this.#pending.delete(id);
        clearTimeout(pending.timer);
        if (frame.error) pending.reject(codexError(frame.error, pending.method));
        else if (frame.result && typeof frame.result === "object" && !Array.isArray(frame.result)) pending.resolve(record(frame.result));
        else pending.reject(invalidReply());
      } else this.#fail(invalidReply());
    } catch { this.#fail(invalidReply()); }
  }

  #fail(error: WebError) {
    if (this.#failed) return;
    this.#failed = error;
    for (const { reject, timer } of this.#pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    this.#pending.clear();
    this.onExit(error);
    void this.stop();
  }

  send(message: WireObject): void {
    if (this.#failed) throw this.#failed;
    try {
      const line = JSON.stringify(message);
      if (this.socket) this.socket.send(line);
      else this.#proc!.stdin.write(line + "\n");
    } catch {
      this.#fail(disconnected());
      throw disconnected();
    }
  }

  async request(method: string, params: WireObject = {}, timeout = 30_000, onSent?: (id: string) => void): Promise<WireObject> {
    if (this.socket && method === "initialize") await this.socket.ready;
    if (this.#failed) return Promise.reject(this.#failed);
    if (this.#pending.size >= 128) return Promise.reject(new WebError(429, "bridge_busy", "Codex 请求过多，请稍后重试。"));
    const id = `web-${++this.#counter}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new WebError(504, "engine_timeout", "Codex 未及时确认，请检查会话状态，避免重复提交。"));
      }, timeout);
      this.#pending.set(id, { method, resolve, reject, timer });
      this.send({ id, method, params });
      onSent?.(id);
    });
  }

  stop(): Promise<void> {
    return this.#stop ??= this.#shutdown();
  }

  async #shutdown() {
    if (this.socket) {
      this.#failed ??= disconnected();
      for (const { reject, timer } of this.#pending.values()) {
        clearTimeout(timer);
        reject(this.#failed);
      }
      this.#pending.clear();
      await this.socket.stop();
      return;
    }
    const proc = this.#proc;
    if (!proc) return;
    if (!proc.stdin.destroyed) proc.stdin.end();
    const timer = setTimeout(() => {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      if (proc.pid && process.platform !== "win32") {
        try { process.kill(-proc.pid, "SIGKILL"); return; } catch { /* child may have exited */ }
      }
      proc.kill("SIGKILL");
    }, 3000);
    try { await this.#closed; } finally {
      clearTimeout(timer);
      proc.stdin.destroy();
      proc.stdout.destroy();
      proc.stderr.destroy();
    }
  }
}
