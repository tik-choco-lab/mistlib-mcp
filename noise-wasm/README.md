# noise-wasm

Minimal [wasm-bindgen](https://github.com/rustwasm/wasm-bindgen) wrapper over the
[`snow`](https://github.com/mcginty/snow) Noise Protocol implementation, used by
`src/wire/noise-session.ts` (secure channel v1, see `../spec/secure-channel-v1.md`).

No cryptography is implemented here. The crate only:

- accepts exactly `Noise_XXpsk3_25519_ChaChaPoly_SHA256` and `Noise_KK_25519_ChaChaPoly_SHA256`;
- bounds key/message sizes;
- drops the snow state on any error, so a failed handshake or transport cannot be reused.

The native peer (mistl) must use the **same snow version** (`=0.9.6`, `default-resolver`).

## API (wasm-bindgen exports)

| export | notes |
|---|---|
| `generate_keypair(): Uint8Array` | 64 bytes: X25519 private (32) ‖ public (32) |
| `Handshake.initiator / responder(pattern, prologue, local_private, remote_public?, psk?, psk_position?)` | |
| `hs.write_message(payload)`, `hs.read_message(msg)` | return message / payload |
| `hs.is_finished()`, `hs.is_my_turn()`, `hs.is_closed()`, `hs.handshake_hash()`, `hs.remote_static()` | |
| `hs.into_transport(): Transport` | consumes the handshake |
| `t.encrypt(plain)`, `t.decrypt(sealed)`, `t.close()` | one Noise transport message each, snow's internal nonce |

Applications should use the TypeScript wrapper, not these exports directly.

## Prebuilt output

`pkg/` is checked in (`noise_wasm.js`, `noise_wasm.d.ts`, `noise_wasm_bg.wasm`,
`noise_wasm_bg.wasm.d.ts`) so npm consumers do not need Rust. It is built with
`--target web`: browsers/bundlers fetch `noise_wasm_bg.wasm` via
`new URL(..., import.meta.url)`; under Node, `initNoise()` reads the file with `node:fs`.

## Rebuilding

Requirements: Rust stable, `rustup target add wasm32-unknown-unknown`, `wasm-pack` (it fetches
`wasm-bindgen-cli` and `wasm-opt`).

```sh
cd noise-wasm
wasm-pack build --release --target web --out-dir pkg --out-name noise_wasm --no-pack
rm -f pkg/.gitignore           # wasm-pack writes "*"; pkg/ must be committed
rm -rf target                  # optional: drop the build cache
```

Release profile: `opt-level = "z"`, `lto = true`, `codegen-units = 1`, `panic = "abort"`, `strip`,
plus `wasm-opt -Oz` (configured in `Cargo.toml`).

## Interop test

`interop/` contains a native snow peer and a Node driver that runs the real TypeScript wrapper
against it over stdin/stdout (XXpsk3 pairing, KK reconnect, DID binding, chunked JSON echo):

```sh
cargo build --release --manifest-path noise-wasm/interop/Cargo.toml
node noise-wasm/interop/run.mjs        # from the package root; Node >= 22.18 / 24 (type stripping)
rm -rf noise-wasm/interop/target
```
