import { exactKeys, isHexId, isToken, isUint, unbase64url } from "./encoding.js";
import { canonicalBytes, isObject } from "./json.js";
import { isNamespace } from "./names.js";
import { WireError } from "./errors.js";

export type Risk = "read" | "write" | "destructive";
interface Credential {
  id: string; iss: string; aud: string; origin: string; instance: string;
  epoch: number; nbf: number; exp: number; sig: string;
}
/** `nk`: the provider's Noise static public key (base64url, 32 bytes), pinned at pairing. */
export interface ProviderTicket extends Credential { actions: ["register"]; nk: string }
export interface NamespaceGrant extends Credential {
  namespace: string; ticketId: string; actions: Risk[]; catalogDigest: string; localAgentAllowed: boolean;
}
export type SignatureVerifier = (publicKey: Uint8Array, bytes: Uint8Array, sig: Uint8Array) => boolean;
export interface CredentialContext {
  iss: string; aud: string; origin: string; instance: string; epoch: number;
  /** Seconds since Unix epoch. */
  now: number; publicKey: Uint8Array; verify: SignatureVerifier;
  isRevoked?: (id: string) => boolean;
}
export interface GrantContext extends CredentialContext { namespace: string; catalogDigest: string }
const common = ["id", "iss", "aud", "origin", "actions", "instance", "epoch", "nbf", "exp", "sig"];
export function isOrigin(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try { const u = new URL(value); return /^(https?:)$/.test(u.protocol) && u.origin === value; }
  catch { return false; }
}
function noiseKey(v: unknown): boolean {
  try { return typeof v === "string" && unbase64url(v).length === 32; } catch { return false; }
}
function signature(v: unknown): boolean {
  try { return typeof v === "string" && unbase64url(v).length === 64; } catch { return false; }
}
function base(v: Record<string, unknown>): boolean {
  return isHexId(v.id) && isToken(v.iss) && isToken(v.aud) && isOrigin(v.origin) &&
    isToken(v.instance) && isUint(v.epoch) && isUint(v.nbf) && isUint(v.exp) &&
    v.nbf < v.exp && signature(v.sig);
}
export function isProviderTicket(v: unknown): v is ProviderTicket {
  return isObject(v) && exactKeys(v, [...common, "nk"]) && base(v) && noiseKey(v.nk) &&
    Array.isArray(v.actions) && v.actions.length === 1 && v.actions[0] === "register";
}
export function isNamespaceGrant(v: unknown): v is NamespaceGrant {
  return isObject(v) && exactKeys(v, [...common, "namespace", "ticketId", "catalogDigest", "localAgentAllowed"]) &&
    base(v) && isNamespace(v.namespace) && isHexId(v.ticketId) &&
    typeof v.catalogDigest === "string" && /^[0-9a-f]{64}$/.test(v.catalogDigest) &&
    typeof v.localAgentAllowed === "boolean" && Array.isArray(v.actions) &&
    v.actions.length > 0 && v.actions.length <= 3 && new Set(v.actions).size === v.actions.length &&
    v.actions.every(x => x === "read" || x === "write" || x === "destructive");
}
export function ticketSigningBytes(ticket: Omit<ProviderTicket, "sig"> | ProviderTicket): Uint8Array {
  const { sig: _, ...body } = ticket as ProviderTicket;
  return canonicalBytes(["mist-mcp/provider/v1", body]);
}
export function grantSigningBytes(grant: Omit<NamespaceGrant, "sig"> | NamespaceGrant): Uint8Array {
  const { sig: _, ...body } = grant as NamespaceGrant;
  return canonicalBytes(["mist-mcp/namespace-grant/v1", body]);
}
function check(v: Credential, ctx: CredentialContext, bytes: Uint8Array): void {
  if (!isUint(ctx.now) || v.nbf > ctx.now || ctx.now >= v.exp) throw new WireError("EXPIRED");
  if (v.iss !== ctx.iss || v.aud !== ctx.aud || v.origin !== ctx.origin || v.instance !== ctx.instance ||
    v.epoch !== ctx.epoch || ctx.isRevoked?.(v.id) || ctx.publicKey.length !== 32) throw new WireError("AUTH_FAILED");
  try {
    if (ctx.verify(ctx.publicKey, bytes, unbase64url(v.sig)) !== true) throw new Error();
  } catch { throw new WireError("AUTH_FAILED"); }
}
export function verifyTicket(v: unknown, ctx: CredentialContext): ProviderTicket {
  if (!isProviderTicket(v)) throw new WireError("INVALID_MESSAGE");
  check(v, ctx, ticketSigningBytes(v));
  return v;
}
export function verifyGrant(v: unknown, ticket: unknown, ctx: GrantContext): NamespaceGrant {
  const t = verifyTicket(ticket, ctx);
  if (!isNamespaceGrant(v)) throw new WireError("INVALID_MESSAGE");
  if (v.namespace !== ctx.namespace || v.catalogDigest !== ctx.catalogDigest || v.ticketId !== t.id ||
    !v.localAgentAllowed) throw new WireError("AUTH_FAILED");
  check(v, ctx, grantSigningBytes(v));
  return v;
}
