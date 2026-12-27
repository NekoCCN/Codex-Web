import { expect, test } from "bun:test";
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { record, type WireObject } from "../../src/protocol.ts";
import { http } from "../codex-http.ts";
import { loopback } from "./loopback.ts";

test.skipIf(!Bun.which("codex"))("Codex presets use one reviewed slot, refuse stale writes and never run their contents", async () => {
  const f = await loopback();
  try {
    const config = join(f.profile, "config.toml");
    await appendFile(config, '\n[tui.presets.7]\ninput = "PRIVATE_PROMPT"\nlabel = "已有预设"\n');
    const app = await http(f);
    try {
      const open = async () => "sessions/" + record((await app.api("sessions", { cwd: f.cwd })).session).id + "/provider-actions";
      const path = await open();
      const run = (input: WireObject, status = 200) => app.api(path, input, status);
      const list = { action: "presets" };
      const page = await run(list);
      expect(page.items).toEqual([{ slot: "7", label: "已有预设" }]);
      expect(JSON.stringify(page)).not.toContain("PRIVATE_PROMPT");
      expect(JSON.stringify(page)).not.toContain(f.root);
      const read = { ...list, slot: "7", revision: page.revision };
      expect(record((await run(read)).value).input).toBe("PRIVATE_PROMPT");
      await app.api(await open(), read, 409);
      const write = { action: "preset_change", slot: "0", value: { input: "/review", label: "审查" },
        confirmProfile: true, revision: page.revision };
      for (const invalid of [{ slot: "10" }, { slot: "1.label" }, { confirmProfile: false }, { path: "config.toml" },
        { value: { input: " \n !pwd" } }, { value: { input: "中".repeat(2667) } }, { value: { input: "x", env: {} } }]) {
        await run({ ...write, ...invalid }, 400);
      }
      for (const data of [list, read, write]) {
        const response = await fetch(new URL("/api/" + path, app.url), { method: "POST", body: JSON.stringify(data),
          headers: { Origin: app.url.origin, "Content-Type": "application/json",
            "X-OmO-Token": String(app.bootstrap.token), "X-Forwarded-Host": "proxy.invalid" } });
        expect(response.status).toBe(403);
      }
      await run({ ...write, value: null }, 409);
      expect((await run(write)).ok).toBe(true);
      await run(read, 409);
      await run(write, 409);
      const revision = (await run(list)).revision;
      expect((await run({ ...read, slot: "0", revision })).value).toEqual(write.value);
      const edit = { ...write, revision, value: { input: "中".repeat(2666) + "ab" } };
      expect((await run(edit)).ok).toBe(true);
      const snapshot = await run(list);
      expect((await run({ ...read, slot: "0", revision: snapshot.revision })).value).toEqual(edit.value);
      await appendFile(config, "\n# User edited this file\n");
      expect((await run({ ...write, revision: snapshot.revision, value: null }, 409)).code).toBe("resource_changed");
      expect((await run({ ...write, revision: (await run(list)).revision, value: null })).ok).toBe(true);
      const text = await readFile(config, "utf8");
      expect(text).toContain("PRIVATE_PROMPT");
      expect(text).toContain("User edited this file");
      expect(text).not.toContain("中中");
      expect((await run({ ...write, slot: "7", revision: (await run(list)).revision, value: null })).ok).toBe(true);
      expect((await run(list)).items).toEqual([]);
      expect(f.requests).toHaveLength(0);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 30_000);
