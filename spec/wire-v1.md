# mistl MCP provider wire protocol, version 1

## 1. Scope and roles

A gateway is an MCP client; a browser provider is an MCP server. The
transport delivers reliable, directed raw bytes within a room. Room
membership and the transport's claimed sender are not authentication.
Only public hello messages may be broadcast. Tool definitions, RPC
arguments/results, tickets and grants MUST be sent only over an
authenticated confidential channel. Do not auto-retry an operation whose
execution outcome is unknown.

The internal application protocol is [MCP 2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25).
No application-specific RPC envelope or batch is defined.

## 2. JSON and primitive encodings

Each transport record is exactly one UTF-8 JSON object with no BOM.
Reject malformed UTF-8, duplicate object member names (including escaped
equivalents), non-finite numbers, unpaired UTF-16 surrogates and nesting
deeper than 32 (root at depth zero). Reject unknown envelope versions,
types, missing required fields and extra envelope fields. Fields are
case-sensitive.

Canonical JSON follows RFC 8785 (JCS) for this restricted JSON domain:
serialize finite IEEE 754 binary64 numbers using ECMAScript JSON number
serialization (including zero for negative zero); serialize strings with
ECMAScript JSON escaping; do not normalize Unicode; preserve array order;
sort object keys by ascending UTF-16 code units, recursively; emit no
insignificant whitespace. Canonical bytes are the UTF-8 encoding of this
string, without BOM or trailing newline. Incoming JSON need not already
be canonical. Integer fields MUST be nonnegative safe integers (0 through
2^53−1), unless a smaller range is stated.

* 128-bit identifiers: exactly 32 lowercase hexadecimal digits, generated
  from independent cryptographic randomness.
* Opaque identifiers (DID, instance): nonempty strings of at most 512
  UTF-16 code units, with no whitespace or ASCII control character.
  Authentication MUST match the expected pinned DID and instance, not merely
  parse these strings.
* Binary values: RFC 4648 URL-safe base64 without padding, with zero unused
  bits; reject noncanonical encodings.
* SHA-256 digests: exactly 64 lowercase hex digits.

## 3. Control envelopes

Every envelope has `v:1` and a discriminator `type`. The shapes below
are exhaustive; illustrative strings are not literal identifiers.

```json
{
  "v": 1, "type": "mcp.hello",
  "gatewayDid": "did:example:gateway", "instance": "stable",
  "bootNonce": "00112233445566778899aabbccddeeff",
  "mcpVersions": ["2025-11-25"],
  "limits": {"chunkSize":12288,"messageSize":524288,"maxChunks":43,"frameSize":18432}
}
```

`bootNonce` is a fresh 128-bit identifier on each gateway boot.
`mcpVersions` contains 1–8 distinct version strings in YYYY-MM-DD form.
All limit values are positive integers, no larger than the defaults in
§5, and messageSize MUST NOT exceed chunkSize × maxChunks. The hello is
an unauthenticated hint, carries no namespace, and grants no authority.
Use effective limits agreed by the authenticated endpoints, no larger
than either party's supported limits.

Pairing and authentication messages all have the following outer shape:

```json
{"v":1,"type":"mcp.pair.challenge","sid":"00112233445566778899aabbccddeeff","data":"AA"}
```

| Type | Purpose |
| --- | --- |
| mcp.pair.challenge | Begin pairing exchange |
| mcp.pair.proof | Continue pairing exchange |
| mcp.pair.grant | Complete pairing, with credentials only in protected payload |
| mcp.auth.challenge | Begin reconnect authentication |
| mcp.auth.proof | Continue authentication |
| mcp.auth.grant | Protected credential presentation/issuance |
| mcp.auth.accept | Complete authentication |
| mcp.close | Terminate authenticated session, best effort |

`sid` is a 128-bit exchange/session identifier. `data` is nonempty
canonical base64url of opaque channel-protocol bytes. Pairing and
authentication envelopes MUST be directed. The pairing lifetime is at
most 120 seconds and single-use; session establishment has a 15-second
deadline. Channel authentication, sequencing, expiry, freshness and
credential confidentiality are required before accepting any RPC.

`mcp.close` has the same fields as the opaque envelope above; the
protected payload must authenticate the close type and session. Ignore
unauthenticated closes; closing is not an acknowledgment of an RPC.

## 4. Secure channel

### Noise patterns

See Secure channel section (TBD)

### Prologue

See Secure channel section (TBD)

### PSK derivation

See Secure channel section (TBD)

### Channel binding

See Secure channel section (TBD)

## 5. Application framing

```json
{"v":1,"type":"mcp.frame","sid":"00112233445566778899aabbccddeeff","mid":"ffeeddccbbaa99887766554433221100","seq":0,"count":1,"size":123,"data":"AA"}
```

The sender encodes one JSON-RPC object as UTF-8, chooses a unique random
128-bit `mid` within the authenticated session `sid`, and splits the
bytes into chunks of at most chunkSize bytes. A message must not be
empty. `size` is the full plaintext byte length; `count` is
ceil(size / chunkSize); `seq` is a zero-based integer less than count.
All chunks except the final one have exactly chunkSize bytes; the final
chunk has size − seq × chunkSize bytes. The envelope's count and size
are identical for all pieces.

For each piece, exclude `data` from the envelope and construct:

```text
canonicalBytes(header without data) || 0x0A || chunk
```

Pass these exact bytes to the session's authenticated `seal` operation;
`data` is base64url of the returned ciphertext. The receiver calls
`open` and verifies the returned byte prefix byte-for-byte against the
canonical outer header plus LF before using the chunk. Reject if the
remaining length is not the expected chunk length. Thus an altered
outer header cannot silently reassign authenticated contents.
The header plus LF is at most 143 bytes, so the cipher interface MUST
accept at least 12,431 bytes of plaintext per frame (12,288 + 143);
with a 16-byte authentication tag the maximum ciphertext is 12,447 bytes.
This overhead does not count against the JSON chunk or reconstructed
message size.

Demultiplex only to a previously authenticated (room, from, sid) session;
within that session, reassembly is keyed by mid. The recipient validates
the envelope, limits, chunk count and sequence before allocating space,
then validates the authenticated contents. Hold chunks until all arrive,
concatenate in seq order, and decode/parse the complete UTF-8 bytes
exactly once as a JSON-RPC object. Never decode each chunk individually.
An identical authenticated duplicate is ignored, including a repeated
identical ciphertext for an already authenticated piece. A conflicting
duplicate or authentication failure closes the session. Completed and
expired mids are not reused or delivered again. Retain a bounded replay
ledger until session close; renew the session rather than evict its
entries. With an ordered stateful cipher, first deliveries must follow
cipher order; failure or an expired incomplete message requires session
renewal if cipher synchronization cannot be guaranteed. A partial send,
seal/open failure or limit failure after cipher consumption is fatal to
the session; never resume with an uncertain cipher state.

| Limit | Value |
| --- | ---: |
| Plain JSON chunk | 12 KiB (12,288 bytes) |
| Encoded raw frame | 18 KiB |
| Encoded control record | 8 KiB |
| Reassembled JSON | 512 KiB |
| Chunks per message | 43 |
| JSON depth | 32 |
| Incomplete messages per peer session | 4 |
| Aggregate reassembly memory | 16 MiB |
| Reassembly lifetime from first accepted piece | 10 seconds |
| Unique message IDs per session | 4,096 |

If a lower chunk size is negotiated, the effective message size is at
most min(512 KiB, chunkSize × maxChunks). Receivers reserve a bounded
budget for incomplete messages, including retained duplicate detection
data. Expired records are discarded and memory released; implementations
must sweep expiration while idle as well as on reception. Session close
releases all retained state. Serialize transmission and bound the send
queue; do not infer remote execution success from a transport send.

## 6. Provider ticket and namespace approval grant

Both objects are signed by the gateway with Ed25519 (RFC 8032).
The trusted verification key is the pinned 32-byte Ed25519 public key
corresponding to the expected issuer. `sig` is a 64-byte Ed25519
signature encoded in unpadded base64url. A provider ticket has exactly:

```json
{
  "id":"00112233445566778899aabbccddeeff",
  "iss":"did:example:gateway","aud":"did:example:leaf",
  "origin":"https://example.org","actions":["register"],
  "instance":"stable","epoch":1,"nbf":1700000000,"exp":1700003600,
  "sig":"<base64url of 64 bytes>"
}
```

A valid ticket allows registration review, not tool publication or
execution. `id` is a unique 128-bit identifier; `iss` is the gateway DID;
`aud` is the dedicated provider leaf DID, not an interchangeable root DID;
`origin` is the browser's serialized HTTP(S) origin (scheme, host,
optional nondefault port, no path, credentials, query or fragment).
Opaque origins are prohibited. `instance` identifies the gateway
instance; `epoch` is its current credential epoch. `nbf` and `exp` are
integer Unix seconds with nbf < exp. Require nbf ≤ now < exp without
implicit clock skew. Require exact issuer, audience, origin, instance and
epoch equality with the authenticated expected values, valid signature,
and no revocation. The origin is an authenticated claim, not an
independent browser-origin attestation. Same-origin scripts share the
origin trust boundary; namespace separation does not isolate scripts.

A namespace grant has the same common fields and replaces actions:

```json
{
  "id":"112233445566778899aabbccddeeff00",
  "iss":"did:example:gateway","aud":"did:example:leaf",
  "origin":"https://example.org","namespace":"notes",
  "ticketId":"00112233445566778899aabbccddeeff",
  "actions":["read","write"],"catalogDigest":"<64 lowercase hex digits>",
  "localAgentAllowed":true,"instance":"stable","epoch":1,
  "nbf":1700000000,"exp":1700003600,"sig":"<base64url of 64 bytes>"
}
```

Actions are a nonempty array of distinct values from read, write,
destructive. `localAgentAllowed` is a boolean; true is required for a
local-agent publication. Verify the ticket independently at use time,
verify the grant with the same expected identity and epoch and with its
own expiry, revocation and signature; ticketId MUST equal the ID of that
valid ticket. Require an exact namespace and catalogDigest match. The
effective permission is the intersection of the grant's actions, the
gateway's current policy, and the application's authorization. Annotations
alone never grant permission. Deny wins.

The catalog digest is SHA-256 of canonical bytes of the array of complete
MCP tool definitions, sorted by local name in UTF-16 code-unit order.
Include name, schema and every advertised metadata field; do not hash
pagination wrappers. Changing a definition or classification requires
fresh approval. A grant cannot follow a replacement ticket without
being reissued and signed with the new ticket ID.

### Signature input

Remove only the top-level `sig` member. Canonicalize the two-element
array below as specified in §2, then UTF-8 encode (without newline).
Sign those bytes directly using Ed25519, not a hex string or a separate
hash of the bytes.

```text
ticket: ["mist-mcp/provider/v1", ticketWithoutSig]
grant:  ["mist-mcp/namespace-grant/v1", grantWithoutSig]
```

Reject extra/unknown credential fields, malformed actions and
noncanonical binary/digest/ID fields before verifying.

## 7. Names and MCP dispatch

The provider's MCP `tools/list` and `tools/call` use local names.
The gateway publishes the exact name `namespace__localName`, 1–128
ASCII characters from `[A-Za-z0-9_.-]`. Namespace is 1–48 lowercase
ASCII letters, digits or hyphens. Local name is 1–45 characters from the
public name alphabet. Neither component contains `__`. Split on the
first occurrence of `__`; case-sensitive, no truncation/normalization.
An already live namespace cannot be overwritten by a second session.

After authentication, initialize using MCP 2025-11-25, advertise
`tools.listChanged:true`, and wait for `notifications/initialized`
before listing or calling tools. Allow ping. List results use opaque
cursor strings tied to a catalog revision; stale cursors fail rather
than mixing revisions. Emit `notifications/tools/list_changed` on
definition or membership changes. Each tool definition is at most
16 KiB; maximum 64 per provider, 32 providers/1,024 tools gateway-wide,
8 MiB total schemas. Validate arguments against object-root JSON Schema
2020-12 without remote reference resolution.

The gateway correlates its own request IDs to client connections; the
provider ledger is scoped to a single authenticated session/direction.
IDs are strings or safe integers, not null; notifications have no ID.
An identical in-progress request does not start another handler.
An identical completed request gets the cached response. A different
request with the same ID is rejected. A session holds at most 4,096
request records and a bounded ledger; renew before eviction.

Validate parameters and enforce authorization before any tool invocation.
A tool not explicitly marked read-only requires application-local
confirmation before its handler starts. Confirmation is specific to the
call and arguments; rejection, timeout, cancellation, or a changed
definition prevents invocation. Domain authorization and state/version
checks remain the handler's responsibility. Deliver cancellation via
AbortSignal; cancellation is cooperative and does not prove rollback.
Return tool failures using MCP `result.isError:true`; invalid RPC,
parameters, authorization, or transport state use JSON-RPC errors.
Successful structured results are objects (wrap nonobjects in
`{"value":...}`) with a text content representation for compatibility.

| Deadline / concurrency | Value |
| --- | ---: |
| Connect, initialize, list | 15 seconds |
| Default call | 30 seconds |
| Absolute call/confirmation ceiling | 120 seconds |
| Outstanding calls per peer | 4 |
| Outstanding calls gateway-wide | 32 |
| Writes per provider at once | 1 |
| Ping interval / liveness expiry | 10 / 45 seconds |

Timeouts are absolute, not extended by progress. Cancel/timeout before
execution is a known non-execution; after start the result is unknown.
Ignore a late handler result; do not automatically repeat the call.
The gateway may ignore responses after cancelling, as required by MCP.

## 8. Errors

Wire errors are local classifications, not a new RPC protocol. Do not
send unauthenticated errors in response to arbitrary network input.

| Wire code | Meaning |
| --- | --- |
| INVALID_MESSAGE | Unsupported or malformed record |
| LIMIT | Resource, size or ledger limit exceeded |
| AUTH_FAILED | Authentication, signature or owner mismatch |
| EXPIRED | Credential outside its validity interval |
| REPLAY | Reuse of a consumed identifier |
| FRAME_CONFLICT | Conflicting authenticated pieces |
| SESSION_CLOSED | Session is no longer accepting records |

| JSON-RPC code | Meaning |
| ---: | --- |
| -32700 | Invalid JSON |
| -32600 | Invalid request, including conflicting ID |
| -32601 | Unsupported method |
| -32602 | Invalid parameters, schema, cursor or unknown tool |
| -32603 | Internal error or invalid/oversized result |
| -32001 | Authorization or confirmation denied |
| -32002 | Busy (call/write limit) |
| -32003 | Deadline exceeded before execution |
| -32004 | Cancelled before execution |
| -32005 | Execution started, result unknown |
| -32006 | Session ledger exhausted (session renewal required) |

An exhausted session may close without an error response. Transport errors
are not tool results. Do not disclose secrets or raw internal exception
messages in errors.

## 9. Fixtures

`vectors/wire-v1.json` contains canonical JSON, tool names, boundary
splitting and signature-input fixtures. The framing fixture uses an
identity transformation solely to expose exact pre-encryption bytes;
it is not a secure channel.
