import { createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import type { ScopedSummary, ScopedBranchSource } from "./cli-history.ts";
import { sameDirectoryIdentity } from "./cli-history-identity.ts";
import type { Engine } from "./engine.ts";
import { WebError, array, record, transcriptMessage } from "./protocol.ts";
import { overviewId } from "./session-overview.ts";
import { displayText, projectHistory, projectStreamingAssistant, withStreamingMessage, type TerminalTranscript } from "./terminal-view.ts";
import { TranscriptCache, TRANSCRIPT_PAGE_BYTES, jsonBytes } from "./transcript-pages.ts";
import type { WorkspaceAccess } from "./workspace-access.ts";

const stale = () => new WebError(409, "history_catalog_stale", "会话列表已变化，请刷新。");
const groupSearch = z.strictObject({ cursor: overviewId.optional(), q: z.string().max(256).optional(), archived: z.literal("1").optional() });
const pageSearch = z.strictObject({ cursor: overviewId.optional() });
const readSearch = z.strictObject({ cursor: z.string().min(1).max(256).optional() });
const thread = z.object({ id: z.string().min(1).max(200), cwd: z.string().min(1), updatedAt: z.number(),
  snippet: z.string().max(320).optional(), name: z.string().nullish(), preview: z.string().nullish(), archived: z.boolean().optional() });
const page = z.object({ rows: z.array(thread), nextCursor: z.string().nullish() });
const loadedPage = page.extend({ rows: z.array(thread.extend({
  shared: z.literal(true), loaded: z.literal(true), active: z.boolean(),
})).max(24) });
type Loaded = ScopedSummary & { active: boolean };
type Listing = { available: boolean; sessions: Loaded[] };
type Follow = { status: "none" | "ambiguous" | "unavailable" } | (TerminalTranscript & {
  status: "ok"; session: { id: string; name: string; cwd: string; running: boolean };
});
type Row = ScopedSummary & { archived: boolean; snippet?: string };
type Group = { cwd: string; rows: Row[] };
type Token =
  | { kind: "groups"; groups: Group[]; offset: number; filter: string; archived: boolean; truncated: boolean }
  | { kind: "group"; group: Group }
  | { kind: "page"; groupId: string; offset: number }
  | { kind: "row"; row: Row };

function query(search: URLSearchParams) {
  const params = Object.fromEntries(search);
  if (search.size !== Object.keys(params).length) throw new WebError(400, "invalid_request", "请求参数重复。");
  return params;
}

// Only server-issued handles reach the browser. A match in the global catalog
// never authorizes opening a workspace or downloading a file.
export class CodexHistory {
  readonly #cache = new TranscriptCache();
  readonly #tokens = new Map<string, Token & { expires: number }>();
  readonly #followKey = randomBytes(32);
  #following?: Promise<Follow>;
  #stopped = false;
  constructor(readonly engine: Engine, readonly workspaces: WorkspaceAccess) {}

  async #rows(cwd?: string, archived = false, limit = 10_000, term?: string) {
    const rows: Row[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let i = 0; i < 100; i++) {
      const result = page.parse(await this.engine.request(term ? "codex_search" : "codex_history", { cwd, archived, cursor, term }));
      for (const row of result.rows) {
        if (seen.has(row.id) || (cwd && row.cwd !== cwd) || (row.archived !== undefined && row.archived !== archived)) continue;
        if (rows.length === limit) return { rows, truncated: true };
        seen.add(row.id);
        const name = (row.name?.trim() || row.preview?.trim() || row.cwd).slice(0, 256);
        rows.push({ id: row.id, nativeSessionId: row.id, name, cwd: row.cwd, updatedAt: row.updatedAt, archived, snippet: row.snippet });
      }
      if (!result.nextCursor) return { rows, truncated: false };
      if (result.nextCursor === cursor || rows.length >= limit) break;
      cursor = result.nextCursor;
    }
    return { rows, truncated: true };
  }

  async listWithIds(scope?: { root: string; workspaceKey?: string }) {
    const sessions: ScopedSummary[] = [];
    const paths = scope ? [scope.root] : await this.workspaces.paths();
    for (const cwd of paths) {
      const workspaceKey = await this.workspaces.exact(cwd);
      if (!workspaceKey || (scope?.workspaceKey && !sameDirectoryIdentity(scope.workspaceKey, workspaceKey))) continue;
      const { rows } = await this.#rows(cwd, false, 400);
      if (!sameDirectoryIdentity(workspaceKey, await this.workspaces.exact(cwd) ?? "")) continue;
      for (const row of rows) sessions.push({ ...row, workspaceKey });
    }
    return { available: true, sessions: sessions.sort((a, b) => b.updatedAt - a.updatedAt) };
  }

  async loaded(): Promise<Listing> {
    const unavailable = { available: false, sessions: [] };
    try {
      if (this.#stopped) return unavailable;
      if (!this.engine.capabilities.has("codex_shared")) {
        if (!this.engine.scope.env?.CODEX_WEB_APP_SERVER_SOCKET) return unavailable;
        await this.workspaces.verifyEngineDirectory(this.engine.cwd);
        await this.engine.probe();
      }
      const host = this.engine.status;
      if (!host.online || !this.engine.capabilities.has("codex_shared")) return unavailable;
      const sessions: Loaded[] = [];
      const seen = new Set<string>(), cursors = new Set<string>();
      const allowed = new Map<string, string>();
      for (const cwd of await this.workspaces.paths()) {
        const key = await this.workspaces.exact(cwd);
        if (key) allowed.set(cwd, key);
      }
      let cursor: string | undefined;
      do {
        const response = loadedPage.parse(await this.engine.requestExisting("codex_loaded", { cursor }, 8000));
        for (const row of response.rows) {
          const workspaceKey = allowed.get(row.cwd);
          if (!workspaceKey || seen.has(row.id) || row.archived) continue;
          seen.add(row.id);
          const name = displayText(row.name || row.preview || "Codex", 200).trim() || "Codex";
          sessions.push({ id: row.id, nativeSessionId: row.id, cwd: row.cwd, workspaceKey, name,
            updatedAt: row.updatedAt, active: row.active });
        }
        cursor = response.nextCursor || undefined;
        if (cursor) {
          if (cursors.has(cursor) || cursors.size >= 100) return unavailable;
          cursors.add(cursor);
        }
      } while (cursor);
      for (const [cwd, key] of allowed) {
        if (!sameDirectoryIdentity(key, await this.workspaces.exact(cwd) ?? "")) return unavailable;
      }
      if (this.#stopped || host !== this.engine.status || !host.online) return unavailable;
      return { available: true, sessions: sessions.sort((a, b) => Number(b.active) - Number(a.active) || b.updatedAt - a.updatedAt) };
    } catch { return unavailable; }
  }

  async #unique() {
    const { available, sessions } = await this.loaded();
    if (!available) return "unavailable";
    if (!sessions.length) return "none";
    const active = sessions.filter(row => row.active);
    if (active.length === 1) return active[0];
    return sessions.length === 1 ? sessions[0] : "ambiguous";
  }

  follow(): Promise<Follow> {
    this.#following ??= this.#follow().finally(() => { this.#following = undefined; });
    return this.#following;
  }

  async #follow(): Promise<Follow> {
    try {
      const first = await this.#unique();
      if (typeof first === "string") return { status: first };
      const host = this.engine.status;
      const { cwd, nativeSessionId: id, workspaceKey } = first;
      // Observe a bounded tail without subscribing, starting, or resuming any thread.
      const data = await this.engine.requestExisting("codex_read", { id, cwd, follow: true }, 8000);
      if (data.id !== id || data.cwd !== cwd || !Array.isArray(data.messages)) return { status: "unavailable" };
      const latest = await this.#unique();
      if (typeof latest === "string") return { status: latest };
      if (this.#stopped || this.engine.status !== host || latest.nativeSessionId !== id || latest.cwd !== cwd ||
          !workspaceKey || !sameDirectoryIdentity(workspaceKey, latest.workspaceKey ?? "")) return { status: "unavailable" };
      const last = record(data.messages.at(-1));
      const partial = latest.active && !last.stopReason && projectStreamingAssistant(last);
      const history = projectHistory({ messages: partial ? data.messages.slice(0, -1) : data.messages,
        historyTruncated: data.historyTruncated });
      const handle = createHmac("sha256", this.#followKey).update(JSON.stringify([id, cwd, workspaceKey])).digest("hex");
      return { status: "ok", session: { id: handle, cwd, name: latest.name, running: latest.active },
        ...(partial ? withStreamingMessage(history, partial) : history) };
    } catch { return { status: "unavailable" }; }
  }

  async branchSource(id: string, cwd: string, expectedKey?: string): Promise<ScopedBranchSource> {
    const workspaceKey = await this.workspaces.exact(cwd);
    if (!workspaceKey || (expectedKey && !sameDirectoryIdentity(expectedKey, workspaceKey))) throw stale();
    return { cwd, workspaceKey, sourcePath: "codex:" + id, nativeSessionId: id };
  }

  async #thread(id: string, cwd: string) {
    const data = await this.engine.request("codex_read", { id, cwd });
    if (data.id !== id || data.cwd !== cwd || !Array.isArray(data.messages)) throw stale();
    return data;
  }

  async read(id: string, cwd: string, workspaceKey?: string) {
    const source = await this.branchSource(id, cwd, workspaceKey);
    const data = await this.#thread(id, cwd);
    await this.branchSource(id, cwd, source.workspaceKey);
    let budget = TRANSCRIPT_PAGE_BYTES - 8192;
    let truncated = data.historyTruncated === true;
    const messages = [];
    for (const item of [...array(data.messages)].reverse()) {
      const visible = transcriptMessage(item);
      if (!visible) continue;
      budget -= jsonBytes(visible) + 1;
      if (budget < 0) { truncated = true; break; }
      messages.unshift(visible);
    }
    return { session: { id, cwd, name: String(data.name || cwd).slice(0, 256), updatedAt: Number(data.updatedAt ?? 0) },
      messages, ...(truncated ? { truncated: true as const } : {}), internal: { nativeSessionId: id } };
  }

  #issue(value: Token) {
    const id = randomBytes(32).toString("hex");
    this.#tokens.set(id, { ...value, expires: Date.now() + 300_000 });
    if (this.#tokens.size > 24_576) this.#tokens.delete(this.#tokens.keys().next().value!);
    return id;
  }

  #get(id: string) {
    const token = this.#tokens.get(id);
    if (token && token.expires > Date.now()) return token;
  }

  async groups(search: URLSearchParams, term?: string) {
    const params = groupSearch.parse(query(search));
    const archived = Boolean(params.archived), filter = params.q?.trim().toLowerCase() ?? "";
    let groups: Group[], offset = 0, truncated = false;
    if (params.cursor) {
      const token = this.#get(params.cursor);
      if (token?.kind !== "groups" || token.filter !== filter || token.archived !== archived) throw stale();
      ({ groups, offset, truncated } = token);
    } else {
      const paths = new Map<string, string>();
      for (const cwd of await this.workspaces.paths()) {
        const key = await this.workspaces.exact(cwd);
        if (key) paths.set(cwd, key);
      }
      const scan = await this.#rows(undefined, archived, term ? 500 : 10_000, term);
      const byPath = new Map<string, Row[]>();
      for (let row of scan.rows) {
        const workspaceKey = paths.get(row.cwd);
        if (!workspaceKey || (filter && !row.cwd.toLowerCase().includes(filter))) continue;
        row = { ...row, workspaceKey };
        if (!byPath.has(row.cwd)) byPath.set(row.cwd, []);
        byPath.get(row.cwd)!.push(row);
      }
      groups = [...byPath].map(([cwd, rows]) => ({ cwd, rows }));
      truncated = scan.truncated;
    }
    for (const group of groups.slice(offset, offset + 16)) {
      await this.#verify(group.rows[0]!);
    }
    const next = offset + 16;
    return { available: true, removalSupported: true, truncated,
      groups: groups.slice(offset, next).map(group => ({ id: this.#issue({ kind: "group", group }),
        cwd: group.cwd, sessionCount: group.rows.length })),
      nextCursor: next < groups.length ? this.#issue({ kind: "groups", groups, offset: next, filter, archived, truncated }) : null };
  }

  async #verify(row: Row) {
    if (!row.workspaceKey || !sameDirectoryIdentity(row.workspaceKey, await this.workspaces.exact(row.cwd) ?? "")) throw stale();
  }

  async sessions(groupId: string, search: URLSearchParams) {
    const token = this.#get(groupId);
    if (token?.kind !== "group") throw stale();
    await this.#verify(token.group.rows[0]!);
    const { cursor } = pageSearch.parse(query(search));
    const page = cursor && this.#get(cursor);
    if (cursor && (!page || page.kind !== "page" || page.groupId !== groupId)) throw stale();
    const offset = page && page.kind === "page" ? page.offset : 0;
    return { sessions: token.group.rows.slice(offset, offset + 24).map(row => ({
      id: this.#issue({ kind: "row", row }), name: row.name, updatedAt: row.updatedAt, snippet: row.snippet })),
      nextCursor: offset + 24 < token.group.rows.length ? this.#issue({ kind: "page", groupId, offset: offset + 24 }) : null };
  }

  selection(id: string) {
    const entry = this.#get(id);
    return entry?.kind === "row" ? entry.row : undefined;
  }

  async downloadWorkspace(id: string) {
    const row = this.selection(id);
    if (!row) throw stale();
    await this.#verify(row);
    return row.cwd;
  }

  async transcript(id: string, search: URLSearchParams) {
    const { cursor } = readSearch.parse(query(search));
    const row = this.selection(id);
    if (!row) throw stale();
    await this.#verify(row);
    if (cursor) {
      const current = this.#cache.current(id);
      return current.page(current.cursor(cursor, false).row);
    }
    const check = () => { if (this.selection(id) !== row) throw stale(); };
    const capture = this.#cache.begin(id, check, async () => { check(); await this.#verify(row); });
    try {
      const thread = await this.#thread(row.nativeSessionId, row.cwd);
      await this.#verify(row);
      check();
      for (const message of array(thread.messages)) capture.append(record(message), true);
      if (thread.historyTruncated) capture.markOmitted();
      const result = capture.page();
      this.#cache.commit(capture);
      return result;
    } catch (error) {
      this.#cache.drop(capture);
      throw error;
    }
  }

  async transcriptContent(id: string, search: URLSearchParams) {
    const { cursor } = readSearch.required().parse(query(search));
    await this.downloadWorkspace(id);
    const current = this.#cache.current(id);
    return current.content(current.cursor(cursor, true));
  }

  async archive(row: ScopedSummary) {
    await this.branchSource(row.nativeSessionId, row.cwd, row.workspaceKey);
    const archived = !("archived" in row && row.archived === true);
    const result = await this.engine.request("codex_archive", { cwd: row.cwd, id: row.nativeSessionId, archived });
    if (result.archived !== archived) throw new WebError(502, "archive_unverified", "未确认归档状态。请刷新会话列表。");
    for (const [id, token] of this.#tokens) if (token.kind === "row" && token.row.nativeSessionId === row.nativeSessionId) {
      this.#tokens.delete(id);
      this.#cache.invalidate(id);
    }
    return archived;
  }

  stop() { this.#stopped = true; this.#tokens.clear(); this.#cache.stop(); }
}
