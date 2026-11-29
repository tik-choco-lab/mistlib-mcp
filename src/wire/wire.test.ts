import { describe, expect, it } from "vitest";
import vectors from "../../vectors/wire-v1.json" with { type: "json" };
import { canonicalJson, canonicalBytes, parseJson, utf8, decodeUtf8, isPublicToolName, publicToolName,
  type FrameCipher, splitFrames, FrameReassembler, ReassemblyBudget, encodeWire, decodeWire,
  ticketSigningBytes, grantSigningBytes, verifyTicket, verifyGrant, isProviderTicket, isNamespaceGrant,
  base64url, unbase64url, CHUNK_SIZE, MAX_MESSAGE_SIZE, type ProviderTicket, type NamespaceGrant,
  type CredentialContext, type Frame } from "./index.js";

const cipher: FrameCipher = { seal: x => x, open: x => x };
const { sid, mid } = vectors.framing;
const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
const ticket: ProviderTicket = { ...vectors.ticket.body, actions: ["register"], sig: base64url(new Uint8Array(64)) };
const ctx: CredentialContext = { iss: ticket.iss, aud: ticket.aud, origin: ticket.origin, instance: ticket.instance,
  epoch: ticket.epoch, now: ticket.nbf, publicKey: new Uint8Array(32), verify: () => true };
const digest = "a".repeat(64);
const grant: NamespaceGrant = { ...ticket, id: "3".repeat(32), ticketId: ticket.id, namespace: "tc-note",
  actions: ["read"], catalogDigest: digest, localAgentAllowed: true };

describe("canonical JSON and names", () => {
  it.each(vectors.canonical)("matches canonical vector $expected", ({ value, expected }) => expect(canonicalJson(value)).toBe(expected));
  it("rejects invalid JSON values, Unicode and depth", () => {
    for (const value of [NaN, Infinity, undefined, { x: undefined }, "\ud800", Array(2)]) expect(() => canonicalJson(value)).toThrow();
    expect(() => parseJson(utf8('{"a":1,"\\u0061":2}'))).toThrow();
    expect(() => parseJson(utf8("[".repeat(34) + "0" + "]".repeat(34)))).toThrow();
    expect(() => parseJson(new Uint8Array([255]))).toThrow();
    expect(parseJson(utf8('{"a":"x,y","b":[{"a":2}]}'))).toEqual({a:"x,y",b:[{a:2}]});
  });
  it.each(vectors.names)("validates $name", ({ name, valid }) => expect(isPublicToolName(name)).toBe(valid));
  it("constructs names without normalization", () => {
    expect(publicToolName("tc-note", "Get_1")).toBe("tc-note__Get_1");
    expect(() => publicToolName("TC", "get")).toThrow();
  });
});
describe("framing", () => {
  it("matches fixed frame and round trips", () => {
    const frames = splitFrames(utf8(vectors.framing.utf8), sid, cipher, { mid });
    expect(frames).toEqual(vectors.framing.frames);
    const re = new FrameReassembler(sid, cipher);
    expect(decodeUtf8(re.accept(decodeWire(encodeWire(frames[0])) as Frame)!)).toBe(vectors.framing.utf8);
    expect(re.accept(frames[0])).toBeUndefined();
  });
  it("matches the 12 KiB boundary", () => {
    const bytes = new Uint8Array(vectors.boundary.repeatCount).fill(vectors.boundary.repeatByte);
    const frames = splitFrames(bytes, sid, cipher, { mid });
    const actual = frames.map(({data,...h}) => ({seq:h.seq,count:h.count,size:h.size,
      chunkBytes:unbase64url(data).length-canonicalBytes(h).length-1}));
    expect(actual).toEqual(vectors.boundary.expected);
    const r = new FrameReassembler(sid,cipher);
    expect(r.accept(frames[1])).toBeUndefined();
    expect(r.accept(frames[1])).toBeUndefined();
    expect(r.accept(frames[0])).toEqual(bytes);
  });
  it("reassembles UTF-8 split mid-codepoint and maximum message", () => {
    const bytes = utf8('{"s":"' + "a".repeat(CHUNK_SIZE - 7) + 'é"}');
    const f = splitFrames(bytes,sid,cipher);
    const r = new FrameReassembler(sid,cipher);
    expect(r.accept(f[0])).toBeUndefined();
    expect(parseJson(r.accept(f[1])!)).toEqual(parseJson(bytes));
    expect(splitFrames(new Uint8Array(MAX_MESSAGE_SIZE),sid,cipher)).toHaveLength(43);
    expect(() => splitFrames(new Uint8Array(MAX_MESSAGE_SIZE+1),sid,cipher)).toThrow();
  });
  it("rejects malformed frame without modifying pending state", () => {
    const bytes = new Uint8Array(CHUNK_SIZE+1);
    const [a,b] = splitFrames(bytes,sid,cipher);
    const r = new FrameReassembler(sid,cipher);
    r.accept(a);
    expect(() => r.accept({...b, count: 3})).toThrow();
    expect(() => r.accept({...b, sid: "9".repeat(32)})).toThrow();
    expect(r.accept(b)).toEqual(bytes);
  });
  it("authenticates header and closes on conflict", () => {
    const bytes = new Uint8Array(CHUNK_SIZE+1);
    const [a,b] = splitFrames(bytes,sid,cipher);
    const budget = new ReassemblyBudget();
    const r = new FrameReassembler(sid,cipher,budget);
    r.accept(a);
    expect(() => r.accept({...b, mid: "f".repeat(32)})).toThrow(/AUTH_FAILED/);
    expect(budget.usedBytes).toBe(0);
    expect(() => r.accept(b)).toThrow(/SESSION_CLOSED/);
  });
  it("expires incomplete messages and prevents their replay", () => {
    let clock = 0;
    const budget = new ReassemblyBudget();
    const r = new FrameReassembler(sid,cipher,budget,{},()=>clock);
    const [a,b] = splitFrames(new Uint8Array(CHUNK_SIZE+1),sid,cipher);
    r.accept(a); clock = 10000; expect(r.expire()).toBe(1);
    expect(budget.usedBytes).toBe(0);
    expect(r.accept(b)).toBeUndefined();
    expect(r.accept(a)).toBeUndefined();
  });
  it("bounds unfinished messages and frees reservations at close", () => {
    const budget = new ReassemblyBudget();
    const r = new FrameReassembler(sid,cipher,budget);
    for(let i=0;i<4;i++) r.accept(splitFrames(new Uint8Array(CHUNK_SIZE+1),sid,cipher)[0]);
    expect(budget.usedBytes).toBeGreaterThan(0);
    expect(() => r.accept(splitFrames(new Uint8Array(CHUNK_SIZE+1),sid,cipher)[0])).toThrow(/LIMIT/);
    expect(budget.usedBytes).toBe(0);
  });
  it("rejects inadequate shared memory budget", () => {
    const budget = new ReassemblyBudget(100);
    const r = new FrameReassembler(sid,cipher,budget);
    expect(() => r.accept(splitFrames(utf8("{}"),sid,cipher)[0])).toThrow(/LIMIT/);
    expect(budget.usedBytes).toBe(0);
  });
  it("strictly validates control envelope, version, encoding and unknown fields", () => {
    const msg = { v:1, type:"mcp.auth.proof", sid, data:"AA" } as const;
    expect(decodeWire(encodeWire(msg))).toEqual(msg);
    for(const v of [{...msg,v:2},{...msg,type:"mcp.unknown"},{...msg,data:"AB"},{...msg,extra:true},{...msg,data:"AA=="}])
      expect(() => decodeWire(canonicalBytes(v))).toThrow();
    expect(() => decodeWire(utf8('{"v":1,"v":1,"type":"mcp.close","sid":"'+sid+'","data":"AA"}'))).toThrow();
    expect(() => encodeWire({...msg,data:base64url(new Uint8Array(7000))})).toThrow(/LIMIT/);
  });
  it("validates hello limits and rejects secret or unknown fields", () => {
    const hello = {v:1,type:"mcp.hello",gatewayDid:"did:example:gateway",instance:"stable",bootNonce:sid,
      mcpVersions:["2025-11-25"],limits:{chunkSize:12288,messageSize:524288,maxChunks:43,frameSize:18432}} as const;
    expect(decodeWire(canonicalBytes(hello))).toEqual(hello);
    for(const v of [{...hello,namespace:"notes"},{...hello,ticket},{...hello,mcpVersions:["2025-11-25","2025-11-25"]},
      {...hello,limits:{...hello.limits,chunkSize:1}},{...hello,bootNonce:"bad"}])
      expect(()=>decodeWire(canonicalBytes(v))).toThrow();
  });
});
describe("credentials", () => {
  it("matches fixed ticket signature bytes", () => expect(hex(ticketSigningBytes(ticket))).toBe(vectors.ticket.signingBytesHex));
  it("verifies ticket with exact public key, bytes and signature", () => {
    expect(verifyTicket(ticket,{...ctx,verify:(key,bytes,sig)=>key.length===32 && hex(bytes)===vectors.ticket.signingBytesHex && sig.length===64})).toEqual(ticket);
  });
  it("rejects malformed tickets, wrong owner, origin, epoch, expiration, revoke and signature", () => {
    expect(isProviderTicket({...ticket,namespace:"a"})).toBe(false);
    expect(isProviderTicket({...ticket,origin:"https://example.org/"})).toBe(false);
    for(const patch of [{aud:"did:example:other"},{iss:"bad"},{origin:"https://other.org"},{epoch:4},{instance:"other"},{now:ticket.exp},{now:ticket.nbf-1},{verify:()=>false},{isRevoked:()=>true}])
      expect(()=>verifyTicket(ticket,{...ctx,...patch})).toThrow();
  });
  it("validates grant and binds all fields to the ticket and expected catalog", () => {
    const gc = {...ctx,namespace:"tc-note",catalogDigest:digest};
    expect(isNamespaceGrant(grant)).toBe(true);
    expect(verifyGrant(grant,ticket,gc)).toEqual(grant);
    expect(decodeUtf8(grantSigningBytes(grant))).toContain("mist-mcp/namespace-grant/v1");
    for(const patch of [{ticketId:"9".repeat(32)},{namespace:"other"},{aud:"other"},{catalogDigest:"b".repeat(64)},{localAgentAllowed:false},{epoch:0},{actions:["read","read"]}])
      expect(()=>verifyGrant({...grant,...patch},ticket,gc)).toThrow();
  });
});
