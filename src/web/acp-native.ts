// allow: SIZE_OK — contextual inspector lifecycles and native dispatch share one bounded ACP transport.
import { newClientMessageId, sessionPath } from "./api.ts";
import { catalogue, createAcpBackends, manifestRows, type AcpAvailability, type AcpBackend } from "./acp-backends.ts";
import { canBrowseAcp, createAcpRoutes, followBackend, groupName, nativeModel, nativeModelChoices, routeFrom, routeKey } from "./acp-routes.ts";
import { button, byId, el, field, notice, object, option, str, type Wire } from "./dom.ts";
import { tr } from "./locale.ts";

type AcpTab = "agents" | "tools";
type Dispatch = "agent";
type Surface = "backends" | "routes" | Dispatch;
export type AcpContext = {
  readonly sessionId: string;
  readonly viewKey: object;
  readonly tab: AcpTab;
  readonly availability: AcpAvailability;
};
export type AcpMountOptions = {
  readonly request: (path: string, body: { readonly surface: Surface; readonly input: Wire }, signal: AbortSignal) => Promise<Wire>;
  readonly readOptions?: (path: string, signal: AbortSignal) => Promise<Wire>;
  readonly onAccepted?: (surface: Dispatch, sessionId: string) => void;
};
type Region = { open?(): void; sync(): void; close(): void };
type Binding = { context: AcpContext; readonly lifetime: AbortController; directory?: Region;
  routes?: Region; disclosure?: Region };
type Port = {
  live(): boolean;
  availability(): AcpAvailability;
  request(surface: "backends" | "routes", input: Wire, signal: AbortSignal): Promise<Wire>;
  readOptions(signal: AbortSignal): Promise<Wire>;
  dispatch(surface: Dispatch, input: Wire): Promise<void>;
};

const availabilityText: Record<AcpAvailability, string> = {
  ready: "", connecting: tr("正在连接引擎…", "Connecting to the engine…"), offline: tr("引擎已断开。", "The engine is offline."),
  busy: tr("本轮结束后可操作。", "Available after the current turn."), unavailable: tr("当前会话不可用。", "Current session unavailable."),
};
const errors = new Map([
  ["unsupported", tr("当前引擎不支持 ACP。", "This runtime does not support ACP.")],
  ["not_found", tr("此 Web 服务不支持 ACP。", "This Web server does not support ACP.")],
  ["manifest_unavailable", tr("ACP 清单无效或无法读取。", "The ACP manifest is invalid or unreadable.")],
  ["session_changed", tr("会话已切换。", "The session changed.")],
  ["session_unavailable", tr("当前会话不可用。", "Current session unavailable.")],
  ["session_busy", availabilityText.busy],
  ["child_permissions", tr("无法核对子任务权限。请使用独立 Codex、内建的只读或工作区沙箱及人工审批。",
    "Cannot verify subtask permissions. Use standalone Codex, the built-in read-only or workspace sandbox, and manual approval.")],
  ["unknown_role", tr("角色已不可用。", "This role is no longer available.")],
  ["unknown_route", tr("路由已不可用。", "This route is no longer available.")],
  ["model_override_unsupported", tr("此路由只能继承模型。", "This route can only inherit its model.")],
  ["incompatible_route", tr("路由不匹配，请重新选择。", "Route mismatch. Select a route again.")],
  ["route_pending_restart", tr("路由已变化，请重新打开。", "The route changed. Reopen the directory.")],
  ["route_exists", tr("路由已存在。", "This route already exists.")],
  ["route_disabled", tr("路由已停用。", "This route is disabled.")],
  ["invalid_reasoning", tr("当前原生模型不支持此 Thinking 档位。", "The native model does not support this Thinking level.")],
  ["inherits_parent", tr("此路由跟随父会话。", "This route follows the parent session.")],
  ["native_routes_unavailable", tr("无法读取原生路由。", "Could not load native routes.")],
  ["backend_disabled", tr("后端已停用。", "Backend disabled.")],
  ["external_model_read_only", tr("此后端不允许指定该模型或思考档。", "This backend does not support that model or thinking level.")],
  ["external_model_unconfirmed", tr("后端未确认所选模型或思考档。", "The backend did not confirm this model or thinking level.")],
  ["config_busy", tr("另有设置正在保存。", "Another change is being saved.")],
  ["external_auth_required", tr("需要登录后端。", "Backend sign-in required.")],
  ["model_unavailable", tr("所选模型已不可用。", "The selected model is no longer available.")],
  ["effects_not_admitted", tr("引擎未接受此操作。", "The engine did not accept this action.")],
  ["dispatch_rejected", tr("引擎拒绝启动任务。", "The engine rejected the request.")],
  ["definition_conflict", tr("任务请求标识冲突。", "This task request ID was already used.")],
  ["invalid_arguments", tr("表单参数无效，请检查输入。", "Check the form values and try again.")],
]);
const deadline = 40_000;
const maxPrompt = 8_000;
const outcomeUnknown = tr("启动结果未确认。请先检查运行记录。", "Start not confirmed. Check running activity first.");

function isRead(surface: Surface, input: Wire) {
  if (surface === "routes") return input.action === "list" || input.action === "show" || input.action === "probe";
  return surface === "backends" && (input.action === "list" || input.action === "models" ||
    input.action === "health" && input.verify !== true);
}

class AcpFailure extends Error {
  constructor(readonly code: string) {
    super(errors.get(code) ?? tr("ACP 操作未完成。", "ACP action did not complete."));
  }
}

function status() {
  const node = el("p", "notice small");
  node.setAttribute("role", "status");
  node.hidden = true;
  return node;
}

function report(node: HTMLElement, text = "", tone?: "error" | "success") {
  node.classList.toggle("error", tone === "error");
  node.classList.toggle("acp-success", tone === "success");
  notice(node, text);
}

function abortable<T>(signal: AbortSignal, request: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const result = request();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void result.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export function mountAcpNative(options: AcpMountOptions) {
  const box = (id: string) => byId(id, HTMLElement);
  const btn = (id: string) => byId(id, HTMLButtonElement);
  const agents = box("acp-agent-directory"), routes = box("subagent-route-panel");
  routes.hidden = false;
  const backends = box("acp-backend-panel"), backendTrigger = btn("acp-settings");
  const sections = { agents: box("subagent-extra"), tools: box("acp-capability") };
  const listeners = new AbortController();
  let active: Binding | undefined;

  function port(binding: Binding, branch: AbortSignal = binding.lifetime.signal) {
    const live = () => active === binding && !branch.aborted;
    const availability = () => live() ? binding.context.availability : "unavailable";
    async function request(surface: Surface, input: Wire, signal?: AbortSignal) {
      const browsing = isRead(surface, input);
      const timeout = AbortSignal.timeout(deadline);
      const lifetime = signal ? AbortSignal.any([signal, branch, timeout]) : browsing ? AbortSignal.any([branch, timeout]) : timeout;
      try {
        const reply = await abortable(lifetime, () => {
          const state = availability();
          if (!canBrowseAcp(state)) throw new AcpFailure("session_unavailable");
          if (!browsing && state !== "ready") throw new AcpFailure("session_busy");
          return options.request(`${sessionPath(binding.context.sessionId)}/acp`, { surface, input }, lifetime);
        });
        if (!live()) throw new AcpFailure("session_changed");
        if (reply.ok !== true) throw new AcpFailure(str(reply.code));
        if (!reply.result || typeof reply.result !== "object" || Array.isArray(reply.result)) throw new AcpFailure("");
        return object(reply.result);
      } catch (error) {
        if (error instanceof AcpFailure) throw error;
        const code = str(object(error).code);
        if (code) throw new AcpFailure(code);
        throw error;
      }
    }
    return { live, availability, request,
      async readOptions(signal: AbortSignal) {
        const reader = options.readOptions;
        if (!reader || !canBrowseAcp(availability())) throw new AcpFailure("session_unavailable");
        const read = AbortSignal.any([branch, signal, AbortSignal.timeout(deadline)]);
        return abortable(read, () => reader(`${sessionPath(binding.context.sessionId)}/options`, read));
      },
      async dispatch(surface: Dispatch, input: Wire) {
        if ((await request(surface, input)).accepted !== true) throw new AcpFailure("");
      },
    };
  }

  function toggle() {
    const trigger = backendTrigger, host = backends;
    const binding = active;
    if (!binding || binding.context.tab !== "tools") return;
    if (binding.disclosure) {
      binding.disclosure.close(); binding.disclosure = undefined;
      trigger.focus({ preventScroll: true });
      trigger.scrollIntoView({ block: "nearest" });
      return;
    }
    const lifetime = new AbortController(), api = port(binding, lifetime.signal);
    const controller: Region = createAcpBackends(host, api);
    binding.disclosure = { sync: controller.sync, close() {
      lifetime.abort(); controller.close(); host.hidden = true; trigger.setAttribute("aria-expanded", "false");
    } };
    host.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    controller.open?.();
    controller.sync();
  }

  backendTrigger.addEventListener("click", toggle, { signal: listeners.signal });

  function clear() {
    const previous = active;
    active = undefined;
    if (previous) {
      previous.lifetime.abort(); previous.directory?.close(); previous.routes?.close(); previous.disclosure?.close();
      sections[previous.context.tab].hidden = true;
    }
  }

  return {
    sync(context?: AcpContext) {
      if (listeners.signal.aborted) return;
      if (active && (!context || active.context.viewKey !== context.viewKey || active.context.sessionId !== context.sessionId ||
          active.context.tab !== context.tab)) clear();
      if (!context) return;
      if (!active) {
        const binding: Binding = active = { context, lifetime: new AbortController() };
        sections[context.tab].hidden = false;
        if (context.tab === "agents") {
          const api = port(binding);
          const agentHeading = box("acp-agent-heading");
          agentHeading.tabIndex = -1;
          const drafts = new Map<string, string>();
          const refresh = () => {
            binding.directory?.close();
            binding.directory = agentsRegion(agents, api, surface => options.onAccepted?.(surface, context.sessionId), drafts);
            binding.directory.sync();
          };
          binding.routes = createAcpRoutes(routes, { ...api, agentsHeading: agentHeading, onRouteChanged: refresh });
          binding.routes.open?.();
          refresh();
        }
      }
      active.context = context;
      active.routes?.sync();
      active.directory?.sync();
      active.disclosure?.sync();
    },
    dispose() { clear(); listeners.abort(); },
  };
}

type NativeRoute = ReturnType<typeof routeFrom>;
type RunTarget = { readonly revision?: string; readonly key: string; readonly role?: string; readonly backend: string; readonly label: string; readonly defaultModel?: string;
  readonly native?: NativeRoute; readonly kind?: "agent" | "category" };
type Roster = { readonly local: boolean; readonly backends: readonly AcpBackend[]; readonly routes: readonly NativeRoute[] };

function nativeTargets({ backends, routes }: Roster): readonly RunTarget[] {
  const known = new Map(backends.map(row => [row.role, row]));
  return routes.flatMap(route => {
    if (route.problem) return [];
    const kind = route.section === "agents" ? "agent" : "category";
    if (!route.binding) return [{ key: routeKey(route), role: route.name, backend: "",
      label: `${route.name} · ${groupName(route)}`, defaultModel: nativeModel(route), kind, native: route }];
    if (route.backendEnabled !== true) return [];
    const backend = known.get(route.binding.backend);
    if (!backend?.enabled) return [];
    const names = route.section === "agents" ? backend.boundRoles : backend.boundCategories;
    if (!names.includes(route.name)) return [];
    return [{ key: routeKey(route), role: route.name, backend: backend.role, label: `${route.name} · ${groupName(route)}`,
      defaultModel: route.binding.model ?? undefined, kind, native: route }];
  });
}

const externalTarget = (row: AcpBackend): RunTarget => ({ key: row.role, role: row.role, backend: row.role,
  label: row.role, defaultModel: row.managedModel ?? undefined, revision: row.revision });
function revisionOf(target: RunTarget) {
  const revision = target.native?.revision ?? target.revision;
  return revision ? { revision } : {};
}
const dispatchSelection = (target: RunTarget, model: string) =>
  ({ ...(target.role ? { role: target.role } : { source: "native" }), ...revisionOf(target),
    ...(target.kind ? { kind: target.kind } : {}), ...(model ? { model } : {}),
    ...(target.native ? { source: target.native.binding ? "acp" : "native" } : {}) });

function directory(host: HTMLElement, api: Port, render: (rows: Roster, content: HTMLElement) => Region | undefined): Region {
  const availability = status(), feedback = status(), content = el("div", "stack stack--tight acp-region-body");
  const controller = new AbortController();
  let phase: "initial" | "pending" | "loaded" | "failed" = "initial";
  let region: Region | undefined;
  host.replaceChildren(availability, feedback, content);
  async function load() {
    if (!api.live() || !canBrowseAcp(api.availability()) || phase === "pending") return;
    phase = "pending";
    content.replaceChildren();
    report(feedback, tr("正在读取子代理…", "Loading subagents…"));
    try {
      const data = await api.request("backends", { action: "list" }, controller.signal);
      if (!api.live() || controller.signal.aborted) return;
      phase = "loaded";
      if (data.manifestConfigured === false && !Array.isArray(data.routes)) {
        report(feedback, tr("尚未载入 ACP 清单。", "No ACP manifest loaded."));
        return;
      }
      const rows = manifestRows(data);
      if (!rows) throw new AcpFailure("");
      if (!rows.size && !Array.isArray(data.routes)) {
        report(feedback, data.manifestConfigured === true ? tr("ACP 清单中没有外部代理。", "No external agents in the ACP manifest.")
          : tr("未报告 ACP 清单。", "ACP manifest was not reported."));
        return;
      }
      const backends = [...rows.values()];
      let routes: readonly NativeRoute[] = [], routeIssue = "";
      if (Array.isArray(data.routes)) {
        routes = data.routes.map(routeFrom);
        if (data.truncated === true) routeIssue = tr("原生路由列表仅显示部分结果。", "The native route list is incomplete.");
      } else if (backends.some(row => row.boundRoles.length || row.boundCategories.length)) {
        try {
          const data = await api.request("routes", { action: "list", kind: "native" }, controller.signal);
          if (!Array.isArray(data.routes)) throw new AcpFailure("");
          routes = data.routes.map(routeFrom);
          if (data.truncated === true) routeIssue = tr("原生路由列表仅显示部分结果。", "The native route list is incomplete.");
        } catch (error) {
          routeIssue = error instanceof AcpFailure && error.code ? error.message : tr("无法读取原生路由。", "Could not load native routes.");
        }
      }
      if (!api.live() || controller.signal.aborted) return;
      report(feedback, routeIssue);
      region = render({ local: Array.isArray(data.routes), backends, routes }, content);
      region?.sync();
    } catch (error) {
      if (!api.live() || controller.signal.aborted) return;
      phase = "failed";
      report(feedback, error instanceof AcpFailure && error.code ? error.message : tr("无法读取 ACP 名册。", "Could not load the ACP directory."), "error");
      if (!(error instanceof AcpFailure) || !["unsupported", "not_found"].includes(error.code)) {
        content.append(button(tr("重试", "Retry"), () => void load(), "small"));
      }
    }
  }
  return { sync() {
    const state = api.availability();
    notice(availability, state === "busy" ? "" : availabilityText[state]);
    if (phase === "initial" && canBrowseAcp(api.availability())) void load();
    region?.sync();
  }, close() { controller.abort(); region?.close(); host.replaceChildren(); } };
}

function modelField(api: Port, id: string) {
  const select = el("select"), message = status(), wrap = el("div", "stack stack--tight");
  select.id = id;
  select.dir = "ltr";
  const retry = button(tr("重试读取模型", "Retry models"), () => load(target), "small");
  wrap.append(field(tr("模型", "Model"), select), message, retry);
  let read: AbortController | undefined, target: RunTarget | undefined, ready = false, deferred = false;
  function load(next?: RunTarget) {
    read?.abort();
    ready = false;
    target = next;
    const defaultLabel = !next ? tr("先选择路由", "Choose a route first")
      : !next.role ? tr("跟随父会话", "Follows parent")
      : next.native && !next.native.binding ? tr(`继承 · ${nativeModel(next.native)}`, `Inherit · ${nativeModel(next.native)}`)
      : next.defaultModel ? tr(`${next.defaultModel} · 已绑定`, `${next.defaultModel} · Bound default`) : followBackend;
    select.replaceChildren(option(defaultLabel, ""));
    select.disabled = true;
    retry.hidden = true;
    report(message);
    deferred = Boolean(next && !canBrowseAcp(api.availability()));
    if (!next || deferred) return;
    const controller = read = new AbortController();
    report(message, tr("正在读取模型…", "Loading models…"));
    void (async () => {
      const native = next.native;
      async function localModels() {
        if (!api.live() || controller.signal.aborted) return;
        ready = true;
        const data = await api.readOptions(controller.signal);
        if (!api.live() || controller.signal.aborted) return;
        for (const [id, name] of nativeModelChoices(data)) select.append(option(name && name !== id ? `${name} · ${id}` : id, id));
        select.disabled = select.options.length < 2;
        report(message, select.disabled ? tr("没有其他模型。", "No other models.") : "");
      }
      if (!next.role) return localModels();
      if (native) {
        const saved = routeFrom(await api.request("routes", { action: "show", kind: native.kind,
          section: native.section, name: native.name }, controller.signal));
        if (routeKey(saved) !== next.key || saved.missing) throw new AcpFailure("unknown_route");
        if (!native.binding && !saved.binding && !saved.problem) {
          if (native.primary !== saved.primary) throw new AcpFailure("route_pending_restart");
          return localModels();
        }
        if (saved.problem || !saved.binding) throw new AcpFailure("incompatible_route");
        if (saved.backendEnabled !== true) throw new AcpFailure("backend_disabled");
        if (saved.binding.backend !== next.backend || saved.binding.model !== native.binding?.model ||
            saved.binding.reasoning !== native.binding?.reasoning) throw new AcpFailure("route_pending_restart");
        controller.signal.throwIfAborted();
      }
      const data = await api.request("backends", { action: "models", role: next.backend }, controller.signal);
      if (!api.live() || controller.signal.aborted) return;
      const group = catalogue(data);
      if (group?.role !== next.backend) throw new AcpFailure("");
      if (data.enabled !== true || group.report.status === "auth_required" || group.report.status === "disabled") {
        report(message, errors.get(group.report.status === "auth_required" ? "external_auth_required" : "backend_disabled"), "error");
        retry.hidden = false;
        return;
      }
      ready = true;
      select.disabled = false;
      if (group.report.status !== "ready") {
        report(message, next.defaultModel ? tr("未能读取模型，只能用已绑定模型。", "Models not available. Bound default only.")
          : tr("未能读取模型，只能用适配器默认。", "Models not available. Adapter default only."));
        retry.hidden = false;
        return;
      }
      const reported = !next.defaultModel && group.report.selected;
      const effort = native?.binding?.reasoning;
      select.options[0]!.text = [defaultLabel, reported, effort].filter(Boolean).join(" · ");
      const models = new Map(group.writable ? group.models.filter(model => model.dispatchable &&
        !model.id.startsWith("acp:") && !model.id.startsWith("external-task/")).map(model => [model.id, model.label]) : []);
      for (const [model, label] of models) select.append(option(label === model ? model : `${label} · ${model}`, model));
      if (!models.size) report(message, tr("未通告可选模型。", "No selectable models advertised."));
      else report(message);
    })().catch(error => {
      if (!api.live() || controller.signal.aborted) return;
      report(message, error instanceof AcpFailure && error.code ? error.message : tr("无法读取模型。", "Could not load models."), "error");
      retry.hidden = error instanceof AcpFailure && ["unknown_route", "incompatible_route", "backend_disabled", "route_pending_restart"].includes(error.code);
    });
  }
  return { wrap, select, load, sync() {
    if (deferred && canBrowseAcp(api.availability())) load(target);
  }, close: () => read?.abort(), get ready() { return ready; } };
}

type Submission = { readonly input: Wire; readonly lines: readonly string[] };
function launchForm(host: HTMLElement, api: Port, surface: Dispatch, completed: (surface: Dispatch) => void,
  controls: readonly HTMLElement[], collect: () => Submission | string): Region {
  const form = el("form", "stack acp-launch"), body = el("fieldset", "stack stack--tight acp-fields");
  const review = el("button", "button button--primary", tr("检查任务", "Review run"));
  review.type = "submit";
  const feedback = status(), confirmation = el("aside", "acp-confirm stack stack--tight");
  const launchStatus = status();
  confirmation.setAttribute("aria-label", tr("确认派发任务", "Confirm task dispatch"));
  confirmation.hidden = true;
  body.append(...controls, review);
  form.append(feedback, body, confirmation);
  host.append(form);
  let submit: Submission | undefined, pending = false, uncertain = false, accepted = false, closed = false;
  const live = () => !closed && api.live() && host.contains(form);
  const canReview = () => live() && !pending && canBrowseAcp(api.availability());
  const canStart = () => canReview() && api.availability() === "ready";
  const sync = () => {
    const locked = Boolean(submit || pending);
    if (body.disabled !== locked) body.disabled = locked;
    if (body.hidden !== Boolean(submit)) body.hidden = Boolean(submit);
    review.setAttribute("aria-disabled", String(!canReview() || uncertain || accepted));
    confirm.setAttribute("aria-disabled", String(!submit || !canStart()));
    notice(launchStatus, submit && !canStart() ? availabilityText[api.availability()] : "");
  };
  const cancel = button(tr("取消", "Cancel"), () => dismiss(true), "small");
  const confirm = button(tr("确认运行", "Confirm run"), () => void start(), "button--primary small");
  function dismiss(focus: boolean) {
    submit = undefined;
    confirmation.hidden = true;
    confirmation.replaceChildren();
    sync();
    if (focus && live()) review.focus({ preventScroll: true });
  }
  async function start() {
    if (!submit || !canStart() || uncertain) return;
    const { input } = submit;
    pending = true;
    dismiss(false);
    report(feedback, tr("正在提交…", "Submitting…"));
    try {
      await api.dispatch(surface, { ...input, requestId: newClientMessageId() });
      if (!live()) return;
      accepted = true;
      report(feedback, tr("工作台已接收任务。", "Task accepted."), "success");
    } catch (error) {
      if (!live()) return;
      const known = error instanceof AcpFailure && errors.has(error.code);
      uncertain = !known;
      report(feedback, known ? error.message : outcomeUnknown, "error");
    } finally {
      pending = false;
      if (live()) {
        sync();
        if (document.activeElement === document.body) {
          feedback.tabIndex = -1; feedback.focus({ preventScroll: true }); feedback.scrollIntoView({ block: "nearest" });
        }
      }
    }
    if (live() && accepted) completed(surface);
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (submit || uncertain || accepted || !canReview()) return;
    const result = collect();
    if (typeof result === "string") { report(feedback, result, "error"); feedback.scrollIntoView({ block: "nearest" }); return; }
    report(feedback);
    submit = result;
    confirmation.hidden = false;
    const summary = el("ul", "stack stack--tight acp-review small"), actions = el("div", "row");
    summary.append(...result.lines.map(line => el("li", "break", line)));
    actions.append(cancel, confirm);
    confirmation.append(el("strong", "small", tr("运行可能计费或消耗额度。", "Running may incur cost or use quota.")), summary, launchStatus, actions);
    sync();
    cancel.focus({ preventScroll: true });
    confirmation.scrollIntoView({ block: "nearest" });
  });
  confirmation.addEventListener("keydown", event => {
    if (event.key !== "Escape" || event.isComposing) return;
    event.stopPropagation(); event.preventDefault(); dismiss(true);
  });
  form.addEventListener("input", () => { if (accepted) { accepted = false; report(feedback); sync(); } });
  sync();
  return { sync, close() { closed = true; form.remove(); } };
}

function promptField(id: string) {
  const input = el("textarea");
  input.id = id; input.rows = 3; input.maxLength = maxPrompt;
  return input;
}

const validPrompt = (value: string) => value.length > 0 && value.length <= maxPrompt && !value.includes("\0");

const canRun = (row: AcpBackend) => row.enabled && row.registered === true;

function agentsRegion(host: HTMLElement, api: Port, completed: (surface: Dispatch) => void, drafts: Map<string, string>): Region {
  return directory(host, api, (rows, content) => {
    const roster = el("ul", "acp-results"), detail = el("div", "acp-agent-detail stack stack--tight");
    const launches: HTMLButtonElement[] = [];
    let selected: Region | undefined;
    function open(row: RunTarget, opener: HTMLButtonElement, item: HTMLElement) {
      if (!api.live() || !canBrowseAcp(api.availability())) return;
      closeSelected();
      const model = modelField(api, "acp-agent-model"), prompt = promptField("acp-agent-prompt");
      prompt.value = drafts.get(row.key) ?? "";
      prompt.addEventListener("input", () => drafts.set(row.key, prompt.value));
      item.append(detail);
      const form = launchForm(detail, api, "agent", surface => { drafts.delete(row.key); completed(surface); }, [model.wrap, field(tr("任务", "Task"), prompt)], () => {
        if (!model.ready) return tr("先确认后端模型已就绪。", "Wait for the backend models to be ready.");
        const task = prompt.value.trim(), chosen = model.select.value;
        if (!validPrompt(task)) return tr("输入有效的任务说明。", "Enter a valid task prompt.");
        return { input: { ...dispatchSelection(row, chosen), prompt: task },
          lines: [`${row.label} · ${chosen || model.select.options[0]!.text}`, row.backend
            ? tr("外部 ACP 使用独立权限，可能写入工作目录或运行命令。", "External ACP uses separate permissions and may write files or run commands.")
            : tr("沿用当前会话的模式和权限。更改权限前请先结束本机子任务。", "Uses this session’s mode and permissions. Finish local subtasks before changing permissions.")] };
      });
      selected = { sync() { model.sync(); form.sync(); }, close() {
        model.close(); form.close(); detail.replaceChildren(); detail.remove(); opener.setAttribute("aria-expanded", "false");
      } };
      opener.setAttribute("aria-expanded", "true");
      model.load(row);
      prompt.focus({ preventScroll: true });
      detail.scrollIntoView({ block: "nearest" });
    }
    function closeSelected() { selected?.close(); selected = undefined; }
    detail.id = "acp-agent-run";
    function append(target: RunTarget, model: string | null, state: string, active = true) {
      const item = el("li", "acp-agent-row stack stack--tight"), head = el("div", "row row--between");
      const identity = el("div", "stack acp-agent-identity"), meta = el("div", "row small");
      meta.append(el("span", target.native || !target.role ? "acp-routes__badge" : `acp-state${active ? " is-enabled" : ""}`, state));
      if (model) meta.append(el("code", "muted break", model));
      identity.append(el("strong", "break", target.role ?? target.label), meta);
      head.append(identity);
      if (active) {
        const launch = button(tr("运行", "Run"), () => {
          if (!host.contains(launch) || host.hidden) return;
          if (launch.getAttribute("aria-expanded") === "true") closeSelected();
          else open(target, launch, item);
        }, "small");
        const name = target.native ? `${target.role} (${groupName(target.native)})` : target.label;
        launch.setAttribute("aria-label", tr(`运行 ${name}`, `Run ${name}`));
        launch.setAttribute("aria-controls", detail.id);
        launch.setAttribute("aria-expanded", "false");
        launches.push(launch); head.append(launch);
      }
      item.append(head); roster.append(item);
    }
    if (rows.local) append({ key: "local", backend: "", label: tr("本机子代理", "Local subagent") }, null, tr("无需角色", "No role needed"));
    for (const row of rows.backends) {
      const state = !row.enabled ? tr("已停用", "Disabled") : row.registered === false ? tr("未注册", "Not registered")
        : row.registered !== true ? tr("未报告注册状态", "Registration not reported") : tr("已启用", "Enabled");
      append(externalTarget(row), row.managedModel, state, canRun(row));
    }
    for (const target of nativeTargets(rows)) if (target.native) {
      append(target, target.defaultModel ?? null, groupName(target.native));
    }
    content.append(roster);
    return { sync() {
      for (const button of launches) button.setAttribute("aria-disabled", String(!canBrowseAcp(api.availability())));
      selected?.sync();
    }, close: closeSelected };
  });
}
