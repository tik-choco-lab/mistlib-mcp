# Secure Channel v1

Status: draft. This document specifies the end-to-end authenticated channel between a
**gateway** (a resident daemon) and a **provider** (a browser application) that exchange MCP
JSON-RPC over mistlib room messages. mistlib messages may be relayed by intermediate overlay
peers, so hop-by-hop DTLS is not sufficient; this channel provides confidentiality, integrity,
replay/reorder protection and mutual authentication end to end.

The channel is built exclusively from the [Noise Protocol Framework](https://noiseprotocol.org/noise.html)
(revision 34). Reference implementations: the `snow` crate natively and the same crate compiled
to WebAssembly in browsers. Key words MUST, SHOULD, MAY are per RFC 2119.

## 1. Overview

| Phase | Noise pattern | Authenticates via |
|---|---|---|
| Pairing (first contact) | `Noise_XXpsk3_25519_ChaChaPoly_SHA256` | one-time pairing code (PSK) |
| Reconnect | `Noise_IK_25519_ChaChaPoly_SHA256` | responder key pinned by the initiator; initiator key authorized by a signed ticket |

After either handshake, each side sends a **binding** (section 6) that ties its long-term Ed25519
DID key to the handshake hash. Application data flows only after both bindings are verified.

Each party has:

- a Noise static key pair (X25519), generated once and stored privately;
- an Ed25519 DID key (`did:key`, multicodec `0xed01`, base58btc multibase `z`).

Roles: the **initiator** is the party that sends the first handshake message. In v1 the provider
is the initiator of both patterns and the gateway is the responder. Implementations MUST NOT rely
on that assignment for security; the prologue binds the actual roles.

## 2. Pairing code and PSK

The gateway generates a pairing code from at least 128 bits of CSPRNG output, encoded in
Crockford base32 (alphabet `0123456789ABCDEFGHJKMNPQRSTVWXYZ`). Codes are single-use and short-lived
(RECOMMENDED: 120 s), and attempts MUST be rate-limited.

**Normalisation** (both sides, before use): remove ASCII whitespace and `-`; uppercase;
map `I`, `L` to `1` and `O` to `0`. The result MUST be 26..64 characters, all in the alphabet;
otherwise the code is rejected.

**PSK**:

```
PSK = HKDF-SHA256(
  IKM  = ASCII(normalized_code),
  salt = UTF8("mist-mcp/secure-channel/v1/pair-psk-salt"),
  info = UTF8("mist-mcp/secure-channel/v1/pair-psk|Noise_XXpsk3_25519_ChaChaPoly_SHA256"),
  L    = 32)
```

The PSK is used at position 3 (`psk3`). It MUST be erased after the handshake, whether it
succeeds or not. The pairing code MUST be consumed after one handshake attempt that reaches the
responder's processing of message 3.

## 3. Prologue

Both sides MUST compute the identical prologue; a mismatch makes the handshake fail.

```
prologue = UTF8("mist-mcp/secure-channel") || 0x00 || 0x01
           || lp(room_id) || lp(initiator_node_id) || lp(responder_node_id)
lp(s)    = uint16_be(len(UTF8(s))) || UTF8(s)
```

- `0x01` is the protocol version.
- `room_id` is the mistlib room in which the handshake runs.
- `initiator_node_id` / `responder_node_id` are the transport (overlay) node IDs of the two
  parties, as observed by the receiver in the room callback `from` field and as used by the sender
  as the destination.
- Each string MUST be non-empty, well-formed Unicode, and at most 512 bytes in UTF-8.
- On reconnect the prologue uses the current room and current node IDs; it is not stored.

## 4. Handshakes

### 4.1 Pairing — `Noise_XXpsk3_25519_ChaChaPoly_SHA256`

```
-> e
<- e, ee, s, es
-> s, se, psk
```

Inputs: prologue, local static key, PSK. On success each side MUST verify its binding (section 6)
and then store the peer's Noise static public key (`rs`) together with the peer's DID. Neither
side stores anything before the peer's binding has been verified.

Note: the initiator finishes after writing message 3 and cannot detect a wrong PSK until the
responder's binding fails to decrypt or never arrives. The initiator MUST therefore treat the
session as unauthenticated until it has verified the responder's binding.

### 4.2 Reconnect — `Noise_IK_25519_ChaChaPoly_SHA256`

```
<- s
...
-> e, es, s, ss
<- e, ee, se
```

The provider is the initiator. Inputs: prologue, local static key, and the responder (gateway)
static key pinned during pairing; a provider without a pinned key MUST NOT start IK. The
responder starts without any peer key and learns the initiator static key from message 1.

That key is unauthenticated until the responder has verified a provider ticket (wire spec §6)
whose `nk` equals it, together with the ticket's signature, audience, origin, instance, epoch,
validity and revocation. A responder MUST NOT expose tools, accept frames or release any
credential before that check succeeds. This lets the gateway keep no per-provider state across
restarts: everything it needs to re-admit a provider is in the signed ticket the provider holds.

The binding (section 6) is still REQUIRED in both directions. The initiator's binding DID MUST
equal the ticket `aud`; the responder's binding DID MUST equal the gateway DID stored at pairing.
The gateway's static key MUST be stable across restarts (derived from or stored with its
persistent state).

### 4.3 Handshake payloads

v1 handshake payloads SHOULD be empty. A receiver MUST reject a payload longer than 512 bytes and
any handshake message longer than 1024 bytes. Payload contents (if any) before the final message
are not authenticated to a known peer and MUST NOT carry secrets.

### 4.4 Message carriage

Handshake and transport messages are opaque byte strings. How they are carried (for example as
base64url in a JSON envelope sent to a specific room member) is defined by the wire framing
specification; framing metadata outside the Noise ciphertext is **not** authenticated by this
channel (see section 7.3).

## 5. Transport

After the handshake, each side obtains a Noise transport with two CipherStates.

- Each application chunk is encrypted as exactly one Noise transport message with empty associated
  data, using Noise's internal 64-bit nonce counter. Nonces are never transmitted.
- Maximum plaintext per transport message: **12800 bytes** (one 12288-byte chunk plus up to 512 bytes
  of canonical frame header, see wire-v1). Sealed size is plaintext + 16.
  A receiver MUST reject sealed messages shorter than 16 or longer than 12816 bytes.
- Messages MUST be delivered and decrypted in the order they were sent, without loss. Any
  out-of-order, duplicated, dropped or modified message causes decryption failure, which is fatal
  (section 8). Recovery is a new handshake.
- `Rekey` is not used in v1. A session MUST be closed before either nonce reaches 2^64 − 1
  (implementations MAY impose a much lower limit and re-handshake).

The first transport message in each direction is the binding (section 6). Application data
MUST NOT be sent or accepted until the peer's binding has been verified.

## 6. Identity binding

Each side signs, with the Ed25519 private key of its DID:

```
binding_message(role) = UTF8("mist-mcp/secure-channel/v1/binding|" || role) || 0x00 || h
```

where `role` is the signer's role, `"initiator"` or `"responder"`, and `h` is the 32-byte Noise
handshake hash (`GetHandshakeHash()`) after the final handshake message. The role label prevents
reflecting a peer's binding back to it.

Binding plaintext (UTF-8 JSON, exactly these three members, at most 1024 bytes):

```json
{"v":1,"did":"did:key:z6Mk...","sig":"<base64url, no padding, 64-byte Ed25519 signature>"}
```

The receiver MUST:

1. decrypt it as the first transport message from the peer;
2. check `v == 1`, exact member set, canonical base64url, signature length 64;
3. decode `did` as an Ed25519 `did:key` (multibase `z`, multicodec prefix `0xed 0x01`, 32-byte key);
4. if a DID is expected for this peer (reconnect, or an out-of-band confirmed DID), require equality;
5. verify the Ed25519 signature over `binding_message(peer_role)`.

During pairing, the DID and static key learned here are presented to the user for confirmation
(for example as fingerprints) before they are stored.

## 7. Limits and security notes

### 7.1 Limits

| Item | Limit |
|---|---|
| Pairing code | 26..64 Crockford base32 chars after normalisation (>= 128 bits entropy) |
| Prologue field | 1..512 UTF-8 bytes each |
| Handshake message / payload | 1024 / 512 bytes |
| Transport plaintext / sealed | 12800 / 12816 bytes |
| Binding plaintext | 1024 bytes |

### 7.2 What this channel provides

- Confidentiality and integrity of every chunk against relaying overlay peers.
- Mutual authentication: by the pairing code (XXpsk3) or a pinned gateway key plus a signed ticket for the provider key (IK), and of the
  long-term DID via the binding.
- Strict ordering and replay rejection inside one session (implicit nonces).
- Forward secrecy for both patterns (ephemeral-ephemeral DH).

### 7.3 What the framing layer must still do

Fields outside the ciphertext (session id, message id, chunk index/count) are unauthenticated.
Because chunks are decrypted strictly in arrival order, the framing layer MUST reassemble chunks in
decryption order and MUST treat any header that disagrees with that order (unexpected chunk
index, interleaving, count change) as fatal for the session. Integrity-relevant metadata SHOULD be
carried inside the encrypted plaintext.

## 8. Error handling

Any of the following MUST close the session immediately, discard all handshake and transport
state (keys, hashes, partially reassembled data), and MUST NOT leave a usable cipher:

- a handshake message that fails to process, arrives out of turn, or exceeds a limit;
- a prologue, PSK or pinned-key mismatch (manifests as a handshake or first-decryption failure);
- a transport message that fails to decrypt or exceeds a limit;
- a missing, malformed or invalid binding, or a binding DID different from the expected DID;
- a timeout while waiting for the next handshake message or the peer's binding
  (RECOMMENDED: 15 s total).

No partial state is retained: a failed pairing stores no keys and consumes the code; a failed
reconnect does not modify stored keys. Errors reported to the peer (if any) MUST NOT reveal which
check failed. A new attempt always starts a fresh handshake with fresh ephemeral keys.

## 9. Versioning

The version byte in the prologue, the `v` member of the binding and the labels above all carry
version 1. A future version MUST change all of them; v1 implementations reject anything else.
