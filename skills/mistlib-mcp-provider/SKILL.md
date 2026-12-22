---
name: mistlib-mcp-provider
description: Publish a browser app's own functions as MCP tools to the mistl gateway with @tik-choco/mistlib-mcp, and verify them without a gateway, browser or pairing code. Use when asked to add MCP tools, mistl integration or pairing to a web app that uses mistseed, or to debug why a mistlib-mcp tool call is rejected.
---

# mistlib-mcp: publish app tools to mistl

The SDK turns functions of an open browser app into MCP tools that mistl forwards to MCP clients.
The app keeps its data, its access checks and its confirmation UI. Version facts are for 0.3.0;
the source of truth is the [README](../../README.md) of the version you install.

## 1. Check the fit and pin the version

- Fits: a browser app that already runs (or can run) a mistseed shared node and should expose
  its features to an agent through mistl.
- Does not fit: an MCP client, a Node.js MCP server, or plain peer-to-peer messaging (use MistLib).
- Install `npm install --save-exact @tik-choco/mistlib-mcp@0.3.0 @tik-choco/mistseed`. If
  `npm view @tik-choco/mistlib-mcp version` is older than 0.3.0, the UI helpers
  (`statusMessage`, `watchConnectionHint`, `pairingErrorMessage`, `confirmSummary`) and
  `provider.access()` do not exist yet. Do not use `@latest` in code you hand over.

## 2. Write the tools

Start from an example rather than from scratch:

- Read-only: [books-tool.ts](../../examples/books-tool/books-tool.ts).
- Confirmed write: [notes-tool.ts](../../examples/notes-tool/notes-tool.ts).

Rules the SDK enforces, and that cause most rejected calls:

- `inputSchema` must have `type: "object"` at the root, be at most 16 KiB, and must not use
  `$ref`, `$dynamicRef`, `$id`, `$anchor`, `pattern`, `patternProperties` or `format`. Ajv strict
  mode also rejects unknown keywords. Ajv compiles at runtime, so the page CSP must allow it.
- Risk comes from annotations: `readOnlyHint: true` is read; `destructiveHint: false` is write;
  missing hints mean destructive. Set the hints explicitly.
- A write or destructive tool needs a `confirm` callback. On `createProvider` it is registered but
  every call is denied without one; on `McpServer.registerTool` it throws.
- In handlers, check `signal`, enforce the app's own authorization, and revalidate state right
  before committing. Confirmation does not replace these checks.

## 3. Verify headlessly

Done means a test called each tool through `tools/list` and `tools/call` and checked the result,
not that the code compiles.

1. Register the tools on an `McpServer` from `@tik-choco/mistlib-mcp/mcp` with an in-memory
   `McpTransport`. Copy `MemoryTransport` and the `connect` and `call` helpers from
   [books-tool.test.ts](../../examples/books-tool/books-tool.test.ts). The `call` helper adds the
   definition digest that every `tools/call` must carry.
2. Assert that `tools/list` shows the expected names and annotations, that valid arguments
   return the expected `content` or `structuredContent`, and that arguments outside the schema
   return a JSON-RPC `error`.
3. For write tools, pass a `confirm` that returns `false` and assert that nothing changed, then
   one that returns `true`. The [notes-tool test](../../examples/notes-tool/notes-tool.test.ts)
   also covers state changing while the confirmation is open.
4. Run the test with the project's runner (this repository uses `npx vitest run`).

## 4. Connect the app (needs a person)

1. Create the provider with `createProvider({ namespace, title, transport: fromMistseed(node) })`
   and register the same tools on it. Wire the status label, connection hint and pairing form
   as in the README quick start. If publication is opt-in, save the user's choice and create the
   provider at app startup while it is on. Creating it only from an "Enable" button makes the user
   press it again after every reload, because the SDK reconnects only once the provider exists.
2. The user gets a one-time pairing code from their mistl instance and enters it in the app.
   `provider.pair(code)` resolving means the pairing was saved; wait for status `connected`.
3. Ask the MCP client to call a read-only tool. An empty result is a success; an error or
   timeout is a failure. See the README pairing error table for recovery.

Tell the user which of these steps you could not run yourself. Do not report a pairing or a
call through mistl as verified unless it happened.
