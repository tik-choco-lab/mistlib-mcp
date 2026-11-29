import type { MistTransport } from "./types.js";

/** mistlib event codes delivered through a shared node handle. */
export const MIST_EVENT_RAW = 0;
export const MIST_EVENT_PEER_CONNECTED = 2;
export const MIST_EVENT_PEER_DISCONNECTED = 3;

/**
 * Structural shape of one handle from a shared-node scope (for example
 * `createSharedNodeScope` in @tik-choco/mistai). One handle owns one room.
 */
export interface SharedNodeHandle {
  init(): void | Promise<void>;
  onEvent(handler: (event: number, from: string, payload: unknown, room?: string) => void): void;
  joinRoom(room: string): void | Promise<void>;
  leaveRoom(room?: string): void;
  /** delivery 0 = reliable */
  sendMessage(to: string, payload: Uint8Array, delivery?: 0, room?: string): void;
}

function toBytes(payload: unknown): Uint8Array | undefined {
  if (payload instanceof Uint8Array) return payload;
  if (payload instanceof ArrayBuffer) return new Uint8Array(payload);
  if (ArrayBuffer.isView(payload)) return new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
  return undefined;
}

/**
 * Builds a MistTransport from a shared-node handle factory. Each joined room
 * gets its own handle, so leaving one room never releases another feature's
 * membership on the same underlying node.
 */
export function fromSharedNodeScope(createHandle: (selfNodeId: string) => SharedNodeHandle, selfNodeId: string): MistTransport {
  const rooms = new Map<string, { node: SharedNodeHandle; ready: Promise<void> }>();
  const messages = new Set<Parameters<MistTransport["onMessage"]>[0]>();
  const peers = new Set<Parameters<MistTransport["onPeer"]>[0]>();
  return {
    selfNodeId,
    join(room) {
      const existing = rooms.get(room);
      if (existing) return existing.ready;
      const node = createHandle(selfNodeId);
      const entry = { node, ready: Promise.resolve() };
      rooms.set(room, entry);
      entry.ready = (async () => {
        await node.init();
        if (rooms.get(room) !== entry) throw new Error("Room released");
        node.onEvent((event, from, payload) => {
          if (rooms.get(room) !== entry || !from) return;
          if (event === MIST_EVENT_RAW) {
            const bytes = toBytes(payload);
            if (bytes) for (const cb of messages) cb(room, from, bytes);
          } else if (event === MIST_EVENT_PEER_CONNECTED || event === MIST_EVENT_PEER_DISCONNECTED) {
            for (const cb of peers) cb(room, from, event === MIST_EVENT_PEER_CONNECTED);
          }
        });
        await node.joinRoom(room);
        if (rooms.get(room) !== entry) throw new Error("Room released");
      })().catch(error => {
        if (rooms.get(room) === entry) rooms.delete(room);
        node.leaveRoom();
        throw error;
      });
      return entry.ready;
    },
    leave(room) {
      const entry = rooms.get(room);
      rooms.delete(room);
      entry?.node.leaveRoom();
    },
    async send(room, to, bytes) {
      const entry = rooms.get(room);
      if (!entry || !to) throw new Error("Room or destination unavailable");
      await entry.ready;
      if (rooms.get(room) !== entry) throw new Error("Room released");
      entry.node.sendMessage(to, bytes, 0);
    },
    onMessage(cb) { messages.add(cb); return () => { messages.delete(cb); }; },
    onPeer(cb) { peers.add(cb); return () => { peers.delete(cb); }; },
  };
}
