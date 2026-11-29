import { exactKeys, isHexId, isToken, isUint, unbase64url } from "./encoding.js";
import { canonicalBytes, isObject, parseJson } from "./json.js";
import { WireError } from "./errors.js";

export const MCP_VERSION = "2025-11-25";
export const CHUNK_SIZE = 12 * 1024;
/** Max plaintext sealed per frame: one chunk plus its canonical frame header (spec/wire-v1.md). */
export const FRAME_HEADER_ALLOWANCE = 512;
export const MAX_SEALED_PLAINTEXT = CHUNK_SIZE + FRAME_HEADER_ALLOWANCE;
/** Maximum canonical frame header (without data), including the LF separator. */
export const MAX_FRAME_HEADER_SIZE = 143;
/** FrameCipher must support this many plaintext bytes, inclusive. */
export const MAX_FRAME_PLAIN_SIZE = CHUNK_SIZE + MAX_FRAME_HEADER_SIZE;
export const MAX_MESSAGE_SIZE = 512 * 1024;
export const MAX_FRAME_SIZE = 18 * 1024;
export const MAX_CONTROL_SIZE = 8 * 1024;
export const MAX_CHUNKS = 43;
/** An ordered session cipher admits one arriving message at a time (spec/wire-v1.md §5). */
export const MAX_INCOMPLETE = 1;
export const MAX_REASSEMBLY_BYTES = 16 * 1024 * 1024;
export const REASSEMBLY_TIMEOUT_MS = 10_000;
export const MAX_SESSION_MESSAGES = 4096;
export const MAX_PEER_CALLS = 4;
export const MAX_TOTAL_CALLS = 32;
export const MAX_TOOLS = 64;
export const MAX_TOOL_BYTES = 16 * 1024;
export const INIT_TIMEOUT_MS = 15_000;
export const CALL_TIMEOUT_MS = 30_000;
export const MAX_CALL_TIMEOUT_MS = 120_000;

export interface Hello {
  v: 1; type: "mcp.hello"; gatewayDid: string; instance: string; bootNonce: string;
  mcpVersions: string[];
  limits: { chunkSize: number; messageSize: number; frameSize: number; maxChunks: number };
}
export const HANDSHAKE_TYPES = ["mcp.pair.challenge", "mcp.pair.proof", "mcp.pair.grant",
  "mcp.auth.challenge", "mcp.auth.proof", "mcp.auth.grant", "mcp.auth.accept"] as const;
export type HandshakeType = typeof HANDSHAKE_TYPES[number];
/** Opaque secure-channel payload. No credentials may appear in the outer envelope. */
export interface HandshakeMessage {
  v: 1; type: HandshakeType; sid: string; data: string;
}
export interface Frame {
  v: 1; type: "mcp.frame"; sid: string; mid: string;
  seq: number; count: number; size: number; data: string;
}
export interface Close { v: 1; type: "mcp.close"; sid: string; data: string }
export type WireMessage = Hello | HandshakeMessage | Frame | Close;
const bounded = (v: unknown, max: number) => isUint(v) && v > 0 && v <= max;
const payload = (v: unknown): boolean => {
  try { return typeof v === "string" && v.length > 0 && v.length <= MAX_FRAME_SIZE && unbase64url(v).length > 0; }
  catch { return false; }
};
export function validateFrameShape(v: unknown): v is Frame {
  return isObject(v) && exactKeys(v, ["v", "type", "sid", "mid", "seq", "count", "size", "data"]) &&
    v.v === 1 && v.type === "mcp.frame" && isHexId(v.sid) && isHexId(v.mid) &&
    isUint(v.seq) && isUint(v.count) && v.count >= 1 && v.count <= MAX_CHUNKS && v.seq < v.count &&
    bounded(v.size, MAX_MESSAGE_SIZE) && payload(v.data);
}
export function isWireMessage(v: unknown): v is WireMessage {
  if (!isObject(v) || v.v !== 1) return false;
  if (v.type === "mcp.frame") return validateFrameShape(v);
  if (v.type === "mcp.hello") {
    const l = v.limits;
    return exactKeys(v, ["v", "type", "gatewayDid", "instance", "bootNonce", "mcpVersions", "limits"]) &&
      isToken(v.gatewayDid) && isToken(v.instance) && isHexId(v.bootNonce) &&
      Array.isArray(v.mcpVersions) && v.mcpVersions.length > 0 && v.mcpVersions.length <= 8 &&
      v.mcpVersions.every(x => typeof x === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x)) &&
      new Set(v.mcpVersions).size === v.mcpVersions.length &&
      isObject(l) && exactKeys(l, ["chunkSize", "messageSize", "frameSize", "maxChunks"]) &&
      bounded(l.chunkSize, CHUNK_SIZE) && bounded(l.messageSize, MAX_MESSAGE_SIZE) &&
      bounded(l.frameSize, MAX_FRAME_SIZE) && bounded(l.maxChunks, MAX_CHUNKS) &&
      (l.messageSize as number) <= (l.chunkSize as number) * (l.maxChunks as number);
  }
  return (v.type === "mcp.close" || HANDSHAKE_TYPES.some(t => t === v.type)) &&
    exactKeys(v, ["v", "type", "sid", "data"]) && isHexId(v.sid) && payload(v.data);
}
export function encodeWire(message: WireMessage): Uint8Array {
  if (!isWireMessage(message)) throw new WireError("INVALID_MESSAGE");
  const bytes = canonicalBytes(message);
  if (bytes.length > (message.type === "mcp.frame" ? MAX_FRAME_SIZE : MAX_CONTROL_SIZE)) throw new WireError("LIMIT");
  return bytes;
}
export function decodeWire(bytes: Uint8Array): WireMessage {
  if (bytes.length > MAX_FRAME_SIZE) throw new WireError("LIMIT");
  try {
    const v = parseJson(bytes);
    if (!isWireMessage(v)) throw new WireError("INVALID_MESSAGE");
    if (v.type !== "mcp.frame" && bytes.length > MAX_CONTROL_SIZE) throw new WireError("LIMIT");
    return v;
  } catch (e) {
    if (e instanceof WireError) throw e;
    throw new WireError("INVALID_MESSAGE");
  }
}
