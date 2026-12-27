import { join } from "node:path";
import type { loopback } from "./loopback.ts";

type Fixture = Awaited<ReturnType<typeof loopback>>;

export async function addProjectMarket(f: Fixture, folder = "packages/本机 市场", name = "manual-market", reference = "./notes") {
  const root = join(f.cwd, folder);
  const file = join(root, ".agents/plugins/marketplace.json");
  const plugin = join(root, "notes/.codex-plugin/plugin.json");
  const manifest = JSON.stringify({ name, plugins: [{ name: "notes", source: { source: "local", path: reference } }] });
  await Bun.write(file, manifest);
  await Bun.write(plugin, JSON.stringify({ name: "notes", version: "0.1.0", description: "Project market notes" }));
  return { root, file, plugin, manifest };
}

export async function addPreviewServer(f: Fixture) {
  const file = join(f.profile, "config.toml");
  const calls = join(f.root, "preview-reads.log");
  const args = ["--no-env-file", join(import.meta.dir, "mcp-preview-fixture.ts"), calls];
  await Bun.write(file, await Bun.file(file).text() + "\n[mcp_servers.manual]\ncommand = " +
    JSON.stringify(process.execPath) + "\nargs = " + JSON.stringify(args) + "\n");
  return () => Bun.file(calls);
}

export async function addSettings(f: Fixture) {
  const file = join(f.profile, "config.toml");
  const base = await Bun.file(file).text();
  const second = base.slice(base.indexOf("[model_providers.loopback]")).replace("loopback", "secondary").replace("Local fixture", "Second fixture");
  const config = 'unused_setting = "PRIVATE_FIXTURE"\n' + base + "\n" + second;
  await Bun.write(file, config);
  await Bun.write(join(f.profile, "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{
    matcher: "Bash", hooks: [{ type: "command", command: "false PRIVATE_FIXTURE", timeout: 9, statusMessage: "PRIVATE_FIXTURE" }],
  }] } }));
  return { file, config };
}

export async function addLocalPlugin(f: Fixture) {
  const path = join(f.root, ".agents", "plugins", "marketplace.json");
  const catalog = await Bun.file(path).json();
  catalog.plugins.push({ name: "demo", source: { source: "local", path: "./demo" } });
  await Bun.write(path, JSON.stringify(catalog));
  await Bun.write(join(f.root, "demo", ".codex-plugin", "plugin.json"), JSON.stringify({
    name: "demo", version: "0.1.0", description: "Local demo",
    interface: { developerName: "Tester", displayName: "Demo package", shortDescription: "Demo",
      websiteUrl: "https://example.invalid/PRIVATE_FIXTURE", defaultPrompt: ["PRIVATE_FIXTURE"] },
  }));
  const skill = join(f.root, "demo", "skills", "example", "SKILL.md");
  await Bun.write(skill, "---\nname: example\ndescription: Example\n---\nLocal example.");
  return { skill, path };
}

// An isolated MCP service with RFC 9728 discovery and OAuth dynamic registration.
// It accepts only the synthetic credential minted here and never contacts a provider.
export async function localOAuth(f: Fixture) {
  let registrations = 0, authorized = false;
  const mcp = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const { origin, pathname } = new URL(req.url);
      if (pathname.startsWith("/.well-known/oauth-protected-resource")) {
        return Response.json({ resource: origin + "/mcp", authorization_servers: [origin], scopes_supported: ["read"] });
      }
      if (pathname.startsWith("/.well-known/")) {
        return Response.json({ issuer: origin, authorization_endpoint: origin + "/authorize", token_endpoint: origin + "/token",
          registration_endpoint: origin + "/register", response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"], scopes_supported: ["read"], token_endpoint_auth_methods_supported: ["none"] });
      }
      if (pathname === "/register") {
        registrations++;
        return Response.json({ ...await req.json(), client_id: "demo-client", client_id_issued_at: 1 }, { status: 201 });
      }
      if (pathname === "/token") {
        const form = new URLSearchParams(await req.text());
        if (form.get("code") !== "demo-code" || !form.get("code_verifier")) return new Response(null, { status: 400 });
        return Response.json({ access_token: "PRIVATE_FIXTURE_ACCESS", token_type: "Bearer",
          refresh_token: "PRIVATE_FIXTURE_REFRESH", expires_in: 3600, scope: "read" });
      }
      if (pathname !== "/mcp") return new Response(null, { status: 404 });
      if (req.headers.get("authorization") !== "Bearer PRIVATE_FIXTURE_ACCESS") {
        return new Response(null, { status: 401, headers: {
          "WWW-Authenticate": 'Bearer resource_metadata="' + origin + '/.well-known/oauth-protected-resource/mcp", scope="read"',
        } });
      }
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const { id, params, method } = await req.json();
      if (id === undefined) return new Response(null, { status: 202 });
      authorized = true;
      return Response.json({ jsonrpc: "2.0", id, result: method === "initialize"
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1.0" } }
        : { tools: [] } });
    },
  });
  const file = join(f.profile, "config.toml");
  try {
    await Bun.write(file, 'mcp_oauth_credentials_store = "file"\n' + await Bun.file(file).text() +
      '\n[mcp_servers.sample]\nurl = "' + mcp.url.origin + '/mcp"\n');
  } catch (error) { mcp.stop(true); throw error; }
  return {
    origin: mcp.url.origin, get authorized() { return authorized; }, get registrations() { return registrations; },
    [Symbol.dispose]() { mcp.stop(true); },
    async complete(href: string) {
      const url = new URL(href);
      const callback = new URL(url.searchParams.get("redirect_uri")!);
      if (url.origin !== mcp.url.origin || url.pathname !== "/authorize" || callback.protocol !== "http:" ||
          callback.hostname !== "127.0.0.1" || !callback.port || !callback.pathname.startsWith("/callback/")) throw new Error("Invalid local callback");
      callback.searchParams.set("state", url.searchParams.get("state")!);
      callback.searchParams.set("code", "demo-code");
      await fetch(callback, { redirect: "manual", signal: AbortSignal.timeout(5000) });
    },
  };
}
