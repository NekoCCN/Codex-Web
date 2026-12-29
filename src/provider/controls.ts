import { z } from "zod";

const id = z.string().min(1).max(200).regex(/^[\w.-]+$/u);
const opaque = z.string().regex(/^[0-9a-f]{64}$/u);
const confirmProfile = z.literal(true);
export const profileMutation = (action: unknown) =>
  ["preset_change", "skill_toggle", "plugin_manage", "mcp_toggle", "mcp_login", "mcp_reload", "provider_default", "experimental_toggle", "import_project", "marketplace_change"].includes(String(action));
export const providerInspection = (action: unknown) =>
  ["native_agents", "presets", "resources", "plugin_read", "mcp_login_status", "provider_review", "export_markdown", "import_inventory", "marketplace_sources", "project_inventory"].includes(String(action));
const projectName = z.string().min(1).max(80).refine(name => name === name.trim() &&
  /^[\p{L}\p{N}][\p{L}\p{N}\p{M} _.,()（）·-]*$/u.test(name) &&
  !/(?:\.\.|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]{6,}|[a-z0-9_-]{36,})/iu.test(name));
const prompt = z.string().max(200_000).refine(text => text.trim().length > 0 && !text.includes("\0"));

export const providerSettings = z.strictObject({
  mode: z.enum(["default", "plan"]).optional(),
  personality: z.enum(["none", "friendly", "pragmatic"]).optional(),
  summary: z.enum(["auto", "concise", "detailed", "none"]).optional(),
  approvalPolicy: z.enum(["on-request", "untrusted"]).optional(),
  sandbox: z.enum(["readOnly", "workspaceWrite"]).optional(),
}).refine(settings => Object.keys(settings).length > 0);

export const presetSlot = z.string().regex(/^[0-9]$/u);
export const presetValue = z.strictObject({
  input: z.string().max(8000).refine(text => !!text.trim() && !text.trimStart().startsWith("!") &&
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\p{Cs}]/u.test(text) && Buffer.byteLength(text) <= 8000),
  label: z.string().max(256).regex(/^[^\p{Cc}\p{Cf}\p{Cs}]*$/u).optional(),
});
export const providerControl = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("native_agents"), id: opaque.optional() }),
  z.strictObject({ action: z.literal("presets"), slot: presetSlot.optional(), revision: opaque.optional() })
    .refine(item => (item.slot === undefined) === (item.revision === undefined)),
  z.strictObject({ action: z.literal("preset_change"), slot: presetSlot, revision: opaque,
    value: presetValue.nullable(), confirmProfile }),
  z.strictObject({ action: z.literal("report"), confirmed: z.literal(true), includeDetails: z.boolean(),
    reason: z.string().trim().max(2000).regex(/^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]*$/u) }),
  z.strictObject({
    action: z.literal("review"),
    target: z.enum(["uncommittedChanges", "baseBranch", "commit", "custom"]),
    value: z.string().trim().min(1).max(6000).optional(),
  }).refine(({ target, value }) => {
    if (target === "uncommittedChanges") return value === undefined;
    if (!value || value.includes("\0")) return false;
    if (target === "commit") return /^[\da-f]{7,64}$/iu.test(value);
    if (target === "baseBranch") return /^(?![-.])(?!.*\.\.)[\w./-]{1,240}$/u.test(value);
    return true;
  }),
  z.strictObject({
    action: z.literal("goal"),
    objective: z.string().trim().min(1).max(8000).optional(),
    status: z.enum(["active", "paused", "complete"]).optional(),
    tokenBudget: z.number().int().positive().max(1_000_000_000).nullable().optional(),
  }).refine(value => Object.keys(value).length > 1),
  z.strictObject({ action: z.literal("export_markdown") }),
  z.strictObject({ action: z.literal("goal_clear") }),
  z.strictObject({ action: z.literal("memory"), enabled: z.boolean() }),
  z.strictObject({ action: z.literal("terminal_stop"), id }),
  z.strictObject({ action: z.literal("terminals_clean") }),
  z.strictObject({ action: z.literal("queue_delete"), id }),
  z.strictObject({ action: z.literal("queue_start"), id }),
  z.strictObject({ action: z.literal("queue_update"), id, text: prompt }),
  z.strictObject({ action: z.literal("queue_reorder"), ids: z.array(id).min(1).max(256).refine(ids => new Set(ids).size === ids.length) }),
  z.strictObject({ action: z.literal("mcp_reload"), confirmProfile }),
  z.strictObject({ action: z.literal("mcp_toggle"), id: opaque, enabled: z.boolean(), confirmProfile }),
  z.strictObject({ action: z.literal("mcp_login"), id: opaque, confirmProfile }),
  z.strictObject({ action: z.literal("mcp_login_status"), attempt: z.uuid() }),
  z.strictObject({ action: z.literal("mcp_resource_read"), id: opaque, confirmRead: z.literal(true) }),
  z.strictObject({ action: z.literal("marketplace_sources") }),
  z.strictObject({ action: z.literal("marketplace_change"), id: opaque, operation: z.enum(["add", "remove"]), confirmProfile }),
  z.strictObject({ action: z.literal("project_inventory") }),
  z.strictObject({ action: z.literal("project_change"), revision: opaque, confirmProject: z.literal(true),
    change: z.discriminatedUnion("operation", [
      z.strictObject({ operation: z.enum(["create", "create_join", "section_create"]), name: projectName }),
      z.strictObject({ operation: z.literal("rename"), id: opaque, name: projectName }),
      z.strictObject({ operation: z.enum(["join", "section_join"]), id: opaque }),
      z.strictObject({ operation: z.enum(["leave", "section_leave"]) }),
    ]) }),
  z.strictObject({ action: z.literal("provider_review"), id: opaque }),
  z.strictObject({ action: z.literal("import_inventory"), source: z.enum(["claude-code", "cursor"]) }),
  z.strictObject({ action: z.literal("import_project"), source: z.enum(["claude-code", "cursor"]), id: opaque, confirmProject: z.literal(true) }),
  z.strictObject({ action: z.literal("provider_default"), id: opaque, revision: opaque, confirmProfile }),
  z.strictObject({ action: z.literal("experimental_toggle"), id: opaque, enabled: z.boolean(), confirmRuntime: z.literal(true) }),
  z.strictObject({ action: z.literal("resources"), kind: z.enum(["mcp", "plugins", "marketplace", "apps", "skills", "providers", "experimental", "profiles", "layers", "hooks", "warnings"]),
    offset: z.int().nonnegative().optional() }).refine(input => ["skills", "marketplace", "plugins"].includes(input.kind) || input.offset === undefined),
  z.strictObject({ action: z.literal("plugin_read"), id: opaque, marketplace: z.boolean().optional() }),
  z.strictObject({ action: z.literal("plugin_manage"), id: opaque, marketplace: z.boolean(), revision: opaque, confirmProfile,
    operation: z.enum(["install", "uninstall", "enable", "disable"]) }),
  z.strictObject({ action: z.literal("plugin_toggle"), id: opaque, enabled: z.boolean() }),
  z.strictObject({ action: z.literal("skill_toggle"), id: opaque, enabled: z.boolean(), confirmProfile }),
]);

type Limit = { usedPercent: number; resetsAt?: number; windowDurationMins?: number };
type Feature = { name: string; enabled: boolean };

export type ProviderSettings = z.infer<typeof providerSettings>;
export type ProviderControl = z.infer<typeof providerControl>;
export { projectName };
export type ResourceChange = Extract<ProviderControl, { action: "plugin_manage" | "mcp_reload" | "mcp_toggle" | "mcp_login" }>;
export type ProviderOptions = {
  manageResources?: boolean;
  shared?: boolean;
  updatePlanSource?: "web" | "profile" | "native";
  mode: "default" | "plan";
  personality: "none" | "friendly" | "pragmatic";
  summary: "auto" | "concise" | "detailed" | "none";
  multiAgentMode: "explicitRequestOnly" | "proactive" | "custom";
  approvalPolicy: string;
  sandbox: string;
  networkAccess?: boolean;
  memoryMode?: "enabled" | "disabled";
  goal?: { objective: string; status: string; tokenBudget: number | null; tokensUsed: number; timeUsedSeconds: number } | null;
  terminals?: { id: string; command: string }[];
  queue?: { id: string; text: string }[];
  account?: { type: string; planType?: string } | null;
  rateLimits?: { primary?: Limit; secondary?: Limit };
  diff?: string;
  skills?: (Feature & { description: string; displayName?: string; scope: string; id?: string; invocation?: string })[];
  skillCount?: number;
  plugins?: Feature[];
  hooks?: Feature[];
};
