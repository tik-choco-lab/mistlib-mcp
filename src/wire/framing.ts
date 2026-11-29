import { base64url, isHexId, randomId, unbase64url } from "./encoding.js";
import { WireError } from "./errors.js";
import { canonicalBytes } from "./json.js";
import { CHUNK_SIZE, MAX_CHUNKS, MAX_FRAME_SIZE, MAX_MESSAGE_SIZE, MAX_REASSEMBLY_BYTES,
  MAX_SESSION_MESSAGES, REASSEMBLY_TIMEOUT_MS, encodeWire, validateFrameShape } from "./messages.js";
import { sha256 } from "./sha256.js";
import type { Frame } from "./messages.js";

/** A session-bound authenticated cipher. Errors are fatal to that session. */
export interface FrameCipher {
  seal(plain: Uint8Array): Uint8Array;
  open(sealed: Uint8Array): Uint8Array;
}
export interface FrameLimits { chunkSize: number; messageSize: number; maxChunks: number; frameSize: number }
export const DEFAULT_FRAME_LIMITS: Readonly<FrameLimits> = Object.freeze({
  chunkSize: CHUNK_SIZE, messageSize: MAX_MESSAGE_SIZE, maxChunks: MAX_CHUNKS, frameSize: MAX_FRAME_SIZE,
});
function limits(input: Partial<FrameLimits>): FrameLimits {
  const l = { ...DEFAULT_FRAME_LIMITS, ...input };
  for (const k of ["chunkSize", "messageSize", "maxChunks", "frameSize"] as const) {
    if (!Number.isSafeInteger(l[k]) || l[k] <= 0 || l[k] > DEFAULT_FRAME_LIMITS[k]) throw new WireError("LIMIT");
  }
  l.messageSize = Math.min(l.messageSize, l.chunkSize * l.maxChunks);
  return l;
}
function header(f: Omit<Frame, "data"> | Frame): Uint8Array {
  const { data: _, ...rest } = f as Frame;
  const bytes = canonicalBytes(rest);
  const result = new Uint8Array(bytes.length + 1);
  result.set(bytes); result[bytes.length] = 10;
  return result;
}
function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const result = new Uint8Array(a.length + b.length);
  result.set(a); result.set(b, a.length);
  return result;
}
export function splitFrames(bytes: Uint8Array, sid: string, cipher: FrameCipher,
  options: Partial<FrameLimits> & { mid?: string } = {}): Frame[] {
  const { mid = randomId(), ...config } = options;
  const l = limits(config);
  if (!isHexId(sid) || !isHexId(mid)) throw new WireError("INVALID_MESSAGE");
  if (bytes.length === 0 || bytes.length > l.messageSize) throw new WireError("LIMIT");
  const count = Math.ceil(bytes.length / l.chunkSize);
  const frames: Frame[] = [];
  for (let seq = 0; seq < count; seq++) {
    const h = { v: 1, type: "mcp.frame", sid, mid, seq, count, size: bytes.length } as const;
    const plain = concat(header(h), bytes.subarray(seq * l.chunkSize, (seq + 1) * l.chunkSize));
    const frame: Frame = { ...h, data: base64url(cipher.seal(plain)) };
    if (encodeWire(frame).length > l.frameSize) throw new WireError("LIMIT");
    frames.push(frame);
  }
  return frames;
}
/** Share this budget across all simultaneous authenticated peer sessions. */
export class ReassemblyBudget {
  private allocated = 0;
  constructor(readonly maxBytes = MAX_REASSEMBLY_BYTES) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > MAX_REASSEMBLY_BYTES) throw new WireError("LIMIT");
  }
  get usedBytes(): number { return this.allocated; }
  reserve(n: number): boolean {
    if (!Number.isSafeInteger(n) || n <= 0 || this.allocated + n > this.maxBytes) return false;
    this.allocated += n; return true;
  }
  release(n: number): void {
    if (!Number.isSafeInteger(n) || n < 0 || n > this.allocated) throw new WireError("INVALID_MESSAGE");
    this.allocated -= n;
  }
}
/** Replay-ledger entry: one SHA-256 per accepted piece, kept until close. */
interface Pieces { size: number; count: number; hashes: Uint8Array[] }
interface Incoming { mid: string; bytes: Uint8Array; deadline: number }
/** Bytes held per message after delivery (hashes plus bookkeeping). */
const ledgerBytes = (count: number) => count * 32 + 256;
const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Reassembles frames of one session protected by an ordered stateful cipher
 * (wire v1 §5). Exactly one message may be arriving at a time and its pieces
 * must arrive in seq order. Every error, including expiry of the incomplete
 * message, is fatal: the reassembler closes and the session must be renewed.
 */
export class FrameReassembler {
  private readonly seen = new Map<string, Pieces>();
  private partial?: Incoming;
  private reserved = 0;
  private closed = false;
  private readonly l: FrameLimits;
  constructor(readonly sid: string, private readonly cipher: FrameCipher,
    private readonly budget = new ReassemblyBudget(), config: Partial<FrameLimits> = {},
    private readonly now: () => number = () => performance.now()) {
    if (!isHexId(sid)) throw new WireError("INVALID_MESSAGE");
    this.l = limits(config);
  }
  private reserve(n: number): void {
    if (!this.budget.reserve(n)) throw new WireError("LIMIT");
    this.reserved += n;
  }
  private release(n: number): void {
    this.budget.release(n); this.reserved -= n;
  }
  /** Close the session if its incomplete message outlived the reassembly lifetime. Returns 1 if it did. */
  expire(): number {
    if (this.closed || !this.partial || this.now() < this.partial.deadline) return 0;
    this.close();
    return 1;
  }
  close(): void {
    this.closed = true;
    this.partial = undefined;
    if (this.reserved) this.release(this.reserved);
    this.seen.clear();
  }
  accept(frame: Frame): Uint8Array | undefined {
    if (this.closed) throw new WireError("SESSION_CLOSED");
    try { return this.acceptInner(frame); }
    catch (e) {
      this.close();
      throw e instanceof WireError ? e : new WireError("AUTH_FAILED");
    }
  }
  private acceptInner(frame: Frame): Uint8Array | undefined {
    if (this.partial && this.now() >= this.partial.deadline) throw new WireError("EXPIRED");
    if (!validateFrameShape(frame) || frame.sid !== this.sid || encodeWire(frame).length > this.l.frameSize ||
      frame.size > this.l.messageSize || frame.count !== Math.ceil(frame.size / this.l.chunkSize) ||
      frame.count > this.l.maxChunks) throw new WireError("INVALID_MESSAGE");
    const h = header(frame);
    const sealed = unbase64url(frame.data);
    // Identity of a piece is its outer header plus ciphertext; a repeat is
    // recognized without decrypting, since the ordered cipher cannot reopen it.
    const hash = sha256(h, sealed);
    const old = this.seen.get(frame.mid);
    let p: Incoming;
    if (old) {
      if (old.size !== frame.size || old.count !== frame.count) throw new WireError("FRAME_CONFLICT");
      const prior = old.hashes[frame.seq];
      if (prior) {
        if (!equal(prior, hash)) throw new WireError("FRAME_CONFLICT");
        return undefined;
      }
      const current = this.partial;
      if (frame.seq !== old.hashes.length || !current || current.mid !== frame.mid) throw new WireError("INVALID_MESSAGE");
      p = current;
    } else {
      if (frame.seq !== 0 || this.partial) throw new WireError("INVALID_MESSAGE");
      if (this.seen.size >= MAX_SESSION_MESSAGES) throw new WireError("LIMIT");
      this.reserve(frame.size + ledgerBytes(frame.count));
      this.seen.set(frame.mid, { size: frame.size, count: frame.count, hashes: [] });
      p = this.partial = { mid: frame.mid, bytes: new Uint8Array(frame.size), deadline: this.now() + REASSEMBLY_TIMEOUT_MS };
    }
    const plain = this.cipher.open(sealed);
    const size = Math.min(this.l.chunkSize, frame.size - frame.seq * this.l.chunkSize);
    if (plain.length !== h.length + size || !h.every((b, i) => b === plain[i])) throw new WireError("AUTH_FAILED");
    p.bytes.set(plain.subarray(h.length), frame.seq * this.l.chunkSize);
    this.seen.get(frame.mid)!.hashes.push(hash);
    if (frame.seq + 1 !== frame.count) return undefined;
    this.partial = undefined;
    // The plaintext is handed off; only the replay ledger stays reserved.
    this.release(frame.size);
    return p.bytes;
  }
}
