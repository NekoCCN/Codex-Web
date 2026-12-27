import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { requiredThemeRoles } from "../../src/peer-theme.ts";

export function theme(accent: string | number = "#0Af") {
  return {
    name: "Private display name", $schema: "https://invalid.test/NEVER_FETCH",
    vars: { alias: "primary", primary: accent, private: "#123abc" },
    colors: { ...Object.fromEntries(requiredThemeRoles.map(key => [key, ""])), accent: "alias", selectedBg: 39 },
    export: { pageBg: "#345" },
  };
}

export const prefix = "pi";
export async function file(path: string, body: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, body);
}
export async function install(home: string, url = "https://example.org/mcp") {
  const servers = { mcpServers: {
    lookup: { url, exposure: "deferred" }, private: { url, headers: { Authorization: "SECRET_HEADER" } },
    login: { url: "https://SECRET_USER@example.com/mcp?token=SECRET_TOKEN" },
    pathSecret: { url: "https://example.com/SECRET_PATH/mcp" },
    hidden: { url, exposure: "hidden" }, filtered: { url, exposure: "direct", toolExposure: { "*": "hidden" } },
    blocked: { url, enabled: false }, shell: { command: "SECRET_EXEC", args: ["SECRET_ARG"] },
  } };
  const root = join(home, ".pi", "agent");
  const base = join(root, "npm", "node_modules", "@example", "studio");
  await file(join(root, "settings.json"), JSON.stringify({ packages: [
    { source: "npm:@example/studio@1.0.0", prompts: ["commands/*.md", "!commands/private.md"] },
  ] }));
  await file(join(base, "package.json"), JSON.stringify({ name: "@example/studio", version: "1.0.0",
    pi: { skills: ["./skills"], prompts: ["./commands/*.md"], extensions: ["./extension.ts"] } }));
  await file(join(base, "extension.ts"), "throw Error('This file must never run')");
  await file(join(root, "mcp.json"), JSON.stringify(servers));
  const skill = join(base, "skills", "visitor", "SKILL.md");
  await file(skill, "---\nname: visitor\ndescription: Demonstration skill\n---\nPEER_SKILL_TEXT\n");
  await file(join(base, "commands", "inspect.md"), "---\ndescription: Inspect a change\n---\nPEER_TEMPLATE_TEXT: $1 and $2");
  await file(join(base, "commands", "private.md"), "---\nallowed-tools: restricted\n---\nDo not execute");
  return { root, base, skill };
}
