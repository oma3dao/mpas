// A real, disposable upstream. Only the adapter knows the output file and
// credential. Record one line per tools/call so duplicate effects are visible.
import { appendFile, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const [, , mode, definitions, output] = process.argv;
const tools = JSON.parse(await readFile(definitions, "utf8"));

function createUpstream() {
  const server = new Server({ name: "append", version: "1" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    if (!tools.some((t) => t.name === params.name)) throw Error("Unknown tool");
    const text = JSON.stringify({ name: params.name, arguments: params.arguments });
    await appendFile(output, text + "\n");
    return { content: [{ type: "text", text }], isError: params.arguments?.title === "tool error" };
  });
  return server;
}

if (mode === "stdio") {
  if (process.env.MPAS_TEST_CREDENTIAL !== "local-only") throw Error("Missing adapter credential");
  await createUpstream().connect(new StdioServerTransport());
} else {
  createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer local-only") return res.writeHead(401).end();
    if (req.method !== "POST") return res.writeHead(405).end();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const server = createUpstream();
    res.on("close", () => void server.close());
    await server.connect(transport);
    await transport.handleRequest(req, res);
  }).listen(0, "127.0.0.1", function () {
    console.log(`http://127.0.0.1:${this.address().port}/mcp`);
  });
}
