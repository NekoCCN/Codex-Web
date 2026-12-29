import { z } from "zod";
import { projectExtensionResult } from "./extension-receipt.ts";
import { WebError } from "./protocol.ts";
import type { WireObject } from "./protocol.ts";

export const WEB_ACP_RPC = "omo.web.acp";
export const WEB_ACP_BYTES = 64 * 1024;
const role = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/u);
const backend = z.string().regex(/^external-[a-z0-9][a-z0-9-]{0,69}$/u);
const model = z.string().max(160).regex(/^[^\s\p{Cc}\p{Cf}\p{Cs}]+$/u).refine(id => id !== "[redacted]");
const dispatchModel = model.refine(id => !id.startsWith("acp:") && !id.startsWith("external-task/"));
const nativePin = /^[^/:]+\/[^/:]+(?:\/[^/:]+)*$/u;
const reasoning = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/u);
const requestId = z.uuid();
const prompt = z.string().trim().min(1).max(8_000).refine(text => !text.includes("\0"));
const list = z.strictObject({ action: z.literal("list") });
const backendInput = z.discriminatedUnion("action", [list,
  z.strictObject({ action: z.literal("models"), role: backend.optional() }),
  z.strictObject({ action: z.literal("health"), role: backend, model: model.nullable().optional(),
    verify: z.boolean().optional(), confirm: z.literal(true).optional() })
    .refine(input => input.verify === true ? input.confirm === true : input.confirm === undefined),
  z.strictObject({ action: z.literal("set"), role: backend, model: model.nullable(), confirm: z.literal(true) }),
  z.strictObject({ action: z.enum(["enable", "disable"]), role: backend, confirm: z.literal(true) }),
]);
const routeKind = z.enum(["native", "external"]);
const section = z.enum(["agents", "categories"]);
const target = { name: role, kind: z.literal("native").optional(), section };
const readTarget = { ...target, kind: routeKind.optional(), section: section.optional() };
const routeRead = (input: { name: string; kind?: string; section?: string; backend?: string; model?: string | null }) =>
  input.kind === "external" ? backend.safeParse(input.name).success && (input.section === undefined || input.section === "agents") &&
    input.backend === undefined && input.model === undefined : input.section !== undefined;
const binding = z.strictObject({ backend, model: model.nullable(), reasoning: reasoning.nullable().optional() });
const description = z.string().max(4096).refine(text => !text.includes("\0"));
const edit = z.strictObject({ action: z.literal("set"), ...target, confirm: z.literal(true) });
const routeInput = z.discriminatedUnion("action", [
  list.extend({ kind: routeKind.optional() }),
  z.strictObject({ action: z.literal("show"), ...readTarget }).refine(routeRead),
  z.strictObject({ action: z.literal("probe"), ...readTarget, backend: backend.optional(), model: model.nullable().optional() }).refine(routeRead),
  z.strictObject({ action: z.literal("create"), ...target, confirm: z.literal(true), description: description.optional(), model: model.optional() }),
  z.discriminatedUnion("field", [
    edit.extend({ field: z.literal("model"), value: model.nullable() }),
    edit.extend({ field: z.literal("reasoning"), value: reasoning.nullable() }),
    edit.extend({ field: z.literal("description"), value: description.nullable() }),
    edit.extend({ field: z.literal("acpBinding"), value: binding.nullable() }),
  ]),
]);

const dispatchRole = { kind: z.enum(["agent", "category"]).optional(), role: role.optional(), model: dispatchModel.optional(),
  revision: z.string().regex(/^[a-f0-9]{64}$/u).optional(), prompt };
export const webAcpRequest = z.discriminatedUnion("surface", [
  z.strictObject({ surface: z.literal("backends"), input: backendInput }),
  z.strictObject({ surface: z.literal("routes"), input: routeInput }),
  z.strictObject({ surface: z.literal("agent"), input: z.strictObject({ ...dispatchRole, requestId, source: z.enum(["native", "acp"]).optional() })
    .refine(row => row.role !== undefined || row.source === "native" && !row.kind && !row.revision)
    .refine(row => row.source !== "native" || !row.model || nativePin.test(row.model)) }),
]);
export type WebAcpRequest = z.infer<typeof webAcpRequest>;

export const subagentInput = z.discriminatedUnion("action", [
  list,
  z.strictObject({ action: z.literal("models"), backend }),
  z.strictObject({ action: z.enum(["output", "cancel"]), task_id: z.string().regex(/^st_[0-9a-f]{8}$/u) }),
  z.strictObject({ action: z.literal("spawn").optional(), prompt, backend: z.union([backend, z.literal("native")]).optional(),
    subagent_type: role.optional(), category: role.optional(), model: dispatchModel.optional(), run_in_background: z.boolean().optional() })
    .refine(value => [value.backend, value.subagent_type, value.category].filter(Boolean).length <= 1),
]);

export function webAcpWrites(request: WebAcpRequest): boolean {
  switch (request.surface) {
    case "agent": return true;
    case "routes": return request.input.action === "set" || request.input.action === "create";
    case "backends": return request.input.action === "enable" || request.input.action === "disable" ||
      request.input.action === "set" || (request.input.action === "health" && request.input.verify === true);
  }
}

const reply = z.discriminatedUnion("ok", [z.object({ ok: z.literal(true), result: z.record(z.string(), z.unknown()) }),
  z.object({ ok: z.literal(false), code: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/u) })]);
const malformed = () => new WebError(502, "acp_result_unconfirmed", "未确认 ACP 操作结果，请先查看状态。");

export function projectWebAcpReply(raw: WireObject, request: WebAcpRequest) {
  if (Buffer.byteLength(JSON.stringify(raw)) > WEB_ACP_BYTES) throw malformed();
  const parsed = reply.safeParse(raw);
  if (!parsed.success) throw malformed();
  const receipt = parsed.data;
  if (!receipt.ok) return receipt;
  if (request.surface === "agent") {
    if (receipt.result.accepted !== true) throw malformed();
    return { ok: true, result: { accepted: true } } as const;
  }
  const { machineCommand: _machineCommand, ...data } = receipt.result;
  return { ok: true, result: projectExtensionResult(data) } as const;
}
