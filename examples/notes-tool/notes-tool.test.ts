import { afterEach, expect, test } from "vitest";
// vitest.config.ts maps the example's "@tik-choco/mistlib-mcp/mcp" import to these same sources.
import { DEFINITION_DIGEST_META, McpServer, definitionDigest, type McpTransport } from "../../src/mcp/index.js";
import { RPC_CODES, canonicalBytes, parseJson, type JsonObject } from "../../src/wire/index.js";
import { NoteStore, describeNoteEdit, noteConfirm, registerNoteTools, type Ask } from "./notes-tool.js";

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

/** Records each confirmation text; `answer` decides (and may change the store meanwhile). */
async function connect(answer: (text: string) => boolean | Promise<boolean> = () => true) {
  const store = new NoteStore();
  store.add({ id: "shopping", title: "Shopping list", body: "Milk\nEggs", editors: ["alice"] });
  const shown: string[] = [];
  const ask: Ask = (text) => { shown.push(text); return answer(text); };
  const transport = new MemoryTransport();
  const user = () => "alice";
  const server = new McpServer({ namespace: "example-notes", transport, confirm: noteConfirm(store, user, ask) });
  servers.push(server);
  registerNoteTools(server, store, user);
  await transport.request(0, "initialize",
    { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "gateway", version: "1" } });
  transport.notify("notifications/initialized");
  const tools = ((await transport.request(1, "tools/list")).result as JsonObject).tools as JsonObject[];
  const tool = (name: string) => tools.find(t => t.name === name)!;
  return { store, shown, server, transport, tool };
}

/** tools/call params as the gateway sends them: bound to the definition it listed and approved. */
function call(tool: JsonObject, args: JsonObject): JsonObject {
  const { name, ...definition } = tool;
  return { name, arguments: args,
    _meta: { [DEFINITION_DIGEST_META]: definitionDigest(name as string, definition as never) } };
}

const edit = { id: "shopping", version: 1, body: "Milk\nEggs\nBread" };

test("the confirmation names the note and shows its content before and after", async () => {
  const { store, shown, transport, tool } = await connect();
  expect((tool("edit_note").annotations as JsonObject).destructiveHint).toBe(false);

  const response = await transport.request(2, "tools/call", call(tool("edit_note"), edit));
  expect(shown).toEqual([
    "Edit note: “Shopping list”\n\nBefore:\nMilk\nEggs\n\nAfter:\nMilk\nEggs\nBread",
  ]);
  expect((response.result as JsonObject).isError).toBeUndefined();
  expect(store.get("shopping")).toMatchObject({ body: "Milk\nEggs\nBread", version: 2 });
});

test("confirmation text is available in Japanese and Chinese", () => {
  const note = { title: "買い物", body: "" };
  expect(describeNoteEdit(note, "牛乳", "ja-JP")).toBe("ノートを編集：「買い物」\n\n変更前：\n（空）\n\n変更後：\n牛乳");
  expect(describeNoteEdit(note, "牛奶", "zh")).toBe("编辑笔记：“買い物”\n\n修改前：\n（空）\n\n修改后：\n牛奶");
});

test("a denied edit is not saved", async () => {
  const { store, shown, transport, tool } = await connect(() => false);
  const response = await transport.request(2, "tools/call", call(tool("edit_note"), edit));
  expect(shown).toHaveLength(1);
  expect((response.error as JsonObject).code).toBe(RPC_CODES.DENIED);
  expect(store.get("shopping")).toMatchObject({ body: "Milk\nEggs", version: 1 });
});

test("an edit is not saved if the note changed while the confirmation was open", async () => {
  const { store, transport, tool } = await connect(() => {
    store.update("shopping", "Milk"); // someone else saves first
    return true;
  });
  const response = await transport.request(2, "tools/call", call(tool("edit_note"), edit));
  const result = response.result as JsonObject;
  expect(result.isError).toBe(true);
  expect(result.content).toEqual([{ type: "text",
    text: "The note changed (now version 2). Nothing was saved. Read it again and retry." }]);
  expect(store.get("shopping")).toMatchObject({ body: "Milk", version: 2 });
});

test("an edit is not saved if access was removed while the confirmation was open", async () => {
  const { store, transport, tool } = await connect(() => { store.revoke("alice", "shopping"); return true; });
  const response = await transport.request(2, "tools/call", call(tool("edit_note"), edit));
  expect((response.result as JsonObject).isError).toBe(true);
  expect(store.get("shopping")).toMatchObject({ body: "Milk\nEggs", version: 1 });
});

test("an outdated version or an inaccessible note is refused without asking", async () => {
  const { store, shown, transport, tool } = await connect();
  store.update("shopping", "Milk");
  const stale = await transport.request(2, "tools/call", call(tool("edit_note"), edit));
  expect((stale.error as JsonObject).code).toBe(RPC_CODES.DENIED);
  store.revoke("alice", "shopping");
  const denied = await transport.request(3, "tools/call", call(tool("edit_note"), { ...edit, version: 2 }));
  expect((denied.error as JsonObject).code).toBe(RPC_CODES.DENIED);
  expect(shown).toEqual([]);
  expect(store.get("shopping")).toMatchObject({ body: "Milk", version: 2 });
});

test("an edit against a tool definition that changed after listing is refused", async () => {
  const { store, shown, transport, tool } = await connect();
  const outdated = { ...tool("edit_note"), description: "An older description" };
  const response = await transport.request(2, "tools/call", call(outdated, edit));
  expect((response.error as JsonObject).code).toBe(RPC_CODES.INVALID_PARAMS);
  expect(shown).toEqual([]);
  expect(store.get("shopping")).toMatchObject({ body: "Milk\nEggs", version: 1 });
});

test("edit_note cannot be registered on a server without a confirmation hook", () => {
  const server = new McpServer({ namespace: "example-notes", transport: new MemoryTransport() });
  servers.push(server);
  expect(() => registerNoteTools(server, new NoteStore(), () => "alice")).toThrow("Confirmation hook required");
});

test("get_note returns the version to edit and hides notes the user cannot edit", async () => {
  const { store, transport, tool } = await connect();
  const read = await transport.request(2, "tools/call", call(tool("get_note"), { id: "shopping" }));
  expect((read.result as JsonObject).structuredContent)
    .toEqual({ id: "shopping", title: "Shopping list", body: "Milk\nEggs", version: 1 });
  store.revoke("alice", "shopping");
  const hidden = await transport.request(3, "tools/call", call(tool("get_note"), { id: "shopping" }));
  expect((hidden.result as JsonObject).isError).toBe(true);
});
