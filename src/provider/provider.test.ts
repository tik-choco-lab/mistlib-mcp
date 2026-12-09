import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProvider } from "./provider.js";
import { ed25519DidKey } from "./identity.js";
import { fromMistseed } from "./mistseed.js";
import type { MistTransport, PairingStorage, Provider } from "./types.js";
import { pairingRoom, PAIRING_KEY, openControl, sealControl } from "./protocol.js";
import { bindSession, generateStaticKeypair, pairResponder, reconnectResponder, webCryptoBindingSigner } from "../wire/noise-session.js";
import type { BindingSigner, StaticKeypair, SecureSession } from "../wire/noise-session.js";
import { base64url, unbase64url, randomId } from "../wire/encoding.js";
import { WIRE_CODES } from "../wire/errors.js";
import { grantSigningBytes, ticketSigningBytes } from "../wire/credentials.js";
import type { NamespaceGrant } from "../wire/credentials.js";
import { sha256Hex } from "../wire/sha256.js";
import { GRANT_NOTIFICATION } from "./provider.js";
import type { ProviderTicket } from "../wire/credentials.js";
import { canonicalBytes, parseJson } from "../wire/json.js";
import type { JsonObject } from "../wire/json.js";
import { decodeWire, encodeWire, MCP_VERSION } from "../wire/messages.js";
import type { WireMessage, Hello, HandshakeType } from "../wire/messages.js";
import { DEFAULT_FRAME_LIMITS, splitFrames, FrameReassembler } from "../wire/framing.js";
import { DEFINITION_DIGEST_META, definitionDigest, type ToolDefinition } from "../mcp/server.js";

const ORIGIN = "https://notes.example";
const CODE = "7K3M-9QX2-H4TB-8NVR-C5WD-1PZE-6A";
const ROOM = "mcp-v1-0123456789abcdef0123456789abcdef";
const schema = { type: "object" as const, properties: {}, additionalProperties: false };
const listTool = { inputSchema: schema, annotations: { readOnlyHint: true } };
const createTool = { inputSchema: schema };
/** tools/call params as the gateway sends them, bound to the approved definition. */
const callParams = (name: string, definition: ToolDefinition) =>
  ({ name, _meta: { [DEFINITION_DIGEST_META]: definitionDigest(name, definition) } });
async function signer(): Promise<BindingSigner> {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]) as CryptoKeyPair;
  return webCryptoBindingSigner(ed25519DidKey(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))), pair.privateKey);
}
class Store implements PairingStorage {
  data = new Map<string, string>();
  getItem(k: string) { return this.data.get(k) ?? null; }
  setItem(k: string, v: string) { this.data.set(k, v); }
  removeItem(k: string) { this.data.delete(k); }
}
class Bus {
  nodes = new Map<string, Endpoint>();
  sent: { room: string; from: string; to: string; message: WireMessage }[] = [];
  node(id: string) { const node = new Endpoint(this, id); this.nodes.set(id, node); return node; }
}
class Endpoint implements MistTransport {
  rooms = new Set<string>();
  messages = new Set<Parameters<MistTransport["onMessage"]>[0]>();
  peers = new Set<Parameters<MistTransport["onPeer"]>[0]>();
  failSend = false;
  constructor(private bus: Bus, readonly selfNodeId: string) {}
  join(room: string) {
    if (this.rooms.has(room)) return;
    this.rooms.add(room);
    for (const node of this.bus.nodes.values()) if (node !== this && node.rooms.has(room)) {
      for (const cb of node.peers) cb(room, this.selfNodeId, true);
      for (const cb of this.peers) cb(room, node.selfNodeId, true);
    }
  }
  leave(room: string) {
    if (!this.rooms.delete(room)) return;
    for (const node of this.bus.nodes.values()) if (node !== this && node.rooms.has(room)) {
      for (const cb of node.peers) cb(room, this.selfNodeId, false);
      for (const cb of this.peers) cb(room, node.selfNodeId, false);
    }
  }
  send(room: string, to: string, bytes: Uint8Array) {
    const target = this.bus.nodes.get(to);
    if (this.failSend || !this.rooms.has(room) || !target?.rooms.has(room)) throw new Error("Delivery failed");
    this.bus.sent.push({ room, from: this.selfNodeId, to, message: decodeWire(bytes) });
    // Reliable, directed, asynchronous delivery (like the room transport).
    queueMicrotask(() => { if (target.rooms.has(room)) for (const cb of target.messages) cb(room, this.selfNodeId, bytes.slice()); });
  }
  onMessage(cb: Parameters<MistTransport["onMessage"]>[0]) { this.messages.add(cb); return () => { this.messages.delete(cb); }; }
  onPeer(cb: Parameters<MistTransport["onPeer"]>[0]) { this.peers.add(cb); return () => { this.peers.delete(cb); }; }
}
class Exchange {
  queue: WireMessage[] = [];
  wake?: () => void;
  closed = false;
  session?: SecureSession;
  constructor(readonly node: Endpoint, readonly room: string, readonly from: string, readonly sid: string) {}
  push(message: WireMessage) { this.queue.push(message); this.wake?.(); }
  async next(): Promise<WireMessage> {
    while (!this.queue.length && !this.closed) await new Promise<void>(resolve => { this.wake = resolve; });
    if (this.closed) throw new Error("Exchange closed");
    return this.queue.shift()!;
  }
  send(type: HandshakeType | "mcp.close", data: Uint8Array) { this.node.send(this.room, this.from, encodeWire({ v: 1, type, sid: this.sid, data: base64url(data) })); }
  async receive(type: HandshakeType) {
    const message = await this.next();
    if (message.type !== type) throw new Error("Unexpected message");
    return unbase64url(message.data);
  }
  close() { this.closed = true; this.session?.cipher.close(); this.wake?.(); }
}
class Client {
  responses: JsonObject[] = [];
  constructor(readonly exchange: Exchange, readonly session: SecureSession) {}
  send(message: JsonObject) {
    for (const frame of splitFrames(canonicalBytes(message), this.exchange.sid, this.session.cipher))
      this.exchange.node.send(this.exchange.room, this.exchange.from, encodeWire(frame));
  }
  async rpc(id: number, method: string, params: JsonObject = {}) {
    this.send({ jsonrpc: "2.0", id, method, params });
    await vi.waitFor(() => expect(this.responses.some(r => r.id === id)).toBe(true));
    return this.responses.find(r => r.id === id)!;
  }
  async initialize() {
    await this.rpc(1, "initialize", { protocolVersion: MCP_VERSION, capabilities: {}, clientInfo: { name: "gateway", version: "1" } });
    this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  }
}
class Gateway {
  readonly hello: Hello;
  private exchanges = new Map<string, Exchange>();
  clients: Client[] = [];
  errors: unknown[] = [];
  paired?: { did: string; staticKey: Uint8Array; ticket: ProviderTicket };
  constructor(readonly node: Endpoint, readonly key: StaticKeypair, readonly identity: BindingSigner, readonly pairRoom: string) {
    this.hello = { v: 1, type: "mcp.hello", gatewayDid: identity.did, instance: "stable", bootNonce: randomId(), mcpVersions: [MCP_VERSION], limits: DEFAULT_FRAME_LIMITS };
    node.onPeer((room, from, connected) => {
      if (connected) node.send(room, from, encodeWire(this.hello));
      else for (const ex of this.exchanges.values()) if (ex.from === from && ex.room === room) ex.close();
    });
    node.onMessage((room, from, bytes) => {
      const message = decodeWire(bytes);
      if (message.type === "mcp.hello") return;
      const existing = this.exchanges.get(message.sid);
      if (existing) { existing.push(message); return; }
      if (message.type !== "mcp.pair.challenge" && message.type !== "mcp.auth.challenge") return;
      const ex = new Exchange(node, room, from, message.sid); ex.push(message); this.exchanges.set(message.sid, ex);
      void this.handle(ex, message.type === "mcp.pair.challenge").catch(e => { if (!ex.closed) this.errors.push(e); }).finally(() => ex.close());
    });
  }
  static async create(bus: Bus, id = "gateway", joinPair = true) {
    const gateway = new Gateway(bus.node(id), await generateStaticKeypair(), await signer(), await pairingRoom(CODE));
    if (joinPair) gateway.node.join(gateway.pairRoom);
    gateway.node.join(ROOM); return gateway;
  }
  private async handle(ex: Exchange, pairing: boolean) {
    const prologue = { roomId: ex.room, initiatorNodeId: ex.from, responderNodeId: this.node.selfNodeId };
    const hs = pairing ? await pairResponder({ localStatic: this.key, code: CODE, prologue }) :
      await reconnectResponder({ localStatic: this.key, prologue });
    try {
      const proof = pairing ? "mcp.pair.proof" : "mcp.auth.proof";
      hs.readMessage(await ex.receive(pairing ? "mcp.pair.challenge" : "mcp.auth.challenge"));
      ex.send(proof, hs.writeMessage());
      if (pairing) hs.readMessage(await ex.receive(proof));
      const result = hs.finish();
      const binding = await bindSession(result, { signer: this.identity, expectedRemoteDid: pairing ? undefined : this.paired!.did });
      const session = ex.session = await binding.accept(await ex.receive(proof));
      ex.send(proof, binding.localBinding);
      const cipher = session.cipher;
      if (pairing) {
        const request = openControl(cipher, "mcp.pair.grant", ex.sid, await ex.receive("mcp.pair.grant"));
        expect(request.origin).toBe(ORIGIN);
        const now = Math.floor(Date.now() / 1000);
        const unsigned = { id: randomId(), iss: this.identity.did, aud: session.remoteDid, origin: ORIGIN, instance: this.hello.instance,
          actions: ["register"] as ["register"], nk: base64url(session.remoteStatic), epoch: 1, nbf: now - 1, exp: now + 3600 };
        const ticket: ProviderTicket = { ...unsigned, sig: base64url(await this.identity.sign(ticketSigningBytes(unsigned))) };
        this.paired = { did: session.remoteDid, staticKey: session.remoteStatic, ticket };
        ex.send("mcp.pair.grant", sealControl(cipher, "mcp.pair.grant", ex.sid, { room: ROOM, ticket } as unknown as JsonObject));
        return;
      }
      const auth = openControl(cipher, "mcp.auth.grant", ex.sid, await ex.receive("mcp.auth.grant"));
      // IK: the initiator key learned in the handshake must match the ticket's pinned key.
      expect(base64url(session.remoteStatic)).toBe(this.paired!.ticket.nk);
      expect(auth.ticket).toEqual(this.paired!.ticket); expect(auth.bootNonce).toBe(this.hello.bootNonce); expect(auth.limits).toEqual(this.hello.limits);
      ex.send("mcp.auth.accept", sealControl(cipher, "mcp.auth.accept", ex.sid, { namespace: auth.namespace, bootNonce: auth.bootNonce, limits: auth.limits }));
      const client = new Client(ex, session); this.clients.push(client);
      const rx = new FrameReassembler(ex.sid, cipher);
      try { while (!ex.closed) {
        const message = await ex.next();
        if (message.type === "mcp.close") { expect(openControl(cipher, "mcp.close", ex.sid, unbase64url(message.data))).toEqual({}); return; }
        if (message.type !== "mcp.frame") throw new Error("Unexpected application message");
        const bytes = rx.accept(message); if (bytes) client.responses.push(parseJson(bytes) as JsonObject);
      } } finally { rx.close(); }
    } finally { hs.close(); }
  }
  disconnect() { this.node.leave(ROOM); for (const ex of this.exchanges.values()) if (ex.room === ROOM) ex.close(); }
  reconnect() { this.hello.bootNonce = randomId(); this.node.join(ROOM); }
  close() { this.disconnect(); this.node.leave(this.pairRoom); for (const ex of this.exchanges.values()) ex.close(); }
}

class FakeLocks {
  private tails = new Map<string, Promise<void>>();
  request(name: string, options: { signal: AbortSignal }, callback: () => Promise<void>): Promise<void> {
    const tail = this.tails.get(name) ?? Promise.resolve();
    const task = tail.then(async () => { if (options.signal.aborted) throw new Error("Aborted"); await callback(); });
    this.tails.set(name, task.catch(() => {}));
    return task;
  }
}

describe("provider runtime", () => {
  let bus: Bus, gateway: Gateway, store: Store, leaf: BindingSigner;
  let providers: Provider[];
  beforeEach(async () => {
    vi.stubGlobal("location", { origin: ORIGIN }); vi.stubGlobal("navigator", {});
    bus = new Bus(); store = new Store(); providers = [];
    leaf = await signer(); gateway = await Gateway.create(bus);
  });
  afterEach(async () => { await Promise.all(providers.map(p => p.dispose())); gateway.close(); vi.unstubAllGlobals(); });
  function provider(id = "tab", confirm?: () => boolean | Promise<boolean>, namespace = "note") {
    const p = createProvider({ transport: bus.node(id), storage: store, namespace, title: "Notes", signer: leaf, confirm });
    providers.push(p); return p;
  }
  async function connected(p: Provider, count = 1) {
    await vi.waitFor(() => { expect(p.status.state).toBe("connected"); expect(gateway.clients).toHaveLength(count); }, { timeout: 5000 });
    return gateway.clients.at(-1)!;
  }
  it.each(["SHORT", "A".repeat(65), CODE.replace("K", "U")])(
    "rejects malformed pairing code %s before calling the transport",
    async code => {
      const p = provider();
      const transport = bus.nodes.get("tab")!;
      const calls = (["join", "leave", "send", "onMessage", "onPeer"] as const)
        .map(method => vi.spyOn(transport, method));

      await expect(p.pair(code)).rejects.toMatchObject({ code: WIRE_CODES.INVALID_PAIRING_CODE });
      for (const call of calls) expect(call).not.toHaveBeenCalled();
      expect(p.status.state).toBe("unpaired");
    },
  );
  it("pairs, initializes, lists, calls, notifies changes, reconnects and unpairs", async () => {
    const p = provider(); const calls = vi.fn(() => ({ notes: ["one"] }));
    const remove = p.registerTool("list", listTool, calls);
    const statuses: string[] = []; p.onStatus(s => statuses.push(s.state));
    await p.pair(CODE); const client = await connected(p);
    expect(p.status.fingerprint).toMatch(/^[a-f0-9]{64}$/); expect(store.getItem(PAIRING_KEY)).not.toBeNull();
    await client.initialize();
    expect(await client.rpc(2, "tools/list")).toMatchObject({ result: { tools: [{ name: "list" }] } });
    expect(await client.rpc(3, "tools/call", callParams("list", listTool))).toMatchObject({ result: { structuredContent: { notes: ["one"] } } });
    remove(); await vi.waitFor(() => expect(client.responses.some(r => r.method === "notifications/tools/list_changed")).toBe(true));
    gateway.disconnect(); await vi.waitFor(() => expect(p.status.state).toBe("error")); gateway.reconnect();
    const next = await connected(p, 2); expect(next.exchange.sid).not.toBe(client.exchange.sid);
    await next.initialize(); expect(await next.rpc(2, "tools/list")).toMatchObject({ result: { tools: [] } });
    expect(calls).toHaveBeenCalledTimes(1); await p.unpair(); expect(p.status.state).toBe("unpaired");
    expect(store.getItem(PAIRING_KEY)).toBeNull(); expect(statuses).toContain("connected"); expect(gateway.errors).toEqual([]);
  }, 15000);
  it.each([undefined, () => false])("refuses writes without positive confirmation (%s)", async confirm => {
    const p = provider("tab", confirm); const handler = vi.fn(() => ({ ok: true }));
    p.registerTool("create", createTool, handler);
    await p.pair(CODE); const client = await connected(p); await client.initialize();
    expect(await client.rpc(2, "tools/call", callParams("create", createTool))).toMatchObject({ error: { code: -32001 } });
    expect(handler).not.toHaveBeenCalled();
  });
  it("hands leadership to a waiting tab, reusing the origin pairing", async () => {
    vi.stubGlobal("navigator", { locks: new FakeLocks() });
    const first = provider("first"), second = provider("second");
    await first.pair(CODE); await vi.waitFor(() => expect(gateway.clients).toHaveLength(1));
    const leader = gateway.clients[0].exchange.from === "first" ? first : second;
    const waiting = leader === first ? second : first;
    expect(waiting.status.state).toBe("connecting"); await leader.dispose();
    await connected(waiting, 2); expect(gateway.clients[1].exchange.from).not.toBe(gateway.clients[0].exchange.from);
    await waiting.unpair(); expect(store.getItem(PAIRING_KEY)).toBeNull();
  });
  it("shares pairing across namespaces and forgets it for both", async () => {
    vi.stubGlobal("navigator", { locks: new FakeLocks() });
    const note = provider("note-tab"), other = provider("other-tab", undefined, "other");
    await note.pair(CODE);
    await vi.waitFor(() => { expect(note.status.state).toBe("connected"); expect(other.status.state).toBe("connected"); });
    expect(gateway.clients).toHaveLength(2);
    await other.unpair(); await vi.waitFor(() => expect(note.status.state).toBe("unpaired"));
    expect(other.status.state).toBe("unpaired"); expect(store.getItem(PAIRING_KEY)).toBeNull();
  });
  it("does not start a write if unpaired while confirmation is pending", async () => {
    let approve!: (allowed: boolean) => void;
    const confirm = vi.fn(() => new Promise<boolean>(resolve => { approve = resolve; }));
    const p = provider("tab", confirm); const handler = vi.fn(() => ({ ok: true }));
    p.registerTool("create", createTool, handler);
    await p.pair(CODE); const client = await connected(p); await client.initialize();
    client.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: callParams("create", createTool) });
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    await p.unpair(); approve(true);
    await Promise.resolve(); await Promise.resolve();
    expect(handler).not.toHaveBeenCalled();
  });
  it("ignores an unpaired gateway even when it advertises in the saved room", async () => {
    const p = provider(); await p.pair(CODE); await connected(p); gateway.disconnect();
    const stranger = await Gateway.create(bus, "stranger", false);
    try {
      await vi.waitFor(() => expect(bus.nodes.get("tab")!.rooms.has(ROOM)).toBe(true), { timeout: 5000 });
      gateway.reconnect(); await connected(p, 2);
      expect(bus.sent.filter(s => s.to === "stranger" && s.message.type === "mcp.auth.challenge")).toEqual([]);
      expect(stranger.clients).toEqual([]);
    } finally { stranger.close(); }
  }, 10000);
  it("never presents a ticket to an impostor copying the pinned hello", async () => {
    const p = provider(); await p.pair(CODE); await connected(p); gateway.disconnect();
    const stranger = await Gateway.create(bus, "impostor", false);
    stranger.hello.gatewayDid = gateway.hello.gatewayDid;
    stranger.paired = gateway.paired;
    try {
      await vi.waitFor(() => expect(bus.sent.some(s => s.to === "impostor" && s.message.type === "mcp.auth.challenge")).toBe(true), { timeout: 5000 });
      await vi.waitFor(() => expect(stranger.errors.length).toBeGreaterThan(0));
      expect(bus.sent.some(s => s.to === "impostor" && s.message.type === "mcp.auth.grant")).toBe(false);
      expect(stranger.clients).toHaveLength(0);
    } finally { stranger.close(); }
  }, 10000);
  it("reports the paired ticket and only a grant bound to it and to the current catalog", async () => {
    const p = provider(); p.registerTool("list", listTool, () => []);
    expect(p.access()).toBeUndefined();
    await p.pair(CODE); const client = await connected(p); await client.initialize();
    const listed = await client.rpc(2, "tools/list") as { result: { tools: JsonObject[] } };
    const catalogDigest = sha256Hex(canonicalBytes(listed.result.tools));
    expect(p.access()).toEqual({ gatewayDid: gateway.identity.did, ticket: gateway.paired!.ticket, catalogDigest, actions: [] });
    const ticket = gateway.paired!.ticket, now = Math.floor(Date.now() / 1000);
    const issue = async (fields: Partial<NamespaceGrant>) => {
      const unsigned = { id: randomId(), iss: ticket.iss, aud: ticket.aud, origin: ticket.origin, namespace: "note", ticketId: ticket.id,
        actions: ["read"] as NamespaceGrant["actions"], catalogDigest, localAgentAllowed: true, instance: ticket.instance,
        epoch: ticket.epoch, nbf: now - 1, exp: now + 600, ...fields };
      const grant = { ...unsigned, sig: base64url(await gateway.identity.sign(grantSigningBytes(unsigned))) };
      client.send({ jsonrpc: "2.0", method: GRANT_NOTIFICATION, params: { namespace: "note", grant } as unknown as JsonObject });
      return grant;
    };
    await issue({ epoch: ticket.epoch + 1 }); await client.rpc(3, "ping");
    expect(p.access()?.grant).toBeUndefined();
    const grant = await issue({}); await vi.waitFor(() => expect(p.access()?.grant).toEqual(grant));
    expect(p.access()?.actions).toEqual(["read"]);
    p.registerTool("other", listTool, () => []);
    expect(p.access()).toMatchObject({ actions: [] }); expect(p.access()?.grant).toBeUndefined();
    await p.unpair(); expect(p.access()).toBeUndefined();
  });
  it("ends the session when the gateway node announces a new boot, then reconnects", async () => {
    const p = provider(); await p.pair(CODE); await connected(p);
    gateway.node.send(ROOM, "tab", encodeWire(gateway.hello)); await client0Ping();
    expect(p.status.state).toBe("connected"); expect(gateway.clients).toHaveLength(1);
    gateway.hello.bootNonce = randomId(); gateway.node.send(ROOM, "tab", encodeWire(gateway.hello));
    await vi.waitFor(() => expect(p.status.state).not.toBe("connected"), { timeout: 1000 });
    await connected(p, 2);
    async function client0Ping() { const c = gateway.clients[0]; await c.initialize(); await c.rpc(2, "ping"); }
  }, 10000);
  it("closes the session on pagehide and reconnects when restored from the back/forward cache", async () => {
    const page = new EventTarget();
    vi.stubGlobal("addEventListener", page.addEventListener.bind(page));
    vi.stubGlobal("removeEventListener", page.removeEventListener.bind(page));
    const p = provider(); await p.pair(CODE); const client = await connected(p);
    page.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(bus.sent.some(s => s.from === "tab" && s.message.type === "mcp.close" &&
      s.message.sid === client.exchange.sid)).toBe(true));
    await vi.waitFor(() => expect(client.exchange.closed).toBe(true));
    page.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    await connected(p, 2); expect(gateway.errors).toEqual([]);
  }, 10000);
  it("reconnects after a failed response send without replaying the handler", async () => {
    const p = provider("tab", () => true); const handler = vi.fn(() => ({ ok: true }));
    p.registerTool("create", createTool, handler);
    await p.pair(CODE); const client = await connected(p); await client.initialize();
    const tab = bus.nodes.get("tab")!; tab.failSend = true;
    client.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: callParams("create", createTool) });
    await vi.waitFor(() => expect(p.status.state).toBe("error")); tab.failSend = false;
    await connected(p, 2); expect(handler).toHaveBeenCalledTimes(1);
  }, 10000);
});

it("uses only mistseed's shared lease and directed reliable sends", async () => {
  const release = vi.fn(), unsubscribe = vi.fn(), sendMessage = vi.fn();
  let event!: (event: number, from: string, payload: unknown) => void;
  const transport = fromMistseed({ currentNodeId: () => "tab", ensureNode: async () => ({ sendMessage }),
    acquireRoom: () => ({ ready: Promise.resolve(), release }), subscribeRoom: (_room, cb) => { event = cb; return unsubscribe; } });
  const receive = vi.fn(); transport.onMessage(receive);
  await transport.join("room"); await transport.join("room");
  transport.send("room", "peer", new Uint8Array([1])); expect(sendMessage).toHaveBeenCalledWith("peer", new Uint8Array([1]), 0, "room");
  event(0, "peer", [2]); expect(receive).toHaveBeenCalledWith("room", "peer", new Uint8Array([2]));
  transport.leave("room"); expect(release).not.toHaveBeenCalled(); transport.leave("room"); expect(release).toHaveBeenCalledTimes(1);
  expect(unsubscribe).toHaveBeenCalledTimes(1);
});
