import { canonicalBytes, canonicalJson, isObject, parseJson } from "../wire/json.js";
import type { Json, JsonObject } from "../wire/json.js";
import { isLocalName, isNamespace } from "../wire/names.js";
import { RPC_CODES as C } from "../wire/errors.js";
import { MCP_VERSION, MAX_MESSAGE_SIZE, MAX_PEER_CALLS, MAX_TOOLS, MAX_TOOL_BYTES, CALL_TIMEOUT_MS, INIT_TIMEOUT_MS,
  MAX_CALL_TIMEOUT_MS, MAX_SESSION_MESSAGES } from "../wire/messages.js";
import { sha256Hex } from "../wire/sha256.js";
import { compileSchema } from "./schema.js";
import type { JsonSchema } from "./schema.js";
import type { ValidateFunction } from "ajv";

export type RequestId = string | number;
export interface ToolAnnotations {
  title?: string; readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean;
}
export interface ToolDefinition {
  title?: string; description?: string; inputSchema: JsonSchema; annotations?: ToolAnnotations;
}
export interface ToolContext { signal: AbortSignal; requestId: RequestId }
/** An explicit MCP tool result. Return it from a handler to control `content` / `isError` directly. */
export class ToolResult {
  constructor(readonly content: Array<{ type: "text"; text: string }>,
    readonly structuredContent?: JsonObject, readonly isError: boolean = false) {}
}
export function toolResult(r: { content: Array<{ type: "text"; text: string }>; structuredContent?: object; isError?: boolean }): ToolResult {
  return new ToolResult(r.content, r.structuredContent as JsonObject | undefined, r.isError === true);
}
export type ToolHandler = (args: JsonObject, context: ToolContext) => Json | ToolResult | Promise<Json | ToolResult>;
export type ToolRisk = "read" | "write" | "destructive";
/**
 * The risk rule shared with the gateway (spec/wire-v1.md §7). Absent hints take
 * the MCP defaults (readOnlyHint=false, destructiveHint=true), so only explicit
 * booleans lower the risk.
 */
export function toolRisk(annotations: ToolAnnotations | undefined): ToolRisk {
  if (annotations?.readOnlyHint === true) return "read";
  if (annotations?.destructiveHint === false) return "write";
  return "destructive";
}
/** `tools/call` params `_meta` key carrying the definition digest the gateway approved. */
export const DEFINITION_DIGEST_META = "mistl/definitionDigest";
/** Lowercase hex SHA-256 of the canonical tool definition exactly as listed (including `name`). */
export function definitionDigest(name: string, definition: ToolDefinition): string {
  return sha256Hex(canonicalBytes({ name, ...definition }));
}
export interface ConfirmRequest extends ToolContext {
  name: string; arguments: JsonObject; definition: ToolDefinition;
  /** Always "write" or "destructive": read tools never ask for confirmation. */
  risk: Exclude<ToolRisk, "read">;
}
export interface McpTransport {
  send(bytes: Uint8Array): void | Promise<void>;
  onMessage(cb: (bytes: Uint8Array) => void): () => void;
}
export interface McpServerOptions {
  namespace: string; transport: McpTransport;
  confirm?: (request: ConfirmRequest) => boolean | Promise<boolean>;
  pageSize?: number; callTimeoutMs?: number;
  onSessionError?: (error: unknown) => void;
  /** Called for gateway notifications this server does not handle itself (after initialization). */
  onNotification?: (method: string, params: unknown) => void;
}
interface Tool { definition: ToolDefinition; validate: ValidateFunction; handler: ToolHandler; digest: string; risk: ToolRisk }
interface Entry {
  request: string; response?: JsonObject; controller?: AbortController; started?: boolean;
  timer?: ReturnType<typeof setTimeout>;
}
class RpcError extends Error { constructor(readonly code: number, message: string) { super(message); } }
const idValid = (id: unknown): id is RequestId => typeof id === "string" || (typeof id === "number" && Number.isSafeInteger(id));
const clone = <T>(v: T): T => JSON.parse(canonicalJson(v)) as T;
const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
/** @internal Shared validation for the persistent provider catalog and session catalogs. */
export function prepareTool(name: string, definition: ToolDefinition, handler: ToolHandler): Tool {
  if (!isLocalName(name) || typeof handler !== "function") throw new TypeError("Invalid tool");
  const d = clone(definition);
  if (!isObject(d) || Object.keys(d).some(k => !["title", "description", "inputSchema", "annotations"].includes(k)) ||
    (d.title !== undefined && typeof d.title !== "string") || (d.description !== undefined && typeof d.description !== "string") ||
    (d.annotations !== undefined && (!isObject(d.annotations) || Object.entries(d.annotations).some(([k,v]) =>
      k === "title" ? typeof v !== "string" : !["readOnlyHint","destructiveHint","idempotentHint","openWorldHint"].includes(k) || typeof v !== "boolean"))) ||
    canonicalBytes({ name, ...d }).length > MAX_TOOL_BYTES)
    throw new TypeError("Invalid tool definition");
  return { definition: d, validate: compileSchema(d.inputSchema), handler, digest: definitionDigest(name, d), risk: toolRisk(d.annotations) };
}
export class McpServer {
  private readonly tools = new Map<string, Tool>();
  private readonly ledger = new Map<RequestId, Entry>();
  private readonly unsubscribe: () => void;
  private phase: "new" | "initializing" | "ready" | "closed" = "new";
  private revision = 0;
  private active = 0;
  private writing = false;
  private readonly pageSize: number;
  private readonly timeout: number;
  private ledgerBytes = 0;
  private sendQueue = Promise.resolve();
  private queuedBytes = 0;
  private initTimer?: ReturnType<typeof setTimeout>;
  constructor(private readonly options: McpServerOptions) {
    if (!isNamespace(options.namespace)) throw new TypeError("Invalid namespace");
    this.pageSize = options.pageSize ?? 16;
    this.timeout = options.callTimeoutMs ?? CALL_TIMEOUT_MS;
    if (!Number.isSafeInteger(this.pageSize) || this.pageSize < 1 || this.pageSize > MAX_TOOLS ||
      !Number.isSafeInteger(this.timeout) || this.timeout < 1 || this.timeout > MAX_CALL_TIMEOUT_MS)
      throw new TypeError("Invalid server limits");
    this.unsubscribe = options.transport.onMessage(bytes => { void this.receive(bytes); });
    this.initTimer = setTimeout(() => this.fail(new Error("Initialize deadline exceeded")), INIT_TIMEOUT_MS);
  }
  registerTool(name: string, definition: ToolDefinition, handler: ToolHandler): () => void {
    if (this.phase === "closed" || this.tools.has(name) || this.tools.size >= MAX_TOOLS) throw new TypeError("Invalid or duplicate tool");
    const tool = prepareTool(name, definition, handler);
    if (tool.risk !== "read" && !this.options.confirm) throw new TypeError("Confirmation hook required");
    this.tools.set(name, tool); this.changed();
    return () => { if (this.tools.get(name) === tool) { this.tools.delete(name); this.changed(); } };
  }
  /** Sorted immutable-by-copy catalog for digesting and approval. */
  catalog(): (ToolDefinition & { name: string })[] {
    return [...this.tools].sort(([a],[b]) => compare(a,b)).map(([name,t]) => ({ name, ...clone(t.definition) }));
  }
  private changed(): void {
    this.revision++;
    if (this.phase === "ready") this.send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
  }
  private send(message: JsonObject): void {
    if (this.phase === "closed") return;
    const bytes = canonicalBytes(message);
    if (bytes.length > MAX_MESSAGE_SIZE || this.queuedBytes + bytes.length > 4 * 1024 * 1024) {
      this.fail(new Error("Outbound queue exhausted")); return;
    }
    this.queuedBytes += bytes.length;
    this.sendQueue = this.sendQueue.then(async () => {
      if (this.phase !== "closed") await this.options.transport.send(bytes);
    }).catch(e => this.fail(e)).finally(() => { this.queuedBytes -= bytes.length; });
  }
  private fail(e: unknown): void {
    this.dispose();
    this.options.onSessionError?.(e);
  }
  dispose(): void {
    if (this.phase === "closed") return;
    this.phase = "closed";
    clearTimeout(this.initTimer);
    this.unsubscribe?.();
    for (const entry of this.ledger.values()) { clearTimeout(entry.timer); entry.controller?.abort(); }
    this.ledger.clear(); this.tools.clear(); this.ledgerBytes = 0;
  }
  private error(id: RequestId | null, code: number, message: string): JsonObject {
    return { jsonrpc: "2.0", id, error: { code, message } };
  }
  private finish(id: RequestId, entry: Entry, response: JsonObject): void {
    if (this.phase === "closed" || entry.response) return;
    clearTimeout(entry.timer);
    let size: number;
    try { size = canonicalBytes(response).length; } catch { size = Infinity; }
    if (size > MAX_MESSAGE_SIZE) { response = this.error(id, C.INTERNAL_ERROR, "Invalid or oversized result"); size = canonicalBytes(response).length; }
    if (this.ledgerBytes + size > 16 * 1024 * 1024) { this.fail(new Error("Request ledger exhausted")); return; }
    entry.response = response; this.ledgerBytes += size; this.send(response);
  }
  private cancel(id: RequestId, code: number): void {
    const entry = this.ledger.get(id);
    if (!entry?.controller || entry.response) return;
    entry.controller.abort();
    const unknown = entry.started;
    this.finish(id, entry, this.error(id, unknown ? C.RESULT_UNKNOWN : code,
      unknown ? "Execution started; result unknown" : code === C.TIMEOUT ? "Deadline exceeded" : "Cancelled"));
  }
  async receive(bytes: Uint8Array): Promise<void> {
    if (this.phase === "closed") return;
    let request: Json;
    try {
      if (bytes.length > MAX_MESSAGE_SIZE) throw new Error("Size limit");
      request = parseJson(bytes);
    } catch { this.send(this.error(null, C.PARSE_ERROR, "Invalid JSON")); return; }
    if (!isObject(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string" ||
      Object.keys(request).some(k => !["jsonrpc","method","id","params"].includes(k)) ||
      (Object.hasOwn(request, "id") && !idValid(request.id))) {
      this.send(this.error(null, C.INVALID_REQUEST, "Invalid request")); return;
    }
    const { method, id, params } = request;
    if (id === undefined) {
      if (method === "notifications/initialized" && this.phase === "initializing" && (params === undefined || isObject(params))) {
        this.phase = "ready"; clearTimeout(this.initTimer);
      }
      if (method === "notifications/cancelled" && this.phase === "ready" && isObject(params) &&
        idValid(params.requestId) && (params.reason === undefined || typeof params.reason === "string"))
        this.cancel(params.requestId, C.CANCELLED);
      else if (this.phase === "ready" && method !== "notifications/initialized" && method !== "notifications/cancelled") {
        try { this.options.onNotification?.(method, params); } catch { /* ignore observer errors */ }
      }
      return;
    }
    const rid = id as RequestId;
    if (method.startsWith("notifications/")) { this.send(this.error(rid, C.INVALID_REQUEST, "Notification cannot have id")); return; }
    const key = canonicalJson(request);
    const old = this.ledger.get(rid);
    if (old) {
      if (old.request !== key) this.send(this.error(rid, C.INVALID_REQUEST, "Conflicting request id"));
      else if (old.response) this.send(old.response);
      return;
    }
    const recordedBytes = key.length * 2;
    if (this.ledger.size >= MAX_SESSION_MESSAGES || this.ledgerBytes + recordedBytes > 16 * 1024 * 1024) {
      this.fail(new Error("Request ledger exhausted")); return;
    }
    const entry: Entry = { request: key };
    this.ledger.set(rid, entry); this.ledgerBytes += recordedBytes;
    try {
      if (params !== undefined && !isObject(params)) throw new RpcError(C.INVALID_PARAMS, "Expected object params");
      const p = (params ?? {}) as JsonObject;
      let result: JsonObject;
      if (method === "ping") result = {};
      else if (method === "initialize") {
        if (this.phase !== "new" || typeof p.protocolVersion !== "string" || !isObject(p.capabilities) ||
          !isObject(p.clientInfo) || typeof p.clientInfo.name !== "string" || typeof p.clientInfo.version !== "string")
          throw new RpcError(C.INVALID_PARAMS, "Invalid initialize");
        this.phase = "initializing";
        result = { protocolVersion: MCP_VERSION, capabilities: { tools: { listChanged: true } },
          serverInfo: { name: this.options.namespace, version: "0.1.0" } };
      } else {
        if (this.phase !== "ready") throw new RpcError(C.INVALID_REQUEST, "Not initialized");
        if (method === "tools/list") result = this.list(p);
        else if (method === "tools/call") result = await this.call(rid, p, entry);
        else throw new RpcError(C.METHOD_NOT_FOUND, "Unknown method");
      }
      this.finish(rid, entry, { jsonrpc: "2.0", id: rid, result });
    } catch (e) {
      this.finish(rid, entry, this.error(rid, e instanceof RpcError ? e.code : C.INTERNAL_ERROR,
        e instanceof RpcError ? e.message : "Internal error"));
    }
  }
  private list(p: JsonObject): JsonObject {
    let index = 0;
    if (p.cursor !== undefined) {
      if (typeof p.cursor !== "string" || !/^\d+:\d+$/.test(p.cursor)) throw new RpcError(C.INVALID_PARAMS, "Invalid cursor");
      const [revision, offset] = p.cursor.split(":").map(Number);
      if (revision !== this.revision || !Number.isSafeInteger(offset) || offset < 1 || offset >= this.tools.size)
        throw new RpcError(C.INVALID_PARAMS, "Stale cursor");
      index = offset;
    }
    const catalog = this.catalog();
    // Keep the response safely below the transport limit even with large schemas.
    const tools = catalog.slice(index, index + Math.min(this.pageSize, 30));
    const next = index + tools.length;
    return { tools: tools as unknown as Json, ...(next < catalog.length ? { nextCursor: this.revision + ":" + next } : {}) };
  }
  private async call(id: RequestId, p: JsonObject, entry: Entry): Promise<JsonObject> {
    const tool = typeof p.name === "string" ? this.tools.get(p.name) : undefined;
    const args = p.arguments === undefined ? {} : p.arguments;
    if (!tool) throw new RpcError(C.INVALID_PARAMS, "Unknown tool or invalid arguments");
    // Run only the exact definition the gateway approved and the agent saw.
    const meta = p._meta;
    if (!isObject(meta) || meta[DEFINITION_DIGEST_META] !== tool.digest)
      throw new RpcError(C.INVALID_PARAMS, "Tool definition changed; list tools again");
    if (!isObject(args) || !tool.validate(args)) throw new RpcError(C.INVALID_PARAMS, "Unknown tool or invalid arguments");
    const risk = tool.risk;
    const write = risk !== "read";
    if (this.active >= MAX_PEER_CALLS || (write && this.writing)) throw new RpcError(C.BUSY, "Call limit");
    this.active++; if (write) this.writing = true;
    const controller = new AbortController();
    entry.controller = controller;
    entry.timer = setTimeout(() => this.cancel(id, C.TIMEOUT), this.timeout);
    try {
      const context = { signal: controller.signal, requestId: id };
      if (risk !== "read" && await this.options.confirm?.({ ...context, name: p.name as string, arguments: clone(args) as JsonObject,
        definition: clone(tool.definition), risk }) !== true) throw new RpcError(C.DENIED, "Confirmation denied");
      if (controller.signal.aborted || this.tools.get(p.name as string) !== tool) throw new RpcError(C.CANCELLED, "Call cancelled or definition changed");
      entry.started = true;
      let value: Json | ToolResult;
      try { value = await tool.handler(clone(args) as JsonObject, context); }
      catch { return { isError: true, content: [{ type: "text", text: "Tool execution failed" }] }; }
      if (value instanceof ToolResult) {
        const content = value.content.filter(c => c && c.type === "text" && typeof c.text === "string").map(c => ({ type: "text" as const, text: c.text }));
        const out: JsonObject = { content: content.length ? content : [{ type: "text", text: "" }] };
        if (isObject(value.structuredContent)) out.structuredContent = clone(value.structuredContent) as JsonObject;
        if (value.isError) out.isError = true;
        return out;
      }
      const text = canonicalJson(value);
      return { content: [{ type: "text", text }], structuredContent: isObject(value) ? clone(value) as JsonObject : { value } };
    } finally { this.active--; if (write) this.writing = false; }
  }
}
