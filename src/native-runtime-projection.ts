import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import type { WireObject } from "./protocol.ts";

export const identity = z.string().min(1).max(256).regex(/\S/u);
export const count = z.int().nonnegative();
export const timestamp = z.iso.datetime().transform(Date.parse).pipe(z.int());
export const RUNTIME_LIST_LIMIT = 256;
export const boundedRows = <T extends z.ZodType>(row: T, limit = RUNTIME_LIST_LIMIT) =>
  z.preprocess(value => Array.isArray(value) && value.length <= limit ? value : undefined, z.array(row));

const malformed = { status: "malformed" } as const;
const ownershipChanged = { status: "ownership_changed" } as const;
const displayText = (maxBytes: number) => z.string().max(maxBytes * 2)
  .transform(value => stripVTControlCharacters(value).replace(/\s+/gu, " ").replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, "").trim())
  .refine(value => value.length > 0 && Buffer.byteLength(value) <= maxBytes &&
    !/[<>]|(?:^|[\s"'`(=])(?:~?\/(?!\s|$)|[a-z]:[\\/]|\\\\)/iu.test(value))
  .optional().catch(undefined);
const title = displayText(128);
const description = displayText(320);
const model = z.string().max(128)
  .regex(/^(?![a-z]:\/)[a-z\d][a-z\d._:@+-]*(?:\/[a-z\d][a-z\d._:@+-]*)*$/iu);
const configuredModel = model.optional().catch(undefined);
const actualReasoning = z.string().trim().toLowerCase()
  .pipe(z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"])).optional().catch(undefined);
export const effectiveModel = z.object({
  provider: z.string().max(48).regex(/^[a-z\d][a-z\d._-]*$/iu),
  model_id: model,
  reasoning: z.unknown().optional(),
  reasoning_effort: z.unknown().optional(),
}).transform(({ provider, model_id, reasoning, reasoning_effort }) =>
  ({ provider, modelId: model_id, reasoning: actualReasoning.parse(reasoning === undefined ? reasoning_effort : reasoning) }))
  .optional().catch(undefined);

// A user-defined role or category must have the same syntax as a dispatch target.
const agent = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/u);
const category = agent;
const executionMode = z.enum(["in-process", "process"]);
const taskId = z.string().regex(/^st_[0-9a-f]{8}$/u).brand<"NativeTaskId">().optional().catch(undefined);
type NativeTaskId = Exclude<z.infer<typeof taskId>, undefined>;
export type RuntimeTaskOwner = { readonly sessionId: string; readonly taskKey: (id: NativeTaskId) => string };
export const taskStatus = z.enum(["pending", "running", "paused", "completed", "error", "cancelled", "interrupted", "lost"]);
const taskRow = z.object({
  task_id: taskId, status: taskStatus, created_at: timestamp, updated_at: timestamp,
  agent_type: agent.optional().catch(undefined),
  category: category.optional().catch(undefined),
  execution_mode: executionMode.optional().catch(undefined),
  task_summary: title, description, model: configuredModel, effective_model: effectiveModel,
  description_truncated: z.boolean().optional().catch(undefined),
});
const taskReply = z.object({
  parent_session_id: identity, tasks: boundedRows(taskRow), truncated_tasks: count.optional(),
});

export function scopedTasks(raw: WireObject, owner: RuntimeTaskOwner) {
  switch (raw.kind) {
    case "unavailable": return { status: "unavailable", reason: "native_unavailable" } as const;
    case "not_found": return ownershipChanged;
    case undefined: break;
    default: return malformed;
  }
  const parsed = taskReply.safeParse(raw);
  if (!parsed.success) return malformed;
  const { parent_session_id, tasks, truncated_tasks = 0 } = parsed.data;
  if (parent_session_id !== owner.sessionId) return ownershipChanged;
  if (truncated_tasks > 0 && tasks.length !== RUNTIME_LIST_LIMIT) return malformed;
  const byKey = new Map<string, { readonly id: NativeTaskId; readonly status: z.infer<typeof taskStatus> }>();
  const rows = [];
  for (const row of tasks) {
    const key = row.task_id === undefined ? undefined : owner.taskKey(row.task_id);
    if (key !== undefined && row.task_id !== undefined) {
      if (byKey.has(key)) return malformed;
      byKey.set(key, { id: row.task_id, status: row.status });
    }
    rows.push({ key, row });
  }
  return { rows, byKey, omittedCount: truncated_tasks };
}

export function projectTasks(raw: WireObject, owner: RuntimeTaskOwner) {
  const result = scopedTasks(raw, owner);
  if ("status" in result) return result;
  if (result.rows.length === 0) return { status: "empty" } as const;
  const rows = result.rows.map(({ key, row }) =>
    ({ key, status: row.status, createdAt: row.created_at, updatedAt: row.updated_at,
      agent: row.agent_type, category: row.category, executionMode: row.execution_mode,
      title: row.task_summary, description: row.description_truncated === true ? undefined : row.description,
      configuredModel: row.model, effectiveModel: row.effective_model }));
  return { status: "ok", rows, omittedCount: result.omittedCount } as const;
}
