import { record, WebError, type WireObject } from "../protocol.ts";
import { str } from "./projection.ts";
import { changed, safeKey, type Profile } from "./resource-profile.ts";
import type { Rpc } from "./rpc.ts";

const loopback = (url: URL) => url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
const trusted = (url: URL) => !url.username && !url.password && !url.hash && (url.protocol === "https:" || loopback(url));

// A name alone is ambiguous. Match the runtime registration to a single base
// user entry. Never send its command, arguments, environment or URL to the UI.
export function mcpAccess(row: WireObject, profile: Profile, sign: (body: unknown) => string) {
  const name = str(row.name);
  const servers = record(profile.user.mcp_servers);
  if (!safeKey(name) || row.pluginId !== null || ![null, "local"].includes(row.environmentId as string | null) ||
      !Object.hasOwn(servers, name) || !profile.exclusive("mcp_servers", name)) return;
  const user = record(servers[name]);
  const effective = record(record(profile.config.mcp_servers)[name]);
  const enabled = effective.enabled;
  if (effective.environment_id !== "local" || typeof enabled !== "boolean" || (user.enabled ?? true) !== enabled) return;
  const endpoint = str(effective.url);
  const id = sign(["mcp", name, row.environmentId, profile.identity, enabled, endpoint]);
  if (!endpoint) {
    if (row.httpUrl !== null || row.httpOrigin !== null || !str(effective.command) || effective.command !== user.command) return;
    return { id, enabled, transport: "stdio", canPreview: true };
  }
  const url = URL.parse(endpoint);
  if (!url || !trusted(url) || user.url !== endpoint || row.httpUrl !== endpoint || row.httpOrigin !== url.origin) return;
  const canLogin = enabled && row.authStatus === "notLoggedIn" && row.runtimeStatus === "authenticationRequired" &&
    !url.search && /^\/(?:mcp|sse)(?:\/v[0-9]+)?\/?$/u.test(url.pathname) &&
    !profile.config.mcp_enterprise_managed_auth && !profile.config.mcp_oauth_callback_url && profile.config.mcp_oauth_credentials_store !== "disabled" &&
    !["bearer_token_env_var", "bearer_token", "http_headers", "env_http_headers", "auth", "oauth", "oauth_client_id"]
      .some(key => effective[key] != null || user[key] != null);
  const canPreview = loopback(url) && !url.search && !["bearer_token_env_var", "bearer_token", "http_headers",
    "env_http_headers", "auth", "oauth", "oauth_client_id"].some(key => effective[key] != null || user[key] != null);
  return { id, enabled, transport: "http", origin: url.origin, canLogin, canPreview };
}

// Only offer a PKCE flow issued on the selected origin with a native loopback
// callback. Custom authorization hosts can still be handled by the native CLI.
export function validAuthorization(raw: string, endpoint: string) {
  const url = URL.parse(raw);
  if (!url || raw.length > 8192 || !trusted(url) || url.origin !== URL.parse(endpoint)?.origin) return false;
  const query = url.searchParams;
  const callback = URL.parse(query.get("redirect_uri") ?? "");
  if (!callback || !trusted(callback) || !loopback(callback) || !callback.port || callback.search ||
      !/^\/callback(?:\/[\w-]+)?$/u.test(callback.pathname)) return false;
  const allowed = ["response_type", "client_id", "state", "code_challenge", "code_challenge_method", "redirect_uri", "scope", "resource"];
  if ([...query.keys()].some(key => !allowed.includes(key) || query.getAll(key).length !== 1)) return false;
  return query.get("response_type") === "code" && !!query.get("client_id") && query.get("code_challenge_method") === "S256" &&
    /^[\w-]{16,128}$/u.test(query.get("state") ?? "") && /^[\w-]{43}$/u.test(query.get("code_challenge") ?? "") &&
    (!query.has("resource") || query.get("resource") === endpoint);
}

type Login = {
  name: string; threadId: string; loginId: string; attempt: string;
  expiresAt: number; status: "pending" | "success" | "failed";
};
const loginUnavailable = () => new WebError(409, "mcp_login_unavailable", "无法核对 MCP 授权，请在本机 Codex 中登录。");

// One attempt per App Server. Only the initiating POST receives the URL.
// Neither credentials nor the native OAuth error enter events or polling.
export class McpLogin {
  #current?: Login;

  get pending() {
    return this.#current?.status === "pending" && this.#current.expiresAt > Date.now();
  }

  async start(rpc: Rpc, threadId: string, row: WireObject) {
    if (this.pending) throw new WebError(409, "mcp_login_busy", "另一项 MCP 授权尚未结束。");
    const name = str(row.name);
    const timeoutSecs = 180;
    const result = await rpc.request("mcpServer/oauth/login", {
      name, threadId, environmentId: row.environmentId, timeoutSecs,
    }, 20_000).catch(() => { throw loginUnavailable(); });
    const loginId = str(result.loginId);
    const authorizationUrl = str(result.authorizationUrl);
    if (!loginId) throw loginUnavailable();
    const attempt = crypto.randomUUID(), expiresAt = Date.now() + timeoutSecs * 1000;
    this.#current = { name, threadId, loginId, attempt, expiresAt, status: "pending" };
    if (!validAuthorization(authorizationUrl, str(row.httpUrl))) throw loginUnavailable();
    return { authorizationUrl, attempt, expiresAt };
  }

  completed(params: WireObject) {
    const current = this.#current;
    if (!current || !this.pending || current.loginId !== params.loginId || current.name !== params.name ||
        current.threadId !== params.threadId) return;
    current.status = params.success === true ? "success" : "failed";
  }

  status(threadId: string, attempt: string) {
    const current = this.#current;
    if (current?.attempt !== attempt || current.threadId !== threadId) throw changed();
    return { status: current.status === "pending" && !this.pending ? "expired" : current.status };
  }
}
