# Provider runtime v1 control payloads

This specifies the provider runtime's concrete carriage of the handshakes
in [wire v1](wire-v1.md) and [secure channel v1](secure-channel-v1.md).
It does not change either Noise pattern or DID binding signature format.

## Discovery and pairing

The gateway joins `mcp-pair-v1-` plus the first 32 lowercase hex
characters of SHA-256(UTF-8(`mist-mcp/v1/pair-room|` + normalized code)).
The code is single-use; the gateway enforces consumption and rate limits.
Send a public `mcp.hello` on peer join and periodically, both in the
pairing room and the gateway's permanent `mcp-v1-<32 lowercase hex>` room.
The provider treats hello only as an unauthenticated discovery hint.

P = provider (Noise initiator), G = gateway (Noise responder). The
provider generates the 128-bit `sid`; each following row uses the same
room, directed peer IDs and sid. Noise handshake messages have empty
payloads. The two binding records are exactly the first Noise transport
messages returned by `bindSession`, not wrapped in another encryption.

| Direction | Outer type | Decoded `data` bytes |
| --- | --- | --- |
| G → P | `mcp.hello` | Public hello (no data field) |
| P → G | `mcp.pair.challenge` | XXpsk3 message 1 |
| G → P | `mcp.pair.proof` | XXpsk3 message 2 |
| P → G | `mcp.pair.proof` | XXpsk3 message 3 |
| P → G | `mcp.pair.proof` | Sealed initiator DID binding |
| G → P | `mcp.pair.proof` | Sealed responder DID binding |
| P → G | `mcp.pair.grant` | Protected body `{"origin":"https://example.org"}` |
| G → P | `mcp.pair.grant` | Protected body `{"room":"mcp-v1-…","ticket":{…}}` |

The gateway verifies the initiator binding before issuing a ticket and
obtains the owner's approval for the claimed origin and leaf. The provider
verifies the responder binding against the hello DID and verifies the
ticket's Ed25519 signature, origin, audience, issuer, instance and
validity before saving the pairing. Entering the one-time code is the
provider-side opt-in; the status fingerprint is exposed as soon as the
responder binding is verified. The provider leaves the pairing room and
establishes a fresh IK session in the stored permanent room. No RPC is
sent on the pairing session.

## Reconnect and authentication

The provider accepts only hello hints whose DID and instance equal the
saved pairing; the subsequent IK handshake must use the pinned gateway
static key, and the bindings must match both DIDs. The gateway admits
the provider's static key only when the presented ticket's `nk` equals
it, so a gateway restart does not require pairing again. No credentials are sent before
binding verification. The gateway may have a different transport node
ID after a restart, and the prologue uses the current IDs. It may also
keep the same node ID. Once a session is selected, the provider ignores
hello records except one from the selected node whose `bootNonce` differs
from the session's: that ends the session (the gateway restarted) and the
provider reconnects.

| Direction | Outer type | Decoded `data` bytes |
| --- | --- | --- |
| G → P | `mcp.hello` | Public hello |
| P → G | `mcp.auth.challenge` | IK message 1 |
| G → P | `mcp.auth.proof` | IK message 2 |
| P → G | `mcp.auth.proof` | Sealed initiator DID binding |
| G → P | `mcp.auth.proof` | Sealed responder DID binding |
| P → G | `mcp.auth.grant` | Protected body `{ticket,namespace,title,bootNonce,limits}` plus optional `grant` |
| G → P | `mcp.auth.accept` | Protected body `{namespace,bootNonce,limits}` |
| G ↔ P | `mcp.frame` | Wire v1 authenticated frame |
| G ↔ P | `mcp.close` | Protected body `{}` (best effort) |

`grant` is a namespace approval grant (wire spec §6) previously received
for this namespace and ticket. The gateway treats it only as a candidate:
it is used only if its signature, ticket ID, namespace and catalog digest
verify against the catalog listed in this session; otherwise the gateway
asks its owner for approval again.

After its owner approves a namespace, the gateway sends the signed grant
over the authenticated MCP stream as the JSON-RPC notification
`notifications/mistl/namespace_grant` with params `{namespace, grant}`.
The provider stores it per namespace (only if it is bound to its current
ticket) and deletes it on unpair.

The gateway checks the ticket against its current epoch and revocation
policy, verifies the claimed namespace and leaf and checks the current
boot nonce and supported limits. `limits` has the exact hello limit
members; `auth.accept` echoes the agreed namespace, boot nonce and limits
exactly. The provider supports wire v1 default maxima and uses the hello
limits only after this authenticated agreement. Rejection can close the
session without a reply. The gateway must reject a second live session
for the same namespace. After accept it initializes MCP 2025-11-25,
sends `notifications/initialized`, and requests `tools/list`. The gateway
must independently enforce catalog/namespace approval before forwarding
calls, and send MCP `ping` every 10 seconds while idle. The runtime expires
sessions after 45 seconds without a complete authenticated RPC or when the
ticket expires. The runtime does not issue namespace grants or implement
their renewal/revocation protocol; those approvals remain gateway policy.

## Protected controls

For credential, accept and close records, `data` is the unpadded
base64url encoding of a single Noise transport ciphertext:

```text
seal(canonicalBytes({v:1,type:<outer type>,sid:<outer sid>,body:<object>}))
```

The receiver decrypts and checks the exact key set and matches type/sid
against the outer envelope before using the body. All records obey the
wire control size limit. Binding records retain their secure-channel v1
format. A record with a different room, peer or sid is ignored; once an
ordered Noise cipher is selected, a failed decryption is fatal (including
an invalid close for that session). The sender never retries ciphertext
or an RPC with an unknown execution result. A browser provider sends
`mcp.close` on `pagehide`, so the gateway can accept the reloaded page's
session for the same namespace without waiting for expiry. A new connection always
starts a fresh handshake and MCP initialization.

The local provider storage key is `mist-mcp:v1:pairing`. The runtime's
namespace lock includes the serialized origin and namespace; the origin
pairing lock serializes explicit pairing operations. On platforms without
Web Locks there is no cross-tab leader guarantee. The gateway remains
responsible for duplicate-namespace rejection in all environments.
