[English](README.md) | [日本語](README.ja.md) | [简体中文](README.zh.md)

# @tik-choco/mistlib-mcp

Transport-independent TypeScript/ESM SDK for browser applications
that expose their own functions as MCP tools to mistl.
The package does not depend on mistlib or create a network node.

If tc-books adds a mistl integration, you could ask mistl, “Find *The Little Prince* in tc-books.” tc-books would search its book collection, and mistl would show you the result.

## Usage

Use the application's existing, configured mistseed shared node.

### First pairing and recovery

1. When the user enables MCP publication, create the provider. Read `provider.status` for the initial UI and subscribe with `provider.onStatus` for updates. If the state is `unpaired`, ask the user to get a one-time pairing code from mistl and enter it in the app’s pairing form. On submit, call `provider.pair(code)`.
2. Show “Connecting…” during `connecting`. A resolved `pair(code)` means the pairing was saved. Wait for `connected` before showing “Connected to mistl”.
3. Catch a rejected `pair(code)` even if the state stays `unpaired`, and keep the form available. For `INVALID_PAIRING_CODE`, ask the user to check the code they typed. The format check runs locally before any network request. For other failures, ask the user to get a fresh code from mistl and try again.
4. With a saved pairing, creating the provider automatically starts reconnecting. Use the same status display. If the saved pairing is no longer valid or the user wants to switch gateways, await `provider.unpair()` and repeat the first-pairing flow.

To run the [offline pairing example](examples/pairing.html), open the HTML file
in your browser from a local checkout.
Choose a language on the page or add `?lang=en`, `?lang=ja`, or `?lang=zh` to the local file URL.
Choose **Try successful pairing** to see the simulated
connection move from Connecting to Connected without typing a code.
Use `DEMO-STALL` to see the recovery hint after 30 seconds. The demo keeps
the simulated pairing active while you wait. Choose **Simulate connection**
or **Unpair** to clear the hint. Add `?hintDelayMs=1000` to the local file URL
(or append `&hintDelayMs=1000` if it already has a query string) to try the
same flow with a one-second delay.

After 30 seconds of continuous `connecting`, show a hint and keep waiting with the saved pairing intact. Clear the hint when the provider leaves `connecting`. In this example, the app supplies separate UI callbacks for the connection hint and the pairing form error. An empty string clears the corresponding message. Call `stopWatching()` when the UI is removed.

```js
import { WIRE_CODES } from "@tik-choco/mistlib-mcp";

function setupPairingUI(provider, showConnectionHint, showPairingError) {
  let lastState;
  let timer;
  function update({ state }) {
    if (state === lastState) return;
    lastState = state;
    clearTimeout(timer);
    showConnectionHint("");
    if (state === "connecting") {
      timer = setTimeout(() => {
        showConnectionHint("Still connecting. Check that mistl is open and both devices are online, then keep waiting.");
      }, 30_000);
    }
  }

  const unsubscribe = provider.onStatus(update);
  update(provider.status);

  return {
    async pairFromUI(code) {
      showPairingError("");
      try {
        await provider.pair(code);
      } catch (error) {
        showPairingError(error?.code === WIRE_CODES.INVALID_PAIRING_CODE
          ? "Check the code you typed and try again."
          : "Pairing failed. Get a new code from mistl and try again.");
      }
    },
    stopWatching() {
      unsubscribe();
      clearTimeout(timer);
    },
  };
}
```

#### First read-only check

Once the app shows “Connected to mistl” (`connected`), ask mistl “List my notes from tc-note.” This uses the read-only `note.list` tool with empty arguments (`{}`).

If the app has notes, mistl should list them. A successful empty list (`[]`) means the app was read successfully and has no notes. If mistl reports an error or the request times out, the check failed.

```ts
import { createProvider } from "@tik-choco/mistlib-mcp";
import { fromMistseed } from "@tik-choco/mistlib-mcp/mistseed";
import * as node from "@tik-choco/mistseed/node";
import { listNotes, createNote } from "./notes.js";
const provider = createProvider({ namespace: "tc-note", title: "Notes",
  transport: fromMistseed(node),
  confirm: ({ name, arguments: args, signal }) => {
    if (signal.aborted || name !== "note.create" || typeof args.title !== "string") return false;
    return window.confirm(`Create a note with the title ${JSON.stringify(args.title)}?`);
  },
});
provider.registerTool("note.list", { inputSchema: { type: "object", additionalProperties: false },
  annotations: { readOnlyHint: true } }, () => listNotes());
provider.registerTool("note.create", { inputSchema: { type: "object", properties: { title: { type: "string" } },
  required: ["title"], additionalProperties: false } }, (args, { signal }) => createNote(String(args.title), signal));
const pairFromUI = (code: string) => provider.pair(code);
const forgetFromUI = () => provider.unpair();
const stopPublishing = () => provider.dispose();
```

The default storage is origin-scoped `localStorage` (one gateway pairing
shared across namespaces); the default Ed25519 provider leaf is a
non-extractable private WebCrypto key stored in IndexedDB. The stored
pairing includes the Noise static key material and must be treated as
private. Same-origin scripts share this trust boundary. Web Locks hold
one active connection per namespace; without Web Locks the provider runs
independently, and the gateway must reject duplicate live namespaces.
`status` and `onStatus` expose state and the SHA-256 gateway DID-key
fingerprint. `dispose()` releases the room and lock without forgetting
the pairing; `unpair()` forgets it for the origin and stops publication.
Writes are denied by default. Tool handlers must still enforce domain
authorization, check cancellation and revalidate state before committing.
See [provider runtime v1](spec/provider-runtime-v1.md) for the gateway
handshake and control payload contract.

## Low-level MCP server

```ts
import { McpServer, type McpTransport } from "@tik-choco/mistlib-mcp";

// Supply a directed, authenticated session transport for one peer.
declare const transport: McpTransport;
const server = new McpServer({
  namespace: "notes",
  transport,
  confirm: async ({ name, arguments: args, signal }) => {
    // Replace with a user-visible application confirmation; fail closed.
    return !signal.aborted && window.confirm(`${name}: ${JSON.stringify(args)}`);
  },
});

const unregister = server.registerTool("get", {
  title: "Get a note",
  description: "Fetch a note the current user can access.",
  inputSchema: {
    type: "object",
    properties: { id: { type: "string" } },
    required: ["id"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true },
}, async (args, { signal }) => {
  signal.throwIfAborted();
  // Perform your application's own ACL checks and read the data here.
  return { id: args.id };
});

// On removal or session shutdown:
unregister();
server.dispose();
```

Each tool's risk follows `toolRisk(annotations)`: `readOnlyHint: true` is
read; otherwise `destructiveHint: false` is write; anything else (including
missing hints) is destructive. Write and destructive tools cannot be
registered without `confirm`, which receives the `risk`. Set
`destructiveHint: false` explicitly on non-destructive writes. A
`tools/call` must carry the listed definition's digest in
`_meta["mistl/definitionDigest"]` (see `definitionDigest`); the server
refuses to run a tool whose definition has since changed.

MCP server instances are scoped to one authenticated peer session. The
transport passes complete JSON-RPC UTF-8 bytes, not plaintext network
packets. Establish authorization and the secure channel before creating
the server; on disconnect dispose it and do not replay pending writes.
The daemon maps provider-local names to public names.

## Wire API

* `encodeWire` / `decodeWire` validate the versioned JSON envelope.
* `canonicalJson` / `canonicalBytes` produce deterministic JSON.
* `splitFrames` / `FrameReassembler` use an injected authenticated
  `FrameCipher`. The maximum cipher plaintext is 12,431 bytes (a 12 KiB
  JSON chunk plus its authenticated header). Share a `ReassemblyBudget` between live peer sessions;
  call `expire()` periodically (it returns the number of discarded records)
  and `close()` when a session ends. Renew an ordered cipher session
  if an incomplete record expires and synchronization is uncertain.
* `verifyTicket` / `verifyGrant` validate owner, instance, validity,
  epoch, revocation and signatures via a supplied Ed25519 verifier.
* `publicToolName` / `isPublicToolName` validate namespace routing names.

See [wire v1](spec/wire-v1.md) for the contract and
[fixtures](vectors/wire-v1.json) for interoperability vectors.

The low-level `McpServer` does not authenticate by itself; `createProvider`
establishes the authenticated channel and manages lifecycle and leadership.
The gateway must enforce catalog approval and grant permissions, and the
application must enforce domain access controls. Confirmation does not
replace these controls. JSON Schema validation uses Ajv 2020-12, with a restricted
schema subset (no references, IDs, anchors, patterns or formats).
Ajv's runtime compilation requires a CSP that permits code generation;
applications with stricter CSP need a compatible precompiled validator.

## Changes

* 0.2.0: reconnect uses `Noise_IK` and the provider ticket carries the provider's Noise key (`nk`), so a gateway restart no longer requires pairing again. Namespace approval grants are stored by the provider and presented on reconnect. Not wire-compatible with 0.1.0; pair again after upgrading.

## Development

```sh
npm install
npm run test:all
npm run build
```

`npm run test:all` runs all Vitest suites, including secure-channel and
provider integration tests. For a quick check of the wire protocol and MCP
foundation, run `npm run test:quick`.

The release workflow requires the full suite to pass before publishing.
Its **Run all test suites** step shows the individual test results.
The checked-in npm configuration preserves the peer resolution used to
generate the lockfile.

Licensed under MPL-2.0.
