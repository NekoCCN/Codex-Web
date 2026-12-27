import { array, record, type WireObject } from "../protocol.ts";
import { str } from "./projection.ts";
import { bounded, catalogText } from "./resources.ts";
import { invalidReply, type Rpc } from "./rpc.ts";

const warningKinds = new Set(["warning", "guardianWarning", "configWarning", "deprecationNotice", "windows/worldWritableWarning"]);
const hookEvents = ["preModelRequest", "postModelRequest", "preToolUse", "permissionRequest", "postToolUse", "preCompact",
  "postCompact", "sessionStart", "sessionEnd", "userPromptSubmit", "subagentStart", "subagentStop", "stop", "interrupt"];
const hookSources = ["system", "user", "project", "mdm", "sessionFlags", "plugin", "cloudRequirements", "cloudManagedConfig",
  "legacyManagedConfigFile", "legacyManagedConfigMdm"];
const member = (value: unknown, values: string[]) => values.includes(str(value)) ? str(value) : undefined;
const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

// Keep only short, plain native summaries. Multi-line details can include
// configuration fragments, paths, account identifiers and service responses.
function summary(value: unknown) {
  const first = str(value).split(/[\r\n]/u, 1)[0].trim();
  if (first.length > 440 || /[\\/@=\x00-\x1f\p{Cf}]|(?:secret|password|credential|authorization|bearer|api.?key|access.?token|refresh.?token|private.?key)|\b[A-Z][A-Z0-9]{1,}_[A-Z0-9_]+\b|\b[a-z0-9_-]{36,}\b/iu.test(first)) return;
  return catalogText(first, 440) || undefined;
}

function hookInfo(hook: WireObject) {
  return { name: member(hook.eventName, hookEvents) ?? "unknown", source: member(hook.source, hookSources) ?? "unknown",
    handler: member(hook.handlerType, ["command", "mcpTool", "prompt", "agent"]), order: count(hook.displayOrder) };
}

// A bounded history for the lifetime of this App Server. Initialization and
// thread/start may deliver warnings before the Session object exists.
export class Diagnostics {
  readonly #history: { thread: string; item: WireObject; hook: boolean }[] = [];
  constructor(readonly rpc: Rpc) {}

  receive(method: string, params: WireObject) {
    const hook = method === "hook/completed";
    if (!hook && !warningKinds.has(method)) return false;
    const thread = str(params.threadId);
    if (!thread && (hook || method === "guardianWarning" || params.threadId != null)) return true;
    if (thread.length > 200 || !thread && this.rpc.socket) return true;
    const run = record(params.run);
    const time = Date.now();
    const item = hook ? { ...hookInfo(run), time, status: member(run.status, ["completed", "failed", "blocked", "stopped"]),
      duration: count(run.durationMs), async: run.executionMode === "async" } : {
      name: method, time, scope: thread ? "thread" : "server",
      ...(method === "windows/worldWritableWarning"
        ? { affected: array(params.samplePaths).length + (count(params.extraCount) ?? 0), failedScan: params.failedScan === true }
        : { description: summary(params.message ?? params.summary) }),
    };
    this.#history.unshift({ thread, item, hook });
    if (this.#history.length > 512) this.#history.pop();
    return true;
  }

  async warnings(thread: string, local: boolean) {
    const rows = this.#history.filter(row => !row.hook && (!row.thread || row.thread === thread))
      .map(({ item }) => local ? item : { ...item, description: undefined });
    const page = bounded(rows, false, 100);
    if (!local || this.rpc.socket) return page;
    const diagnostics = await this.rpc.request("server/diagnostics", {}, 4000).catch(() => undefined);
    if (!diagnostics) return page;
    const gauges = array(diagnostics.gauges).map(record);
    const gauge = (key: string) => count(gauges.find(item => item.name === key)?.value);
    return { ...page, server: { memory: count(record(diagnostics.process).residentMemoryBytes),
      requests: gauge("app.requests.in_flight"), threads: gauge("core.threads.live") } };
  }

  async hooks(thread: string, cwd: string) {
    const read = async (params: WireObject) => {
      const response = await this.rpc.request("hooks/list", params, 5000);
      const entry = array(response.data).map(record).find(row => row.cwd === cwd);
      if (!entry || !Array.isArray(entry.hooks)) throw invalidReply();
      const rows = entry.hooks.map(record).map(row => ({
        ...hookInfo(row), enabled: row.enabled === true, managed: row.isManaged === true, hasMatcher: !!str(row.matcher),
        trust: member(row.trustStatus, ["managed", "untrusted", "trusted", "modified"]),
        timeout: count(row.timeoutSec), contextLimit: count(row.additionalContextLimit),
        async: typeof row.async === "boolean" ? row.async : undefined,
      }));
      return { ...bounded(rows, false, 128), warnings: array(entry.warnings).length, errors: array(entry.errors).length };
    };
    const [current, configured] = await Promise.all([read({ threadId: thread }), read({ cwds: [cwd] }).catch(() => undefined)]);
    const recent = this.#history.filter(row => row.hook && row.thread === thread).slice(0, 24).map(row => row.item);
    return { ...current, configured, recent };
  }
}
