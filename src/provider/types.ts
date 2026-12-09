import type { ConfirmRequest, ToolDefinition, ToolHandler } from "../mcp/server.js";
import type { BindingSigner } from "../wire/noise-session.js";
import type { NamespaceGrant, ProviderTicket, Risk } from "../wire/credentials.js";

export interface MistTransport {
  readonly selfNodeId: string;
  join(room: string): void | Promise<void>;
  leave(room: string): void | Promise<void>;
  send(room: string, toNodeId: string, bytes: Uint8Array): void | Promise<void>;
  onMessage(cb: (room: string, from: string, bytes: Uint8Array) => void): () => void;
  onPeer(cb: (room: string, nodeId: string, connected: boolean) => void): () => void;
}

export type PairingStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export type ProviderStatus = { state: "unpaired" | "connecting" | "connected" | "error"; fingerprint?: string };
export interface ProviderOptions {
  transport: MistTransport;
  storage?: PairingStorage;
  namespace: string;
  title: string;
  signer?: BindingSigner;
  confirm?: (request: ConfirmRequest) => boolean | Promise<boolean>;
}
/**
 * Locally known access for this namespace. It can only narrow permissions: the
 * gateway verifies signatures, revocation and its live policy, and the
 * application still enforces its own domain authorization.
 */
export interface ProviderAccess {
  gatewayDid: string;
  /** The saved pairing's ticket; access() is undefined outside its validity period. */
  ticket: ProviderTicket;
  /** SHA-256 (lowercase hex) of the current tool catalog (wire v1 §6). */
  catalogDigest: string;
  /** The saved grant, only if bound to the ticket, unexpired and approved for catalogDigest. */
  grant?: NamespaceGrant;
  /** grant.actions, or [] when no matching grant is known. */
  actions: Risk[];
}
export interface Provider {
  registerTool(name: string, definition: ToolDefinition, handler: ToolHandler): () => void;
  pair(code: string): Promise<void>;
  unpair(): Promise<void>;
  readonly status: ProviderStatus;
  /** Current pairing ticket and matching namespace grant, or undefined if not paired or the ticket is not valid. */
  access(): ProviderAccess | undefined;
  onStatus(cb: (status: ProviderStatus) => void): () => void;
  dispose(): Promise<void>;
}
