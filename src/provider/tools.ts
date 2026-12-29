import registerDelivery from "../../native/web-send-file.mjs";
import registerGenui from "../../native/web-genui.mjs";
import { subagentTool } from "../../native/web-subagent.mjs";
import { record, type WireObject } from "../protocol.ts";

export type Delegate = (parent: string, callId: string, input: unknown, signal: AbortSignal) => Promise<string>;
export type Tool = {
  name: string;
  description: string;
  parameters: WireObject;
  execute(id: string, params: WireObject, signal: AbortSignal, update: undefined,
    ctx: { route: string; cwd: string; sessionManager: { getSessionId(): string; getSessionFile(): string } }
  ): Promise<{ content: { type: string; text: string }[] }>;
};

export function webTools(env: NodeJS.ProcessEnv, delegate?: Delegate) {
  const tools = new Map<string, Tool>();
  const api = { registerTool: (tool: Tool) => { tools.set(tool.name, tool); } };
  const bridge = { ...env };
  for (const key of ["SEND_FILE_BRIDGE", "SEND_FILE_SECRET", "LINK_BRIDGE", "LINK_SECRET"]) {
    bridge[`OMO_WEB_${key}`] = env[`CODEX_WEB_${key}`] ?? env[`OMO_WEB_${key}`];
  }
  if ((bridge.OMO_WEB_SEND_FILE_BRIDGE && bridge.OMO_WEB_SEND_FILE_SECRET) ||
      (bridge.OMO_WEB_LINK_BRIDGE && bridge.OMO_WEB_LINK_SECRET)) registerDelivery(api, bridge);
  if ((env.CODEX_WEB_GENUI ?? env.OMO_WEB_GENUI) === "1") registerGenui(api);
  if (delegate) api.registerTool({
    ...subagentTool,
    async execute(id, input, signal, _update, ctx) {
      const text = await delegate(ctx.route, id, input, signal);
      signal.throwIfAborted();
      return { content: [{ type: "text", text }] };
    },
  });
  return tools;
}

export const toolSpecs = (tools: ReadonlyMap<string, Tool>) => [...tools.values()].map(({ name, description, parameters }) =>
  ({ type: "function", name, description, inputSchema: parameters, deferLoading: false }));

type BoundSession = {
  id: string; route: string; cwd: string; path: string; child: boolean; archived: boolean; closing: boolean; currentTurnId?: string;
};

export async function runTool(tools: ReadonlyMap<string, Tool>, session: BoundSession | undefined,
  params: WireObject, signal: AbortSignal): Promise<WireObject> {
  const tool = typeof params.tool === "string" && tools.get(params.tool);
  if (!signal.aborted && session && !session.child && !session.archived && !session.closing && session.id === params.threadId &&
      session.currentTurnId && session.currentTurnId === params.turnId && tool && !params.namespace &&
      typeof params.callId === "string" && params.callId.length > 0) {
    try {
      const result = await tool.execute(params.callId, record(params.arguments), signal, undefined, {
        route: session.route, cwd: session.cwd, sessionManager: { getSessionId: () => session.id, getSessionFile: () => session.path },
      });
      return { success: true, contentItems: result.content.map(part => ({ type: "inputText", text: part.text })) };
    } catch { /* Never put credentials, bridge endpoints or provider diagnostics in a tool result. */ }
  }
  const text = params.tool === "render_genui" ? "Invalid GenUI surface or tool unavailable."
    : params.tool === "subagent" ? "Subagent request unavailable or cancelled." : "Tool unavailable or workspace delivery refused.";
  return { success: false, contentItems: [{ type: "inputText", text }] };
}
