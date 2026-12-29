import { presets } from "./presets.ts";
import { reportZip } from "./report.ts";
import { expandTemplate } from "../plugin-template.ts";
import type { PeerPlugins } from "../plugin-bridge.ts";
import { isDeepStrictEqual } from "node:util";
import { localEnvironment, nativeWorkspaceRoots, rootsChanged, validWorkspaceRoot } from "../workspace-roots.ts";
import { array, pick, record, WebError, type WireObject } from "../protocol.ts";
import { Catalog, levelName, modelRow, planOverride, settingsUpdate, settingsView, type Model, type PlanSource } from "./catalog.ts";
import { providerControl, providerSettings, type ProviderControl, type ProviderOptions } from "./controls.ts";
import { makeDialog, type Dialog } from "./dialogs.ts";
import { checkThread, nativeAgents, NativeAgentActivity, readInstructions, rememberPlan, saveBinding, type Binding } from "./history.ts";
import { Items } from "./items.ts";
import { inputText, markdownConversation, projectPlan, str, title, userInput, usageView, type Timeline } from "./projection.ts";
import { disabledIds, Resources } from "./resources.ts";
import { RuntimeSettings } from "./runtime-settings.ts";
import { ProjectImport } from "./project-import.ts";
import { LocalMarkets } from "./local-market.ts";
import { ThreadProjects } from "./thread-projects.ts";
import { ThreadTools, threadToolRequest } from "./thread-tools.ts";
import { busy, codexError, disconnected, invalidReply, type Rpc } from "./rpc.ts";

type Question = Dialog & { nativeId: string | number; turnId: string };
type Waiter = { resolve: (turn: WireObject) => void; reject: (error: WebError) => void };
const badInput = () => new WebError(400, "invalid_request", "Codex 请求参数无效。");
const staleTurn = () => new WebError(409, "stale_turn", "当前回合已变化，请刷新后重新选择发送方式。");
const optional = <T>(result: Promise<T>) => result.catch(() => undefined);
const queueText = (row: WireObject) => inputText(row.input) || "[Image]";

export class Session {
  readonly route = crypto.randomUUID();
  readonly items: Items;
  readonly agentActivity = new NativeAgentActivity();
  readonly #dialogs = new Map<string, Question>();
  readonly #admissions = new Map<string, Promise<WireObject>>();
  readonly #handledCalls = new Set<string>();
  readonly #delivery = new AbortController();
  #delegation = new AbortController();
  readonly #waiters = new Set<Waiter>();
  readonly #rpc: Rpc;
  readonly #catalog: Catalog;
  readonly #resources: Resources;
  readonly #runtime: RuntimeSettings;
  readonly #import: ProjectImport;
  readonly #markets: LocalMarkets;
  readonly #projects: ThreadProjects;
  readonly #threadTools: ThreadTools;
  readonly #emit: (frame: WireObject) => void;
  readonly #binding: Binding;
  #settings: WireObject;
  #settingsVersion = 0;
  #addedRoots = false;
  #rootsUnconfirmed = false;
  #settingsAck?: (ok: boolean) => void;
  #models: Model[] = [];
  #queue: WireObject[] = [];
  #queueRevision = 0;
  #usage?: ReturnType<typeof usageView>;
  #totalTokens?: number;
  #diff?: string;
  #turn?: string;
  #localInput = false;
  #lastTurn?: WireObject;
  #name: string;
  #autoTitle: boolean;
  #compacting = false;
  #manualCompact = false;
  #retrying = false;
  #writing = false;
  #saving: Promise<void> = Promise.resolve();
  closing = false;
  archived = false;

  constructor(catalog: Catalog, onEvent: (frame: WireObject) => void,
    readonly path: string, readonly child: boolean, binding: Binding,
    started: WireObject, timeline: Timeline, autoTitle: boolean, private planSource: PlanSource = "native",
    private readonly plugins?: PeerPlugins) {
    this.#catalog = catalog;
    this.#rpc = catalog.rpc;
    this.#emit = frame => onEvent({ ...frame, sessionId: this.route });
    this.#binding = binding;
    this.#resources = new Resources(catalog.rpc, binding.id, binding.cwd, catalog.skillProfile);
    this.#runtime = new RuntimeSettings(catalog, binding.id, binding.cwd);
    this.#import = new ProjectImport(catalog, binding.cwd);
    this.#markets = new LocalMarkets(catalog, binding.cwd);
    this.#projects = new ThreadProjects(catalog, binding.id, binding.cwd);
    this.#threadTools = new ThreadTools(catalog.rpc, binding.id);
    this.#name = title(record(started.thread).name);
    this.#autoTitle = autoTitle && !child && !timeline.entries.some(row => row.message?.role === "user");
    this.#settings = { ...pick(started, ["model", "modelProvider", "approvalPolicy", "sandbox", "serviceTier", "multiAgentMode", "collaborationMode", "disabledPluginIds",
      "runtimeWorkspaceRoots", "approvalsReviewer", "activePermissionProfile"]),
      environments: record(started.thread).environments,
      effort: started.reasoningEffort };
    this.items = new Items(timeline, this.#emit);
    if (timeline.active) {
      this.#turn = timeline.active.turnId;
      for (const item of timeline.active.items) this.items.start(item);
      timeline.active = undefined;
    }
  }

  get id() { return this.#binding.id; }
  get cwd() { return this.#binding.cwd; }
  get timeline() { return this.items.timeline; }
  get currentTurnId() { return this.#turn; }
  get deliverySignal() { return this.#delivery.signal; }
  get delegationSignal() { return this.#delegation.signal; }
  get shared() { return !!this.#rpc.socket && !this.child; }
  claimDelivery(params: WireObject) {
    const call = str(params.callId);
    if ((this.shared && !this.#localInput) || !this.#turn || params.turnId !== this.#turn ||
        !call || this.#handledCalls.has(call)) return false;
    this.#handledCalls.add(call);
    return true;
  }
  get running() { return Boolean(this.#turn || this.#compacting); }
  get idle() { return !this.running && !this.#writing && !this.#dialogs.size && !this.#queue.length; }
  get #provider() { return str(this.#settings.modelProvider) || "openai"; }
  get #model() { return this.#models.find(row => row.id === this.#settings.model) ?? modelRow(this.#provider, this.#settings); }
  get #thinking() { return levelName(this.#settings.effort) || this.#model.defaultLevel; }
  get #fast() { return ["priority", "fast"].includes(str(this.#settings.serviceTier)); }

  state() {
    const model = this.#model;
    const requests = [...this.#dialogs.values()].map(dialog => dialog.frame);
    return {
      sessionId: this.id, sessionFile: this.path, cwd: this.cwd, shared: this.shared,
      sessionName: this.#autoTitle ? undefined : this.#name,
      model: { ...model, contextWindow: this.#usage?.contextUsage.contextWindow },
      thinkingLevel: this.#thinking, thinkingLevelSource: this.#settings.effort ? "session" : "model-default",
      fastMode: this.#fast, autoCompactionEnabled: this.#binding.autoCompaction !== false,
      isStreaming: !!this.#turn, currentTurnId: this.#turn, isCompacting: this.#compacting,
      isBashRunning: false, runPaused: false, archived: this.archived, settled: this.#binding.settled,
      pendingMessageCount: this.#queue.length, ...this.#usage,
      pendingDialogs: requests.filter(row => row.method !== "question"),
      pendingQuestions: requests.filter(row => row.method === "question"),
    };
  }

  #save(): Promise<void> {
    if (this.child) return Promise.resolve();
    const save = this.#saving.then(() => saveBinding(this.path, this.#binding));
    this.#saving = save.catch(() => {});
    return save;
  }

  async loadModels() {
    const rows = await this.#catalog.models(this.#provider);
    this.#models = rows;
    const model = this.#model;
    return rows.some(row => row.id === model.id) || !model.id ? rows : [model, ...rows];
  }

  async refreshQueue(notify = false) {
    if (this.child) return [];
    const revision = ++this.#queueRevision;
    const rows = await this.#catalog.queue(this.id);
    if (revision === this.#queueRevision) {
      this.#queue = rows;
      if (notify) this.#emit({ type: "queue_update", steering: [], followUp: rows.map(() => true) });
    }
    return rows;
  }

  async #modify<T>(write: () => Promise<T>) {
    if (this.#writing || this.closing || this.archived) throw busy();
    this.#writing = true;
    try { return await write(); }
    finally { this.#writing = false; }
  }

  async #configure(params: WireObject) {
    return this.#modify(async () => {
      if (this.running || this.#dialogs.size) throw busy();
      // Codex sends no settings notification for an identical update.
      if (Object.entries(params).every(([key, value]) => {
        const current = this.#settings[key];
        if (key === "sandboxPolicy") return isDeepStrictEqual(current ?? this.#settings.sandbox, value);
        if (key === "collaborationMode") return (record(current).mode ?? "default") === record(value).mode;
        return isDeepStrictEqual(current, value);
      })) return { changed: false };
      // The empty RPC acknowledgement precedes the effective settings. Drain that notification
      // before the next write so a rapid plan → default switch cannot consume the first update.
      const ack = Promise.withResolvers<boolean>();
      this.#settingsAck = ack.resolve;
      const deadline = setTimeout(() => ack.resolve(false), 4000);
      try {
        await this.#rpc.request("thread/settings/update", { threadId: this.id, ...params }, 5000);
        if (!await ack.promise) {
          if (this.closing) throw disconnected();
          throw new WebError(504, "settings_unconfirmed", "Codex 尚未确认新设置，请刷新后核对。");
        }
        for (const [name, value] of Object.entries(params)) {
          const actual = this.#settings[name];
          const applied = name === "disabledPluginIds" ? Array.isArray(actual) && Array.isArray(value) &&
            actual.length === value.length && value.every(key => actual.includes(key)) :
            name === "collaborationMode" ? record(actual).mode === record(value).mode :
            name === "sandboxPolicy" || name === "environments" ? isDeepStrictEqual(actual, value) :
              name === "serviceTier" ? this.#fast === (value === "priority") : value === actual;
          if (!applied) throw new WebError(409, "settings_unconfirmed", "Codex 未采用全部设置，请刷新后核对模型与受管策略。");
        }
        return { changed: true };
      } finally { clearTimeout(deadline); this.#settingsAck = undefined; }
    });
  }

  #updateSettings(settings: WireObject) {
    this.#settingsVersion++;
    const previous = this.#fast;
    this.#settings = { ...this.#settings, ...pick(settings, ["model", "modelProvider", "effort", "serviceTier", "collaborationMode",
      "sandboxPolicy", "approvalPolicy", "multiAgentMode", "personality", "summary", "disabledPluginIds",
      "environments", "approvalsReviewer", "activePermissionProfile"]) };
    this.#settingsAck?.(true);
    this.#settingsAck = undefined;
    this.#emit({ type: "model_changed", model: this.#model, thinkingLevel: this.#thinking, source: "session" });
    if (previous !== this.#fast) this.#emit({ type: "service_tier_changed", tier: this.#settings.serviceTier, fastMode: this.#fast });
  }

  async #workspaceRoots(input: WireObject, write: boolean) {
    if (this.#rpc.socket || this.child || this.archived || input.directLocal !== true) throw badInput();
    const snapshot = () => nativeWorkspaceRoots(this.cwd, this.#settings, this.route, this.#settingsVersion);
    const before = snapshot();
    if (!write) return { ...before, idle: this.idle };
    if (!this.idle) throw busy();
    const roots = input.roots;
    if (before.sandbox !== "workspaceWrite" || input.expected !== before.revision || !Array.isArray(roots) ||
        roots[0] !== this.cwd || roots.length > 17 || new Set(roots).size !== roots.length ||
        roots.some(path => !validWorkspaceRoot(path))) throw rootsChanged();
    // Changing the local environment makes Codex recalculate its own writable
    // roots. Never manufacture a new sandbox policy to grant extra access.
    this.#rootsUnconfirmed = true;
    const result = await this.#configure({ environments: localEnvironment(this.cwd, roots) });
    const after = snapshot();
    if (!result.changed || after.sandbox !== before.sandbox || before.policy !== after.policy ||
        !isDeepStrictEqual(after.roots, roots)) throw rootsChanged();
    this.#addedRoots = roots.length > 1;
    this.#rootsUnconfirmed = false;
    return result;
  }

  #childPermissions() {
    const s = this.#settings;
    const policy = record(s.sandboxPolicy ?? s.sandbox);
    const disabled = disabledIds(s);
    const mode = s.collaborationMode === undefined ? "default" : record(s.collaborationMode).mode;
    const parsed = providerSettings.safeParse({ mode, sandbox: policy.type, approvalPolicy: s.approvalPolicy });
    const profile = record(s.activePermissionProfile);
    // Codex can include profile tool directories even in read-only mode. Never pass those roots to a child.
    const { roots, sandbox } = nativeWorkspaceRoots(this.cwd, s, this.route, this.#settingsVersion);
    // A legacy sandbox projection cannot reproduce custom profiles or remote environments.
    if (!parsed.success || !mode || !policy.type || !s.approvalPolicy || !disabled || this.#rpc.socket ||
        s.approvalsReviewer !== "user" || this.#addedRoots || !isDeepStrictEqual(s.runtimeWorkspaceRoots, roots) ||
        (roots.length > 1 && (this.child || sandbox === "unsupported")) ||
        (s.activePermissionProfile !== null && (profile.extends !== null ||
          profile.id !== (policy.type === "readOnly" ? ":read-only" : ":workspace"))) ||
        (s.environments !== undefined && !isDeepStrictEqual(s.environments, localEnvironment(this.cwd, roots)))) throw invalidReply();
    if (this.child && !isDeepStrictEqual(policy, settingsUpdate(parsed.data, s).sandboxPolicy)) throw invalidReply();
    return { ...parsed.data, disabledPluginIds: [...disabled].sort() };
  }

  async #inheritPermissions(input: WireObject) {
    const parsed = providerSettings.safeParse(pick(input, ["mode", "sandbox", "approvalPolicy"]));
    const disabled = disabledIds(input);
    if (!this.child || !parsed.success || !parsed.data.mode || !parsed.data.sandbox || !parsed.data.approvalPolicy || !disabled) throw badInput();
    const params = settingsUpdate(parsed.data, this.#settings);
    // Unchanged settings have no notification. New children never need extra roots, /tmp or network access.
    if (!isDeepStrictEqual(this.#settings.sandboxPolicy ?? this.#settings.sandbox, params.sandboxPolicy) ||
        !isDeepStrictEqual(this.#childPermissions(), input)) {
      await this.#configure({ ...params, disabledPluginIds: disabled });
    }
    return this.#childPermissions();
  }

  async #options(directLocal: boolean): Promise<ProviderOptions> {
    const c = this.#catalog;
    const disabled = disabledIds(this.#settings);
    const [goal, queue, terminals, account, skills, plugins, hooks] = await Promise.all([
      optional(c.goal(this.id)), optional(this.refreshQueue()), optional(c.terminals(this.id)), optional(c.account()),
      optional(c.skillOptions(this.cwd, disabled, directLocal && !this.child && !this.archived ? this.route : undefined, 0, this.plugins?.skills)),
      optional(c.plugins(this.cwd, disabled)), optional(c.hooks(this.id, this.cwd)),
    ]);
    return { ...settingsView(this.#settings), shared: this.shared, updatePlanSource: this.planSource,
      ...(directLocal && !this.child && !this.archived && !this.shared && c.skillProfile && { manageResources: true }),
      memoryMode: this.#binding.memoryMode, goal, terminals,
      queue: queue?.map(row => ({ id: str(row.id), text: queueText(row) })), ...account, diff: this.#diff,
      ...skills, plugins, hooks };
  }

  #begin(turnId: string) {
    if (!turnId || this.#turn === turnId || this.#lastTurn?.id === turnId) return;
    this.#delegation.abort();
    this.#delegation = new AbortController();
    this.#turn = turnId;
    this.#diff = undefined;
    this.#localInput = false;
    this.#handledCalls.clear();
    this.#emit({ type: "agent_start", turnId });
    this.#emit({ type: "turn_start", turnId });
  }

  #finish(turn: WireObject) {
    const turnId = str(turn.id);
    if (!turnId || this.#lastTurn?.id === turnId || (this.#turn && this.#turn !== turnId)) return;
    this.#lastTurn = pick(turn, ["id", "status", "error"]);
    this.#delegation.abort();
    this.#turn = undefined;
    this.#localInput = false;
    this.items.finish(turn);
    if (this.#retrying) {
      this.#retrying = false;
      this.#emit({ type: "auto_retry_end", success: turn.status === "completed" });
    }
    for (const [id, dialog] of this.#dialogs) if (dialog.turnId === turnId) this.#resolved(id);
    if (this.#compacting) this.#compacted(turn);
    this.#emit({ type: "turn_end", turnId });
    this.#emit({ type: "agent_end", turnId });
    this.#emit({ type: "agent_settled", turnId });
    for (const waiter of this.#waiters) waiter.resolve(turn);
    this.#waiters.clear();
  }

  #compacted(turn: WireObject) {
    this.#compacting = false;
    this.#manualCompact = false;
    this.#emit({ type: "compaction_end", success: turn.status === "completed", aborted: turn.status === "interrupted",
      errorMessage: turn.error ? codexError(turn.error).message : undefined });
  }

  #waitForEnd(previous: WireObject | undefined, timeout: number): Promise<WireObject> {
    if (this.#lastTurn && previous !== this.#lastTurn) return Promise.resolve(this.#lastTurn);
    if (this.closing) return Promise.reject(disconnected());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiters.delete(waiter);
        reject(new WebError(504, "engine_timeout", "Codex 尚未确认回合结束，请刷新查看进度。"));
      }, timeout);
      const waiter = {
        resolve(turn: WireObject) { clearTimeout(timer); resolve(turn); },
        reject(error: WebError) { clearTimeout(timer); reject(error); },
      };
      this.#waiters.add(waiter);
    });
  }

  #resolved(id: string) {
    this.#dialogs.delete(id);
    this.#emit({ type: "extension_ui_resolved", id });
  }

  ask(method: string, params: WireObject, nativeId: string | number): boolean {
    const turnId = str(params.turnId);
    if (this.archived || this.closing || (turnId && this.#turn !== turnId)) return false;
    if ([...this.#dialogs.values()].some(dialog => dialog.nativeId === nativeId)) return true;
    const dialog = makeDialog(method, params, this.items.find(params.itemId));
    if (!dialog) return false;
    const id = crypto.randomUUID();
    const frame = { type: "extension_ui_request", id, toolCallId: str(params.itemId), ...dialog.frame };
    this.#dialogs.set(id, { ...dialog, nativeId, turnId, frame });
    this.#emit(frame);
    return true;
  }

  notify(message: string) {
    this.#emit({ type: "extension_ui_request", method: "notify", message, notifyType: "warning" });
  }

  event(method: string, params: WireObject) {
    if (this.closing || this.archived) return;
    const item = record(params.item);
    switch (method) {
      case "thread/name/updated":
        this.#name = title(params.threadName);
        if (this.#name && this.#name !== "新会话") this.#emit({ type: "session_info_changed", name: this.#name });
        break;
      case "thread/settings/updated": this.#updateSettings(record(params.threadSettings)); break;
      case "thread/tokenUsage/updated": {
        const usage = record(params.tokenUsage);
        this.#usage = usageView(usage);
        const total = record(usage.total).totalTokens;
        if (typeof total === "number") this.#totalTokens = total;
        break;
      }
      case "thread/queue/changed":
        void this.refreshQueue(true).catch(() => this.#emit({ type: "pending_input_update" }));
        break;
      case "serverRequest/resolved":
        for (const [id, dialog] of this.#dialogs) if (dialog.nativeId === params.requestId) this.#resolved(id);
        break;
      case "turn/started": {
        const turn = record(params.turn);
        // Inline review starts a nested worker, but the public completion and
        // interrupt ID belong to the outer review turn.
        if (!this.#turn || turn.rootTurnId !== this.#turn) this.#begin(str(turn.id));
        break;
      }
      case "turn/completed": this.#finish(record(params.turn)); break;
      case "turn/diff/updated": this.#diff = str(params.diff).slice(0, 262144); break;
      case "turn/plan/updated": {
        const plan = projectPlan(params);
        this.timeline.plan(plan);
        rememberPlan(this.#binding, plan);
        void this.#save().catch(() => this.notify("无法保存待办历史，本次会话仍可查看。"));
        this.#emit({ type: "pending_input_update" });
        break;
      }
      case "item/started":
        if (item.type === "enteredReviewMode") this.#begin(str(params.turnId));
        if (item.type === "contextCompaction" && !this.#compacting) {
          this.#compacting = true;
          this.#emit({ type: "compaction_start" });
        }
        this.items.start(item);
        break;
      case "item/completed":
        if (item.type === "collabAgentToolCall" && item.tool === "spawnAgent" && item.senderThreadId === this.id) {
          for (const id of array(item.receiverThreadIds)) this.agentActivity.watch(str(id));
        }
        if (item.type === "subAgentActivity" && item.kind === "started") this.agentActivity.watch(str(item.agentThreadId));
        if (item.type === "userMessage" && this.#turn === params.turnId) {
          this.#localInput = this.#admissions.has(str(item.clientId));
        }
        this.items.complete(str(params.turnId), item);
        if (item.type === "contextCompaction" && this.#compacting && !this.#manualCompact) this.#compacted({ status: "completed" });
        break;
      case "item/reasoning/summaryTextDelta":
      case "item/agentMessage/delta":
      case "item/plan/delta":
      case "item/commandExecution/outputDelta":
      case "item/fileChange/outputDelta":
      case "item/fileChange/patchUpdated":
      case "item/mcpToolCall/progress":
        this.items.update(method, params);
        break;
      case "error":
        if (params.willRetry === true) {
          this.#retrying = true;
          this.#emit({ type: "auto_retry_start", errorMessage: codexError(params.error).message });
        }
        else this.notify(codexError(params.error).message);
        break;
      case "model/rerouted":
        if (str(params.toModel)) this.notify("Codex 已将本次请求转到 " + title(params.toModel));
        break;
    }
  }

  async #submit(type: string, fields: WireObject, timeout: number): Promise<WireObject> {
    const clientMessageId = str(fields.clientMessageId) || crypto.randomUUID();
    const previous = this.#admissions.get(clientMessageId);
    if (previous) return { ...await previous, duplicate: true };
    const delivered = this.timeline.clientIds.get(clientMessageId);
    if (delivered) return { turnId: delivered, clientMessageId, duplicate: true };
    const pending = this.#modify(async () => {
      const turnId = this.#turn;
      if (type === "prompt" ? this.running : !turnId || (fields.expectedTurnId && fields.expectedTurnId !== turnId)) {
        throw type === "prompt" ? busy() : staleTurn();
      }
      let message = str(fields.message);
      const invocation = this.plugins && /^\/([\w-]+)(?:\s+([\s\S]*))?$/u.exec(message);
      const template = invocation && this.plugins?.prompts.get(invocation[1]);
      if (template) {
        try { message = expandTemplate(template, invocation[2] ?? ""); }
        catch { throw badInput(); }
      }
      const input = userInput(message, fields.images);
      if (!input.length) throw badInput();
      const skill = /^\$([\w-]{1,64}(?::[\w-]{1,64})?)(?:\s|$)/u.exec(message)?.[1];
      // Codex resolves selected capability roots by $name. A local-file skill item suppresses that lookup.
      if (skill && !template && !this.plugins?.skills.some(row => row.name === skill)) {
        const info = (await this.#catalog.skills(this.cwd, disabledIds(this.#settings))).find(row => row.name === skill && row.enabled);
        if (info) input.push({ type: "skill", name: info.name, path: info.path });
      }
      if (turnId !== this.#turn) throw staleTurn();
      const params = { threadId: this.id, input, clientUserMessageId: clientMessageId };
      if (type === "steer") {
        const result = await this.#rpc.request("turn/steer", { ...params, expectedTurnId: turnId }, timeout);
        if (result.turnId !== turnId) throw invalidReply();
        return { disposition: "steered", turnId, clientMessageId };
      }
      // turn/start silently steers if another client won the race. Queueing is
      // atomic on the host and immediately starts a new turn when idle.
      if (type === "follow_up" || this.shared) {
        const result = await this.#rpc.request("thread/queue/add", params, timeout);
        const submitted = record(result.queuedSubmission);
        if (!str(submitted.id) || submitted.clientUserMessageId !== clientMessageId) throw invalidReply();
        await optional(this.refreshQueue(true));
        if (type === "prompt") this.#title(fields, message);
        const started = this.timeline.clientIds.get(clientMessageId);
        return { disposition: started ? "started" : "queued", turnId: started ?? turnId, clientMessageId };
      }
      const result = await this.#rpc.request("turn/start", params, timeout);
      const started = str(record(result.turn).id);
      if (!started) throw invalidReply();
      this.#begin(started);
      this.#title(fields, message);
      return { disposition: "started", turnId: started, clientMessageId };
    });
    this.#admissions.set(clientMessageId, pending);
    if (this.#admissions.size > 256) this.#admissions.delete(this.#admissions.keys().next().value!);
    try { return await pending; }
    catch (error) {
      if (error instanceof WebError && error.status < 500) this.#admissions.delete(clientMessageId);
      throw error;
    }
  }

  #title(fields: WireObject, message: string) {
    if (!this.#autoTitle) return;
    this.#autoTitle = false;
    const name = title(str(fields.titleHint ?? message).trim().split("\n", 1)[0]).slice(0, 64);
    if (name) void this.#rpc.request("thread/name/set", { threadId: this.id, name }).catch(() => {
      this.notify("Codex 未保存自动标题，可稍后手动重命名。");
    });
  }

  async #clearQueue(returned?: string[]) {
    for (const row of await this.refreshQueue()) {
      const result = await this.#rpc.request("thread/queue/delete", { threadId: this.id, queuedSubmissionId: row.id });
      if (result.deleted !== true) throw staleTurn();
      returned?.push(queueText(row));
    }
    if ((await this.refreshQueue(true)).length) throw busy();
  }

  async #abort(returned: string[]) {
    const turnId = this.#turn;
    if (!this.child && !this.shared) await this.#clearQueue(returned);
    if (turnId !== this.#turn) throw staleTurn();
    if (!turnId) {
      if (this.#compacting) throw busy();
      return;
    }
    const previous = this.#lastTurn;
    const interrupt = this.#rpc.request("turn/interrupt", { threadId: this.id, turnId });
    this.#delegation.abort();
    await interrupt;
    await this.#waitForEnd(previous, 8000);
  }

  async #compact(fields: WireObject, timeout: number) {
    if (!this.idle) throw busy();
    if (str(fields.customInstructions).trim()) {
      throw new WebError(409, "unsupported", "当前 Codex 原生压缩不支持自定义指令，请清空指令后重试。");
    }
    const previous = this.#lastTurn;
    this.#compacting = true;
    this.#manualCompact = true;
    this.#emit({ type: "compaction_start" });
    try { await this.#rpc.request("thread/compact/start", { threadId: this.id }, timeout); }
    catch (error) {
      this.#compacted({ status: "failed", error });
      throw error;
    }
    const turn = await this.#waitForEnd(previous, timeout);
    return { success: turn.status === "completed", aborted: turn.status === "interrupted" };
  }

  async #control(input: Extract<ProviderControl, { action: "goal" | "goal_clear" | "memory" | "review" |
    "terminals_clean" | "terminal_stop" | "queue_start" | "queue_delete" | "queue_update" | "queue_reorder" }>): Promise<WireObject> {
    const threadId = this.id;
    switch (input.action) {
      case "goal": {
        const { action: _, ...goal } = input;
        const result = await this.#rpc.request("thread/goal/set", { ...goal, threadId, origin: "user" });
        if (record(result.goal).threadId !== threadId) throw invalidReply();
        break;
      }
      case "goal_clear": {
        const result = await this.#rpc.request("thread/goal/clear", { threadId });
        if (result.cleared !== true) throw invalidReply();
        break;
      }
      case "memory": {
        const mode = input.enabled ? "enabled" : "disabled";
        await this.#rpc.request("thread/memoryMode/set", { threadId, mode });
        this.#binding.memoryMode = mode;
        await this.#save();
        break;
      }
      case "review": {
        if (this.running) throw busy();
        const type = input.target;
        const target = type === "baseBranch" ? { type, branch: input.value } : type === "commit" ? { type, sha: input.value, title: null } :
          type === "custom" ? { type, instructions: input.value } : { type };
        const result = await this.#rpc.request("review/start", { threadId, delivery: "inline", target });
        const turnId = str(record(result.turn).id);
        if (!turnId || result.reviewThreadId !== threadId) throw invalidReply();
        this.#begin(turnId);
        return { ok: true, turnId };
      }
      case "terminals_clean":
        await this.#rpc.request("thread/backgroundTerminals/clean", { threadId });
        break;
      case "terminal_stop": {
        if (!(await this.#catalog.terminals(threadId)).some(row => row.id === input.id)) throw staleTurn();
        const result = await this.#rpc.request("thread/backgroundTerminals/terminate", { threadId, processId: input.id });
        if (result.terminated !== true) throw staleTurn();
        break;
      }
      default: {
        const rows = await this.refreshQueue();
        if (input.action === "queue_reorder") {
          if (input.ids.length !== rows.length || rows.some(row => !input.ids.includes(str(row.id)))) throw staleTurn();
          await this.#rpc.request("thread/queue/reorder", { threadId, queuedSubmissionIds: input.ids });
        } else {
          const row = rows.find(item => item.id === input.id);
          if (!row) throw staleTurn();
          const params = { threadId, queuedSubmissionId: input.id };
          if (input.action === "queue_delete") {
            const result = await this.#rpc.request("thread/queue/delete", params);
            if (result.deleted !== true) throw staleTurn();
          } else if (input.action === "queue_update") {
            const nonText = array(row.input).filter(value => record(value).type !== "text");
            const result = await this.#rpc.request("thread/queue/update", { ...params, input: [...userInput(input.text), ...nonText] });
            if (record(result.queuedSubmission).id !== input.id) throw invalidReply();
          } else {
            if (this.running) throw busy();
            const result = await this.#rpc.request("thread/queue/start", params);
            const turnId = str(record(result.turn).id);
            if (!turnId) throw invalidReply();
            this.#begin(turnId);
          }
        }
        await this.refreshQueue(true);
      }
    }
    return { ok: true };
  }

  async #archive(archived: boolean) {
    if (!this.idle || this.closing) throw busy();
    if (this.archived === archived) return { archived };
    if (this.shared && archived) {
      throw new WebError(409, "shared_session", "共享线程可能仍由终端使用，请先在各端关闭，再从历史列表归档。");
    }
    this.closing = true;
    const threadId = this.id;
    try {
      if (archived) {
        await this.#rpc.request("thread/archive", { threadId });
      } else {
        const result = await this.#rpc.request("thread/unarchive", { threadId });
        checkThread(result.thread, this.cwd, threadId);
        this.planSource = await this.#catalog.planSource(this.cwd, this.#binding.updatePlan);
        const resumed = await this.#rpc.request("thread/resume", { threadId, excludeTurns: true, ...planOverride(this.planSource) });
        checkThread(resumed.thread, this.cwd, threadId);
        this.#updateSettings({ ...resumed, sandboxPolicy: resumed.sandbox, effort: resumed.reasoningEffort });
      }
      this.archived = archived;
      return { archived };
    } finally { this.closing = false; }
  }

  async #background() {
    const rows = await this.#catalog.terminals(this.id);
    const sessions = rows.flatMap(row => {
      const startedAtMs = this.items.terminals.get(row.id);
      return startedAtMs && /^\d+$/u.test(row.id) ? [{ id: "bash_" + row.id, description: row.command.slice(0, 320), startedAtMs }] : [];
    });
    if (sessions.length !== rows.length) return { status: "no_snapshot" };
    return { status: "ok", activeCount: sessions.length, sessions };
  }

  async request(type: string, fields: WireObject, timeout: number): Promise<WireObject> {
    if (this.closing) throw busy();
    if (this.#rootsUnconfirmed && (["prompt", "steer", "follow_up", "compact", "get_child_permissions"].includes(type) ||
        (type === "provider_action" && ["review", "goal", "queue_start"].includes(str(fields.action))))) {
      throw rootsChanged();
    }
    const { sessionId: _, ...input } = fields;
    if (this.archived && !["get_state", "get_messages", "set_session_archived", "get_entries", "get_session_stats",
      "get_commands", "get_available_models", "get_available_thinking_levels", "provider_options", "provider_mode"].includes(type)) throw busy();
    switch (type) {
      case "get_state": return this.state();
      case "get_messages": return { messages: this.items.messages(), historyTruncated: this.timeline.truncated };
      case "get_entries": return this.timeline.page(fields);
      case "get_tree": return { entries: this.timeline.entries, leafId: this.timeline.leafId };
      case "get_last_assistant_text": {
        const last = this.timeline.messages.findLast(message => message.role === "assistant" && inputText(message.content));
        return { text: last ? inputText(last.content) : null };
      }
      case "get_session_stats":
        return { ...this.timeline.stats(), contextUsage: this.#usage?.contextUsage,
          tokens: this.#usage && { ...this.#usage.usageTotals, total: this.#totalTokens } };
      case "read_project_file": return readInstructions(this.cwd, fields.path);
      case "get_commands": return { commands: [
        ...this.plugins?.skills.map(row => ({ source: "skill", name: "skill:" + row.name, description: row.description })) ?? [],
        ...Array.from(this.plugins?.prompts.keys() ?? [], name => ({ source: "prompt", name, description: "Pi" })),
        ...await this.#catalog.commands(this.cwd, disabledIds(this.#settings)),
      ] };
      case "get_loaded_surfaces": {
        const [extensions, mcpServers] = await Promise.all([optional(this.#catalog.plugins(this.cwd, disabledIds(this.#settings))), optional(this.#catalog.mcp(this.id))]);
        return { extensions, mcpServers };
      }
      case "get_available_models": return { models: await this.loadModels() };
      case "get_available_thinking_levels":
        await this.loadModels();
        return { levels: this.#model.supportedThinkingLevels };
      case "set_model":
      case "get_model_thinking_level": {
        const model = (await this.loadModels()).find(row => row.provider === fields.provider && row.id === fields.modelId);
        if (!model) throw new WebError(404, "model_not_found", "Codex 没有返回所选模型。");
        const explicit = model.id === this.#model.id && typeof this.#settings.effort === "string";
        const level = explicit ? this.#thinking : model.defaultLevel;
        if (type === "get_model_thinking_level") return { level, source: explicit ? "session" : "model-default", availableLevels: model.supportedThinkingLevels };
        if (model.id === this.#model.id) return { changed: false };
        return this.#configure({ model: model.id, ...(level && { effort: level === "off" ? "none" : level }) });
      }
      case "set_thinking_level": {
        await this.loadModels();
        if (!this.#model.supportedThinkingLevels.includes(str(fields.level))) throw badInput();
        if (this.#settings.effort && fields.level === this.#thinking) return { changed: false };
        return this.#configure({ effort: fields.level === "off" ? "none" : fields.level });
      }
      case "set_fast_mode": return this.#configure({ serviceTier: fields.enabled === true ? "priority" : null });
      case "set_auto_compaction":
        this.#binding.autoCompaction = fields.enabled === true;
        await this.#save();
        return { enabled: this.#binding.autoCompaction };
      case "set_session_name": {
        const name = title(fields.name);
        if (!name) throw badInput();
        await this.#rpc.request("thread/name/set", { threadId: this.id, name }, timeout);
        this.#name = name;
        this.#autoTitle = false;
        return { name };
      }
      case "set_session_settled":
        this.#binding.settled = fields.settled === true;
        await this.#save();
        return { settled: this.#binding.settled };
      case "set_session_archived": return this.#archive(fields.archived === true);
      case "prompt": case "steer": case "follow_up": return this.#submit(type, fields, timeout);
      case "clear_queue": await this.#clearQueue(); return {};
      case "get_pending_inputs": return { inputs: (await this.refreshQueue()).map(row =>
        ({ text: queueText(row), state: "queued", requestedMode: "follow_up" })) };
      case "abort": {
        const returned: string[] = [];
        try { await this.#abort(returned); }
        catch (error) {
          if (!returned.length) throw error;
          return { returned, stopUnconfirmed: true };
        }
        return returned.length ? { returned } : {};
      }
      case "compact": return this.#compact(fields, timeout);
      case "extension_ui_response": {
        const id = str(fields.uiRequestId);
        const dialog = this.#dialogs.get(id);
        if (!dialog) throw new WebError(409, "unknown_dialog", "该 Codex 请求已结束。");
        this.#rpc.send({ id: dialog.nativeId, result: dialog.reply(fields) });
        this.#resolved(id);
        return {};
      }
      case "get_child_permissions": return this.#childPermissions();
      case "inherit_permissions": return this.#inheritPermissions(record(input.permissions));
      case "get_workspace_roots": return this.#workspaceRoots(input, false);
      case "set_workspace_roots": return this.#workspaceRoots(input, true);
      case "get_thread_tool":
      case "sample_thread": {
        const { directLocal, ...body } = input;
        const parsed = threadToolRequest.safeParse(body);
        if (!parsed.success || this.#rpc.socket || this.child || directLocal !== true) throw badInput();
        const action = parsed.data;
        if ((action.action === "sample") !== (type === "sample_thread")) throw badInput();
        if ((action.action === "prepare" || action.action === "sample") && (!this.idle || this.#rootsUnconfirmed)) throw busy();
        if (action.action === "sample") {
          return this.#modify(() => this.#threadTools.sample(action.ticket, action.prompt, this.#settingsVersion));
        }
        return this.#threadTools.inspect(action, this.#settingsVersion);
      }
      case "provider_options": return this.#options(input.directLocal === true);
      case "provider_configure": {
        const parsed = providerSettings.safeParse(input);
        if (!parsed.success) throw badInput();
        if (parsed.data.sandbox === "readOnly" && (this.#addedRoots || this.#rootsUnconfirmed)) {
          this.#rootsUnconfirmed = true;
          const result = await this.#configure({ ...settingsUpdate(parsed.data, this.#settings),
            environments: localEnvironment(this.cwd, [this.cwd]) });
          this.#addedRoots = this.#rootsUnconfirmed = false;
          return result;
        }
        if (this.#addedRoots && parsed.data.sandbox === "workspaceWrite") {
          // Reapplying the same sandbox must not detach the active local roots.
          const { sandbox: _, ...rest } = parsed.data;
          return this.#configure(settingsUpdate(rest, this.#settings));
        }
        return this.#configure(settingsUpdate(parsed.data, this.#settings));
      }
      case "provider_mode": {
        const mode = settingsView(this.#settings).mode;
        if (input.value === undefined || input.value === mode) return { mode, changed: false };
        if (input.value !== "plan" && input.value !== "default") throw badInput();
        await this.#configure(settingsUpdate({ mode: input.value }, this.#settings));
        const current = settingsView(this.#settings).mode;
        return { mode: current, changed: current !== mode };
      }
      case "provider_action": {
        const { directLocal, ...body } = input;
        const parsed = providerControl.safeParse(body);
        if (!parsed.success) throw badInput();
        const action = parsed.data;
        const local = directLocal === true && !this.#rpc.socket && !this.child && !this.archived;
        if (action.action === "native_agents") {
          if (this.child) throw badInput();
          return nativeAgents(this.#rpc, this.id, this.cwd, this.route, action.id, this.agentActivity);
        }
        if (action.action === "presets" || action.action === "preset_change") {
          if (!local) throw new WebError(403, "local_only", "终端预设仅限本机直连独立 Codex。");
          const run = () => presets(this.#catalog, this.cwd, this.route, action);
          if (action.action === "presets") return run();
          if (!this.idle) throw busy();
          return this.#modify(run);
        }
        if (action.action === "report") {
          if (!local) throw new WebError(403, "local_only", "反馈包仅限本机直连。");
          if (!this.idle) throw busy();
          return this.#modify(() => reportZip(async path => {
            const reply = await this.#rpc.request("feedback/save", { threadId: this.id, savePath: path,
              classification: "bug", reason: action.reason || undefined, includeLogs: action.includeDetails }, 45_000);
            return reply.savedPath === path && reply.threadId === this.id;
          }));
        }
        if (action.action === "export_markdown") {
          if (!this.idle) throw busy();
          if (this.timeline.truncated) throw new WebError(409, "incomplete_export", "历史不完整，未导出。");
          return markdownConversation(this.timeline.messages);
        }
        if (action.action === "resources") {
          if (action.kind === "skills") return this.#catalog.skillOptions(this.cwd, disabledIds(this.#settings),
            local ? this.route : undefined, action.offset, this.plugins?.skills);
          if (action.kind === "layers" || action.kind === "profiles") return this.#catalog.configuration(action.kind, this.cwd);
          if (action.kind === "providers") return this.#runtime.providers(str(this.#settings.modelProvider), local);
          if (action.kind === "experimental") return this.#runtime.experimental(local);
          if (action.kind === "hooks") return this.#catalog.diagnostics.hooks(this.id, this.cwd);
          if (action.kind === "warnings") return this.#catalog.diagnostics.warnings(this.id, local);
          return this.#resources.list(action.kind, local ? disabledIds(this.#settings) : undefined, action.offset, local);
        }
        if (action.action === "plugin_read") return this.#resources.read(action.id, action.marketplace, local);
        if (action.action === "project_inventory" || action.action === "project_change") {
          if (!local || !this.#catalog.skillProfile) throw new WebError(403, "local_only", "项目和分区管理仅限本机直连独立 Codex。");
          if (action.action === "project_inventory") return this.#projects.inventory();
          if (!this.idle) throw busy();
          return this.#modify(() => this.#projects.change(action));
        }
        if (action.action === "marketplace_sources" || action.action === "marketplace_change") {
          if (!local || !this.#catalog.skillProfile) throw new WebError(403, "local_only", "市场注册仅限本机直连独立 Codex。");
          if (action.action === "marketplace_sources") return this.#markets.list();
          if (!this.idle) throw busy();
          return this.#modify(() => this.#markets.change(action.id, action.operation));
        }
        if (action.action === "mcp_resource_read") {
          if (!local || !this.#catalog.skillProfile) throw new WebError(403, "local_only", "资源读取仅限本机直连独立 Codex。");
          if (!this.idle || this.#catalog.mcpLogin.pending) throw busy();
          return this.#modify(() => this.#resources.readText(action.id));
        }
        if (action.action === "import_inventory" || action.action === "import_project") {
          if (!local || !this.#catalog.skillProfile) throw new WebError(403, "local_only", "项目导入仅限本机直连独立 Codex。");
          if (action.action === "import_inventory") return this.#import.inventory(action.source);
          if (!this.idle) throw busy();
          return this.#modify(() => this.#import.apply(action.source, action.id));
        }
        if (action.action === "provider_review" || action.action === "provider_default" || action.action === "experimental_toggle") {
          if (!local || !this.#catalog.skillProfile) throw new WebError(403, "local_only", "配置管理仅限本机直连独立 Codex。");
          if (action.action === "provider_review") return this.#runtime.review(action.id);
          if (!this.idle) throw busy();
          return this.#modify(() => action.action === "provider_default" ? this.#runtime.setDefault(action.id, action.revision)
            : this.#runtime.toggle(action.id, action.enabled));
        }
        if (action.action === "plugin_manage" || action.action === "mcp_toggle" || action.action === "mcp_reload" ||
            action.action === "mcp_login" || action.action === "mcp_login_status") {
          if (!local || !this.#catalog.skillProfile) throw new WebError(403, "local_only", "插件和 MCP 管理仅限本机直连独立 Codex。");
          if (action.action === "mcp_login_status") return this.#catalog.mcpLogin.status(this.id, action.attempt);
          if (!this.idle) throw busy();
          return this.#modify(() => this.#resources.change(action, this.#catalog.mcpLogin));
        }
        if (action.action === "skill_toggle") {
          if (!local) throw new WebError(403, "local_only", "技能切换仅限本机直连的独立 Codex。");
          if (!this.idle) throw busy();
          return this.#modify(() => this.#catalog.toggleSkill(this.cwd, this.route, action.id, action.enabled, disabledIds(this.#settings)));
        }
        if (action.action === "plugin_toggle") {
          if (!local) throw new WebError(403, "local_only", "插件切换仅限本机直连的独立 Codex。");
          const ids = disabledIds(this.#settings);
          if (!ids) throw new WebError(409, "unsupported", "当前 Codex 未报告会话插件设置。");
          const next = await this.#resources.toggle(action.id, action.enabled, ids);
          if (ids !== disabledIds(this.#settings)) throw busy();
          await this.#configure({ disabledPluginIds: next });
          this.#catalog.refresh();
          this.#emit({ type: "commands_changed" });
          this.#emit({ type: "loaded_surfaces_changed" });
          return { ok: true };
        }
        return this.#modify(() => this.#control(action));
      }
      case "extension_request":
        if (fields.name === "omo.terminal.background.get") return this.#background();
        if (fields.name === "omo.memory.status") return { kind: "unavailable" };
        throw new WebError(409, "unsupported", "Unknown extension RPC request: " + str(fields.name));
      default: throw new WebError(409, "unknown_command", "当前 Codex 连接不支持这项操作。");
    }
  }

  async close() {
    if ((!this.shared && !this.idle) || this.#writing || this.closing) throw busy();
    this.closing = true;
    try {
      await this.#saving;
      if (!this.archived) {
        const result = await this.#rpc.request("thread/unsubscribe", { threadId: this.id }, 8000);
        if (!["notLoaded", "notSubscribed", "unsubscribed"].includes(str(result.status))) throw invalidReply();
      }
    } catch (error) {
      this.closing = false;
      throw error;
    }
  }

  dispose() {
    this.closing = true;
    this.agentActivity.clear();
    this.#delivery.abort();
    this.#settingsAck?.(false);
    for (const waiter of this.#waiters) waiter.reject(disconnected());
    this.#waiters.clear();
    this.#dialogs.clear();
    return this.#saving.finally(() => this.plugins?.close());
  }
}
