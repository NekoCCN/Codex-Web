import { active, History, summary } from "./orchestration/history.ts";

/** Read only the authorized session's task list. Opening its live History would interrupt active work. */
export async function readActivity(root: string, owner: string, cwd: string) {
  if (!owner || owner.length > 200 || !cwd) return { status: "unavailable", reason: "invalid-id" } as const;
  try {
    const entries = await new History(root, owner, cwd).snapshot();
    if (!entries.length) return { status: "unavailable", reason: "missing-projection" } as const;
    const tasks = entries.map(task => ({
      id: task.id, description: summary(task.title, 128) || task.id, agent: task.role, status: task.status,
      model: summary(task.effective?.model_id ?? task.model ?? "", 512) || undefined,
      startedAt: Date.parse(task.started ?? task.created),
      completedAt: active(task) ? undefined : Date.parse(task.updated),
    }));
    return { status: "ok", updatedAt: Math.max(...entries.map(row => Date.parse(row.updated))), tasks } as const;
  } catch {
    return { status: "unavailable", reason: "unreadable" } as const;
  }
}
