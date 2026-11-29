import type { MistTransport } from "./types.js";

/** Structural subset of @tik-choco/mistseed/node; no runtime dependency on it. */
export interface MistseedNode {
  currentNodeId(): string;
  ensureNode(): Promise<{ sendMessage(to: string, bytes: Uint8Array, delivery: 0, room: string): void }>;
  acquireRoom(room: string): { ready: Promise<void> | null; release(): void };
  subscribeRoom(room: string, cb: (event: number, from: string, payload: unknown) => void): () => void;
  onNetworkDisabled?(cb: () => void): () => void;
}
interface Room {
  refs: number; ready: Promise<void>; send?: (to: string, bytes: Uint8Array) => void;
  release?: () => void; peers: Set<string>; stopped: boolean;
}
function toBytes(value: unknown): Uint8Array | undefined {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (Array.isArray(value) && value.every(x => Number.isInteger(x) && x >= 0 && x <= 255)) return Uint8Array.from(value);
}

/** Adapt the shared node facade (e.g. import * as node from '@tik-choco/mistseed/node'). */
export function fromMistseed(node: MistseedNode): MistTransport {
  const rooms = new Map<string, Room>();
  const messages = new Set<(room: string, from: string, bytes: Uint8Array) => void>();
  const peers = new Set<(room: string, from: string, connected: boolean) => void>();
  const stop = (room: string, entry: Room) => {
    if (entry.stopped) return;
    entry.stopped = true; entry.send = undefined;
    if (rooms.get(room) === entry) rooms.delete(room);
    for (const from of entry.peers) for (const cb of peers) cb(room, from, false);
    entry.release?.();
  };
  return {
    get selfNodeId() { return node.currentNodeId(); },
    async join(room) {
      const existing = rooms.get(room);
      if (existing) { existing.refs++; return existing.ready; }
      const entry: Room = { refs: 1, ready: Promise.resolve(), peers: new Set(), stopped: false };
      rooms.set(room, entry);
      entry.ready = (async () => {
        const shared = await node.ensureNode();
        if (entry.stopped) throw new Error("Room lease released");
        const unsubscribe = node.subscribeRoom(room, (event, from, payload) => {
          if (entry.stopped || !from) return;
          if (event === 0) {
            const bytes = toBytes(payload);
            if (bytes) { entry.peers.add(from); for (const cb of messages) cb(room, from, bytes); }
          } else if (event === 2 || event === 3) {
            if (event === 2) entry.peers.add(from); else entry.peers.delete(from);
            for (const cb of peers) cb(room, from, event === 2);
          }
        });
        let lease: ReturnType<MistseedNode["acquireRoom"]> | undefined;
        let disabled: (() => void) | undefined;
        entry.release = () => { unsubscribe(); disabled?.(); lease?.release(); };
        try {
          lease = node.acquireRoom(room);
          disabled = node.onNetworkDisabled?.(() => stop(room, entry));
          await lease.ready;
          if (entry.stopped) throw new Error("Room lease released");
          entry.send = (to, bytes) => shared.sendMessage(to, bytes, 0, room);
        } catch (error) { stop(room, entry); throw error; }
      })().catch(error => { stop(room, entry); throw error; });
      return entry.ready;
    },
    leave(room) { const entry = rooms.get(room); if (entry && --entry.refs === 0) stop(room, entry); },
    send(room, toNodeId, bytes) {
      const send = rooms.get(room)?.send;
      if (!send || !toNodeId) throw new Error("Room not ready or missing destination");
      send(toNodeId, bytes);
    },
    onMessage(cb) { messages.add(cb); return () => { messages.delete(cb); }; },
    onPeer(cb) { peers.add(cb); return () => { peers.delete(cb); }; },
  };
}
