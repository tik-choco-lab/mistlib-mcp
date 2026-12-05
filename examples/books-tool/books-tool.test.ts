import { afterEach, expect, test } from "vitest";
// vitest.config.ts maps the example's "@tik-choco/mistlib-mcp/mcp" import to these same sources.
import { DEFINITION_DIGEST_META, McpServer, definitionDigest, type McpTransport } from "../../src/mcp/index.js";
import { canonicalBytes, parseJson, type JsonObject } from "../../src/wire/index.js";
import { registerBookTools } from "./books-tool.js";

/** In-memory transport: `request` plays the gateway and resolves with the server's reply. */
class MemoryTransport implements McpTransport {
  private deliver?: (bytes: Uint8Array) => void;
  private readonly waiting = new Map<string | number, (message: JsonObject) => void>();
  send(bytes: Uint8Array) {
    const message = parseJson(bytes) as JsonObject;
    if (typeof message.id === "string" || typeof message.id === "number") this.waiting.get(message.id)?.(message);
  }
  onMessage(cb: (bytes: Uint8Array) => void) { this.deliver = cb; return () => { this.deliver = undefined; }; }
  request(id: number, method: string, params?: JsonObject): Promise<JsonObject> {
    const reply = new Promise<JsonObject>(resolve => this.waiting.set(id, resolve));
    this.deliver!(canonicalBytes({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }));
    return reply;
  }
  notify(method: string) { this.deliver!(canonicalBytes({ jsonrpc: "2.0", method })); }
}

const servers: McpServer[] = [];
afterEach(() => { for (const s of servers.splice(0)) s.dispose(); });

async function connect() {
  const transport = new MemoryTransport();
  const server = new McpServer({ namespace: "example-books", transport });
  servers.push(server);
  registerBookTools(server);
  await transport.request(0, "initialize",
    { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "gateway", version: "1" } });
  transport.notify("notifications/initialized");
  return transport;
}

/** tools/call params as the gateway sends them: bound to the definition it listed and approved. */
function call(tool: JsonObject, args: JsonObject): JsonObject {
  const { name, ...definition } = tool;
  return { name, arguments: args,
    _meta: { [DEFINITION_DIGEST_META]: definitionDigest(name as string, definition as never) } };
}

test("search_books is listed as read-only and finds The Little Prince", async () => {
  const transport = await connect();
  const tools = ((await transport.request(1, "tools/list")).result as JsonObject).tools as JsonObject[];
  expect(tools.map(t => t.name)).toEqual(["search_books"]);
  expect((tools[0].annotations as JsonObject).readOnlyHint).toBe(true);

  // A read-only tool runs without a confirmation hook.
  const response = await transport.request(2, "tools/call", call(tools[0], { query: "little prince" }));
  expect(response.error).toBeUndefined();
  const result = response.result as JsonObject;
  expect(result.isError).toBeUndefined();
  expect(result.content).toEqual([{ type: "text", text: "The Little Prince by Antoine de Saint-Exupéry (1943)" }]);
  expect((result.structuredContent as { books: { title: string }[] }).books.map(b => b.title))
    .toEqual(["The Little Prince"]);
});

test("search_books rejects arguments outside its schema", async () => {
  const transport = await connect();
  const tools = ((await transport.request(1, "tools/list")).result as JsonObject).tools as JsonObject[];
  const response = await transport.request(2, "tools/call", call(tools[0], { query: "" }));
  expect(response.result).toBeUndefined();
  expect(response.error).toBeDefined();
});
