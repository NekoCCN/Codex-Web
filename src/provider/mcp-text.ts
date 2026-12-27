import { array, record, WebError, type WireObject } from "../protocol.ts";
import { str } from "./projection.ts";
import type { Rpc } from "./rpc.ts";

const limit = 32 * 1024;
const textType = (type: unknown) => ["text/plain", "text/markdown"].includes(str(type));
const sensitive = /(?:credential|password|passwd|secret|private[-_ ]?key|api[-_ ]?key|token|cookie|authorization|bearer|session[-_ ]?id|client[-_ ]?id|BEGIN [A-Z ]{1,60}KEY|id_(?:rsa|ed25519)|\b(?:sk-|pk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]{6,}|eyJ[\w-]{6,}\.|basic\s+[a-z0-9+/]{8,}|[a-z0-9_+/=-]{36,}|\b[\w.-]{1,128}@[\w.-]{1,128}\.\w+|(?:^|[\\/])\.(?:env|ssh|aws|codex)|(?:^|\s)(?:\/(?:home|tmp|Users|root|etc|var|opt)\/|[a-z]:\\)|密钥|令牌|密码|凭据)/iu;
const sensitiveName = /(?:^|[^a-z0-9])(?:env|key|config|ssh|private|oauth|auth|sessions?|history|profiles?|keychain|login|backup)(?:$|[^a-z0-9])/iu;
const unsupported = () => new WebError(409, "mcp_resource_unavailable", "资源已变化、包含敏感内容或超出纯文本预览范围。");
type Access = { id: string; enabled: boolean; canPreview?: boolean };

// Only custom, server-issued resource identifiers. Never forward filesystem
// locations, web URLs, templates, credentials, parameters or encoded paths.
function eligibleUri(uri: string) {
  const match = /^([a-z][a-z0-9-]{1,30}):\/\/[a-z0-9][a-z0-9-]{0,62}(?:\/[a-z0-9][a-z0-9._-]{0,63}){0,8}$/i.exec(uri);
  return !!match && !/^(?:file|http[s]?|ftp[s]?|sftp|git|ssh|data|blob|javascript|ws[s]?|smb|content|mailto|postgres(?:ql)?|mysql|redis|sqlite|ui)$/iu.test(match[1]) &&
    !uri.includes("..") && !sensitive.test(uri) && !sensitiveName.test(uri);
}

export function resourceHandle(server: WireObject, access: Access | undefined, item: WireObject, sign: (data: unknown) => string) {
  if (!access?.enabled || !access.canPreview || server.name === "codex_apps" || server.runtimeStatus !== "connected" ||
      server.authStatus !== "unsupported" || !record(server.serverCapabilities).resources || server.toolsError != null) return;
  const name = str(item.name), uri = str(item.uri);
  if (!name || name !== name.trim() || name.length > 160 || /[\p{Cc}\p{Cf}]/u.test(name) || !textType(item.mimeType) ||
      item._meta != null || item.annotations != null || !eligibleUri(uri) || [name, item.title, item.description].some(value =>
        str(value).length > 1024 || sensitive.test(str(value).normalize("NFKC")) || sensitiveName.test(str(value)))) return;
  if (item.size != null && (typeof item.size !== "number" || !Number.isSafeInteger(item.size) || item.size < 1 || item.size > limit)) return;
  const rows = array(server.resources);
  if (rows.length > 1024 || rows.filter(other => record(other).uri === uri ||
    str(record(other).name).toLowerCase() === name.toLowerCase()).length !== 1) return;
  return sign(["mcp-text", access.id, server.serverInfo, name, uri, item.mimeType, item.size, item.title, item.description]);
}

export async function readResourceText(rpc: Rpc, threadId: string, server: WireObject, item: WireObject) {
  if (rpc.socket || !threadId || !eligibleUri(str(item.uri)) || !textType(item.mimeType)) throw unsupported();
  const response = await rpc.request("mcpServer/resource/read", {
    threadId, server: server.name, environmentId: server.environmentId, uri: item.uri,
  }, 10_000).catch(() => { throw unsupported(); });
  const values = array(response.contents);
  const row = record(values[0]);
  const text = str(row.text);
  // Reject the entire response. Never truncate and expose a prefix, serialize
  // server metadata, follow a different URI, or decode a binary attachment.
  if (response.originCallId !== null || values.length !== 1 || row.uri !== item.uri || row.mimeType !== item.mimeType ||
      Object.keys(row).some(key => !["uri", "mimeType", "text"].includes(key)) || !text || text.length > limit ||
      Buffer.byteLength(text) > limit || item.size != null && item.size !== Buffer.byteLength(text) ||
      !text.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Cf}\p{Cs}]/u.test(text) ||
      sensitive.test(text.normalize("NFKC")) || /(?:\w{1,32}:\/\/|data:|javascript:|[a-z0-9._-]{2,72}\s*=\s*["']?[a-z0-9+/_.-]{10,})/iu.test(text)) throw unsupported();
  return { text };
}
