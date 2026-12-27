import { appendFile } from "node:fs/promises";
import { join } from "node:path";

const log = process.argv[2];
if (!process.env.HOME?.includes("codex-web-native-") || log !== join(process.env.HOME, "preview-reads.log")) throw Error("Missing test profile");
const uri = (name: string) => "manual://guides/" + name;
const resource = (name: string) => ({ name, uri: uri(name), mimeType: "text/plain" });
const listed = ["intro", "changed", "attachment", "oversize", "sensitive", "redirected", "multiple", "format",
  "escape", "mixed", "binary", "unlisted", "large"].map(resource);
const text = "Notes <b>plain</b>\n# Local manual 你好";
for await (const line of console) {
  const { method, params, id } = JSON.parse(line);
  if (id === undefined) continue;
  const send = (result: object) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  switch (method) {
    case "initialize": send({ protocolVersion: params.protocolVersion, capabilities: { tools: {}, resources: {} },
      serverInfo: { name: "local-docs", version: "1.0" } }); break;
    case "tools/list": send({ tools: [] }); break;
    case "resources/list": send({ resources: listed.map(row => row.name === "binary" ? { ...row, mimeType: "image/png" }
      : row.name === "unlisted" ? { ...row, uri: "file:///outside" }
        : row.name === "large" ? { ...row, size: 33000 } : row) }); break;
    case "resources/templates/list":
      send({ resourceTemplates: [{ name: "Section", uriTemplate: "manual://guides/{id}", mimeType: "text/plain" }] }); break;
    case "resources/read": {
      await appendFile(log, params.uri + "\n");
      const item = { uri: params.uri, mimeType: "text/plain", text };
      const name = String(params.uri).split("/").at(-1);
      const contents = name === "attachment" ? [{ uri: item.uri, mimeType: item.mimeType, blob: "SGVsbG8=" }]
        : name === "oversize" ? [{ ...item, text: "长".repeat(11000) }]
          : name === "sensitive" ? [{ ...item, text: "Authorization: Bearer PRIVATE_FIXTURE" }]
            : name === "redirected" ? [{ ...item, uri: uri("different") }]
              : name === "multiple" ? [item, item]
                : name === "format" ? [{ ...item, mimeType: "text/html" }]
                  : name === "escape" ? [{ ...item, text: "a\u001bb" }]
                    : name === "mixed" ? [{ ...item, _meta: { credential: "PRIVATE_FIXTURE" } }]
                      : [item];
      send({ contents }); break;
    }
    default: console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method" } }));
  }
}
