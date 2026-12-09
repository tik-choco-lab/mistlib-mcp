import { base64url, exactKeys, unbase64url } from "../wire/encoding.js";
import { canonicalBytes, isObject, parseJson } from "../wire/json.js";
import type { JsonObject } from "../wire/json.js";
import { decodeWire, encodeWire, MAX_FRAME_SIZE } from "../wire/messages.js";
import type { HandshakeType, Hello, WireMessage } from "../wire/messages.js";
import { normalizePairingCode, ed25519PublicKeyFromDidKey } from "../wire/noise-session.js";
import type { ClosableFrameCipher } from "../wire/noise-session.js";
import { isProviderTicket, ticketSigningBytes } from "../wire/credentials.js";
import type { ProviderTicket } from "../wire/credentials.js";
import type { MistTransport } from "./types.js";

export const PAIRING_KEY = "mist-mcp:v1:pairing";
export const SESSION_TIMEOUT = 15_000;
export const LIVENESS_TIMEOUT = 45_000;
export const PAIR_TIMEOUT = 120_000;
export const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
export async function sha256(bytes: Uint8Array): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource)));
}
export async function pairingRoom(code: string): Promise<string> {
  return "mcp-pair-v1-" + (await sha256(new TextEncoder().encode("mist-mcp/v1/pair-room|" + normalizePairingCode(code)))).slice(0, 32);
}
export const isPermanentRoom = (room: unknown): room is string => typeof room === "string" && /^mcp-v1-[0-9a-f]{32}$/.test(room);
export const cancelled = () => new Error("Provider operation cancelled");
export function check(signal: AbortSignal): void { if (signal.aborted) throw cancelled(); }

export function abortable<T>(value: T | Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(cancelled());
    if (signal.aborted) abort(); else signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(value).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
export function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(cancelled()); return; }
    const abort = () => { clearTimeout(timer); reject(cancelled()); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

type Received = { from: string; message: WireMessage };
/** One bounded, ordered inbox for a room. Select a single directed peer and sid
 * before processing any handshake or application records. */
export class Inbox {
  private queue: Received[] = [];
  private wake?: () => void;
  private peer?: string;
  private sid?: string;
  private bootNonce?: string;
  private readonly off: (() => void)[];
  constructor(private readonly transport: MistTransport, readonly room: string, private readonly controller: AbortController) {
    this.off = [transport.onMessage((r, from, bytes) => {
      if (controller.signal.aborted || r !== room || from === transport.selfNodeId || (this.peer && from !== this.peer)) return;
      if (bytes.byteLength > MAX_FRAME_SIZE) return;
      let message: WireMessage;
      try { message = decodeWire(bytes); } catch { return; }
      // The gateway's node ID survives a restart; a new boot nonce from the
      // selected node means this session's peer is gone.
      if (this.sid && this.bootNonce && message.type === "mcp.hello" && message.bootNonce !== this.bootNonce) { controller.abort(); return; }
      if (this.sid ? (message.type === "mcp.hello" || message.sid !== this.sid) : message.type !== "mcp.hello") return;
      if (this.queue.length >= 128) { controller.abort(); return; }
      this.queue.push({ from, message }); this.wake?.();
    }), transport.onPeer((r, from, connected) => {
      if (r === room && this.peer === from && !connected) controller.abort();
    })];
  }
  /** Select the directed peer and sid; a later hello from that peer with a different `bootNonce` aborts. */
  select(peer: string, sid: string, bootNonce?: string): void { this.peer = peer; this.sid = sid; this.bootNonce = bootNonce; this.queue = []; }
  async next(): Promise<Received> {
    const signal = this.controller.signal;
    while (!this.queue.length) {
      check(signal);
      await abortable(new Promise<void>(resolve => { this.wake = resolve; }), signal);
      this.wake = undefined;
    }
    check(signal);
    return this.queue.shift()!;
  }
  async hello(predicate: (hello: Hello) => boolean): Promise<{ from: string; hello: Hello }> {
    while (true) {
      const { from, message } = await this.next();
      if (message.type === "mcp.hello" && predicate(message)) return { from, hello: message };
    }
  }
  async send(message: WireMessage): Promise<void> {
    check(this.controller.signal);
    if (!this.peer) throw new Error("No selected peer");
    await abortable(this.transport.send(this.room, this.peer, encodeWire(message)), this.controller.signal);
  }
  async sendData(type: HandshakeType | "mcp.close", data: Uint8Array): Promise<void> {
    await this.send({ v: 1, type, sid: this.sid!, data: base64url(data) });
  }
  async receiveData(type: HandshakeType): Promise<Uint8Array> {
    const { message } = await this.next();
    if (message.type !== type) throw new Error("Unexpected handshake record");
    return unbase64url(message.data);
  }
  close(): void { this.controller.abort(); this.off.forEach(off => off()); this.queue = []; this.wake = undefined; }
}

/** Bind protected control payloads to their outer type and exchange ID. */
export function sealControl(cipher: ClosableFrameCipher, type: HandshakeType | "mcp.close", sid: string, body: JsonObject): Uint8Array {
  return cipher.seal(canonicalBytes({ v: 1, type, sid, body }));
}
export function openControl(cipher: ClosableFrameCipher, type: HandshakeType | "mcp.close", sid: string, data: Uint8Array): JsonObject {
  const message = parseJson(cipher.open(data));
  if (!isObject(message) || !exactKeys(message, ["v", "type", "sid", "body"]) || message.v !== 1 ||
      message.type !== type || message.sid !== sid || !isObject(message.body)) throw new Error("Invalid protected control record");
  return message.body;
}
export async function validateTicket(value: unknown, did: string, leaf: string, origin: string, instance: string): Promise<ProviderTicket> {
  const key = ed25519PublicKeyFromDidKey(did);
  if (!key || !isProviderTicket(value) || value.iss !== did || value.aud !== leaf || value.origin !== origin || value.instance !== instance)
    throw new Error("Invalid provider ticket");
  const now = Math.floor(Date.now() / 1000);
  if (value.nbf > now || now >= value.exp) throw new Error("Provider ticket expired");
  const publicKey = await crypto.subtle.importKey("raw", key as BufferSource, "Ed25519", false, ["verify"]);
  if (!await crypto.subtle.verify("Ed25519", publicKey, unbase64url(value.sig) as BufferSource, ticketSigningBytes(value) as BufferSource))
    throw new Error("Invalid provider ticket signature");
  return value;
}
