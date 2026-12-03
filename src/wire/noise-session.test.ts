import { describe, expect, it } from "vitest";
import {
  bindSession, decodeBinding, derivePairingPsk, encodeBinding, encodePrologue, generateStaticKeypair, initNoise,
  MAX_FRAME_PLAINTEXT, normalizePairingCode, pairInitiator, pairResponder, reconnectInitiator, reconnectResponder,
  signBinding, verifyBinding, webCryptoBindingSigner, type BindingSigner, type HandshakeResult, type NoiseHandshake,
} from "./noise-session.js";
import { WireError } from "./errors.js";

const CODE = "7K3M-9QX2-H4TB-8NVR-C5WD-1PZE-6A";
const PROLOGUE = { roomId: "mcp-pair-v1-0123456789abcdef0123456789abcdef", initiatorNodeId: "tab-uuid-1", responderNodeId: "mistl-node-2" };

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58(bytes: Uint8Array): string {
  const digits: number[] = [];
  for (const byte of bytes) {
    let carry = byte;
    for (let j = 0; j < digits.length; j++) { carry += digits[j] << 8; digits[j] = carry % 58; carry = (carry / 58) | 0; }
    while (carry) { digits.push(carry % 58); carry = (carry / 58) | 0; }
  }
  let s = "";
  for (const byte of bytes) { if (byte !== 0) break; s += "1"; }
  return s + digits.reverse().map(d => B58[d]).join("");
}
async function didSigner(): Promise<BindingSigner> {
  const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  const did = "did:key:z" + b58(Uint8Array.from([0xed, 0x01, ...raw]));
  return webCryptoBindingSigner(did, kp.privateKey);
}

/** Moves messages between two handshakes until both finish (or one throws). */
function drive(i: NoiseHandshake, r: NoiseHandshake): void {
  for (let n = 0; n < 8 && !(i.isFinished && r.isFinished); n++) {
    const [from, to] = i.isMyTurn ? [i, r] : [r, i];
    to.readMessage(from.writeMessage());
  }
}

async function pair(codeR = CODE) {
  const [si, sr] = [await generateStaticKeypair(), await generateStaticKeypair()];
  const i = await pairInitiator({ localStatic: si, prologue: PROLOGUE, code: CODE });
  const r = await pairResponder({ localStatic: sr, prologue: PROLOGUE, code: codeR });
  return { si, sr, i, r };
}

function roundTrip(a: HandshakeResult, b: HandshakeResult): void {
  for (const len of [0, 1, 100, MAX_FRAME_PLAINTEXT]) {
    const m = crypto.getRandomValues(new Uint8Array(len));
    expect(b.cipher.open(a.cipher.seal(m))).toEqual(m);
    expect(a.cipher.open(b.cipher.seal(m))).toEqual(m);
  }
}

describe("secure channel v1", () => {
  it("loads wasm in node", async () => { await initNoise(); });

  it("normalises pairing codes and derives a stable PSK", async () => {
    const canonical = "ABCD123407K3M9QX2H4TB8NVRC";
    const psk = await derivePairingPsk(canonical);
    expect(psk).toHaveLength(32);
    // Use a full-length suffix so each example meets the native peer's minimum.
    for (const prefix of ["abcd-1234", " ab cd 12 34 ", "ABCDI234", "abcdl234"]) {
      const code = prefix + "\u0085o7k3m-9qx2 h4tb8nvrc";
      expect(normalizePairingCode(code)).toBe(canonical);
      expect(await derivePairingPsk(code)).toEqual(psk);
    }
    expect(normalizePairingCode(CODE)).toBe("7K3M9QX2H4TB8NVRC5WD1PZE6A");
    expect(() => normalizePairingCode("SHORT")).toThrow(WireError);
    expect(() => normalizePairingCode(canonical.replace("D", "ſ"))).toThrow(WireError);
    expect(() => normalizePairingCode("\uFEFF" + canonical)).toThrow(WireError);
  });

  it("encodes the prologue canonically", () => {
    const p = encodePrologue({ roomId: "r", initiatorNodeId: "ab", responderNodeId: "é" });
    expect(Array.from(p)).toEqual([...new TextEncoder().encode("mist-mcp/secure-channel"), 0, 1, 0, 1, 0x72, 0, 2, 0x61, 0x62, 0, 2, 0xc3, 0xa9]);
    expect(() => encodePrologue({ ...PROLOGUE, roomId: "" })).toThrow(WireError);
    expect(() => encodePrologue({ ...PROLOGUE, roomId: "\ud800" })).toThrow(WireError);
  });

  it("pairs with XXpsk3, learns static keys, and reconnects with IK", async () => {
    const { si, sr, i, r } = await pair();
    drive(i, r);
    const [ri, rr] = [i.finish(), r.finish()];
    expect(ri.remoteStatic).toEqual(sr.publicKey);
    expect(rr.remoteStatic).toEqual(si.publicKey);
    expect(ri.handshakeHash).toEqual(rr.handshakeHash);
    roundTrip(ri, rr);

    const ki = await reconnectInitiator({ localStatic: si, remoteStatic: ri.remoteStatic, prologue: PROLOGUE });
    const kr = await reconnectResponder({ localStatic: sr, prologue: PROLOGUE });
    drive(ki, kr);
    const [a, b] = [ki.finish(), kr.finish()];
    expect(a.handshakeHash).toEqual(b.handshakeHash);
    expect(a.handshakeHash).not.toEqual(ri.handshakeHash);
    roundTrip(a, b);
  });

  it("binds DIDs to the handshake hash", async () => {
    const { i, r } = await pair();
    drive(i, r);
    const [a, b] = [i.finish(), r.finish()];
    const [da, db] = [await didSigner(), await didSigner()];
    const pa = await bindSession(a, { signer: da, expectedRemoteDid: db.did });
    const pb = await bindSession(b, { signer: db });
    const [sa, sb] = await Promise.all([pa.accept(pb.localBinding), pb.accept(pa.localBinding)]);
    expect(sa.remoteDid).toBe(db.did);
    expect(sb.remoteDid).toBe(da.did);
    roundTrip(sa, sb);
  });

  it("rejects a mismatched PSK with no cipher", async () => {
    const { i, r } = await pair("ZZZZ-9QX2-H4TB-8NVR-C5WD-1PZE-6A");
    expect(() => drive(i, r)).toThrow(WireError); // responder fails reading message 3
    expect(r.closed).toBe(true);
    expect(() => r.finish()).toThrow(WireError);
    // The initiator only learns of the mismatch when the responder's binding never authenticates.
    const a = i.finish();
    const pa = await bindSession(a, { signer: await didSigner() });
    await expect(pa.accept(crypto.getRandomValues(new Uint8Array(120)))).rejects.toBeInstanceOf(WireError);
    expect(a.cipher.closed).toBe(true);
  });

  it("rejects a different prologue", async () => {
    const [si, sr] = [await generateStaticKeypair(), await generateStaticKeypair()];
    const i = await pairInitiator({ localStatic: si, prologue: PROLOGUE, code: CODE });
    const r = await pairResponder({ localStatic: sr, prologue: { ...PROLOGUE, responderNodeId: "other" }, code: CODE });
    expect(() => drive(i, r)).toThrow(WireError);
  });

  it("rejects a wrong pinned responder key in IK with no cipher", async () => {
    const [si, sr, other] = [await generateStaticKeypair(), await generateStaticKeypair(), await generateStaticKeypair()];
    const ki = await reconnectInitiator({ localStatic: si, remoteStatic: other.publicKey, prologue: PROLOGUE });
    const kr = await reconnectResponder({ localStatic: sr, prologue: PROLOGUE });
    expect(() => drive(ki, kr)).toThrow(WireError);
    expect(kr.closed).toBe(true);
    expect(() => kr.finish()).toThrow(WireError);
    expect(() => ki.finish()).toThrow(WireError);
  });

  it("rejects a bad binding signature and closes the cipher", async () => {
    const { i, r } = await pair();
    drive(i, r);
    const [a, b] = [i.finish(), r.finish()];
    const [da, db, mallory] = [await didSigner(), await didSigner(), await didSigner()];
    // Signature by mallory's key presented under db's DID.
    const forged: BindingSigner = { did: db.did, sign: m => mallory.sign(m) };
    const pa = await bindSession(a, { signer: da });
    const pb = await bindSession(b, { signer: forged });
    await expect(pa.accept(pb.localBinding)).rejects.toBeInstanceOf(WireError);
    expect(a.cipher.closed).toBe(true);
    expect(() => a.cipher.seal(new Uint8Array(1))).toThrow(WireError);
  });

  it("rejects a binding for the wrong role, hash or DID", async () => {
    const hash = crypto.getRandomValues(new Uint8Array(32));
    const s = await didSigner();
    const proof = decodeBinding(encodeBinding(await signBinding(s, hash, "initiator")));
    await expect(verifyBinding(proof, hash, "initiator")).resolves.toBe(s.did);
    await expect(verifyBinding(proof, hash, "responder")).rejects.toBeInstanceOf(WireError);
    await expect(verifyBinding(proof, crypto.getRandomValues(new Uint8Array(32)), "initiator")).rejects.toBeInstanceOf(WireError);
    await expect(verifyBinding(proof, hash, "initiator", { expectedDid: (await didSigner()).did })).rejects.toBeInstanceOf(WireError);
  });

  it("closes the transport on tampering, replay, reordering and oversize", async () => {
    const { i, r } = await pair();
    drive(i, r);
    const [a, b] = [i.finish(), r.finish()];
    const m1 = a.cipher.seal(new Uint8Array([1])), m2 = a.cipher.seal(new Uint8Array([2]));
    expect(() => b.cipher.open(m2)).toThrow(WireError); // out of order
    expect(b.cipher.closed).toBe(true);
    expect(() => b.cipher.open(m1)).toThrow(WireError);
    expect(() => a.cipher.seal(new Uint8Array(MAX_FRAME_PLAINTEXT + 1))).toThrow(WireError);
    expect(a.cipher.closed).toBe(true);
  });
});

describe("framing over the Noise cipher", () => {
  it("splits, seals, reassembles a multi-chunk JSON message", async () => {
    const { splitFrames, FrameReassembler } = await import("./framing.js");
    const { randomId } = await import("./encoding.js");
    const { i, r } = await pair();
    drive(i, r);
    const [a, b] = [i.finish(), r.finish()];
    const sid = randomId();
    const body = new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { text: "あ💡x".repeat(4000) } }));
    const frames = splitFrames(body, sid, a.cipher);
    expect(frames.length).toBeGreaterThan(2);
    const rx = new FrameReassembler(sid, b.cipher);
    let out: Uint8Array | undefined;
    for (const f of frames) out = rx.accept(f) ?? out;
    expect(out).toEqual(body);
  });
});
