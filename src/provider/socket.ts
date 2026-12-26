import { createHash } from "node:crypto";
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { WebError } from "../protocol.ts";

function invalidSocket() {
  return new WebError(503, "invalid_codex_socket", "请指定当前用户独占的 Codex app-server Unix 套接字及其规范绝对路径。");
}

const socketUnavailable = () => new WebError(503, "codex_socket_unavailable",
  "无法连接本机共享的 Codex app-server。请确认服务仍在运行，并使用支持 ws+unix 的 Bun 版本。");

function inspect(path: string) {
  try {
    if (!process.getuid || !isAbsolute(path) || resolve(path) !== path || /\p{Cc}/u.test(path) ||
        realpathSync(dirname(path)) !== dirname(path)) throw invalidSocket();
    const uid = process.getuid();
    const dir = lstatSync(dirname(path)), advertised = lstatSync(path);
    if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o022) || advertised.uid !== uid) throw invalidSocket();
    let target = path;
    if (advertised.isSymbolicLink()) {
      // Codex's unix_socket.rs binds under /tmp/codex-daemon-UID, then creates
      // one deterministic alias. Refuse every other link, including link chains.
      const privateDir = join(realpathSync("/tmp"), "codex-daemon-" + uid);
      const info = lstatSync(privateDir);
      if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o777) !== 0o700) throw invalidSocket();
      target = join(privateDir, createHash("sha256").update(path).digest("hex"));
      if (readlinkSync(path) !== target) throw invalidSocket();
    }
    const file = lstatSync(target);
    if (!file.isSocket() || file.uid !== uid || (file.mode & 0o777) !== 0o600 ||
        realpathSync(target) !== target || /[:?#%\\\s\p{Cc}]/u.test(target)) throw invalidSocket();
    return { target, dev: file.dev, ino: file.ino };
  } catch { throw invalidSocket(); }
}

/**
 * An explicit local attachment. Never spawn, bootstrap, stop or control the
 * external app-server. Deliberately no TCP, socket discovery or stdio fallback.
 */
export class SharedSocket {
  readonly ready: Promise<void>;
  readonly #ws: WebSocket;
  readonly #closed = Promise.withResolvers<void>();
  readonly #profile: string;
  #stopping = false;

  constructor(path: string, env: NodeJS.ProcessEnv, receive: (line: string) => void, fail: (error: WebError) => void) {
    const before = inspect(path);
    const home = env.CODEX_HOME || (env.HOME && join(env.HOME, ".codex"));
    if (!home || !isAbsolute(home)) throw invalidSocket();
    try { this.#profile = realpathSync(home); } catch { throw invalidSocket(); }
    const connection = Promise.withResolvers<void>();
    this.ready = connection.promise;
    let socket: WebSocket;
    try { socket = this.#ws = new WebSocket("ws+unix://" + before.target); }
    catch { throw socketUnavailable(); }
    const timeout = setTimeout(() => connection.reject(socketUnavailable()), 5000);
    socket.onopen = () => {
      try {
        const after = inspect(path);
        if (before.target !== after.target || before.dev !== after.dev || before.ino !== after.ino) throw invalidSocket();
        connection.resolve();
      } catch { connection.reject(invalidSocket()); }
    };
    socket.onerror = () => connection.reject(socketUnavailable());
    socket.onclose = () => {
      this.#closed.resolve();
      connection.reject(socketUnavailable());
      if (!this.#stopping) fail(socketUnavailable());
    };
    socket.onmessage = event => {
      if (this.#stopping) return;
      if (typeof event.data !== "string") return fail(socketUnavailable());
      receive(event.data);
    };
    void this.ready.then(() => clearTimeout(timeout), error => {
      clearTimeout(timeout);
      if (!this.#stopping) fail(error);
    });
  }

  verifyProfile(actual: unknown) {
    try {
      if (typeof actual === "string" && isAbsolute(actual) && realpathSync(actual) === this.#profile) return;
    } catch { /* Do not expose the daemon's other profile path. */ }
    throw new WebError(409, "codex_profile_mismatch", "共享 Codex 与 Web 的 CODEX_HOME 不匹配，连接已拒绝。");
  }

  send(line: string) {
    if (this.#stopping || this.#ws.readyState !== WebSocket.OPEN) throw socketUnavailable();
    this.#ws.send(line);
  }

  async stop() {
    this.#stopping = true;
    this.#ws.close();
    const timer = setTimeout(() => this.#closed.resolve(), 1500);
    try { await this.#closed.promise; } finally { clearTimeout(timer); }
  }
}
