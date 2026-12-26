import { array, record, type WireObject } from "../protocol.ts";
import { historyRows } from "./history.ts";
import { str } from "./projection.ts";
import { invalidReply, type Rpc } from "./rpc.ts";

export async function searchThreads(rpc: Rpc, fields: WireObject) {
  const archived = fields.archived === true;
  const result = await rpc.request("thread/search", {
    searchTerm: fields.term, archived, limit: 50, cursor: fields.cursor,
    sourceKinds: ["cli", "vscode", "exec", "appServer"],
  });
  if (!Array.isArray(result.data) || result.data.length > 50) throw invalidReply();
  const rows = array(result.data).map(record).flatMap(match => {
    const row = historyRows([record(match.thread)], undefined, archived, false)[0];
    return row ? [{ ...row, snippet: str(match.snippet).replace(/[\p{Cc}\p{Cf}]+/gu, " ").slice(0, 320) }] : [];
  });
  return { rows, nextCursor: str(result.nextCursor) || undefined };
}

export async function searchFiles(rpc: Rpc, fields: WireObject) {
  const result = await rpc.request("fuzzyFileSearch", {
    query: fields.query, roots: [fields.cwd], cancellationToken: null,
  }, 10_000);
  if (!Array.isArray(result.files)) throw invalidReply();
  return { paths: result.files.slice(0, 80).map(record).filter(file => file.root === fields.cwd).map(file => str(file.path)) };
}
