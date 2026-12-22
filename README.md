[English](README.md) | [日本語](README.ja.md) | [简体中文](README.zh.md)

# @tik-choco/mistlib-mcp

Transport-independent TypeScript/ESM SDK for browser applications
that expose their own functions as MCP tools to mistl.
The package does not depend on mistlib or mistseed and creates no network node of its own. The `./mistseed` adapter only calls the shared-node functions you pass to `fromMistseed`, including `ensureNode()` to obtain that node.

For example, tc-books is a bookkeeping app with an MCP integration, so mistl can work with your ledger in tc-books.

Using an AI coding agent? Point it at [llms.txt](llms.txt) or install the [mistlib-mcp-provider skill](skills/mistlib-mcp-provider/SKILL.md). Both ship in the npm package. The skill covers writing tools and testing them without a gateway, a browser or a pairing code.

## Usage

Use the application's existing, configured mistseed shared node.

### Pair an app with mistl

Get a one-time pairing code from mistl and enter it in the app’s pairing form. Once the app is connected, mistl can use the tools the app publishes.

To try the flow offline, open the [pairing demo](examples/pairing.html) as described below and choose **Try successful pairing**. No real code is needed.

### Quick start

This creates a provider, shows its connection status, publishes one read-only tool, and pairs from your form with error handling. Call `pairFromUI(code)` when the user submits a pairing code.

Add three empty elements to the pairing UI: `<p id="mcp-status" role="status"></p>`, `<p id="mcp-connection-hint" role="status"></p>` and `<p id="mcp-pairing-error" role="alert"></p>`. After 30 seconds of continuous connecting, it asks users to check that mistl is open and both devices are online. The hint clears when the connection status changes. Call `disposePairingUI()` when removing the pairing UI.

```ts
import { createProvider, pairingErrorMessage, statusMessage, watchConnectionHint } from "@tik-choco/mistlib-mcp";
import { fromMistseed } from "@tik-choco/mistlib-mcp/mistseed";
import * as node from "@tik-choco/mistseed/node";

const lang = "en";
const statusLabel = document.querySelector("#mcp-status")!;
const connectionHint = document.querySelector("#mcp-connection-hint")!;
const pairingError = document.querySelector("#mcp-pairing-error")!;

const provider = createProvider({ namespace: "example-notes", title: "Notes", transport: fromMistseed(node) });
statusLabel.textContent = statusMessage(provider.status, lang);
const stopWatchingStatus = provider.onStatus((status) => { statusLabel.textContent = statusMessage(status, lang); });

const stopWatchingHint = watchConnectionHint(provider, {
  lang,
  onHint: (message) => { connectionHint.textContent = message; },
});

function disposePairingUI() {
  stopWatchingHint();
  stopWatchingStatus();
  connectionHint.textContent = "";
}

provider.registerTool("note.list", {
  inputSchema: { type: "object", additionalProperties: false },
  annotations: { readOnlyHint: true },
}, () => [{ title: "Shopping list" }]);

async function pairFromUI(code: string) {
  pairingError.textContent = "";
  try {
    await provider.pair(code);
  } catch (error) {
    pairingError.textContent = pairingErrorMessage(error, lang);
  }
}
```

#### Confirm a note rename

Set the provider’s `confirm` callback to show the summary before a write runs. In this example, renaming the sample note shows its ID (`shopping`) and the proposed title so the user can review both before approving.

```ts
import { createProvider } from "@tik-choco/mistlib-mcp";
import { confirmSummary } from "@tik-choco/mistlib-mcp/mcp";
import { fromMistseed } from "@tik-choco/mistlib-mcp/mistseed";
import * as node from "@tik-choco/mistseed/node";

const lang = "en";
const note = { id: "shopping", title: "Shopping list" };

const provider = createProvider({
  namespace: "example-notes",
  title: "Notes",
  transport: fromMistseed(node),
  confirm: (request) => !request.signal.aborted && window.confirm(confirmSummary(request, lang).text),
});

provider.registerTool("note.rename", {
  title: "Rename a note",
  inputSchema: {
    type: "object",
    properties: { id: { type: "string" }, title: { type: "string" } },
    required: ["id", "title"],
    additionalProperties: false,
  },
  annotations: { destructiveHint: false },
}, ({ id, title }, { signal }) => {
  signal.throwIfAborted();
  if (id !== note.id || typeof title !== "string") throw new Error("Invalid note or title");
  note.title = title;
  return note;
});
```

### First pairing and recovery

1. When the user enables MCP publication, save that choice in the app and create the provider. Read `provider.status` for the initial UI and subscribe with `provider.onStatus` for updates. If the state is `unpaired`, ask the user to get a one-time pairing code from mistl and enter it in the app’s pairing form. On submit, call `provider.pair(code)`.
2. Show “Connecting…” during `connecting`. A resolved `pair(code)` means the pairing was saved. Wait for `connected` before showing “Connected to mistl”.
3. Catch a rejected `pair(code)` and keep the form available. After a failure with nothing saved, the state is `unpaired` (the code format was rejected) or `error`.
4. With a saved pairing, creating the provider automatically starts reconnecting. The SDK cannot do this until the app creates the provider, so create it at app startup, not only from a button or the settings screen, whenever the saved choice is on. Clear the choice when the user turns publication off. Do not use the pairing itself as the choice: apps on the same origin share it. Use the same status display. An attempt that does not authenticate within 15 seconds moves to `error`, and the provider retries with backoff. If the saved pairing is no longer valid or the user wants to switch gateways, await `provider.unpair()` and repeat the first-pairing flow.

Use `pairingErrorMessage(error, lang)` to display the message below in English (`en`), Japanese (`ja`), or Chinese (`zh`). Unsupported languages use English. An expired or mismatched code can also surface as a timeout: `pair(code)` gives up after 120 seconds, or 15 seconds after a gateway answers, and that rejection has no error code. The SDK's own pairing flow does not reject with `EXPIRED`; that row applies when an error carrying that code reaches your app.

| Error code or failure | Message | Recovery step |
| --- | --- | --- |
| `INVALID_PAIRING_CODE` (invalid format) | Check the code you typed and try again. | Check the code against the one shown in mistl and re-enter it. The format check runs locally before any network request. |
| `EXPIRED` (expiry reported) | Pairing failed. Get a fresh code from mistl and try again. | Get a new pairing code from mistl and submit it promptly. |
| `AUTH_FAILED` (authentication mismatch) | Pairing failed. Get a fresh code from mistl and try again. | Get a fresh code from the intended mistl gateway and use it in the app. |
| Transport failure or timeout (code may vary) | Pairing failed. Get a fresh code from mistl and try again. | Check the network connection and make sure mistl is reachable, then retry with a fresh code. |

For a complete read-only tool, see the [book search example](examples/books-tool/books-tool.ts). It registers `search_books` over a small in-memory book list and returns matches such as *The Little Prince* with `toolResult`. Its test calls the tool through `tools/list` and `tools/call`.

Import `statusMessage` from the SDK to display connection status labels. Use `statusMessage(provider.status, lang)` for the initial label and pass each status from `provider.onStatus` to update it. Labels are available in English (`en`), Japanese (`ja`), and Chinese (`zh`). Unsupported languages use English. `statusMessage` and `pairingErrorMessage` also accept region-tagged codes such as `ja-JP`.

To run the [pairing example](examples/pairing.html), build the SDK with `npm run build` and serve the checkout over local HTTP. For example, run `python3 -m http.server --bind 127.0.0.1` from the checkout and open `http://127.0.0.1:8000/examples/pairing.html`. The demo simulates pairing locally.
The page opens in your browser's language (English, Japanese, or Chinese, falling back to English) and remembers the language you pick. You can also add `?lang=en`, `?lang=ja`, or `?lang=zh` to the local URL.
Choose **Try successful pairing** to see the simulated
connection move from Connecting to Connected without typing a code.
Use `DEMO-STALL` to see the recovery hint after 30 seconds. The demo keeps
the simulated pairing active while you wait. Choose **Simulate connection**
or **Unpair** to clear the hint. Add `?hintDelayMs=1000` to the local URL
(or append `&hintDelayMs=1000` if it already has a query string) to try the
same flow with a one-second delay.

Use `watchConnectionHint` to show a recovery hint after 30 seconds of continuous `connecting`. The watcher clears a displayed hint when the provider leaves `connecting` and keeps the saved pairing intact. An empty string clears the corresponding UI message. Call `stopWatching()` when the UI is removed. Its `lang` option takes exactly `en`, `ja` or `zh`; anything else, including `ja-JP`, uses English.

```js
import { watchConnectionHint, pairingErrorMessage } from "@tik-choco/mistlib-mcp";

function setupPairingUI(provider, showConnectionHint, showPairingError) {
  const stopWatching = watchConnectionHint(provider, { onHint: showConnectionHint });

  return {
    async pairFromUI(code) {
      showPairingError("");
      try {
        await provider.pair(code);
      } catch (error) {
        showPairingError(pairingErrorMessage(error, "en"));
      }
    },
    stopWatching,
  };
}
```

#### First read-only check

Once the example notes app shows “Connected to mistl” (`connected`), ask mistl “List my notes from the notes app.” This calls the read-only `note.list` tool registered below with empty arguments (`{}`).

If the app has notes, mistl should list them. A successful empty list (`[]`) means the app was read successfully and has no notes. If mistl reports an error or the request times out, the check failed.

```ts
import { createProvider } from "@tik-choco/mistlib-mcp";
import { fromMistseed } from "@tik-choco/mistlib-mcp/mistseed";
import * as node from "@tik-choco/mistseed/node";
import { listNotes, createNote } from "./notes.js";
const provider = createProvider({ namespace: "example-notes", title: "Notes",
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

The default storage is origin-scoped `localStorage`: one gateway pairing
shared across namespaces (key `mist-mcp:v1:pairing`), plus a saved approval
grant per namespace. The default Ed25519 provider leaf is a
non-extractable private WebCrypto key stored in IndexedDB (database
`mist-mcp-provider-v1`). The stored pairing includes the Noise static
private key and must be treated as private. Same-origin scripts share this
trust boundary. Web Locks hold one active connection per origin and
namespace; another provider for the same namespace waits in `connecting`.
Without Web Locks each provider runs independently, and the gateway must
reject duplicate live namespaces. `status` and `onStatus` expose state and,
when known, the SHA-256 gateway DID-key fingerprint. `dispose()` releases
the room and lock without forgetting the pairing, and the disposed provider
cannot be reused. `unpair()` forgets the pairing for the origin, deletes
this namespace's saved grant and stops publication; call it before
`dispose()`, because it does nothing afterwards.
Writes are denied by default: without a `confirm` option, `createProvider`
still registers write and destructive tools, but rejects every call to them.
Tool handlers must still enforce domain
authorization, check cancellation and revalidate state before committing.
To check what the gateway has approved for this namespace, call
`provider.access()` in `confirm` and in read handlers instead of reading the
storage keys above, which are internal and may change. It returns
`undefined` unless a pairing ticket is currently valid. Otherwise it returns
the gateway DID, the ticket, the current `catalogDigest` and `actions`:
the actions of the saved namespace grant when that grant is bound to the
ticket, unexpired and approved for the current catalog, or `[]`. Use
`actions` only to narrow what your app allows. The gateway verifies grant
signatures, revocation and its live policy, and your app still decides who
may change what.
If the gateway restarts with the same node ID, the provider ends the old
session as soon as the new `mcp.hello` arrives and reconnects. On
`pagehide` it sends `mcp.close` so the gateway frees the namespace before a
reloaded page connects, and it reconnects when the page is restored from the
back/forward cache.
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
missing hints) is destructive. `McpServer.registerTool` throws for a write
or destructive tool if the server has no `confirm`, which receives the
`risk`. Set
`destructiveHint: false` explicitly on non-destructive writes. A
`tools/call` must carry the listed definition's digest in
`_meta["mistl/definitionDigest"]` (see `definitionDigest`); the server
refuses to run a tool whose definition has since changed.

To show users what a call will do, pass the confirmation request to
`confirmSummary(request, lang)`. It returns the tool, its risk, the target
argument (such as `id` or `noteId`) and the other arguments being sent, plus
a ready-made `text`, for example
`window.confirm(confirmSummary(request, lang).text)`. Long values are
shortened. Labels are available in English (`en`), Japanese (`ja`), and
Chinese (`zh`); unsupported languages, including region-tagged codes such as
`ja-JP`, use English.

The SDK's checks cover tool risk and definitions; what a change means and
who may make it are up to your app. The [note editing
example](examples/notes-tool/notes-tool.ts) shows one way to handle this. Its
confirmation shows the note's title and its content before and after the
edit. `edit_note` takes the version returned by `get_note`. Right before
saving, the handler checks again that the user may still edit the note and
that it is still at the approved version. If either check fails, nothing is
saved. Its test covers a denied confirmation, a note changed or made
inaccessible while the confirmation is open, and a definition changed after
listing.

MCP server instances are scoped to one authenticated peer session. The
transport passes complete JSON-RPC UTF-8 bytes, not plaintext network
packets. Establish authorization and the secure channel before creating
the server; on disconnect dispose it and do not replay pending writes.
The daemon maps provider-local names to public names.

## Wire API

* `encodeWire` / `decodeWire` validate the versioned JSON envelope.
* `canonicalJson` / `canonicalBytes` produce deterministic JSON.
* `splitFrames` / `FrameReassembler` use an injected authenticated
  `FrameCipher`. A cipher must accept at least 12,431 bytes of plaintext
  (a 12 KiB JSON chunk plus a header of up to 143 bytes); the built-in Noise
  session cipher accepts up to 12,800 bytes
  ([secure channel v1](spec/secure-channel-v1.md)). Share a
  `ReassemblyBudget` between live peer sessions; call `expire()` periodically
  and `close()` when a session ends. `expire()` returns 1 when an incomplete
  message has exceeded its 10-second lifetime, which closes the reassembler,
  and 0 otherwise. After that, or after `accept()` throws, start a new
  session.
* `verifyTicket` / `verifyGrant` validate owner, instance, validity,
  epoch, revocation and signatures via a supplied Ed25519 verifier.
* `publicToolName` builds a `namespace__name` routing name and throws on
  invalid parts; `isPublicToolName` checks one.

See [wire v1](spec/wire-v1.md) for the contract and
[fixtures](vectors/wire-v1.json) for interoperability vectors.

The low-level `McpServer` does not authenticate by itself; `createProvider`
establishes the authenticated channel and manages lifecycle and leadership.
The gateway must enforce catalog approval and grant permissions, and the
application must enforce domain access controls. Confirmation does not
replace these controls. JSON Schema validation uses Ajv 2020-12 in strict mode.
An input schema must have `type: "object"` at the root, be at most 16 KiB and
not use `$ref`, `$dynamicRef`, `$id`, `$anchor`, `pattern`, `patternProperties`
or `format`. Ajv's runtime compilation requires a CSP that permits code
generation. There is no option to supply a precompiled validator, so tools
cannot be registered where the CSP forbids it.

## Changes

* 0.3.0: adds `confirmSummary`, `statusMessage`, `watchConnectionHint`, `pairingErrorMessage`, lenient pairing-code input (spaces, dashes, lowercase and look-alike characters) and `provider.access()`. The provider recovers immediately when a restarted gateway reuses its node ID and sends `mcp.close` on page unload. Wire-compatible with 0.2.0; no new pairing is needed. The helpers in this README need 0.3.0 or later; 0.2.0 does not include them.
* 0.2.0: reconnect uses `Noise_IK` and the provider ticket carries the provider's Noise key (`nk`), so a gateway restart no longer requires pairing again. Namespace approval grants are stored by the provider and presented on reconnect. Not wire-compatible with 0.1.0; pair again after upgrading. A saved pairing whose ticket has no `nk` puts the provider in `error`: call `unpair()` before pairing.

## Development

```sh
npm install
npm run test:all
npm run build
```

`npm run test:all` runs all Vitest suites, including secure-channel and
provider integration tests. For a quick check of the wire protocol and MCP
foundation, run `npm run test:quick`. `npm run test` also packs the
package and imports every export from the tarball, so run `npm run build`
first.

The release workflow requires the full suite to pass before publishing.
Its **Run all test suites** step shows the individual test results.
The checked-in npm configuration preserves the peer resolution used to
generate the lockfile.

Licensed under MPL-2.0.
