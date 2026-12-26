import { expect, test } from "bun:test";
import { mkdtemp, rm, symlink, link, writeFile, readFile, rename, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { History } from "../src/orchestration/history.ts";
import { readActivity } from "../src/native-activity.ts";

test("saved task lists must match both the selected workspace and the durable owner", async () => {
  const root = await mkdtemp(join(tmpdir(), "workspace-activity-"));
  try {
    const cwd = join(root, "workspace"), owner = "selected";
    const history = new History(root, owner, cwd);
    const time = new Date().toISOString();
    await history.add({ id: "st_a010ff34", requestId: crypto.randomUUID(), digest: "f".repeat(64),
      role: "local", kind: "agent", status: "paused", created: time, updated: time,
      title: "Checking a file", description: "private" });
    expect((await readActivity(root, owner, cwd)).status).toBe("ok");
    expect((await readActivity(root, "unseen", cwd)).status).toBe("unavailable");
    expect((await readActivity(root, owner, root)).status).toBe("unavailable");
    const file = join(history.dir, "tasks.json");
    const saved = JSON.parse(await readFile(file, "utf8"));
    const refused = async () => expect(await readActivity(root, owner, cwd)).toEqual({ status: "unavailable", reason: "unreadable" });
    for (const patch of [{ cwd: root }, { owner: "other" }, { tasks: Array(257).fill(saved.tasks[0]) }]) {
      await writeFile(file, JSON.stringify({ ...saved, ...patch }));
      await refused();
    }
    await history.save();
    if (process.platform === "win32") return;
    await chmod(file, 0o644);
    await refused();
    await chmod(file, 0o600);
    const other = join(root, "other.json");
    await rename(file, other);
    await link(other, file);
    await refused();
    await rm(file);
    await symlink(other, file);
    await refused();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
