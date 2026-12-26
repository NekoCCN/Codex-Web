import { join } from "node:path";
import { record, type WireObject } from "../src/protocol.ts";
import { startApp } from "../src/server.ts";
import type { loopback } from "./provider/loopback.ts";

/** Public HTTP surface backed by the installed Codex and only our local model. */
export async function http(f: Awaited<ReturnType<typeof loopback>>) {
  const { OMO_WEB_SEND_FILE_BRIDGE, OMO_WEB_SEND_FILE_SECRET, OMO_WEB_LINK_BRIDGE, OMO_WEB_LINK_SECRET, ...nativeEnv } = f.env;
  const app = await startApp({
    dataDir: join(f.root, "workbench"), workspaces: [f.cwd], port: 0, cliAgentDir: f.profile,
    engineCommand: f.command, nativeProvider: true,
    sendFile: true, renderGenui: true, nativeEnv, webEnv: {},
  });
  let token = "";
  async function api(route: string, data?: WireObject, status?: number): Promise<WireObject> {
    const response = await fetch(new URL("/api/" + route, app.url), {
      signal: AbortSignal.timeout(10_000),
      ...(data !== undefined && { method: "POST", body: JSON.stringify(data),
        headers: { "Content-Type": "application/json", "X-OmO-Token": token, Origin: app.url.origin } }),
    });
    const value = record(await response.json());
    if (status === undefined ? !response.ok : response.status !== status) {
      throw new Error(route + " HTTP " + response.status + " " + JSON.stringify(value).slice(0, 500));
    }
    return value;
  }
  try {
    const bootstrap = await api("bootstrap");
    token = String(bootstrap.token);
    return { api, bootstrap, url: app.url, stop: () => app.stop() };
  } catch (error) { await app.stop(); throw error; }
}
