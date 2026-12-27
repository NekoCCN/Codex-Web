import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { reportZip } from "../../src/provider/report.ts";
import { record } from "../../src/protocol.ts";
import { http } from "../codex-http.ts";
import { loopback } from "./loopback.ts";

test("failed diagnostics never leave an archive or return arbitrary data", async () => {
  let path = "";
  await expect(reportZip(async name => {
    path = name;
    await writeFile(name, "plain text, not a ZIP".repeat(2));
    return true;
  })).rejects.toThrow();
  expect(await Bun.file(path).exists()).toBe(false);
});

test.skipIf(!Bun.which("codex"))("local diagnostic archives require explicit consent and a server-owned path", async () => {
  const f = await loopback();
  try {
    const app = await http(f);
    try {
      const id = record((await app.api("sessions", { cwd: f.cwd })).session).id;
      const route = "sessions/" + id + "/provider-actions";
      const request = { action: "report", confirmed: true, includeDetails: false, reason: "feedback-fixture" };
      for (const invalid of [{ confirmed: false }, { path: f.cwd }, { extraLogFiles: [] },
        { reason: "x".repeat(2001) }, { reason: "\u0000" }, { includeDetails: "yes" }]) {
        await app.api(route, { ...request, ...invalid }, 400);
      }
      const headers = { Origin: app.url.origin, "Content-Type": "application/json", "X-OmO-Token": String(app.bootstrap.token) };
      const post = (forwarded: boolean, includeDetails = false) => fetch(new URL("/api/" + route, app.url), {
        method: "POST", headers: { ...headers, ...(forwarded && { "X-Forwarded-For": "127.0.0.1" }) },
        body: JSON.stringify({ ...request, includeDetails }),
      });
      expect((await post(true)).status).toBe(403);
      for (const includeDetails of [false, true]) {
        const response = await post(false, includeDetails);
        const data = record(await response.json());
        if (!response.ok) throw new Error(JSON.stringify(data).slice(0, 300));
        expect(response.headers.get("Cache-Control")).toContain("no-store");
        const archive = Buffer.from(String(data.archive), "base64");
        expect(archive.readUInt32LE()).toBe(0x04034b50);
        const file = join(f.root, "result.zip");
        await writeFile(file, archive);
        if (Bun.which("unzip")) {
          const files = Bun.spawnSync(["unzip", "-Z1", file]);
          expect(files.exitCode).toBe(0);
          const names = files.stdout.toString().trim().split("\n");
          expect(names).toContain("report.json");
          expect(names).toContain("manifest.json");
          expect(names.some(name => name.startsWith("attachments/"))).toBe(includeDetails);
          const report = Bun.spawnSync(["unzip", "-p", file, "report.json"]);
          expect(report.stdout.toString()).toContain("feedback-fixture");
        }
      }
      expect(f.requests).toHaveLength(0);
    } finally { await app.stop(); }
  } finally { await f.close(); }
}, 40_000);
