import type { ConfirmRequest, ToolDefinition, ToolHandler } from "../mcp/server.js";
import type { BindingSigner } from "../wire/noise-session.js";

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
export interface Provider {
  registerTool(name: string, definition: ToolDefinition, handler: ToolHandler): () => void;
  pair(code: string): Promise<void>;
  unpair(): Promise<void>;
  readonly status: ProviderStatus;
  onStatus(cb: (status: ProviderStatus) => void): () => void;
  dispose(): Promise<void>;
}
