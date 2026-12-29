import { expect, test } from "bun:test";
import { recapTool } from "../src/web/tool-semantics.ts";

test("subagent recaps distinguish direct, named and background dispatch without echoing private fields", () => {
  const args = { prompt: "private prompt", model: "private/model", task_id: "private-task" };
  for (const [input, route] of [
    [{}, "本机"], [{ backend: "native" }, "本机"], [{ backend: "external-demo" }, "external-demo"],
    [{ subagent_type: "explore" }, "角色 explore"], [{ category: "quick" }, "类别 quick"],
  ] as const) {
    const card = recapTool("subagent", { ...args, ...input, run_in_background: true });
    expect(card).toMatchObject({ kind: "agent", operation: "派发任务", agentRouting: [route, "后台"] });
    expect(JSON.stringify(card)).not.toContain("private");
  }
  expect(recapTool("subagent", { action: "spawn" }).agentRouting).toEqual(["本机", "前台"]);
  for (const [action, operation] of [["list", "查看子代理"], ["models", "查看模型"], ["output", "查看任务"], ["cancel", "取消任务"]]) {
    const card = recapTool("subagent", { action, ...args, backend: "external-sk-private" });
    expect(card).toMatchObject({ kind: "agent", operation });
    expect(JSON.stringify(card)).not.toContain("private");
  }
  expect(recapTool("subagent", { action: "models", backend: "external-demo" }).target).toBe("external-demo");
  expect(recapTool("subagent", { backend: "external-sk-private" }).agentRouting).toBeUndefined();
  expect(recapTool("subagent", { subagent_type: "review", backend: "native" }).agentRouting).toBeUndefined();
});
