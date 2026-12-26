import { constants } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";
import { z } from "zod";
import { clean, redactInline } from "./native-runtime-task-output.ts";
import { pick, record, transcriptMessage } from "./protocol.ts";
import type { WireObject } from "./protocol.ts";
import { jsonBytes } from "./transcript-pages.ts";

export const CHILD_TRANSCRIPT_PAGE_BYTES = 256 * 1024;
export const CHILD_TRANSCRIPT_PAGE_ROWS = 40;
// Per-request scan budget, independent of how many lines are skipped.
// Skipped journal data (custom/diagnostic) must not let one request read
// the whole 32 MiB file to fill a 40-row page.
export const CHILD_TRANSCRIPT_SCAN_BYTES = 1024 * 1024;
export const CHILD_TRANSCRIPT_SCAN_LINES = 2000;
export const childTranscriptCursor = z.string().regex(/^(?:0|[1-9]\d{0,9})\.([a-f0-9]{64})$/u);
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_LINE_BYTES = 512 * 1024;
const READ_CHUNK = 64 * 1024;
const HEADER_CAP = 128 * 1024;
const INLINE_BYTES = 192 * 1024;
const PREVIEW_UNITS = 2048;
const TASK_ID = /^st_[0-9a-f]{8}$/u;
const CHILD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export type ChildTranscriptFailure =
  | { readonly status: "unavailable"; readonly reason: "structured_absent" | "native_unavailable" | "unsupported" }
  | { readonly status: "ownership_changed" }
  | { readonly status: "malformed" }
  | { readonly status: "stale" }
  | { readonly status: "not_found" };

export type ChildTranscriptPage = {
  readonly status: "ok";
  readonly taskStatus: string;
  readonly source: "journal";
  readonly messages: readonly WireObject[];
  readonly next?: string;
  readonly tail?: string;
  readonly filtered: boolean;
  readonly truncated: boolean;
  readonly coverage: "full";
};

const structuredAbsent = { status: "unavailable", reason: "structured_absent" } as const;
const ownershipChanged = { status: "ownership_changed" } as const;
const malformed = { status: "malformed" } as const;
const stale = { status: "stale" } as const;

export type ChildJournalPlatform = "win32" | "posix";

const defaultPlatform: ChildJournalPlatform = process.platform === "win32" ? "win32" : "posix";
const MAX_PATH_LENGTH = 4096;
const displayControls = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const deviceName = /^(?:CON|PRN|AUX|NUL|CLOCK\$|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$/iu;
const readOpenFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function platformPath(platform: ChildJournalPlatform): typeof posix {
  return platform === "win32" ? win32 : posix;
}

function validWindowsPart(part: string): boolean {
  return !/[<>:"|?*]/u.test(part) && !/[. ]$/u.test(part) &&
    !deviceName.test(part.split(".", 1)[0]?.trimEnd() ?? "");
}

function samePath(a: string, b: string, platform: ChildJournalPlatform = defaultPlatform): boolean {
  if (platform === "win32") {
    return a.length > 0 && b.length > 0 && a[0]?.toUpperCase() === b[0]?.toUpperCase() && a.slice(1) === b.slice(1);
  }
  return a === b;
}

export function resolveNativeAbsolutePath(input: string,
  platform: ChildJournalPlatform = defaultPlatform): string | undefined {
  if (input.length < 1 || input.length > MAX_PATH_LENGTH || displayControls.test(input)) return undefined;
  if (input.startsWith("//") || input.startsWith("\\\\")) return undefined;
  const p = platformPath(platform);
  if (platform === "win32") {
    if (!/^[A-Za-z]:[\\/]/u.test(input)) return undefined;
    if (input.slice(2).includes(":")) return undefined;
    for (const part of input.slice(3).split(/[\\/]/u)) {
      if (!part) continue;
      if (part === "." || part === ".." || !validWindowsPart(part)) return undefined;
    }
  } else {
    if (!p.isAbsolute(input)) return undefined;
    for (const part of input.split("/")) {
      if (part === "." || part === "..") return undefined;
    }
  }
  return p.resolve(input);
}

/** No user-supplied file path is ever resolved against the workbench directory. */
export function resolveTaskJournalPath(taskDir: string, taskId: string, platform: ChildJournalPlatform = defaultPlatform) {
  const root = resolveNativeAbsolutePath(taskDir, platform);
  if (!root || !TASK_ID.test(taskId)) return;
  return platformPath(platform).join(root, taskId + ".events.jsonl");
}

function textEnd(text: string, start: number, units: number): number {
  const end = Math.min(text.length, start + units);
  const high = text.charCodeAt(end - 1);
  const low = text.charCodeAt(end);
  return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff ? end - 1 : end;
}

function short(text: string, units: number): string {
  return text.slice(0, textEnd(text, 0, units));
}

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/gu, "");
  if (!normalized) return false;
  if (normalized === "pwd" || normalized === "auth") return true;
  return ["password", "passwd", "secret", "token", "apikey", "authorization", "bearer", "privatekey", "credential"].some(
    (stem) => normalized.includes(stem));
}

function redactDeep(value: unknown, depth = 0): { value: unknown; filtered: boolean } {
  if (typeof value === "string") {
    const { text, changed } = redactInline(clean(value));
    return { value: text, filtered: changed };
  }
  if (value === null || typeof value !== "object") return { value, filtered: false };
  if (depth > 8) return { value: "[已隐藏]", filtered: true };
  if (Array.isArray(value)) {
    let filtered = false;
    const out: unknown[] = [];
    for (const item of value) {
      const r = redactDeep(item, depth + 1);
      if (r.filtered) filtered = true;
      out.push(r.value);
    }
    return { value: out, filtered };
  }
  let filtered = false;
  const entries: [string, unknown][] = [];
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveKey(key)) {
      filtered = true;
      entries.push([key, "[已隐藏]"]);
      continue;
    }
    const r = redactDeep(item, depth + 1);
    if (r.filtered) filtered = true;
    entries.push([key, r.value]);
  }
  return { value: Object.fromEntries(entries), filtered };
}

function preview(row: WireObject): WireObject {
  const small = pick(row, ["role", "timestamp", "toolName", "toolCallId", "isError", "stopReason", "truncated"]);
  small.truncated = true;
  for (const key of Object.keys(small)) {
    const value = small[key];
    if (typeof value === "string") small[key] = short(value, 256);
  }
  if (typeof row.content === "string") small.content = short(row.content, PREVIEW_UNITS);
  else if (Array.isArray(row.content)) {
    const blocks: WireObject[] = [];
    for (const block of row.content.slice(0, 12) as WireObject[]) {
      if (typeof block.text === "string") blocks.push({ type: "text", text: short(block.text, Math.floor(PREVIEW_UNITS / 4)) });
      else if (block.type === "toolCall" && typeof block.id === "string" && typeof block.name === "string") {
        blocks.push({ type: "toolCall", id: short(block.id, 256), name: short(block.name, 256) });
      }
    }
    small.content = blocks;
  }
  return small;
}

/**
 * Project one raw journal message to the shared Transcript wire shape.
 * Only user/assistant/toolResult/bashExecution survive (via transcriptMessage);
 * system/developer leaves, custom entries, thinking blocks, raw provider/
 * diagnostics fields (provider/model/errorMessage/usage/details) are never
 * emitted. Text and tool arguments pass the same inline redaction as the
 * flattened task-output path, and oversized rows shrink to a truncated preview.
 * Returns row undefined for non-visible or emptied messages.
 */
export function projectChildMessage(value: unknown): { row?: WireObject; filtered: boolean } {
  const raw = record(value);
  if (raw.role !== "user" && raw.role !== "assistant" && raw.role !== "toolResult" && raw.role !== "bashExecution") {
    return { filtered: false };
  }
  const base = transcriptMessage(value, false);
  if (!base) return { filtered: false };
  let filtered = false;
  const row: WireObject = { ...base };
  for (const key of ["provider", "model", "errorMessage", "usage", "customType", "details",
    "responseId", "api", "rawStopReason", "timing", "thinkingLevel", "clientMessageId"]) {
    if (row[key] !== undefined) filtered = true;
    delete row[key];
  }
  if (typeof row.stopReason === "string" && !["stop", "error", "aborted", "length"].includes(row.stopReason)) {
    delete row.stopReason;
    filtered = true;
  }
  if (typeof row.timestamp !== "number" || !Number.isFinite(row.timestamp)) delete row.timestamp;
  for (const key of ["isError", "cancelled"]) if (typeof row[key] !== "boolean") delete row[key];
  if (typeof row.content === "string") {
    const redacted = redactInline(clean(row.content));
    if (redacted.changed) filtered = true;
    row.content = redacted.text;
  } else if (Array.isArray(row.content)) {
    const content: WireObject[] = [];
    for (const raw of row.content) {
      const block = record(raw);
      if (block.type === "text" && typeof block.text === "string") {
        const redacted = redactInline(clean(block.text));
        if (redacted.changed) filtered = true;
        if (redacted.text) content.push({ type: "text", text: redacted.text });
      } else if (block.type === "thinking") {
        filtered = true;
      } else if (block.type === "toolCall" && typeof block.id === "string" && typeof block.name === "string") {
        const id = clean(block.id).trim();
        const name = clean(block.name).trim();
        if (!id || !name) { filtered = true; continue; }
        const toolCall: WireObject = { type: "toolCall", id: id.slice(0, 1024), name: name.slice(0, 256) };
        if (block.arguments !== undefined) {
          let args: unknown;
          try { args = block.arguments; } catch { args = undefined; }
          const redacted = redactDeep(args);
          if (redacted.filtered) filtered = true;
          try {
            if (Buffer.byteLength(JSON.stringify(redacted.value), "utf8") <= 32 * 1024) {
              toolCall.arguments = redacted.value;
            } else filtered = true;
          } catch { filtered = true; }
        }
        content.push(toolCall);
      } else if (block.type === "image" && typeof block.mimeType === "string" &&
        ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(block.mimeType) &&
        typeof block.data === "string" && block.data.length <= INLINE_BYTES &&
        block.data.length >= 4 && block.data.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(block.data)) {
        content.push({ ...pick(block, ["type", "mimeType", "data"]),
          ...(typeof block.mediaId === "string" ? { mediaId: block.mediaId } : {}) });
      } else {
        filtered = true;
      }
    }
    row.content = content;
    if (content.length === 0) return { filtered };
  } else if (row.content !== undefined) {
    delete row.content;
    filtered = true;
  }
  for (const key of ["command", "output"]) {
    if (typeof row[key] === "string") {
      const redacted = redactInline(clean(row[key] as string));
      if (redacted.changed) filtered = true;
      row[key] = redacted.text;
    }
  }
  if (jsonBytes(row) > INLINE_BYTES) {
    return { row: preview(row), filtered: true };
  }
  return { row, filtered };
}

type NodeIdentity = Pick<BigIntStats, "dev" | "ino" | "birthtimeNs" | "uid" | "mode">;
type OpenedOwned = NodeIdentity & { readonly handle: FileHandle; readonly size: number };

function sameNode(a: NodeIdentity, b: NodeIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs &&
    a.uid === b.uid && a.mode === b.mode;
}

function ownedRegularFile(info: BigIntStats, cap: number): boolean {
  if (!info.isFile() || info.isSymbolicLink() || info.ino === 0n || info.nlink !== 1n) return false;
  if (process.getuid && (info.uid !== BigInt(process.getuid()) || info.mode & 0o077n)) return false;
  if (info.size < 0n || info.size > BigInt(cap)) return false;
  return true;
}

async function isSafeDir(path: string, platform: ChildJournalPlatform = defaultPlatform): Promise<boolean> {
  try {
    const before = await lstat(path, { bigint: true });
    if (!before.isDirectory() || before.isSymbolicLink() || before.ino === 0n) return false;
    if (process.getuid && (before.uid !== BigInt(process.getuid()) || before.mode & 0o077n)) return false;
    const canonical = await realpath(path);
    if (!samePath(canonical, path, platform)) return false;
    const after = await lstat(path, { bigint: true });
    return after.isDirectory() && !after.isSymbolicLink() && sameNode(before, after);
  } catch { return false; }
}

async function openOwned(path: string, cap: number,
  platform: ChildJournalPlatform = defaultPlatform): Promise<OpenedOwned | { missing: true } | { unsafe: true }> {
  let handle: FileHandle | undefined;
  try {
    const before = await lstat(path, { bigint: true });
    if (!ownedRegularFile(before, cap)) return { unsafe: true };
    const canonicalBefore = await realpath(path);
    if (!samePath(canonicalBefore, path, platform)) return { unsafe: true };
    handle = await open(path, readOpenFlags);
    const info = await handle.stat({ bigint: true });
    if (!ownedRegularFile(info, cap) || !sameNode(before, info) || info.size < before.size) {
      await handle.close().catch(() => undefined);
      return { unsafe: true };
    }
    if (process.platform === "linux") {
      const target = await realpath(`/proc/self/fd/${handle.fd}`).catch(() => undefined);
      if (target !== path) { await handle.close().catch(() => undefined); return { unsafe: true }; }
    }
    const [after, canonicalAfter] = await Promise.all([
      lstat(path, { bigint: true }).catch(() => undefined),
      realpath(path).catch(() => undefined),
    ]);
    if (!after || !canonicalAfter || !ownedRegularFile(after, cap) || !sameNode(info, after) ||
        !samePath(canonicalAfter, path, platform)) {
      await handle.close().catch(() => undefined);
      return { unsafe: true };
    }
    return {
      handle,
      size: Number(info.size),
      dev: info.dev,
      ino: info.ino,
      birthtimeNs: info.birthtimeNs,
      uid: info.uid,
      mode: info.mode,
    };
  } catch (error: unknown) {
    await handle?.close().catch(() => undefined);
    if (error instanceof Error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return { missing: true };
      if (code === "ELOOP" || code === "ENOTDIR" || code === "EISDIR") return { unsafe: true };
    }
    throw error;
  }
}

async function readAt(handle: FileHandle, offset: number, length: number): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, offset);
  return buffer.subarray(0, bytesRead);
}

type Input = {
  readonly taskDir: string | undefined;
  readonly cwd: string;
  readonly parentSessionId: string;
  readonly taskId: string;
  readonly taskStatus: string;
  readonly cursor?: string;
  readonly sign: (offset: number, identity: string) => string;
  readonly verifyWorkspace?: () => Promise<unknown>;
};

export async function readChildTranscriptPage(input: Input): Promise<ChildTranscriptPage | ChildTranscriptFailure> {
  const { parentSessionId, taskId, taskStatus, sign, taskDir } = input;
  const platform = defaultPlatform;
  const expectedCwd = resolveNativeAbsolutePath(input.cwd, platform);
  if (!expectedCwd || !TASK_ID.test(taskId) || !parentSessionId || parentSessionId.length > 256 ||
      parentSessionId.includes("/") || parentSessionId.includes("\\")) return malformed;
  if (input.verifyWorkspace) await input.verifyWorkspace();
  if (!taskDir) return structuredAbsent;
  const journalPath = resolveTaskJournalPath(taskDir, taskId, platform);
  if (!journalPath || !await isSafeDir(taskDir, platform)) return structuredAbsent;
  const journalOpened = await openOwned(journalPath, MAX_FILE_BYTES, platform);
  if ("missing" in journalOpened) return structuredAbsent;
  if ("unsafe" in journalOpened) return ownershipChanged;
  const { handle } = journalOpened;
  try {
    const snapshotSize = journalOpened.size;
    if (snapshotSize === 0) return malformed;
    const headerBytes = await readAt(handle, 0, Math.min(snapshotSize, HEADER_CAP));
    const newline = headerBytes.indexOf(0x0a);
    if (newline < 0) return malformed;
    const headerLine = headerBytes.subarray(0, newline);
    if (headerLine.length > HEADER_CAP) return malformed;
    let header: unknown;
    try { header = JSON.parse(headerLine.toString("utf8")); } catch { return malformed; }
    const headerRow = record(header);
    if (headerRow.type !== "session" || headerRow.version !== 3) return malformed;
    if (typeof headerRow.id !== "string" || !CHILD_ID.test(headerRow.id)) return ownershipChanged;
    if (typeof headerRow.cwd !== "string" || !samePath(headerRow.cwd, expectedCwd, platform)) return ownershipChanged;
    const spawnedBy = record(headerRow.spawnedBy);
    if (spawnedBy.parentSessionId !== parentSessionId || spawnedBy.taskId !== taskId) return ownershipChanged;
    if (spawnedBy.rootSessionId !== parentSessionId) return ownershipChanged;

    const headerHash = createHash("sha256").update(headerLine).digest("hex");
    const identity = `${journalOpened.dev}:${journalOpened.ino}:${journalOpened.birthtimeNs}:${headerHash}`;
    const headerEnd = newline + 1;

    let offset = headerEnd;
    if (input.cursor !== undefined) {
      const parsed = childTranscriptCursor.safeParse(input.cursor);
      if (!parsed.success) return stale;
      const [offsetText, sig] = parsed.data.split(".");
      const claimed = Number(offsetText);
      if (!Number.isSafeInteger(claimed) || claimed < headerEnd || claimed > snapshotSize) return stale;
      if (sig !== sign(claimed, identity)) return stale;
      if (claimed > headerEnd) {
        const prev = await readAt(handle, claimed - 1, 1);
        if (prev.length !== 1 || prev[0] !== 0x0a) return stale;
      }
      offset = claimed;
    }

    if (input.verifyWorkspace) await input.verifyWorkspace();

    const messages: WireObject[] = [];
    let filtered = false;
    let truncated = false;
    let bytesUsed = 0;
    let nextOffset = offset;
    let pos = offset;
    let pending = Buffer.alloc(0);
    let pendingOffset = offset;

    let scannedLines = 0;
    const scanLimitHit = () => (pos - offset) > CHILD_TRANSCRIPT_SCAN_BYTES || scannedLines >= CHILD_TRANSCRIPT_SCAN_LINES;
    while (messages.length < CHILD_TRANSCRIPT_PAGE_ROWS && (pending.length > 0 || pos < snapshotSize)) {
      if (!pending.includes(0x0a)) {
        if (pending.length > MAX_LINE_BYTES) {
          filtered = true;
          truncated = true;
          // Skip the remainder of this overlong line up to the next LF, bounded
          // to one max line plus one chunk; never buffer the whole file.
          pending = Buffer.alloc(0);
          let found = false;
          let skipBytes = 0;
          while (pos < snapshotSize && !found) {
            if (skipBytes > MAX_LINE_BYTES + READ_CHUNK) return malformed;
            if (scanLimitHit()) { nextOffset = pendingOffset; break; }
            const chunk = await readAt(handle, pos, Math.min(READ_CHUNK, snapshotSize - pos));
            pos += chunk.length;
            skipBytes += chunk.length;
            scannedLines += 1;
            const idx = chunk.indexOf(0x0a);
            if (idx >= 0) {
              pending = Buffer.from(chunk.subarray(idx + 1));
              pendingOffset = pos - pending.length;
              nextOffset = pendingOffset;
              found = true;
            }
          }
          if (scanLimitHit() && !found) { nextOffset = pendingOffset; break; }
          if (!found) { nextOffset = pendingOffset; break; }
          continue;
        }
        const chunk = await readAt(handle, pos, Math.min(READ_CHUNK, snapshotSize - pos));
        if (chunk.length === 0) break;
        pos += chunk.length;
        pending = Buffer.concat([pending, Buffer.from(chunk)]);
        if (!pending.includes(0x0a)) {
          if (pos >= snapshotSize) {
            // Trailing bytes without LF at EOF: an incomplete final record
            // from a growing or truncated writer. Do not consume it.
            if (pending.length > 0) truncated = true;
            break;
          }
          continue;
        }
      }
      // Independent scan bound: skipped lines count toward bytes/lines even
      // though they produce no visible row.
      if (scannedLines >= CHILD_TRANSCRIPT_SCAN_LINES || nextOffset - offset > CHILD_TRANSCRIPT_SCAN_BYTES) {
        nextOffset = pendingOffset;
        break;
      }
      const idx = pending.indexOf(0x0a);
      const lineStart = pendingOffset;
      scannedLines += 1;
      const lineBytes = pending.subarray(0, idx);
      pending = Buffer.from(pending.subarray(idx + 1));
      pendingOffset = lineStart + idx + 1;
      const lineEnd = pendingOffset; // after LF
      nextOffset = lineEnd;
      if (lineBytes.length === 0 || lineBytes.toString("utf8").trim().length === 0) continue;
      if (lineBytes.length > MAX_LINE_BYTES) { filtered = true; truncated = true; continue; }
      let parsedLine: unknown;
      try {
        parsedLine = JSON.parse(lineBytes.toString("utf8"));
      } catch {
        filtered = true;
        continue;
      }
      const entry = record(parsedLine);
      if (entry.type === "overflow") { truncated = true; continue; }
      if (entry.type !== "message") continue;
      if (entry.filtered === true) filtered = true;
      const rawMessage = entry.message;
      const projected = projectChildMessage(rawMessage);
      if (projected.filtered) filtered = true;
      if (!projected.row) continue;
      const row = projected.row;
      if (projected.filtered && jsonBytes(row) <= INLINE_BYTES) {
        // preview already accounted
      }
      const cost = jsonBytes(row) + 1;
      if (messages.length > 0 && bytesUsed + cost > CHILD_TRANSCRIPT_PAGE_BYTES) {
        // Keep this line for the next page.
        nextOffset = lineStart;
        break;
      }
      messages.push(row);
      bytesUsed += cost;
      if (bytesUsed > CHILD_TRANSCRIPT_PAGE_BYTES) {
        // Single oversized row was previewed by projectChildMessage, but
        // re-check: never emit a page over budget.
        if (messages.length > 1) { messages.pop(); nextOffset = lineStart; }
      }
    }

    if (input.verifyWorkspace) await input.verifyWorkspace();
    // Re-verify generation after reading: replacement/truncation/relink invalidates.
    const after = await handle.stat({ bigint: true });
    if (!after.isFile() || after.nlink !== 1n || !sameNode(journalOpened, after) ||
        after.size < BigInt(snapshotSize)) {
      return stale;
    }
    if (process.platform === "linux") {
      const target = await realpath(`/proc/self/fd/${handle.fd}`).catch(() => undefined);
      if (target !== journalPath) return stale;
    }
    const [pathAfter, canonicalAfter] = await Promise.all([
      lstat(journalPath, { bigint: true }).catch(() => undefined),
      realpath(journalPath).catch(() => undefined),
    ]);
    if (!pathAfter || !canonicalAfter || !pathAfter.isFile() || pathAfter.isSymbolicLink() ||
        pathAfter.nlink !== 1n || !sameNode(journalOpened, pathAfter) ||
        !samePath(canonicalAfter, journalPath, platform)) {
      return stale;
    }

    let next: string | undefined;
    // Never emit a no-progress cursor: an unfinished trailing line at EOF
    // has no line boundary to resume from, so truncated-with-no-next forces
    // a reload instead of spinning on the same offset. A scan-bound stop
    // still emits next because nextOffset advanced past skipped lines.
    if (nextOffset > offset && nextOffset < snapshotSize) {
      next = `${nextOffset}.${sign(nextOffset, identity)}`;
    } else if (nextOffset >= snapshotSize) {
      next = undefined;
    } else {
      truncated = true;
    }
    return {
      status: "ok" as const,
      taskStatus,
      source: "journal" as const,
      messages,
      // Unlike next, a tail is a checkpoint for a future append, never an immediate page.
      ...(next === undefined ? { tail: `${nextOffset}.${sign(nextOffset, identity)}` } : { next }),
      filtered,
      truncated,
      coverage: "full" as const,
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}
