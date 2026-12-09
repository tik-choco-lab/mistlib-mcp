import { McpServer, prepareTool } from "../mcp/server.js";
import type { ToolDefinition, ToolHandler } from "../mcp/server.js";
import { randomId, base64url, unbase64url, exactKeys, isToken } from "../wire/encoding.js";
import { isObject, canonicalJson, canonicalBytes, parseJson } from "../wire/json.js";
import type { JsonObject } from "../wire/json.js";
import { isNamespace } from "../wire/names.js";
import { isOrigin, isProviderTicket, isNamespaceGrant } from "../wire/credentials.js";
import type { ProviderTicket, NamespaceGrant } from "../wire/credentials.js";
import { sha256Hex } from "../wire/sha256.js";
import { MCP_VERSION, MAX_TOOLS, encodeWire } from "../wire/messages.js";
import { splitFrames, FrameReassembler } from "../wire/framing.js";
import { WIRE_CODES, WireError } from "../wire/errors.js";
import { pairInitiator, reconnectInitiator, bindSession, generateStaticKeypair, normalizePairingCode, ed25519PublicKeyFromDidKey } from "../wire/noise-session.js";
import type { BindingSigner, NoiseHandshake, StaticKeypair, ClosableFrameCipher, SecureSession } from "../wire/noise-session.js";
import { createOriginSigner } from "./identity.js";
import { Inbox, pairingRoom, isPermanentRoom, sha256, PAIRING_KEY, SESSION_TIMEOUT, PAIR_TIMEOUT, LIVENESS_TIMEOUT,
  validateTicket, sealControl, openControl, check, abortable, delay } from "./protocol.js";
import type { Provider, ProviderAccess, ProviderOptions, ProviderStatus, PairingStorage } from "./types.js";

interface Pairing {
  v: 1; gatewayDid: string; remoteStatic: string; localPrivate: string; localPublic: string;
  instance: string; room: string; ticket: ProviderTicket;
}
interface Registered { definition: ToolDefinition; handler: ToolHandler; remove?: () => void }
const localListeners = new Set<() => void>();
const broadcastChange = () => { for (const listener of [...localListeners]) listener(); };
const key32 = (value: unknown): value is string => {
  try { return typeof value === "string" && unbase64url(value).length === 32; } catch { return false; }
};
function readPairing(raw: string): Pairing {
  const p = parseJson(new TextEncoder().encode(raw));
  if (!isObject(p) || !exactKeys(p, ["v", "gatewayDid", "remoteStatic", "localPrivate", "localPublic", "instance", "room", "ticket"]) ||
    p.v !== 1 || !ed25519PublicKeyFromDidKey(p.gatewayDid) || !key32(p.remoteStatic) || !key32(p.localPrivate) || !key32(p.localPublic) ||
    !isToken(p.instance) || !isPermanentRoom(p.room) || !isProviderTicket(p.ticket)) throw new Error("Invalid saved pairing");
  return p as unknown as Pairing;
}
/** Gateway → provider notification carrying the signed namespace approval. */
export const GRANT_NOTIFICATION = "notifications/mistl/namespace_grant";
const grantKey = (namespace: string) => `${PAIRING_KEY}:grant:${namespace}`;
const nowSeconds = () => Math.floor(Date.now() / 1000);
/** Structural binding only: the gateway verifies the signature, revocation and catalog digest. */
function grantBound(g: unknown, namespace: string, ticket: ProviderTicket): g is NamespaceGrant {
  const now = nowSeconds();
  return isNamespaceGrant(g) && g.namespace === namespace && g.ticketId === ticket.id && g.iss === ticket.iss &&
    g.aud === ticket.aud && g.origin === ticket.origin && g.instance === ticket.instance && g.epoch === ticket.epoch &&
    g.nbf <= now && now < g.exp;
}
function savedGrant(storage: PairingStorage, namespace: string, ticket: ProviderTicket): NamespaceGrant | undefined {
  try {
    const raw = storage.getItem(grantKey(namespace));
    if (raw === null) return undefined;
    const g = parseJson(new TextEncoder().encode(raw));
    if (grantBound(g, namespace, ticket)) return g;
  } catch { /* fall through */ }
  return undefined;
}
function localStatic(p: Pairing): StaticKeypair { return { privateKey: unbase64url(p.localPrivate), publicKey: unbase64url(p.localPublic) }; }
function childController(parent: AbortSignal): { controller: AbortController; detach: () => void } {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (parent.aborted) abort(); else parent.addEventListener("abort", abort, { once: true });
  return { controller, detach: () => parent.removeEventListener("abort", abort) };
}
const helloCompatible = (h: { mcpVersions: string[] }) => h.mcpVersions.includes(MCP_VERSION);

class Runtime implements Provider {
  private readonly origin: string;
  private readonly storage: PairingStorage;
  private readonly tools = new Map<string, Registered>();
  private readonly statusListeners = new Set<(status: ProviderStatus) => void>();
  private currentStatus: ProviderStatus = { state: "unpaired" };
  private raw: string | null | undefined;
  private runController?: AbortController;
  private run: Promise<void> = Promise.resolve();
  private pairController?: AbortController;
  private pairing?: Promise<void>;
  private signerPromise?: Promise<BindingSigner>;
  private server?: McpServer;
  private guardHandler?: (handler: ToolHandler) => ToolHandler;
  private disposed = false;

  constructor(private readonly options: ProviderOptions) {
    if (!isNamespace(options.namespace) || typeof options.title !== "string" || !options.title.trim() || options.title.length > 256 ||
      !options.transport.selfNodeId) throw new TypeError("Invalid provider options");
    const origin = globalThis.location?.origin;
    if (!isOrigin(origin)) throw new TypeError("An HTTP(S) origin is required");
    this.origin = origin;
    this.storage = options.storage ?? globalThis.localStorage;
    localListeners.add(this.refresh);
    globalThis.addEventListener?.("storage", this.storageChanged);
    globalThis.addEventListener?.("pagehide", this.pageHidden);
    globalThis.addEventListener?.("pageshow", this.pageShown);
    this.refresh();
  }
  get status(): ProviderStatus { return { ...this.currentStatus }; }
  onStatus(cb: (status: ProviderStatus) => void): () => void {
    this.statusListeners.add(cb); return () => { this.statusListeners.delete(cb); };
  }
  private update(state: ProviderStatus["state"], fingerprint?: string): void {
    if (this.disposed || (this.currentStatus.state === state && this.currentStatus.fingerprint === fingerprint)) return;
    this.currentStatus = { state, ...(fingerprint === undefined ? {} : { fingerprint }) };
    for (const cb of [...this.statusListeners]) { try { cb(this.status); } catch { /* observer isolation */ } }
  }
  private getSigner(): Promise<BindingSigner> {
    if (this.options.signer) return Promise.resolve(this.options.signer);
    return this.signerPromise ??= createOriginSigner().catch(error => { this.signerPromise = undefined; throw error; });
  }
  /** Unload ends the session with a best-effort mcp.close, so the gateway frees the namespace before a reload reconnects. */
  private pageHidden = (): void => {
    if (this.disposed || !this.runController) return;
    this.runController.abort(); this.raw = undefined;
  };
  private pageShown = (event: Event): void => { if ((event as PageTransitionEvent).persisted) this.refresh(); };
  access(): ProviderAccess | undefined {
    if (this.disposed) return undefined;
    try {
      const raw = this.storage.getItem(PAIRING_KEY);
      if (raw === null) return undefined;
      const { gatewayDid, ticket } = readPairing(raw);
      const now = nowSeconds();
      if (ticket.origin !== this.origin || ticket.iss !== gatewayDid || now < ticket.nbf || now >= ticket.exp) return undefined;
      const catalog = [...this.tools].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .map(([name, tool]) => ({ name, ...tool.definition }));
      const catalogDigest = sha256Hex(canonicalBytes(catalog as unknown as JsonObject[]));
      const found = savedGrant(this.storage, this.options.namespace, ticket);
      const grant = found?.catalogDigest === catalogDigest ? found : undefined;
      return { gatewayDid, ticket, catalogDigest, actions: grant ? [...grant.actions] : [], ...(grant ? { grant } : {}) };
    } catch { return undefined; }
  }
  private storageChanged = (event: StorageEvent) => { if (event.key === PAIRING_KEY || event.key === null) this.refresh(); };
  private refresh = (): void => {
    if (this.disposed) return;
    let raw: string | null;
    try { raw = this.storage.getItem(PAIRING_KEY); } catch {
      this.runController?.abort(); this.raw = undefined; this.update("error"); return;
    }
    if (raw === this.raw) return;
    this.raw = raw;
    this.runController?.abort();
    if (raw === null) { this.update("unpaired"); return; }
    let record: Pairing;
    try { record = readPairing(raw); } catch { this.update("error"); return; }
    const controller = this.runController = new AbortController();
    this.update("connecting");
    this.run = this.run.catch(() => {}).then(async () => {
      if (controller.signal.aborted) return;
      const fingerprint = await sha256(ed25519PublicKeyFromDidKey(record.gatewayDid)!);
      check(controller.signal);
      this.update("connecting", fingerprint);
      await this.lock(`mist-mcp:v1:${this.origin}:${this.options.namespace}`, controller.signal,
        () => this.lead(record, fingerprint, controller.signal));
    }).catch(() => { if (!controller.signal.aborted) this.update("error"); });
  };
  private async lock(name: string, signal: AbortSignal, fn: () => Promise<void>): Promise<void> {
    const locks = globalThis.navigator?.locks;
    if (!locks) { check(signal); await fn(); return; }
    await locks.request(name, { mode: "exclusive", signal }, async () => { check(signal); await fn(); });
  }
  registerTool(name: string, definition: ToolDefinition, handler: ToolHandler): () => void {
    if (this.disposed || this.tools.has(name) || this.tools.size >= MAX_TOOLS) throw new TypeError("Invalid or duplicate tool");
    const prepared = prepareTool(name, definition, handler);
    const tool: Registered = { definition: prepared.definition, handler };
    if (this.server) tool.remove = this.server.registerTool(name, tool.definition, this.guardHandler!(handler));
    this.tools.set(name, tool);
    return () => {
      if (this.tools.get(name) !== tool) return;
      this.tools.delete(name); tool.remove?.();
    };
  }
  pair(code: string): Promise<void> {
    if (this.disposed || this.pairing) return Promise.reject(new Error("Pairing unavailable"));
    let normalized: string;
    try {
      normalized = normalizePairingCode(code);
    } catch (error) {
      if (error instanceof WireError && error.code === WIRE_CODES.INVALID_MESSAGE) {
        return Promise.reject(new WireError(WIRE_CODES.INVALID_PAIRING_CODE, error.message));
      }
      return Promise.reject(error);
    }
    const controller = this.pairController = new AbortController();
    const deadline = setTimeout(() => { this.update("error"); controller.abort(); }, PAIR_TIMEOUT);
    const promise = this.lock(`mist-mcp:v1:${this.origin}:pair`, controller.signal, async () => {
      if (this.storage.getItem(PAIRING_KEY) !== null) throw new Error("Unpair before pairing another gateway");
      this.update("connecting");
      const record = await this.performPair(normalized, controller.signal);
      check(controller.signal);
      if (this.storage.getItem(PAIRING_KEY) !== null) throw new Error("Pairing changed");
      this.storage.setItem(PAIRING_KEY, canonicalJson(record));
      broadcastChange();
    }).catch(error => { if (!this.disposed && !controller.signal.aborted && this.raw === null) this.update("error"); throw error; })
      .finally(() => { clearTimeout(deadline); this.pairController = undefined; this.pairing = undefined; });
    this.pairing = promise;
    return promise;
  }
  private async performPair(code: string, parent: AbortSignal): Promise<Pairing> {
    const { controller, detach } = childController(parent);
    const signal = controller.signal;
    const transport = this.options.transport;
    let room: string | undefined, inbox: Inbox | undefined, handshake: NoiseHandshake | undefined, cipher: ClosableFrameCipher | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const signer = await abortable(this.getSigner(), signal);
      const keys = await abortable(generateStaticKeypair(), signal);
      room = await pairingRoom(code); check(signal);
      inbox = new Inbox(transport, room, controller);
      await abortable(transport.join(room), signal);
      const { from, hello } = await inbox.hello(h => helloCompatible(h) && !!ed25519PublicKeyFromDidKey(h.gatewayDid));
      const sid = randomId(); inbox.select(from, sid, hello.bootNonce);
      deadline = setTimeout(() => controller.abort(), SESSION_TIMEOUT);
      handshake = await pairInitiator({ code, localStatic: keys, prologue: { roomId: room, initiatorNodeId: transport.selfNodeId, responderNodeId: from } });
      check(signal);
      await inbox.sendData("mcp.pair.challenge", handshake.writeMessage());
      handshake.readMessage(await inbox.receiveData("mcp.pair.proof"));
      await inbox.sendData("mcp.pair.proof", handshake.writeMessage());
      const result = handshake.finish(); cipher = result.cipher;
      const binding = await bindSession(result, { signer, expectedRemoteDid: hello.gatewayDid });
      await inbox.sendData("mcp.pair.proof", binding.localBinding);
      const session = await binding.accept(await inbox.receiveData("mcp.pair.proof"));
      check(signal);
      const fingerprint = await sha256(ed25519PublicKeyFromDidKey(session.remoteDid)!);
      this.update("connecting", fingerprint);
      await inbox.sendData("mcp.pair.grant", sealControl(cipher, "mcp.pair.grant", sid, { origin: this.origin }));
      const body = openControl(cipher, "mcp.pair.grant", sid, await inbox.receiveData("mcp.pair.grant"));
      if (!exactKeys(body, ["room", "ticket"]) || !isPermanentRoom(body.room)) throw new Error("Invalid pairing grant");
      const ticket = await validateTicket(body.ticket, session.remoteDid, signer.did, this.origin, hello.instance);
      if (ticket.nk !== base64url(keys.publicKey)) throw new Error("Invalid pairing grant");
      check(signal);
      return { v: 1, gatewayDid: session.remoteDid, remoteStatic: base64url(session.remoteStatic), localPrivate: base64url(keys.privateKey),
        localPublic: base64url(keys.publicKey), instance: ticket.instance, room: body.room, ticket };
    } finally {
      clearTimeout(deadline); handshake?.close(); cipher?.close(); inbox?.close(); detach();
      if (room) await transport.leave(room);
    }
  }
  private async lead(record: Pairing, fingerprint: string, signal: AbortSignal): Promise<void> {
    let backoff = 2000;
    while (!signal.aborted) {
      if (this.storage.getItem(PAIRING_KEY) !== this.raw) { this.refresh(); break; }
      this.update("connecting", fingerprint);
      try { await this.connect(record, fingerprint, signal, () => { backoff = 2000; }); } catch { /* session is already discarded */ }
      if (signal.aborted) break;
      this.update("error", fingerprint);
      // Capped exponential backoff, with jitter to avoid reconnect storms.
      await delay(Math.min(60_000, backoff * (0.8 + Math.random() * 0.4)), signal);
      backoff = Math.min(60_000, backoff * 2);
    }
  }
  private async connect(record: Pairing, fingerprint: string, parent: AbortSignal, established: () => void): Promise<void> {
    const { controller, detach } = childController(parent);
    const signal = controller.signal;
    const transport = this.options.transport, room = record.room;
    const expectedRaw = this.raw;
    const pairingUnchanged = () => this.storage.getItem(PAIRING_KEY) === expectedRaw;
    let inbox: Inbox | undefined, handshake: NoiseHandshake | undefined, cipher: ClosableFrameCipher | undefined;
    let server: McpServer | undefined, reassembler: FrameReassembler | undefined, sweep: ReturnType<typeof setInterval> | undefined;
    let session: SecureSession | undefined, from: string | undefined, sid: string | undefined, sending = false, sendFailed = false, joined = false, authenticated = false;
    const deadline = setTimeout(() => controller.abort(), SESSION_TIMEOUT);
    try {
      const signer = await abortable(this.getSigner(), signal);
      await validateTicket(record.ticket, record.gatewayDid, signer.did, this.origin, record.instance); check(signal);
      inbox = new Inbox(transport, room, controller); joined = true;
      await abortable(transport.join(room), signal);
      const found = await inbox.hello(h => helloCompatible(h) && h.gatewayDid === record.gatewayDid && h.instance === record.instance);
      from = found.from; const hello = found.hello;
      sid = randomId(); inbox.select(from, sid, hello.bootNonce);
      handshake = await reconnectInitiator({ localStatic: localStatic(record), remoteStatic: unbase64url(record.remoteStatic),
        prologue: { roomId: room, initiatorNodeId: transport.selfNodeId, responderNodeId: from } });
      check(signal);
      await inbox.sendData("mcp.auth.challenge", handshake.writeMessage());
      handshake.readMessage(await inbox.receiveData("mcp.auth.proof"));
      const result = handshake.finish(); cipher = result.cipher;
      const binding = await bindSession(result, { signer, expectedRemoteDid: record.gatewayDid });
      await inbox.sendData("mcp.auth.proof", binding.localBinding);
      session = await binding.accept(await inbox.receiveData("mcp.auth.proof"));
      check(signal);
      if (!pairingUnchanged()) throw new Error("Pairing changed");
      const context = { namespace: this.options.namespace, bootNonce: hello.bootNonce, limits: hello.limits };
      const grant = savedGrant(this.storage, this.options.namespace, record.ticket);
      await inbox.sendData("mcp.auth.grant", sealControl(cipher, "mcp.auth.grant", sid,
        { ...context, title: this.options.title, ticket: record.ticket, ...(grant ? { grant } : {}) } as unknown as JsonObject));
      const accept = openControl(cipher, "mcp.auth.accept", sid, await inbox.receiveData("mcp.auth.accept"));
      if (canonicalJson(accept) !== canonicalJson(context)) throw new Error("Invalid auth acceptance");
      check(signal); clearTimeout(deadline);
      authenticated = true;
      reassembler = new FrameReassembler(sid, cipher, undefined, hello.limits);
      let lastReceived = performance.now();
      const stillAuthorized = () => {
        const now = Math.floor(Date.now() / 1000);
        try { return !signal.aborted && performance.now() - lastReceived < LIVENESS_TIMEOUT &&
          record.ticket.nbf <= now && now < record.ticket.exp && pairingUnchanged(); }
        catch { return false; }
      };
      const guard = (handler: ToolHandler): ToolHandler => (args, ctx) => {
        if (!stillAuthorized()) { controller.abort(); throw new Error("Session no longer valid"); }
        return handler(args, ctx);
      };
      server = new McpServer({ namespace: this.options.namespace, confirm: async request => {
        if (!stillAuthorized() || !this.options.confirm) return false;
        const allowed = await this.options.confirm(request);
        return stillAuthorized() && allowed === true;
      },
        onSessionError: () => { if (this.server === server) this.server = undefined; controller.abort(); },
        onNotification: (method, params) => {
          if (method !== GRANT_NOTIFICATION || !isObject(params) || params.namespace !== this.options.namespace) return;
          const g = params.grant;
          if (!grantBound(g, this.options.namespace, record.ticket) || !pairingUnchanged()) return;
          try { this.storage.setItem(grantKey(this.options.namespace), canonicalJson(g as unknown as JsonObject)); } catch { /* best effort */ }
        }, transport: {
          onMessage: () => () => {}, // ordered inbox drives receive() directly below
          send: async bytes => {
            check(signal); sending = true;
            try { for (const frame of splitFrames(bytes, sid!, cipher!, hello.limits)) await inbox!.send(frame); }
            catch (error) { sendFailed = true; controller.abort(); throw error; }
            finally { sending = false; }
          },
        } });
      for (const [name, tool] of this.tools) tool.remove = server.registerTool(name, tool.definition, guard(tool.handler));
      this.guardHandler = guard; this.server = server;
      signal.addEventListener("abort", () => { if (this.server === server) this.server = undefined; server?.dispose(); }, { once: true });
      sweep = setInterval(() => {
        if (reassembler!.expire() || !stillAuthorized())
          controller.abort();
      }, 1000);
      established(); this.update("connected", fingerprint);
      while (!signal.aborted) {
        const { message } = await inbox.next();
        if (!stillAuthorized() || reassembler.expire()) { controller.abort(); break; }
        if (message.type === "mcp.frame") {
          const bytes = reassembler.accept(message);
          if (bytes) { lastReceived = performance.now(); void server.receive(bytes).catch(() => controller.abort()); }
        } else if (message.type === "mcp.close") {
          const body = openControl(cipher, "mcp.close", sid, unbase64url(message.data));
          if (!exactKeys(body, [])) throw new Error("Invalid close");
          break;
        } else throw new Error("Unexpected authenticated record");
      }
    } finally {
      clearTimeout(deadline); clearInterval(sweep);
      if (this.server === server) this.server = undefined;
      this.guardHandler = undefined;
      server?.dispose();
      for (const tool of this.tools.values()) tool.remove = undefined;
      // Best effort only on local shutdown, and never after a partial send.
      if (parent.aborted && authenticated && session && !session.cipher.closed && !sending && !sendFailed && from && sid) {
        try { const data = base64url(sealControl(session.cipher, "mcp.close", sid, {}));
          void Promise.resolve(transport.send(room, from, encodeWire({ v: 1, type: "mcp.close", sid, data }))).catch(() => {});
        } catch { /* no retry */ }
      }
      reassembler?.close(); handshake?.close(); cipher?.close(); inbox?.close(); detach();
      if (joined) await transport.leave(room);
    }
  }
  async unpair(): Promise<void> {
    if (this.disposed) return;
    this.pairController?.abort(); this.runController?.abort();
    this.storage.removeItem(PAIRING_KEY);
    try { this.storage.removeItem(grantKey(this.options.namespace)); } catch { /* ignore */ }
    broadcastChange(); this.update("unpaired");
    await Promise.allSettled([this.pairing, this.run]);
  }
  async dispose(): Promise<void> {
    if (!this.disposed) {
      this.disposed = true; this.pairController?.abort(); this.runController?.abort(); this.server?.dispose();
      localListeners.delete(this.refresh); globalThis.removeEventListener?.("storage", this.storageChanged);
      globalThis.removeEventListener?.("pagehide", this.pageHidden); globalThis.removeEventListener?.("pageshow", this.pageShown);
      this.statusListeners.clear(); this.tools.clear();
    }
    await Promise.allSettled([this.pairing, this.run]);
  }
}

/** Create a provider; a valid saved pairing automatically starts reconnecting. */
export function createProvider(options: ProviderOptions): Provider { return new Runtime(options); }
