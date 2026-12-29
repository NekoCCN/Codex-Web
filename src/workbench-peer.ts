import type { HistoryRowSink } from "./bounded-messages.ts";
import { Orchestration } from "./orchestration/index.ts";
import { Provider } from "./provider/index.ts";
import { WebError, type WireObject } from "./protocol.ts";
import { WEB_EXTRA_RPC, webExtraRequest } from "./web-extra-management.ts";
import { SessionTools } from "./session-tools.ts";

export class WorkbenchPeer {
  readonly #native: Provider;
  readonly #tasks: Orchestration;
  readonly taskProgress: Orchestration["taskProgress"];
  readonly #tools: SessionTools;
  #stopping?: Promise<void>;

  constructor(command: readonly [string, ...string[]], cwd: string, emit: (event: WireObject) => void,
    onExit: (error: WebError) => void, env: NodeJS.ProcessEnv, dataDir: string) {
    this.#native = new Provider(command, cwd, frame => {
      if (this.#tasks.event(frame)) return;
      this.#tools.event(frame);
      emit(frame);
    }, onExit, env, (parent, id, input, signal) => this.#tasks.delegate(parent, id, input, signal));
    this.#tasks = new Orchestration(this.#native, dataDir, emit, env);
    this.taskProgress = this.#tasks.taskProgress;
    this.#tools = new SessionTools(this.#native, dataDir);
  }

  async request(type: string, fields: WireObject = {}, timeout?: number, sink?: HistoryRowSink): Promise<WireObject> {
    if (this.#stopping) throw new WebError(503, "engine_unavailable", "引擎正在关闭。");
    const operation = await this.#tasks.request(type, fields);
    if (operation) return operation;
    if (type === "extension_request" && fields.name === WEB_EXTRA_RPC) {
      return this.#tools.manage(String(fields.sessionId), webExtraRequest.parse(fields.data));
    }
    if (type === "prompt" && fields.useLibrary === true) {
      const { useLibrary, ...input } = fields;
      return this.#tools.prompt(input, timeout);
    }
    const native: { request(type: string, fields: WireObject, timeout?: number, sink?: HistoryRowSink): Promise<WireObject> } = this.#native;
    const result = await native.request(type, fields, timeout, sink);
    if (type === "get_state") return this.#tasks.augmentState(fields, result);
    if (type === "open_session") this.#tools.opened(result);
    return result;
  }

  stop(): Promise<void> {
    return this.#stopping ??= this.#tasks.stop().finally(() => this.#native.stop()).finally(() => this.#tools.close());
  }
}
