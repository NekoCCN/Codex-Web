import { EventEmitter, once } from "node:events";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Provider } from "../../src/provider/index.ts";
import type { Delegate } from "../../src/provider/tools.ts";
import { record, type WireObject } from "../../src/protocol.ts";

export type Reply = string | { tool: string; args: WireObject; namespace?: string };

/** Real Codex CLI, isolated HOME, no inherited credentials or upstream model calls. */
export async function loopback(delegate?: Delegate) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-web-native-")));
  const profile = join(root, "profile"), cwd = join(root, "work");
  await mkdir(profile); await mkdir(cwd); await mkdir(join(root, "tmp"));
  const bus = new EventEmitter();
  const next = async (event: string) => (await once(bus, event, { signal: AbortSignal.timeout(10_000) }))[0] as WireObject;
  const events: WireObject[] = [], requests: WireObject[] = [], bridgeRequests: WireObject[] = [];
  const replies: (Reply | Promise<Reply>)[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 30,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (request.method !== "POST") return new Response(null, { status: 404 });
      const body = record(await request.json());
      if (path === "/file" || path === "/link") {
        if (request.headers.get("authorization") !== "Bearer bridge-fixture") return new Response(null, { status: 403 });
        bridgeRequests.push(body);
        const id = crypto.randomUUID();
        return Response.json(path === "/link" ? { id, title: body.title || "Preview" } :
          { id, omoWebAttachment: 1, name: body.path, size: 3 });
      }
      if (path !== "/v1/responses") return new Response(null, { status: 404 });
      requests.push(body);
      bus.emit("request", body);
      const id = "resp_" + requests.length;
      const answer = await (replies.shift() ?? "你好，Codex！");
      const event = (type: string, props: WireObject) =>
        "event: " + type + "\ndata: " + JSON.stringify({ type, ...props }) + "\n\n";
      let content = event("response.created", { response: { id } });
      if (typeof answer === "string") {
        const item = { id: "msg_" + id, type: "message", role: "assistant" };
        content += event("response.output_item.added", { item: { ...item, content: [] } });
        content += event("response.output_text.delta", { delta: answer.slice(0, 2) });
        content += event("response.output_text.delta", { delta: answer.slice(2) });
        content += event("response.output_item.done", { item: { ...item, content: [{ type: "output_text", text: answer }] } });
      } else {
        const item = { id: "fc_" + id, type: "function_call", name: answer.tool, namespace: answer.namespace,
          call_id: "call_" + id, arguments: JSON.stringify(answer.args) };
        content += event("response.output_item.added", { item }) + event("response.output_item.done", { item });
      }
      content += event("response.completed", { response: { id, status: "completed",
        usage: { input_tokens: 100, output_tokens: 12, total_tokens: 112, input_tokens_details: { cached_tokens: 20 } } } });
      return new Response(content, { headers: { "content-type": "text/event-stream" } });
    },
  });
  await writeFile(join(profile, "config.toml"), [
    'model = "gpt-5.4"', 'model_provider = "loopback"', 'sandbox_mode = "read-only"', 'approval_policy = "on-request"',
    'cli_auth_credentials_store = "file"', '[model_providers.loopback]', 'name = "Local fixture"',
    'base_url = "' + server.url.href + 'v1"', 'wire_api = "responses"', 'requires_openai_auth = false',
    'request_max_retries = 0', 'stream_max_retries = 0',
  ].join("\n"));
  const command: [string, ...string[]] = [Bun.which("codex") ?? "codex", "app-server"];
  const isolated = { HOME: root, PATH: process.env.PATH, TMPDIR: join(root, "tmp"), CODEX_HOME: profile, NO_PROXY: "127.0.0.1" };
  const env: NodeJS.ProcessEnv = { ...isolated,
    CODEX_WEB_GENUI: "1", OMO_WEB_SEND_FILE_BRIDGE: server.url.href + "file", OMO_WEB_SEND_FILE_SECRET: "bridge-fixture",
    OMO_WEB_LINK_BRIDGE: server.url.href + "link", OMO_WEB_LINK_SECRET: "bridge-fixture" };
  let native: Provider | undefined;
  let stopDaemon: (() => Promise<void>) | undefined;
  async function share() {
    if (native || stopDaemon) throw new Error("The fixture already has a host");
    const path = join(root, "shared.sock");
    const daemon = spawn(command[0], ["app-server", "--listen", "unix://" + path], { cwd, env: isolated, stdio: "ignore" });
    const exited = once(daemon, "exit");
    stopDaemon = async () => {
      if (daemon.exitCode !== null || daemon.signalCode !== null) return;
      daemon.kill("SIGTERM");
      const timeout = setTimeout(() => daemon.kill("SIGKILL"), 2000);
      try { await exited; } finally { clearTimeout(timeout); }
    };
    const end = Date.now() + 5000;
    while (!await stat(path).then(info => info.isSocket(), () => false)) {
      if (daemon.exitCode !== null || daemon.signalCode !== null || Date.now() > end) throw new Error("No test socket");
      await Bun.sleep(20);
    }
    env.CODEX_WEB_APP_SERVER_SOCKET = path;
    return { path, daemon, stop: stopDaemon };
  }
  const provider = () => native ??= new Provider(command, cwd, event => {
    events.push(event);
    bus.emit(String(event.type), event);
  }, () => {}, env, delegate);
  async function open(options: WireObject = {}) {
    const { sessionId, state } = await provider().request("open_session", {
      cwd, sessionPath: join(root, crypto.randomUUID() + ".jsonl"), auto_title: true, ...options,
    });
    const request = (type: string, fields: WireObject = {}) => provider().request(type, { ...fields, sessionId });
    return { sessionId, state: record(state), request };
  }
  async function stop() { await native?.stop(); native = undefined; }
  return { root, profile, cwd, events, requests, bridgeRequests, replies, get provider() { return provider(); },
    next, open, command, env, stop, share,
    close: async () => {
      await stop();
      await stopDaemon?.();
      server.stop(true);
      await rm(root, { recursive: true, force: true });
    },
  };
}
