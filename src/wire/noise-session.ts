// Secure channel v1 (spec/secure-channel-v1.md): Noise handshakes via the snow crate compiled to wasm,
// plus the post-handshake Ed25519 DID binding. No primitive is implemented here.
import initWasm, { initSync, generate_keypair, Handshake as WasmHandshake } from "../../noise-wasm/pkg/noise_wasm.js";
import { base64url, unbase64url, exactKeys } from "./encoding.js";
import { WireError } from "./errors.js";
import { MAX_SEALED_PLAINTEXT } from "./messages.js";
import type { FrameCipher as BaseFrameCipher } from "./framing.js";

export const PAIR_PATTERN = "Noise_XXpsk3_25519_ChaChaPoly_SHA256";
export const RECONNECT_PATTERN = "Noise_IK_25519_ChaChaPoly_SHA256";
export type NoisePattern = typeof PAIR_PATTERN | typeof RECONNECT_PATTERN;
export type Role = "initiator" | "responder";

export const SECURE_CHANNEL_VERSION = 1;
/** Max plaintext per transport message: one frame chunk plus its sealed frame header. */
export const MAX_FRAME_PLAINTEXT = MAX_SEALED_PLAINTEXT;
export const NOISE_TAG_LEN = 16;
export const MAX_FRAME_SEALED = MAX_FRAME_PLAINTEXT + NOISE_TAG_LEN;
export const MAX_HANDSHAKE_PAYLOAD = 512;
export const MAX_HANDSHAKE_MESSAGE = 1024;
export const MAX_PROLOGUE_FIELD = 512;
export const MAX_BINDING_PLAINTEXT = 1024;

const te = new TextEncoder();
const EMPTY = new Uint8Array(0);
const PSK_POSITION = 3;
const PROLOGUE_LABEL = "mist-mcp/secure-channel";
const PSK_SALT = "mist-mcp/secure-channel/v1/pair-psk-salt";
const PSK_INFO = "mist-mcp/secure-channel/v1/pair-psk|" + PAIR_PATTERN;
const BINDING_LABEL = "mist-mcp/secure-channel/v1/binding|";

const fail = (message: string): never => { throw new WireError("AUTH_FAILED", message); };
const invalid = (message: string): never => { throw new WireError("INVALID_MESSAGE", message); };

// ---------------------------------------------------------------- wasm loading

export type NoiseWasmSource = BufferSource | WebAssembly.Module | URL | string | Response | Promise<Response>;
let ready: Promise<void> | undefined;
let loaded = false;

/**
 * Loads the snow wasm once. Browsers/bundlers resolve `noise_wasm_bg.wasm` next to the glue via
 * `import.meta.url`; Node reads the file directly. Pass `source` to override (e.g. a CDN URL).
 */
export function initNoise(source?: NoiseWasmSource): Promise<void> {
  ready ??= (async () => {
    const isNode = !!(globalThis as { process?: { versions?: { node?: string } } }).process?.versions?.node;
    if (source === undefined && isNode) {
      const spec = "node:fs/promises";
      const { readFile } = await import(/* @vite-ignore */ spec) as { readFile(u: URL): Promise<Uint8Array> };
      initSync({ module: await readFile(new URL("../../noise-wasm/pkg/noise_wasm_bg.wasm", import.meta.url)) as BufferSource });
    } else {
      await initWasm(source === undefined ? undefined : { module_or_path: source });
    }
    loaded = true;
  })();
  ready.catch(() => { ready = undefined; });
  return ready;
}

function assertLoaded(): void { if (!loaded) throw new WireError("SESSION_CLOSED", "initNoise() has not completed"); }

// ---------------------------------------------------------------- keys, prologue, PSK

export interface StaticKeypair { readonly privateKey: Uint8Array; readonly publicKey: Uint8Array }

/** Fresh X25519 Noise static keypair (snow's resolver RNG). */
export async function generateStaticKeypair(): Promise<StaticKeypair> {
  await initNoise();
  const kp = generate_keypair();
  return { privateKey: kp.slice(0, 32), publicKey: kp.slice(32, 64) };
}

export interface PrologueFields { roomId: string; initiatorNodeId: string; responderNodeId: string }

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function field(v: unknown, name: string): Uint8Array {
  if (typeof v !== "string" || v.length === 0 || LONE_SURROGATE.test(v)) return invalid(`prologue.${name} must be a non-empty well-formed string`);
  const b = te.encode(v);
  if (b.length > MAX_PROLOGUE_FIELD) invalid(`prologue.${name} too long`);
  return b;
}

/** label || 0x00 || version || lp(room) || lp(initiator) || lp(responder); lp = u16be length || UTF-8. */
export function encodePrologue(p: PrologueFields): Uint8Array {
  const parts = [field(p.roomId, "roomId"), field(p.initiatorNodeId, "initiatorNodeId"), field(p.responderNodeId, "responderNodeId")];
  const label = te.encode(PROLOGUE_LABEL);
  const out = new Uint8Array(label.length + 2 + parts.reduce((n, b) => n + 2 + b.length, 0));
  out.set(label, 0);
  let o = label.length;
  out[o++] = 0; out[o++] = SECURE_CHANNEL_VERSION;
  for (const b of parts) { out[o++] = b.length >>> 8; out[o++] = b.length & 0xff; out.set(b, o); o += b.length; }
  return out;
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const MIN_PAIRING_CODE_CHARS = 26; // 26 * 5 = 130 bits >= 128
export const MAX_PAIRING_CODE_CHARS = 64;

/** Crockford base32 normalisation: drop spaces/hyphens, uppercase, I/L -> 1, O -> 0. */
export function normalizePairingCode(code: string): string {
  if (typeof code !== "string") return invalid("pairing code must be a string");
  const n = code.replace(/[\p{White_Space}-]/gu, "").replace(/[a-z]/g, c => c.toUpperCase())
    .replace(/[IL]/g, "1").replace(/O/g, "0");
  if (n.length < MIN_PAIRING_CODE_CHARS || n.length > MAX_PAIRING_CODE_CHARS || [...n].some(c => !CROCKFORD.includes(c)))
    return invalid("invalid pairing code");
  return n;
}

/** PSK = HKDF-SHA256(ikm = ASCII(normalized code), salt = PSK_SALT, info = PSK_INFO, L = 32). */
export async function derivePairingPsk(code: string): Promise<Uint8Array> {
  const ikm = te.encode(normalizePairingCode(code));
  const key = await crypto.subtle.importKey("raw", ikm as BufferSource, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: te.encode(PSK_SALT) as BufferSource, info: te.encode(PSK_INFO) as BufferSource }, key, 256);
  return new Uint8Array(bits);
}

// ---------------------------------------------------------------- transport

export interface ClosableFrameCipher extends BaseFrameCipher {
  close(): void;
  readonly closed: boolean;
}

// Structural views of the wasm-bindgen classes, listing only the members used here. Keeping the
// generated declarations out of the emitted .d.ts stops consumers type-checking noise_wasm.d.ts.
interface TransportLike {
  close(): void;
  free(): void;
  encrypt(plaintext: Uint8Array): Uint8Array;
  decrypt(ciphertext: Uint8Array): Uint8Array;
}
interface HandshakeLike {
  close(): void;
  free(): void;
  is_my_turn(): boolean;
  is_finished(): boolean;
  write_message(payload: Uint8Array): Uint8Array;
  read_message(message: Uint8Array): Uint8Array;
  remote_static(): Uint8Array | undefined;
  handshake_hash(): Uint8Array;
  into_transport(): TransportLike;
}

class NoiseFrameCipher implements ClosableFrameCipher {
  #t: TransportLike | undefined;
  constructor(t: TransportLike) { this.#t = t; }
  get closed(): boolean { return this.#t === undefined; }
  close(): void { const t = this.#t; this.#t = undefined; if (t) { try { t.close(); t.free(); } catch { /* already freed */ } } }
  #live(): TransportLike { const t = this.#t; if (!t) throw new WireError("SESSION_CLOSED"); return t; }
  seal(plain: Uint8Array): Uint8Array {
    const t = this.#live();
    if (!(plain instanceof Uint8Array) || plain.length > MAX_FRAME_PLAINTEXT) { this.close(); throw new WireError("LIMIT", "frame plaintext too large"); }
    try { return t.encrypt(plain); } catch { this.close(); throw new WireError("SESSION_CLOSED", "encrypt failed"); }
  }
  open(sealed: Uint8Array): Uint8Array {
    const t = this.#live();
    if (!(sealed instanceof Uint8Array) || sealed.length < NOISE_TAG_LEN || sealed.length > MAX_FRAME_SEALED) { this.close(); throw new WireError("LIMIT", "sealed frame size out of range"); }
    try { return t.decrypt(sealed); } catch { this.close(); throw new WireError("AUTH_FAILED", "frame authentication failed"); }
  }
}

// ---------------------------------------------------------------- handshake

export interface HandshakeResult {
  readonly pattern: NoisePattern;
  readonly role: Role;
  readonly remoteStatic: Uint8Array;
  readonly handshakeHash: Uint8Array;
  readonly cipher: ClosableFrameCipher;
}

/**
 * Stepwise handshake. The caller moves bytes: while `!isFinished`, call `writeMessage()` when
 * `isMyTurn` and send the result, otherwise feed received bytes to `readMessage()`. Then `finish()`.
 * Any error closes the handshake permanently.
 */
export class NoiseHandshake {
  readonly pattern: NoisePattern;
  readonly role: Role;
  #hs: HandshakeLike | undefined;
  #pinned: Uint8Array | undefined;

  /** @internal use pairInitiator/pairResponder/reconnectInitiator/reconnectResponder */
  constructor(pattern: NoisePattern, role: Role, hs: HandshakeLike, pinned?: Uint8Array) {
    this.pattern = pattern; this.role = role; this.#hs = hs; this.#pinned = pinned;
  }
  get closed(): boolean { return this.#hs === undefined; }
  get isMyTurn(): boolean { return !!this.#hs?.is_my_turn(); }
  get isFinished(): boolean { return !!this.#hs?.is_finished(); }

  close(): void { const h = this.#hs; this.#hs = undefined; if (h) { try { h.close(); h.free(); } catch { /* already freed */ } } }

  #live(): HandshakeLike { const h = this.#hs; if (!h) throw new WireError("SESSION_CLOSED"); return h; }

  writeMessage(payload: Uint8Array = EMPTY): Uint8Array {
    const h = this.#live();
    if (!(payload instanceof Uint8Array) || payload.length > MAX_HANDSHAKE_PAYLOAD) { this.close(); throw new WireError("LIMIT", "handshake payload too large"); }
    if (h.is_finished() || !h.is_my_turn()) { this.close(); return fail("handshake: not our turn"); }
    try { return h.write_message(payload); } catch { this.close(); return fail("handshake write failed"); }
  }

  readMessage(message: Uint8Array): Uint8Array {
    const h = this.#live();
    if (!(message instanceof Uint8Array) || message.length > MAX_HANDSHAKE_MESSAGE) { this.close(); throw new WireError("LIMIT", "handshake message too large"); }
    if (h.is_finished() || h.is_my_turn()) { this.close(); return fail("handshake: unexpected message"); }
    let payload: Uint8Array;
    try { payload = h.read_message(message); } catch { this.close(); return fail("handshake failed"); }
    if (payload.length > MAX_HANDSHAKE_PAYLOAD) { this.close(); throw new WireError("LIMIT", "handshake payload too large"); }
    return payload;
  }

  /** Converts a finished handshake into the transport. The handshake is consumed either way. */
  finish(): HandshakeResult {
    const h = this.#live();
    try {
      if (!h.is_finished()) return fail("handshake not finished");
      const remoteStatic = h.remote_static();
      if (!remoteStatic || remoteStatic.length !== 32) return fail("remote static missing");
      if (this.#pinned && !equalBytes(this.#pinned, remoteStatic)) return fail("remote static mismatch");
      const handshakeHash = h.handshake_hash();
      const cipher = new NoiseFrameCipher(h.into_transport());
      return { pattern: this.pattern, role: this.role, remoteStatic, handshakeHash, cipher };
    } catch (e) {
      if (e instanceof WireError) throw e;
      return fail("transport setup failed");
    } finally { this.close(); }
  }
}

export interface PairOptions { localStatic: StaticKeypair; prologue: PrologueFields; code: string }
/** IK: the initiator must pass the responder's pinned `remoteStatic`; the responder learns the initiator key from message 1. */
export interface ReconnectOptions { localStatic: StaticKeypair; remoteStatic?: Uint8Array; prologue: PrologueFields }

function checkKey(k: unknown, name: string): Uint8Array {
  if (!(k instanceof Uint8Array) || k.length !== 32) return invalid(`${name} must be 32 bytes`);
  return k;
}

async function start(pattern: NoisePattern, role: Role, prologue: PrologueFields, local: StaticKeypair, remote?: Uint8Array, psk?: Uint8Array): Promise<NoiseHandshake> {
  await initNoise();
  assertLoaded();
  const priv = checkKey(local?.privateKey, "localStatic.privateKey");
  const pro = encodePrologue(prologue);
  const pos = psk ? PSK_POSITION : undefined;
  let hs: WasmHandshake;
  try {
    hs = role === "initiator" ? WasmHandshake.initiator(pattern, pro, priv, remote, psk, pos)
      : WasmHandshake.responder(pattern, pro, priv, remote, psk, pos);
  }
  catch { return invalid("invalid handshake parameters"); }
  finally { psk?.fill(0); }
  return new NoiseHandshake(pattern, role, hs, remote?.slice());
}

/** First pairing, initiator side (Noise_XXpsk3). Learns and returns the peer static key. */
export async function pairInitiator(o: PairOptions): Promise<NoiseHandshake> {
  return start(PAIR_PATTERN, "initiator", o.prologue, o.localStatic, undefined, await derivePairingPsk(o.code));
}
export async function pairResponder(o: PairOptions): Promise<NoiseHandshake> {
  return start(PAIR_PATTERN, "responder", o.prologue, o.localStatic, undefined, await derivePairingPsk(o.code));
}
/** Reconnect to the responder whose static key was pinned at pairing (Noise_IK). */
export async function reconnectInitiator(o: ReconnectOptions): Promise<NoiseHandshake> {
  if (!o.remoteStatic) return invalid("remoteStatic is required for the IK initiator");
  return start(RECONNECT_PATTERN, "initiator", o.prologue, o.localStatic, checkKey(o.remoteStatic, "remoteStatic"));
}
/** IK responder. The initiator key in the result MUST then be authorized (for example by a signed ticket). */
export async function reconnectResponder(o: ReconnectOptions): Promise<NoiseHandshake> {
  return start(RECONNECT_PATTERN, "responder", o.prologue, o.localStatic, undefined);
}

// ---------------------------------------------------------------- DID binding

export interface BindingSigner {
  /** did:key (Ed25519) of the signer. */
  readonly did: string;
  /** Raw 64-byte Ed25519 signature over `message`. */
  sign(message: Uint8Array): Uint8Array | Promise<Uint8Array>;
}
export type BindingVerifier = (did: string, message: Uint8Array, signature: Uint8Array) => boolean | Promise<boolean>;
export interface BindingProof { readonly did: string; readonly signature: Uint8Array }

/** UTF-8(BINDING_LABEL + signerRole) || 0x00 || handshakeHash. */
export function bindingMessage(handshakeHash: Uint8Array, signerRole: Role): Uint8Array {
  if (!(handshakeHash instanceof Uint8Array) || handshakeHash.length !== 32) return invalid("handshake hash must be 32 bytes");
  if (signerRole !== "initiator" && signerRole !== "responder") return invalid("invalid role");
  const label = te.encode(BINDING_LABEL + signerRole);
  const out = new Uint8Array(label.length + 1 + 32);
  out.set(label, 0); out.set(handshakeHash, label.length + 1);
  return out;
}

export async function signBinding(signer: BindingSigner, handshakeHash: Uint8Array, localRole: Role): Promise<BindingProof> {
  if (!ed25519PublicKeyFromDidKey(signer.did)) return invalid("signer.did must be an Ed25519 did:key");
  const signature = await signer.sign(bindingMessage(handshakeHash, localRole));
  if (!(signature instanceof Uint8Array) || signature.length !== 64) return invalid("signer returned an invalid signature");
  return { did: signer.did, signature: signature.slice() };
}

export interface VerifyBindingOptions { expectedDid?: string; verify?: BindingVerifier }

/** Throws AUTH_FAILED unless `proof` is a valid signature by `proof.did` for the remote role. */
export async function verifyBinding(proof: BindingProof, handshakeHash: Uint8Array, remoteRole: Role, opts: VerifyBindingOptions = {}): Promise<string> {
  const msg = bindingMessage(handshakeHash, remoteRole);
  if (opts.expectedDid !== undefined && proof?.did !== opts.expectedDid) fail("binding DID mismatch");
  if (!ed25519PublicKeyFromDidKey(proof?.did) || !(proof.signature instanceof Uint8Array) || proof.signature.length !== 64) fail("malformed binding");
  let ok = false;
  try { ok = await (opts.verify ?? webCryptoVerify)(proof.did, msg, proof.signature); } catch { ok = false; }
  if (ok !== true) fail("binding signature invalid");
  return proof.did;
}

/** Binding plaintext: {"v":1,"did":"did:key:z...","sig":"<base64url>"} (exactly these keys). */
export function encodeBinding(p: BindingProof): Uint8Array {
  return te.encode(JSON.stringify({ v: SECURE_CHANNEL_VERSION, did: p.did, sig: base64url(p.signature) }));
}

export function decodeBinding(bytes: Uint8Array): BindingProof {
  if (!(bytes instanceof Uint8Array) || bytes.length > MAX_BINDING_PLAINTEXT) fail("binding too large");
  let v: unknown;
  try { v = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch { return fail("binding is not JSON"); }
  if (!v || typeof v !== "object" || Array.isArray(v)) return fail("binding is not an object");
  const o = v as Record<string, unknown>;
  if (!exactKeys(o, ["v", "did", "sig"]) || o.v !== SECURE_CHANNEL_VERSION || typeof o.did !== "string" || typeof o.sig !== "string") return fail("malformed binding");
  let signature: Uint8Array;
  try { signature = unbase64url(o.sig); } catch { return fail("malformed binding signature"); }
  return { did: o.did, signature };
}

export interface SecureSession extends HandshakeResult { readonly remoteDid: string }
export interface BindSessionOptions { signer: BindingSigner; expectedRemoteDid?: string; verify?: BindingVerifier }
export interface PendingBinding {
  /** Sealed local binding: send it as the first transport message. */
  readonly localBinding: Uint8Array;
  /** Opens and verifies the peer's first transport message. On failure the cipher is closed. */
  accept(sealedRemoteBinding: Uint8Array): Promise<SecureSession>;
  /** Abort: closes the cipher. */
  close(): void;
}

/**
 * Binding step over the fresh transport. No application data may be sealed or opened until
 * `accept` resolves; any failure closes the cipher, so no usable session remains.
 */
export async function bindSession(result: HandshakeResult, o: BindSessionOptions): Promise<PendingBinding> {
  const { cipher, handshakeHash, role } = result;
  let localBinding: Uint8Array;
  try { localBinding = cipher.seal(encodeBinding(await signBinding(o.signer, handshakeHash, role))); }
  catch (e) { cipher.close(); throw e; }
  let used = false;
  return {
    localBinding,
    close: () => cipher.close(),
    async accept(sealed) {
      try {
        if (used) fail("binding already processed");
        used = true;
        const proof = decodeBinding(cipher.open(sealed));
        const remoteDid = await verifyBinding(proof, handshakeHash, role === "initiator" ? "responder" : "initiator",
          { expectedDid: o.expectedRemoteDid, verify: o.verify });
        if (cipher.closed) throw new WireError("SESSION_CLOSED");
        return { ...result, remoteDid };
      } catch (e) {
        cipher.close();
        throw e instanceof WireError ? e : new WireError("AUTH_FAILED", "binding failed");
      }
    },
  };
}

// ---------------------------------------------------------------- did:key helpers

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58btcDecode(s: string): Uint8Array | undefined {
  const out: number[] = [];
  for (const ch of s) {
    let carry = B58.indexOf(ch);
    if (carry < 0) return undefined;
    for (let j = 0; j < out.length; j++) { carry += out[j] * 58; out[j] = carry & 0xff; carry >>= 8; }
    while (carry > 0) { out.push(carry & 0xff); carry >>= 8; }
  }
  for (const ch of s) { if (ch !== "1") break; out.push(0); }
  return Uint8Array.from(out.reverse());
}

/** Raw 32-byte Ed25519 key of a `did:key:z6Mk...` (multicodec 0xed01), or undefined. */
export function ed25519PublicKeyFromDidKey(did: unknown): Uint8Array | undefined {
  if (typeof did !== "string" || !did.startsWith("did:key:z") || did.length > 128) return undefined;
  const b = base58btcDecode(did.slice("did:key:z".length));
  if (!b || b.length !== 34 || b[0] !== 0xed || b[1] !== 0x01) return undefined;
  return b.slice(2);
}

async function webCryptoVerify(did: string, message: Uint8Array, signature: Uint8Array): Promise<boolean> {
  const raw = ed25519PublicKeyFromDidKey(did);
  if (!raw) return false;
  const key = await crypto.subtle.importKey("raw", raw as BufferSource, { name: "Ed25519" }, false, ["verify"]);
  return crypto.subtle.verify({ name: "Ed25519" }, key, signature as BufferSource, message as BufferSource);
}

/** Signer backed by a WebCrypto Ed25519 private key (may be non-extractable). */
export function webCryptoBindingSigner(did: string, privateKey: CryptoKey): BindingSigner {
  return { did, sign: async m => new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, privateKey, m as BufferSource)) };
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}
