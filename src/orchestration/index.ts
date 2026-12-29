import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { array, dialog, record, WebError, type WireObject } from "../protocol.ts";
import { profileMutation } from "../provider/controls.ts";
import { clean, redactInline } from "../native-runtime-task-output.ts";
import { WEB_ACP_RPC, subagentInput, webAcpRequest, type WebAcpRequest } from "../web-acp.ts";
import { WEB_EXTRA_RPC } from "../web-extra-management.ts";
import { Acp } from "./acp.ts";
import { failure } from "./files.ts";
import { active, digest, History, Journal, now, summary, textContent, type Task } from "./history.ts";
import { Routes, type Selection } from "./routes.ts";

type Native = { request(type: string, fields?: WireObject, timeout?: number): Promise<WireObject> };
type Dispatch = Extract<WebAcpRequest, { surface: "agent" }>;
type Job = {
  history: History; task: Task; journal: Journal; parent: string; file: string; workspace: string;
  selection: Selection; prompt: string; pending: string[]; permissions?: WireObject;
  hasOutput?: boolean; child?: string; acp?: Acp; running?: Promise<void>; signal: AbortController;
  cancellationNote?: string; finishing?: boolean; cancelling?: boolean; abort?: Promise<WireObject>;
  done?: ReturnType<typeof Promise.withResolvers<void>>;
  settled?: ReturnType<typeof Promise.withResolvers<void>>;
  stopReason?: "cancelled" | "error" | "interrupted";
};
type Pending = {
  job: Job; nativeId?: string; request: WireObject;
  answer: (fields: WireObject) => Promise<unknown>;
  submitting?: boolean;
};
const extensionNames = new Set([WEB_ACP_RPC, "omo.task.list", "omo.task.output", "omo.task.send", "omo.task.cancel"]);
const maxRunning = 4;
const prefix = "web-task:";
const str = (value: unknown) => typeof value === "string" ? value : "";
const followUp = (message: string) => "Follow-up for this subtask:\n\n" + message;
const parentModel = (raw: WireObject) => {
  const model = record(raw.model);
  return str(model.provider) && str(model.id) ? `${model.provider}/${model.id}` : undefined;
};

async function workspaceKey(cwd: string) {
  const stat = await lstat(cwd, { bigint: true });
  if (!stat.isDirectory() || await realpath(cwd) !== cwd) throw failure("workspace_refused");
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function input(job: Job): string {
  return [
    `Subtask (${job.task.kind} ${job.task.role}).`, job.selection.description,
    "Match the user's language. Report your result and any limitations.",
    job.prompt,
  ].filter(Boolean).join("\n\n");
}

export class Orchestration {
  readonly #routes: Routes;
  readonly #histories = new Map<string, Promise<History>>();
  readonly #jobs = new Set<Job>();
  readonly #children = new Map<string, Job>();
  readonly #dialogs = new Map<string, Pending>();
  readonly #changes = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #submissions = new Map<string, Promise<void>>();
  #stopped = false;
  #reserved = 0;
  #readers = 0;

  constructor(private readonly native: Native, private readonly dataDir: string,
    private readonly emit: (event: WireObject) => void, private readonly env: NodeJS.ProcessEnv) {
    this.#routes = new Routes(join(dataDir, "orchestration"), env);
  }

  readonly taskProgress = (target: { route: string; cwd: string; sessionId: string; sessionFile: string }, id: string) => {
    const job = [...this.#jobs].find(item => item.parent === target.route && item.file === target.sessionFile &&
      item.history.owner === target.sessionId && item.history.cwd === target.cwd && item.task.id === id);
    return job?.journal.progress();
  };

  #history(state: WireObject) {
    const { sessionId, cwd } = state;
    if (typeof sessionId !== "string" || !sessionId || typeof cwd !== "string" || !cwd || !str(state.sessionFile) || state.archived) {
      throw failure("session_changed");
    }
    const key = digest([cwd, sessionId]);
    let history = this.#histories.get(key);
    if (!history) {
      history = new History(this.dataDir, sessionId, cwd).load();
      void history.catch(() => this.#histories.delete(key));
    }
    this.#histories.delete(key);
    this.#histories.set(key, history);
    return history;
  }

  #pruneHistories() {
    if (this.#readers || this.#histories.size <= 32) return;
    const active = new Set([...this.#jobs].map(job => digest([job.history.cwd, job.history.owner])));
    for (const key of this.#histories.keys()) {
      if (!active.has(key)) this.#histories.delete(key);
      if (this.#histories.size <= 32) break;
    }
  }

  async request(type: string, fields: WireObject): Promise<WireObject | undefined> {
    const parent = str(fields.sessionId);
    if (!parent) return;
    if (type === "extension_ui_response" && str(fields.uiRequestId).startsWith(prefix)) return this.#reply(fields);
    const closing = type === "close_session" || type === "release_session" || type === "set_session_archived" && fields.archived;
    const changingAccess = type === "provider_mode" && fields.value !== undefined ||
      type === "provider_configure" && (fields.mode || fields.sandbox || fields.approvalPolicy) ||
      type === "provider_action" && (fields.action === "plugin_toggle" || profileMutation(fields.action)) ||
      type === "extension_request" && fields.name === WEB_EXTRA_RPC && record(fields.data).surface === "mode" &&
        record(record(fields.data).input).value !== undefined;
    if (closing || changingAccess) {
      if (this.#submissions.has(parent) || [...this.#jobs].some(job => job.parent === parent && active(job.task) && (closing || job.permissions))) {
        throw new WebError(409, "session_busy", "请先完成或取消此会话的子任务。");
      }
    }
    if (type !== "extension_request" || !extensionNames.has(str(fields.name))) return;
    if (this.#stopped) throw failure("engine_unavailable");
    const state = await this.native.request("get_state", { sessionId: parent }, 5000);
    this.#readers++;
    try {
      const history = await this.#history(state);
      const data = record(fields.data);
      switch (fields.name) {
        case WEB_ACP_RPC: {
          const parsed = webAcpRequest.safeParse(data);
          if (!parsed.success) return { ok: false, code: "invalid_arguments" };
          const request = parsed.data;
          if (request.surface !== "agent") return { ok: true, result: await this.#routes.manage(request, history.cwd) };
          await this.#submit(history, parent, state, request);
          return { ok: true, result: { accepted: true } };
        }
        case "omo.task.list":
          return data.parent_session_id === history.owner ? history.tasks() : { kind: "not_found" };
      }
      const id = fields.name === "omo.task.send" ? data.to : data.task_id;
      const task = history.entries.find(item => item.id === id);
      if (!task) return { kind: "not_found" };
      const job = [...this.#jobs].find(item => item.parent === parent && item.file === state.sessionFile && item.task === task);
      if (fields.name === "omo.task.output") return job ? job.journal.output(data.mode) : await history.output(task, data.mode);
      if (fields.name === "omo.task.cancel") return job && active(task) && !job.finishing ? await this.#cancel(job, str(data.reason)) : { kind: "noop" };
      if (!job || !active(task) || job.stopReason || job.finishing || job.cancelling || !str(data.message).trim() || str(data.message).length > 32_000) {
        return { kind: "not_continuable" };
      }
      return await this.#send(job, str(data.message));
    } catch (error) {
      if (fields.name === WEB_ACP_RPC) return { ok: false, code: error instanceof WebError ? error.code : "dispatch_rejected" };
      throw error instanceof WebError ? error : failure("history_unavailable");
    } finally {
      this.#readers--;
      this.#pruneHistories();
    }
  }

  // Only the provider's live, parent-owned tool call can delegate during a turn.
  async delegate(parent: string, callId: string, input: unknown, signal: AbortSignal): Promise<string> {
    const parsed = subagentInput.safeParse(input);
    if (!parsed.success || !callId || callId.length > 512) return '{"error":"invalid_arguments"}';
    this.#readers++;
    try {
      if (this.#stopped || signal.aborted || this.#children.has(parent)) throw failure("session_changed");
      const state = await this.native.request("get_state", { sessionId: parent }, 5000);
      const history = await this.#history(state);
      const args = parsed.data;
      signal.throwIfAborted();
      if (args.action === "list") {
        const result = await this.#routes.manage({ surface: "backends", input: { action: "list" } }, history.cwd);
        const enabled = array(record(result).agents).map(record).filter(row => row.enabled).map(row => row.role);
        const routes = array(record(result).routes).map(record).filter(row => row.acpBackendEnabled !== false);
        const tasks = history.entries.filter(task => task.call).slice(0, 32).map(task =>
          ({ task_id: task.id, status: task.status, title: task.title, effective_model: task.effective }));
        return JSON.stringify({ backends: ["native", ...enabled], tasks, routes: routes.map(row => ({
          [row.section === "agents" ? "subagent_type" : "category"]: row.name, backend: record(row.acpBinding).backend ?? "native",
        })) });
      }
      if (args.action === "models") {
        const result = record(await this.#routes.manage({ surface: "backends", input: { action: "models", role: args.backend } }, history.cwd));
        return JSON.stringify({ backend: args.backend, status: result.status, current: result.selected, configured: result.managedModel,
          models: array(result.models).map(record).filter(model => model.selectable).map(model => model.id), truncated: result.truncated });
      }
      let task: Task | undefined;
      if ("task_id" in args) {
        task = history.entries.find(entry => entry.id === args.task_id && entry.call);
        if (!task) throw failure("unknown_task");
      } else {
        const role = args.category ?? args.subagent_type ?? (args.backend !== "native" ? args.backend : undefined);
        const request = webAcpRequest.safeParse({ surface: "agent", input: {
          requestId: crypto.randomUUID(), prompt: args.prompt, model: args.model,
          ...(role ? { role, kind: args.category ? "category" : "agent" } : { source: "native" }),
        } });
        if (!request.success || request.data.surface !== "agent") throw failure("invalid_arguments");
        task = await this.#submit(history, parent, state, request.data, digest([history.owner, state.currentTurnId, callId]));
      }
      const job = [...this.#jobs].find(item => item.parent === parent && item.file === state.sessionFile && item.task === task);
      if (job && args.action === "cancel") {
        if (!job.finishing && (await this.#cancel(job, "")).kind === "unavailable") throw failure("cancel_unavailable");
        await job.done!.promise;
      } else if (job && !("task_id" in args) && (!args.run_in_background || signal.aborted)) {
        const waiting = AbortSignal.any([signal, AbortSignal.timeout(600_000)]);
        const cancel = () => { if (!job.finishing) void this.#cancel(job, ""); };
        waiting.addEventListener("abort", cancel, { once: true });
        if (waiting.aborted) cancel();
        try { await job.done!.promise; }
        finally { waiting.removeEventListener("abort", cancel); }
      }
      const output = !active(task) ? (await history.output(task, "tail")).snapshot.final_response : undefined;
      return JSON.stringify({ task_id: task.id, status: task.status, effective_model: task.effective,
        ...(output && { output: redactInline(clean(output)).text }) });
    } catch (error) {
      return JSON.stringify({ error: error instanceof WebError ? error.code : signal.aborted ? "cancelled" : "dispatch_rejected" });
    } finally {
      this.#readers--;
      this.#pruneHistories();
    }
  }

  async #approve(job: Job) {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const signal = AbortSignal.any([job.signal.signal, AbortSignal.timeout(600_000)]);
    const cancel = () => resolve(false);
    signal.addEventListener("abort", cancel, { once: true });
    const { backend, model, reasoning } = job.selection;
    this.#ask(job, { method: "confirm", title: "允许模型派发子任务？",
      message: [backend ? "外部 ACP 使用独立权限，可能运行本机程序。" : "本机子代理继承当前会话权限。",
        "任务会使用模型额度。", [backend ?? "native", model ?? "跟随后端默认", reasoning].filter(Boolean).join(" · "),
        job.prompt].join("\n") }, async answer => resolve(answer.confirmed === true));
    try { return await promise; }
    finally { signal.removeEventListener("abort", cancel); }
  }

  async #submit(history: History, parent: string, state: WireObject, request: Dispatch, call?: string) {
    // Replaying a request while the first save is still pending must wait for
    // that save. Do not report an accepted task until it is durable.
    const previous = this.#submissions.get(parent) ?? Promise.resolve();
    const dispatch = previous.then(() => this.#dispatch(history, parent, state, request, call));
    const done = dispatch.then(() => {}, () => {});
    this.#submissions.set(parent, done);
    try { return await dispatch; }
    finally { if (this.#submissions.get(parent) === done) this.#submissions.delete(parent); }
  }

  async #dispatch(history: History, parent: string, state: WireObject, request: Dispatch, call?: string) {
    if ((!call && state.isStreaming) || state.isCompacting || state.isBashRunning) throw failure("session_busy");
    await this.#routes.ready();
    const workspace = await workspaceKey(history.cwd);
    const hash = digest(call ? { ...request.input, requestId: call } : request);
    const previous = history.entries.find(task => call ? task.call === call : task.requestId === request.input.requestId);
    if (previous) {
      if (previous.digest !== hash) throw failure("definition_conflict");
      return previous;
    }
    const { role = "native", kind = "agent", prompt, requestId } = request.input;
    const selection = this.#routes.select(request.input, parentModel(state));
    const permissions = selection.backend ? undefined : await this.#permissions(parent);
    if (this.#stopped || this.#jobs.size + this.#reserved >= 64) throw failure("session_busy");
    const created = now();
    let id = "";
    do { id = "st_" + crypto.randomUUID().slice(0, 8); } while (history.entries.some(entry => entry.id === id));
    const task: Task = { id, requestId, call, digest: hash, created, role, kind, status: "pending", updated: created,
      title: summary(prompt, 128) || role, description: summary(prompt, 320), model: selection.model };
    this.#reserved++;
    try { await history.add(task); }
    finally { this.#reserved--; }
    if (this.#stopped) {
      task.status = "interrupted";
      await history.save();
      throw failure("engine_unavailable");
    }
    this.#jobs.add({ history, parent, workspace, file: str(state.sessionFile), task, selection, permissions, pending: [],
      prompt, done: call ? Promise.withResolvers<void>() : undefined, signal: new AbortController(), journal: new Journal(history, task) });
    this.#refresh(parent);
    this.#schedule();
    return task;
  }

  #schedule() {
    if (this.#stopped) return;
    let available = maxRunning - [...this.#jobs].filter(item => item.running).length;
    for (const job of this.#jobs) {
      if (available <= 0) break;
      if (job.task.status !== "pending" || job.running) continue;
      job.task.status = "running";
      job.task.started = job.task.updated = now();
      job.running = this.#execute(job);
      available--;
    }
  }

  async #assertOwner(job: Job) {
    const state = await this.native.request("get_state", { sessionId: job.parent }, 5000);
    if (state.cwd !== job.history.cwd || state.sessionId !== job.history.owner || state.sessionFile !== job.file ||
        state.archived || await workspaceKey(job.history.cwd) !== job.workspace) throw failure("session_changed");
    job.signal.signal.throwIfAborted();
  }

  async #execute(job: Job) {
    this.#refresh(job.parent);
    try {
      await job.journal.begin();
      await this.#assertOwner(job);
      job.journal.message({ role: "user", content: job.prompt, timestamp: Date.now() });
      if (job.task.call) {
        if (!await this.#approve(job)) { job.stopReason ??= "cancelled"; return; }
        await this.#assertOwner(job);
      }
      if (job.selection.backend) await this.#external(job);
      else await this.#native(job);
    } catch (error) {
      if (!job.stopReason) {
        job.stopReason = "error";
        const code = error instanceof WebError && /^[a-z_]{1,64}$/.test(error.code) ? error.code : "dispatch_rejected";
        const content = code === "child_permissions" ? "无法确认子任务权限与当前会话一致，已停止派发。"
          : `子任务执行失败（${code}）。请检查模型、工作目录和后端状态。`;
        job.journal.message({ role: "assistant", content, stopReason: "error" });
      }
    } finally {
      job.finishing = true;
      for (const [id, pending] of this.#dialogs) if (pending.job === job) this.#resolved(id);
      job.acp?.close();
      if (job.child) {
        await this.native.request("close_session", { sessionId: job.child }, 5000).catch(() => {});
        this.#children.delete(job.child);
      }
      try { await this.#closeJournal(job); }
      catch { job.stopReason = "interrupted"; }
      await this.#finish(job, job.stopReason ?? "completed");
    }
  }

  async #closeJournal(job: Job) {
    if (job.stopReason === "cancelled" || job.stopReason === "interrupted") {
      const note = job.stopReason === "interrupted" ? "引擎已断开，任务中止。" :
        job.cancellationNote ? "任务已取消。 " + job.cancellationNote : "任务已取消。";
      job.journal.message({ role: "assistant", content: note, stopReason: "aborted", timestamp: Date.now() });
    }
    await job.journal.finish();
  }

  async #endQueued(job: Job) {
    job.finishing = true;
    try {
      await job.journal.begin();
      job.journal.message({ role: "user", content: job.prompt, timestamp: Date.now() });
      await this.#closeJournal(job);
    } catch { job.stopReason = "interrupted"; }
    await this.#finish(job, job.stopReason ?? "interrupted");
  }

  async #finish(job: Job, status: Task["status"]) {
    job.task.status = status;
    job.task.updated = now();
    try { await job.history.save(); }
    catch {
      job.task.status = "interrupted";
      this.emit({ type: "extension_ui_request", method: "notify", sessionId: job.parent,
        notifyType: "warning", message: "无法保存子任务状态，请检查数据目录和剩余空间。" });
    }
    this.#jobs.delete(job);
    job.done?.resolve();
    this.#pruneHistories();
    this.#refresh(job.parent);
    this.#schedule();
  }

  #refresh(sessionId: string) {
    if (this.#stopped || this.#changes.has(sessionId)) return;
    this.#changes.set(sessionId, setTimeout(() => {
      this.#changes.delete(sessionId);
      this.emit({ type: "orchestration_changed", sessionId });
    }, 150));
  }

  async #permissions(sessionId: string) {
    const result = await this.native.request("get_child_permissions", { sessionId }, 5000).catch(error => {
      if (error instanceof WebError && ["engine_unavailable", "session_busy"].includes(error.code)) throw error;
    });
    if (!result || !str(result.mode)) throw failure("child_permissions");
    return result;
  }

  async #verifyAccess(job: Job) {
    await this.#assertOwner(job);
    const expected = digest(job.permissions);
    if (!job.child || digest(await this.#permissions(job.parent)) !== expected ||
        !job.settled && digest(await this.#permissions(job.child)) !== expected) throw failure("child_permissions");
    job.signal.signal.throwIfAborted();
  }

  async #native(job: Job) {
    const { task, selection, history } = job;
    const opened = await this.native.request("open_session", {
      cwd: history.cwd, kind: "interactive", isChild: true, sessionPath: join(history.dir, task.id + ".jsonl"),
    }, 60_000);
    const sessionId = str(opened.sessionId);
    if (!sessionId || opened.attached || this.#children.has(sessionId) || job.parent === sessionId) throw failure("session_changed");
    job.child = sessionId;
    this.#children.set(sessionId, job);
    const command = (type: string, data: WireObject = {}, ms = 15_000) => {
      job.signal.signal.throwIfAborted();
      return this.native.request(type, { ...data, sessionId }, ms);
    };
    if (selection.model && parentModel(record(opened.state)) !== selection.model) {
      const [provider, ...parts] = selection.model.split("/");
      await command("set_model", { provider, modelId: parts.join("/"), scope: "session" });
    }
    if (selection.reasoning) await command("set_thinking_level", { level: selection.reasoning, scope: "turn" });
    const effective = await command("inherit_permissions", { permissions: job.permissions });
    if (digest(effective) !== digest(job.permissions)) throw failure("child_permissions");
    const state = await command("get_state");
    if (state.cwd !== history.cwd || state.sessionId === history.owner || state.sessionFile === job.file || state.archived || state.isStreaming ||
        selection.model && parentModel(state) !== selection.model) throw failure("model_unavailable");
    if (selection.reasoning && state.thinkingLevel !== selection.reasoning) throw failure("invalid_reasoning");
    const model = record(state.model);
    if (str(model.provider) && str(model.id)) {
      task.effective = { provider: str(model.provider), model_id: str(model.id), reasoning: str(state.thinkingLevel) || undefined };
    }
    let message: string | undefined = input(job);
    do {
      await this.#verifyAccess(job);
      job.hasOutput = false;
      job.settled = Promise.withResolvers<void>();
      const receipt = await command("prompt", { message, clientMessageId: crypto.randomUUID() }, 90_000);
      if (receipt.disposition !== "handled") await job.settled.promise;
      // Pi may publish agent_settled before it replies to abort. Closing the
      // transport here would discard the acknowledgement and report a failure.
      await job.abort?.catch(() => {});
      job.settled = undefined;
      if (job.cancelling) job.stopReason ??= "cancelled";
      if (job.stopReason) return;
      if (!job.hasOutput) throw failure("response_empty");
      message = this.#nextMessage(job);
    } while (message);
  }

  async #external(job: Job) {
    const { selection, task, history } = job;
    const acp = job.acp = await Acp.open(selection.spec!, this.env, history.cwd, selection.model, selection.reasoning, {
      message: row => { job.journal.message(row); this.#refresh(job.parent); },
      partial: (text, call) => job.journal.partial(text, call),
      ask: (question, resolve) => this.#ask(job, question, async answer => resolve(str(answer.value) || undefined)),
    }, job.signal.signal);
    await this.#assertOwner(job);
    if (acp.model.selected) task.effective = { provider: selection.backend!, model_id: acp.model.selected, reasoning: acp.reasoning.selected };
    let message: string | undefined = input(job);
    do {
      job.signal.signal.throwIfAborted();
      const response = await acp.prompt(message);
      if (!response) throw failure("response_empty");
      job.journal.message({ role: "assistant", content: response, timestamp: Date.now() });
      message = this.#nextMessage(job);
    } while (message);
  }

  #nextMessage(job: Job) {
    const message = job.pending.shift();
    if (!message) return;
    job.journal.message({ role: "user", content: message, timestamp: Date.now() });
    return followUp(message);
  }

  async #send(job: Job, message: string) {
    if (job.child && job.settled && !job.stopReason) {
      try {
        await this.#verifyAccess(job);
        if (job.stopReason || !job.settled || job.finishing || job.cancelling) return { kind: "not_continuable" };
        const receipt = await this.native.request("steer", { sessionId: job.child, message: followUp(message),
          clientMessageId: crypto.randomUUID() }, 5000);
        job.journal.message({ role: "user", content: message, timestamp: Date.now() });
        return { kind: receipt.disposition === "queued" ? "queued" : "steered" };
      } catch (error) {
        return { kind: error instanceof WebError && error.status < 500 ? "admission_refused" : "delivery_uncertain" };
      }
    }
    if (job.pending.length >= 16 || !active(job.task)) return { kind: "capacity_deferred" };
    job.pending.push(message);
    return { kind: "queued" };
  }

  async #cancel(job: Job, reason: string) {
    if (job.stopReason || job.cancelling) return { kind: "cancel_pending" };
    job.cancelling = true;
    job.cancellationNote = summary(reason, 512);
    if (job.child && job.settled) {
      try { await (job.abort = this.native.request("abort", { sessionId: job.child }, 5000)); }
      catch { job.cancelling = false; job.cancellationNote = undefined; job.abort = undefined; return { kind: "unavailable" }; }
    }
    job.stopReason = "cancelled";
    job.signal.abort();
    job.settled?.resolve();
    if (!job.running) await (job.running = this.#endQueued(job));
    return { kind: "cancelled" };
  }

  #ask(job: Job, frame: WireObject, answer: Pending["answer"], nativeId?: string) {
    const projected = dialog(frame);
    if (!projected || projected.method === "question" && !array(projected.questions).length || job.stopReason || this.#dialogs.size >= 64) {
      void answer({ cancelled: true }).catch(() => {});
      return;
    }
    const id = prefix + crypto.randomUUID();
    const origin = [job.task.role, job.task.title].join(" · ").slice(0, 120);
    const request = { ...projected, id, requestId: id, sessionId: job.parent, type: "extension_ui_request",
      ...(frame.method === "question" ? { raisedBy: origin } :
        { title: [origin, str(projected.title)].filter(Boolean).join(" · ") }) };
    this.#dialogs.set(id, { job, request, nativeId, answer });
    job.task.status = "paused";
    job.task.updated = now();
    this.emit(request);
    this.#refresh(job.parent);
  }

  #resolved(id: string) {
    const pending = this.#dialogs.get(id);
    if (!pending) return;
    const { job } = pending;
    this.#dialogs.delete(id);
    if (job.task.status === "paused" && ![...this.#dialogs.values()].some(item => item.job === job)) {
      job.task.status = "running";
      job.task.updated = now();
    }
    this.emit({ type: "extension_ui_resolved", sessionId: job.parent, id });
    this.#refresh(job.parent);
  }

  async #reply(fields: WireObject) {
    const id = str(fields.uiRequestId);
    const pending = this.#dialogs.get(id);
    if (!pending || pending.job.parent !== fields.sessionId || pending.submitting) throw failure("unknown_dialog");
    pending.submitting = true;
    try {
      await this.#assertOwner(pending.job);
      if (this.#dialogs.get(id) !== pending) throw failure("unknown_dialog");
      const { sessionId, uiRequestId, ...answer } = fields;
      await pending.answer(answer);
      this.#resolved(id);
      return {};
    } finally { pending.submitting = false; }
  }

  augmentState(fields: WireObject, state: WireObject): WireObject {
    const pending = [...this.#dialogs.values()].filter(({ job }) => job.parent === fields.sessionId &&
      job.history.owner === state.sessionId && job.file === state.sessionFile && job.history.cwd === state.cwd);
    if (!pending.length) return state;
    return { ...state, pendingDialogs: [...array(state.pendingDialogs),
      ...pending.flatMap(({ request }) => request.method !== "question" ? [request] : [])],
      pendingQuestions: [...array(state.pendingQuestions), ...pending.flatMap(({ request }) => request.method === "question" ? [request] : [])] };
  }

  event(frame: WireObject): boolean {
    const route = str(frame.sessionId);
    const job = this.#children.get(route);
    if (!job) return false;
    if (job.finishing) return true;
    const task = job.task;
    task.updated = now();
    switch (frame.type) {
      case "message_update": {
        const message = record(frame.message);
        if (message.role === "assistant") job.journal.partial(textContent(message));
        break;
      }
      case "tool_execution_start":
        job.journal.message({ role: "assistant", timestamp: Date.now(), content: [
          { type: "toolCall", id: frame.toolCallId, name: frame.toolName, arguments: frame.args },
        ] });
        this.#refresh(job.parent);
        break;
      case "tool_execution_update":
        if (str(frame.toolCallId)) job.journal.partial(textContent(record(frame.partialResult)), str(frame.toolCallId));
        break;
      case "message_end": {
        const message = record(frame.message);
        if (message.role === "assistant") {
          const text = textContent(message);
          if (text.trim()) job.hasOutput = true;
          if (message.stopReason === "error" || message.stopReason === "aborted") {
            job.stopReason ??= message.stopReason === "aborted" ? "cancelled" : "error";
            if (!text && job.stopReason === "error") job.journal.message({ role: "assistant", content: "引擎报告执行失败。" });
          }
        }
        if (message.role !== "user") { job.journal.message(message); this.#refresh(job.parent); }
        break;
      }
      case "extension_ui_request": {
        const nativeId = str(frame.id) || str(frame.requestId);
        if (nativeId && frame.method !== "notify") this.#ask(job, frame, answer =>
          this.native.request("extension_ui_response", { ...answer, sessionId: route, uiRequestId: nativeId }), nativeId);
        break;
      }
      case "extension_ui_resolved":
      case "question_resolved":
      case "question_updated":
        for (const [id, pending] of this.#dialogs) {
          if (pending.job !== job || !pending.nativeId || ![frame.id, frame.requestId].includes(pending.nativeId)) continue;
          if (frame.type === "question_updated") {
            const update = dialog({ ...pending.request, ...frame, id, requestId: id, method: "question" });
            if (!update || !array(update.questions).length) {
              void pending.answer({ cancelled: true }).catch(() => {});
              this.#resolved(id);
              continue;
            }
            pending.request = { ...pending.request, ...update, type: "extension_ui_request" };
            this.emit({ ...pending.request, type: "question_updated" });
          } else this.#resolved(id);
        }
        break;
      case "session_closed":
      case "session_released":
      case "session_replaced":
        job.stopReason ??= "interrupted";
        job.settled?.resolve();
        break;
      case "auto_retry_start":
        if (!job.cancelling && job.stopReason === "error") {
          job.stopReason = undefined;
          job.hasOutput = false;
        }
        break;
      case "agent_settled":
        if (frame.success === false || frame.error || frame.errorMessage) job.stopReason ??= "error";
        if (frame.aborted) job.stopReason ??= "cancelled";
        job.settled?.resolve();
        break;
    }
    return true;
  }

  async stop() {
    this.#stopped = true;
    this.#routes.stop();
    await Promise.all(this.#submissions.values());
    for (const timer of this.#changes.values()) clearTimeout(timer);
    this.#changes.clear();
    await Promise.all([...this.#jobs].map(async job => {
      job.stopReason ??= "interrupted";
      job.signal.abort();
      if (job.child && job.settled) {
        job.abort ??= this.native.request("abort", { sessionId: job.child }, 3000);
        await job.abort.catch(() => {});
      }
      job.settled?.resolve();
      if (job.running) await job.running;
      else await (job.running = this.#endQueued(job));
    }));
  }
}
