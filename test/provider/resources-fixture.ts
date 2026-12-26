import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { loopback } from "./loopback.ts";

// All manifests and executable paths live in the fixture's isolated profile.
// Neither the user's plugin cache nor any external marketplace is consulted.
export async function setupResources(f: Awaited<ReturnType<typeof loopback>>) {
  const market = join(f.root, ".agents", "plugins");
  const root = join(f.root, "fixture");
  const cache = join(f.profile, "plugins", "cache", "local", "fixture", "1.0.0");
  const plugin = { name: "fixture", version: "1.0.0", description: "Local test",
    interface: { shortDescription: "Local plugin" } };
  for (const dir of [root, cache]) {
    await mkdir(join(dir, ".codex-plugin"), { recursive: true });
    await writeFile(join(dir, ".codex-plugin", "plugin.json"), JSON.stringify(plugin));
    await mkdir(join(dir, "skills", "demo"), { recursive: true });
    await writeFile(join(dir, "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: test\n---\nProject test.");
  }
  await mkdir(market, { recursive: true });
  await writeFile(join(market, "marketplace.json"), JSON.stringify({ name: "local",
    plugins: [{ name: "fixture", source: { source: "local", path: "./fixture" } }] }));
  const path = join(f.profile, "config.toml");
  const config = [
    await Bun.file(path).text(), "[features]", "plugins = true", '[plugins."fixture@local"]', "enabled = true",
    "[mcp_servers.local_mock]", "command = " + JSON.stringify(process.execPath),
    "args = " + JSON.stringify(["--no-env-file", join(import.meta.dir, "mcp-fixture.ts")]), "",
  ].join("\n");
  await writeFile(path, config);
  return { path, config, market };
}
