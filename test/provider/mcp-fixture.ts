// Local, metadata-only MCP service. There is no implementation of tools/call.
for await (const line of console) {
  const { method, params, id } = JSON.parse(line);
  if (id === undefined) continue;
  const send = (result: object) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  switch (method) {
    case "initialize":
      send({ protocolVersion: params.protocolVersion, capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "metadata-test", version: "1.0" } });
      break;
    case "tools/list":
      send({ tools: [{ name: "lookup_demo", description: "Find a test record",
        inputSchema: { type: "object", properties: { query: { type: "string", default: "PRIVATE_FIXTURE_TEXT" } } } }] });
      break;
    case "resources/list":
      send({ resources: [{ name: "Demo data", mimeType: "text/plain", uri: "test://PRIVATE_FIXTURE_TEXT" }] });
      break;
    case "resources/templates/list":
      send({ resourceTemplates: [{ name: "Demo template", uriTemplate: "test://PRIVATE_FIXTURE_TEXT/{id}" }] });
      break;
    default: console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method" } }));
  }
}
export {};
