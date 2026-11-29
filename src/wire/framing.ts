import { base64url, isHexId, randomId, unbase64url } from "./encoding.js";
import { WireError } from "./errors.js";
import { canonicalBytes } from "./json.js";
import { CHUNK_SIZE, MAX_CHUNKS, MAX_FRAME_SIZE, MAX_INCOMPLETE, MAX_MESSAGE_SIZE, MAX_REASSEMBLY_BYTES,
  MAX_SESSION_MESSAGES, REASSEMBLY_TIMEOUT_MS, encodeWire, validateFrameShape } from "./messages.js";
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
interface Pending {
  count: number; size: number; deadline: number; reserved: number;
  parts: Map<number, { bytes: Uint8Array; data: string }>;
}
export class FrameReassembler {
  private readonly pending = new Map<string, Pending>();
  private readonly seen = new Set<string>();
  private closed = false;
  private readonly l: FrameLimits;
  constructor(readonly sid: string, private readonly cipher: FrameCipher,
    private readonly budget = new ReassemblyBudget(), config: Partial<FrameLimits> = {},
    private readonly now: () => number = () => performance.now()) {
    if (!isHexId(sid)) throw new WireError("INVALID_MESSAGE");
    this.l = limits(config);
  }
  private discard(mid: string): void {
    const p = this.pending.get(mid);
    if (p) { this.budget.release(p.reserved); this.pending.delete(mid); }
  }
  expire(): number {
    const now = this.now();
    let expired = 0;
    for (const [mid, p] of this.pending) if (now >= p.deadline) { this.discard(mid); expired++; }
    return expired;
  }
  close(): void {
    this.closed = true;
    for (const mid of this.pending.keys()) this.discard(mid);
    this.seen.clear();
  }
  accept(frame: Frame): Uint8Array | undefined {
    if (this.closed) throw new WireError("SESSION_CLOSED");
    this.expire();
    if (!validateFrameShape(frame) || frame.sid !== this.sid || encodeWire(frame).length > this.l.frameSize ||
      frame.size > this.l.messageSize || frame.count !== Math.ceil(frame.size / this.l.chunkSize) ||
      frame.count > this.l.maxChunks) throw new WireError("INVALID_MESSAGE");
    let p = this.pending.get(frame.mid);
    if (!p && this.seen.has(frame.mid)) return undefined;
    const old = p?.parts.get(frame.seq);
    if (old?.data === frame.data && p?.size === frame.size && p.count === frame.count) return undefined;
    try {
      const h = header(frame);
      const plain = this.cipher.open(unbase64url(frame.data));
      const size = Math.min(this.l.chunkSize, frame.size - frame.seq * this.l.chunkSize);
      if (plain.length !== h.length + size || !h.every((b, i) => b === plain[i])) throw new WireError("AUTH_FAILED");
      if (p && (p.count !== frame.count || p.size !== frame.size)) throw new WireError("FRAME_CONFLICT");
      const chunk = plain.slice(h.length);
      if (old) {
        if (!old.bytes.every((b, i) => b === chunk[i])) throw new WireError("FRAME_CONFLICT");
        return undefined;
      }
      if (!p) {
        if (this.seen.size >= MAX_SESSION_MESSAGES || this.pending.size >= MAX_INCOMPLETE) throw new WireError("LIMIT");
        // Reserve the worst-case retained base64 strings (UTF-16) plus plaintext.
        const reserved = frame.size + frame.count * this.l.frameSize * 2;
        if (!this.budget.reserve(reserved)) throw new WireError("LIMIT");
        p = { count: frame.count, size: frame.size, deadline: this.now() + REASSEMBLY_TIMEOUT_MS, reserved, parts: new Map() };
        this.pending.set(frame.mid, p); this.seen.add(frame.mid);
      }
      p.parts.set(frame.seq, { bytes: chunk, data: frame.data });
      if (p.parts.size !== p.count) return undefined;
      const result = new Uint8Array(p.size);
      for (let i = 0; i < p.count; i++) result.set(p.parts.get(i)!.bytes, i * this.l.chunkSize);
      this.discard(frame.mid);
      return result;
    } catch (e) {
      this.close();
      throw e instanceof WireError ? e : new WireError("AUTH_FAILED");
    }
  }
}
