import { version as webVersion } from "../../package.json";
import { PeerPlugins } from "../plugin-bridge.ts";
import { basename, dirname, isAbsolute } from "node:path";
import { realpath } from "node:fs/promises";
import { record, WebError, type WireObject } from "../protocol.ts";
import { Account } from "./account.ts";
import { Catalog, planOverride } from "./catalog.ts";
import { profileMutation, providerInspection } from "./controls.ts";
import { decline } from "./dialogs.ts";
import { branchThread, checkThread, listHistory, listLoaded, readThread, readTimeline, saveBinding, savedBinding, type Binding } from "./history.ts";
import { str, Timeline, title } from "./projection.ts";
import { busy, disconnected, invalidReply, Rpc, stale } from "./rpc.ts";
import { Session } from "./session.ts";
import { searchFiles, searchThreads } from "./search.ts";
import { runTool, toolSpecs, webTools, type Delegate } from "./tools.ts";

const capabilities = ["codex", "session_model_scope", "session_held", "release_caller_aware", "entries_tail"];
type Frame = { method: string; params: WireObject; id?: string | number };
type Resume = { frames: Frame[]; size: number; stale: boolean };

export class Provider {
  readonly #rpc: Rpc;
  readonly #catalog: Catalog;
  readonly #sessions = new Map<string, Session>();
  readonly #byThread = new Map<string, Session>();
  readonly #opening = new Set<string>();
  readonly #resuming = new Map<string, Resume>();
  readonly #tools: ReturnType<typeof webTools>;
  readonly #controller = new AbortController();
  #mutations = 0;
  #changingProfile = false;
  #changingProjects = false;
  #boot?: Promise<WireObject>;

  constructor(command: readonly [string, ...string[]], cwd: string, readonly onEvent: (frame: WireObject) => void,
    onExit: (error: WebError) => void, env: NodeJS.ProcessEnv, delegate?: Delegate) {
    this.#rpc = new Rpc(command, cwd, env, (method, params, id) => this.#receive(method, params, id), error => {
      this.#controller.abort();
      for (const session of this.#sessions.values()) void session.dispose();
      onExit(error);
    });
    this.#tools = webTools(env, this.#rpc.socket ? undefined : delegate);
    const account = new Account(this.#rpc, () => {
      this.#catalog.refresh();
      this.onEvent({ type: "codex_account_changed" });
    }, () => !this.#mutations && !this.#opening.size && !this.#catalog.mcpLogin.pending &&
      [...this.#sessions.values()].every(s => s.idle && !s.closing));
    this.#catalog = new Catalog(this.#rpc, account);
    if (!this.#rpc.socket && env.CODEX_HOME && isAbsolute(env.CODEX_HOME)) {
      this.#catalog.skillProfile = { directory: env.CODEX_HOME, home: env.HOME || env.USERPROFILE };
    }
  }

  async #initialize() {
    const socket = this.#rpc.socket;
    const welcome = await this.#rpc.request("initialize", {
      clientInfo: { name: "codex_web", version: webVersion, title: "Codex Web" },
      // Explicit gateway OAuth is an app-server-wide policy. Do not change it on a shared host.
      capabilities: { experimentalApi: true, requiredHumanApproval: true, ...(!socket && { explicitGatewayOauth: true }) },
    }, 12_000);
    if (!str(welcome.userAgent)) throw invalidReply();
    if (this.#catalog.skillProfile?.directory !== welcome.codexHome) this.#catalog.skillProfile = undefined;
    if (socket) {
      try { socket.verifyProfile(welcome.codexHome); }
      catch (error) { await this.#rpc.stop(); throw error; }
    }
    this.#rpc.send({ method: "initialized" });
    const version = /\/(\d+\.\d+\.\d+(?:[-.\w]+)?)/u.exec(str(welcome.userAgent))?.[1];
    this.#catalog.version = version;
    return { mode: "multi", protocolVersion: 1, serverVersion: version || "Codex",
      capabilities: socket ? [...capabilities, "codex_shared"] : capabilities };
  }

  async #open(fields: WireObject) {
    const cwd = str(fields.cwd);
    const path = str(fields.sessionPath);
    const child = fields.isChild === true;
    if (fields.updatePlan !== undefined && typeof fields.updatePlan !== "boolean") {
      throw new WebError(400, "invalid_request", "Codex 待办设置无效。");
    }
    if (!isAbsolute(cwd) || !isAbsolute(path) || await realpath(cwd).catch(() => "") !== cwd) throw stale();
    if (this.#opening.has(path) || [...this.#sessions.values()].some(s => s.path === path)) throw busy();
    const plugins = fields.peerPlugins instanceof PeerPlugins ? fields.peerPlugins : undefined;
    this.#opening.add(path);
    let id: string | undefined;
    let claimed: string | undefined;
    try {
      const saved = child ? undefined : await savedBinding(path, cwd);
      const requested = str(fields.durableSessionId);
      if ((fields.durableSessionId !== undefined && !requested) || (saved && requested && requested !== saved.id)) throw stale();
      const existing = requested || saved?.id;
      if (existing) {
        if (child || this.#opening.has(existing) || this.#byThread.has(existing)) throw busy();
        this.#opening.add(existing);
        claimed = existing;
      }
      const metadata = existing && await readThread(this.#rpc, existing, cwd);
      if (metadata && !this.#rpc.socket && record(metadata.status).type === "active") throw busy();
      const archived = !!metadata && basename(dirname(str(metadata.path))) === "archived_sessions";
      if (metadata && (metadata.parentThreadId || metadata.attachedToThreadId || metadata.ephemeral ||
          metadata.canAcceptDirectInput === false)) throw stale();
      const updatePlan = existing ? saved?.updatePlan : child || this.#rpc.socket ? undefined : fields.updatePlan !== false;
      const planSource = archived ? "native" : await this.#catalog.planSource(cwd, updatePlan);
      const overrides = planOverride(planSource);
      if (plugins) {
        if (child || existing || this.#rpc.socket) throw stale();
        await plugins.stage();
        if (plugins.skills.length) {
          const names = new Set((await this.#catalog.skills(cwd)).map(row => row.name));
          if (plugins.skills.some(item => names.has(item.name))) {
            throw new WebError(409, "plugin_conflict", "该技能名已被本机使用，请改用草稿。");
          }
        }
      }
      const resuming: Resume = { frames: [], size: 0, stale: false };
      if (existing && !archived) this.#resuming.set(existing, resuming);
      const started: WireObject = archived && metadata
        ? { thread: metadata, model: metadata.model, modelProvider: metadata.modelProvider, reasoningEffort: metadata.reasoningEffort }
        : existing
          ? await this.#rpc.request("thread/resume", { threadId: existing, excludeTurns: true, ...planOverride(planSource) }, 60_000)
          : await this.#rpc.request("thread/start", { cwd, ephemeral: child, ...overrides,
            ...(plugins && {
              selectedCapabilityRoots: plugins.skills.map(({ name, path }) => ({
                id: name, location: { type: "environment", environmentId: "local", path: dirname(path) },
              })),
              config: { ...overrides.config, ...Object.fromEntries(Object.entries(plugins.servers)
                .map(([name, server]) => ["mcp_servers." + name + ".url", server.url])) },
            }),
            ...(child && { runtimeWorkspaceRoots: [cwd], sandbox: "read-only", approvalPolicy: "on-request", approvalsReviewer: "user" }),
            ...(!child && this.#tools.size ? { dynamicTools: toolSpecs(this.#tools) } : {}) }, 60_000);
      const thread = checkThread(started.thread, cwd, existing);
      if (this.#byThread.has(thread.id)) throw busy();
      if (!archived) id = thread.id;
      if (started.cwd !== undefined && started.cwd !== cwd) throw stale();
      if (thread.canAcceptDirectInput === false) throw new WebError(409, "unsupported", "此 Codex 线程不接受直接输入。");
      const binding: Binding = saved ?? { type: "session", version: 3, id: thread.id, cwd, timestamp: new Date().toISOString(), updatePlan };
      if (!existing && !child) {
        // Codex does not persist untouched threads. Naming saves an empty session without submitting a prompt.
        await this.#rpc.request("thread/name/set", { threadId: thread.id, name: "新会话" });
        thread.name = "新会话";
        started.thread = thread;
      }
      const history = existing ? await readTimeline(this.#rpc, thread, binding.plans) : new Timeline();
      const session = new Session(this.#catalog, this.onEvent, path, child, binding, started, history, fields.auto_title === true, planSource, plugins);
      session.archived = archived;
      await Promise.all([session.loadModels().catch(() => {}), !archived && session.refreshQueue().catch(() => {})]);
      if (!saved && !child) await saveBinding(path, binding, true);
      if (this.#controller.signal.aborted) throw disconnected();
      if (resuming.stale) throw stale();
      this.#sessions.set(session.route, session);
      this.#byThread.set(session.id, session);
      if (existing) this.#resuming.delete(existing);
      for (const { method, params, id } of resuming.frames) {
        const turn = str(params.turnId ?? record(params.turn).id);
        const item = str(params.itemId ?? record(params.item).id);
        if (turn && history.hydratedTurns.has(turn) && (method.startsWith("turn/") || method.startsWith("item/"))) continue;
        if (item && history.hydratedItems.has(item) && method.startsWith("item/") && id === undefined) continue;
        this.#receive(method, params, id);
      }
      history.hydratedItems.clear();
      history.hydratedTurns.clear();
      return { sessionId: session.route, state: session.state(), attached: false, shared: !!this.#rpc.socket };
    } catch (error) {
      await plugins?.close();
      if (id) await this.#rpc.request("thread/unsubscribe", { threadId: id }, 5000).catch(() => {});
      throw error;
    } finally {
      if (claimed) { this.#opening.delete(claimed); this.#resuming.delete(claimed); }
      this.#opening.delete(path);
    }
  }

  async #history(type: string, fields: WireObject) {
    if (type === "codex_history") return listHistory(this.#rpc, fields);
    if (type === "codex_loaded") return listLoaded(this.#rpc, fields);
    if (type === "codex_branch") return branchThread(this.#rpc, fields);
    const id = str(fields.id), cwd = str(fields.cwd);
    const thread = await readThread(this.#rpc, id, cwd);
    if (type === "codex_archive") {
      if (typeof fields.archived !== "boolean" || this.#byThread.has(id) || this.#opening.has(id) ||
          record(thread.status).type === "active") throw busy();
      this.#opening.add(id);
      try {
        if (this.#rpc.socket && (record(thread.status).type !== "notLoaded" ||
            record((await readThread(this.#rpc, id, cwd)).status).type !== "notLoaded")) throw busy();
        const result = await this.#rpc.request(fields.archived ? "thread/archive" : "thread/unarchive", { threadId: id });
        if (!fields.archived) checkThread(result.thread, cwd, id);
        return { archived: fields.archived };
      } finally { this.#opening.delete(id); }
    }
    const live = this.#byThread.get(id);
    const follow = fields.follow === true;
    if (follow && (!this.#rpc.socket || !["idle", "active"].includes(str(record(thread.status).type)) ||
        thread.parentThreadId || thread.attachedToThreadId || thread.ephemeral || thread.canAcceptDirectInput === false)) throw stale();
    const history = live?.cwd === cwd ? live.timeline : await readTimeline(this.#rpc, thread, [], follow);
    if (follow) {
      const rows = live?.items.messages() ?? history.messages;
      return { id, cwd, messages: rows.slice(-256), historyTruncated: history.truncated || rows.length > 256 };
    }
    return { id, cwd, name: title(thread.name) || title(thread.preview) || "Codex", updatedAt: Number(thread.updatedAt) * 1000,
      messages: history.messages, entries: history.entries, leafId: history.leafId, historyTruncated: history.truncated };
  }

  #detach(session: Session, type: string) {
    this.#sessions.delete(session.route);
    this.#byThread.delete(session.id);
    void session.dispose();
    this.onEvent({ type, sessionId: session.route });
  }

  async request(type: string, fields: WireObject = {}, timeout = 30_000): Promise<WireObject> {
    if (this.#controller.signal.aborted) throw disconnected();
    const protocol = await (this.#boot ??= this.#initialize());
    if (type === "codex_account") return this.#catalog.identity.request(fields);
    const inspect = type === "provider_action" && providerInspection(fields.action);
    const write = !inspect && !type.startsWith("get_") && !["set_client_info", "list_sessions", "codex_read", "codex_history",
      "codex_loaded", "provider_options", "read_project_file"].includes(type);
    if (write && this.#catalog.identity.switching) {
      throw new WebError(409, "account_busy", "Codex 账号正在切换。请先完成或取消授权。");
    }
    if (write && this.#changingProfile) throw busy();
    const projectWrite = type === "provider_action" && fields.action === "project_change";
    if (projectWrite && this.#changingProjects) throw busy();
    const change = type === "provider_action" && profileMutation(fields.action);
    if (change) {
      if (this.#mutations || this.#opening.size || this.#catalog.mcpLogin.pending ||
          [...this.#sessions.values()].some(session => !session.idle || session.closing)) {
        throw new WebError(409, fields.action === "skill_toggle" ? "skill_busy" : "resource_busy",
          "操作影响所有会话，请等待回合、审批、队列和 MCP 授权结束后重试。");
      }
      this.#changingProfile = true;
    }
    if (projectWrite) this.#changingProjects = true;
    if (write) this.#mutations++;
    try { return await this.#request(type, fields, timeout, protocol); }
    finally {
      if (write) this.#mutations--;
      if (projectWrite) this.#changingProjects = false;
      if (change) {
        this.#changingProfile = false;
        if (fields.action === "skill_toggle" || fields.action === "plugin_manage" || fields.action === "import_project") this.#receive("skills/changed", {});
        if (fields.action !== "skill_toggle" && fields.action !== "mcp_login") this.#surfacesChanged();
      }
    }
  }

  async #request(type: string, fields: WireObject, timeout: number, protocol: WireObject): Promise<WireObject> {
    switch (type) {
      case "get_protocol_info": return protocol;
      case "set_client_info": return {};
      case "codex_search": return searchThreads(this.#rpc, fields);
      case "codex_files": return searchFiles(this.#rpc, fields);
      case "open_session": return this.#open(fields);
      case "list_sessions": return { sessions: [...this.#sessions.values()].filter(session => !session.child).map(session => ({
        sessionId: session.route, durableSessionId: session.id, sessionPath: session.path, cwd: session.cwd, attachments: 1,
      })) };
      case "codex_history": case "codex_loaded": case "codex_read": case "codex_archive": case "codex_branch": return this.#history(type, fields);
    }
    const session = this.#sessions.get(str(fields.sessionId));
    if (!session) throw new WebError(409, "unknown_session", "Codex 会话尚未接入，请重新连接。");
    if (type === "close_session" || type === "release_session") {
      await session.close();
      this.#detach(session, type === "close_session" ? "session_closed" : "session_released");
      return { released: true, session_path: session.path, dropped: { deliveries: [], user_messages: [] } };
    }
    return session.request(type, fields, timeout);
  }

  #surfacesChanged() {
    for (const active of this.#sessions.values()) this.onEvent({ type: "loaded_surfaces_changed", sessionId: active.route });
  }

  #receive(method: string, params: WireObject, id?: string | number) {
    if (id === undefined && method.startsWith("externalAgentConfig/import/")) {
      if (method === "externalAgentConfig/import/completed") this.#catalog.imports.completed(params);
      return;
    }
    if (id === undefined && this.#catalog.diagnostics.receive(method, params)) return;
    if (id === undefined && method === "mcpServer/oauthLogin/completed") {
      this.#catalog.mcpLogin.completed(params);
      this.#surfacesChanged();
      return;
    }
    if (id === undefined && method.startsWith("account/")) {
      this.#catalog.identity.event(method, params);
      return;
    }
    const thread = str(params.threadId);
    const resuming = this.#resuming.get(thread);
    if (resuming) {
      // Resume replays unfinished items and approval requests. They can arrive in
      // the same read as the response, before the initial history page exists.
      if (resuming.stale) return;
      resuming.size += Buffer.byteLength(JSON.stringify(params));
      if (resuming.frames.length >= 4096 || resuming.size > 16 * 1024 * 1024 ||
          ["thread/closed", "thread/archived"].includes(method)) resuming.stale = true;
      else resuming.frames.push({ method, params, id });
      return;
    }
    const session = this.#byThread.get(thread);
    if (id !== undefined) {
      if (method === "item/tool/call") {
        const deliver = this.#tools.has(str(params.tool)) && !params.namespace && session?.claimDelivery(params);
        if (this.#rpc.socket && !deliver) return;
        const lifetime = params.tool === "subagent" && session ? session.delegationSignal : AbortSignal.timeout(60_000);
        const signal = AbortSignal.any([this.#controller.signal, lifetime, ...(session ? [session.deliverySignal] : [])]);
        void runTool(this.#tools, deliver ? session : undefined, params, signal).then(result => {
          if (!this.#controller.signal.aborted && !session?.closing) this.#rpc.send({ id, result });
        }).catch(() => {});
      } else if (!session?.ask(method, params, id)) {
        if (this.#rpc.socket) {
          session?.notify("此交互请在原生客户端处理。");
          return;
        }
        const denied = decline(method);
        this.#rpc.send(denied ? { id, result: denied } : { id, error: { code: -32601, message: "Unsupported client request" } });
        if (session) session.notify("此请求需要私密输入或当前 Web 不支持的交互，已拒绝。请在本机 CLI 重新发起。");
      }
      return;
    }
    if (method === "skills/changed") {
      this.#catalog.refresh();
      for (const active of this.#sessions.values()) this.onEvent({ type: "commands_changed", sessionId: active.route });
    }
    if (!session) {
      if (thread) for (const owner of this.#byThread.values()) owner.agentActivity.receive(thread, method, params);
      return;
    }
    if (["thread/closed", "thread/archived"].includes(method) && !session.closing && !session.archived) this.#detach(session, "session_closed");
    else session.event(method, params);
  }

  async stop() {
    this.#controller.abort();
    await Promise.all([...this.#sessions.values()].map(session => session.dispose()));
    this.#sessions.clear();
    this.#byThread.clear();
    await this.#rpc.stop();
  }
}
