// Interop driver: runs the built dist/wire/noise-session.js (snow via wasm) against the native snow peer.
// Usage (from mistlib-mcp/): node noise-wasm/interop/run.mjs [path-to-wire-interop-binary]
import { spawn } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const ns = await import("../../dist/wire/noise-session.js");
const { encodeBinding, decodeBinding, signBinding, verifyBinding, bindSession, generateStaticKeypair,
  pairInitiator, reconnectResponder, webCryptoBindingSigner, MAX_FRAME_PLAINTEXT } = ns;

const exe = process.argv[2] ?? fileURLToPath(new URL(`./target/release/wire-interop${process.platform === "win32" ? ".exe" : ""}`, import.meta.url));
const CODE = "7K3M-9QX2-H4TB-8NVR-C5WD-1PZE-6A", ROOM = "mcp-pair-v1-00112233445566778899aabbccddeeff";
const BROWSER = "tab-5b1d6c1e-2f0a-4c8e-9d3b-7a1e2c3d4e5f", NATIVE = "mistl-node-abcdef";

const child = spawn(exe, [CODE, ROOM, BROWSER, NATIVE], { stdio: ["pipe", "pipe", "inherit"] });
console.log(`[driver] spawned native peer pid=${child.pid}`);
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
const b64 = b => Buffer.from(b).toString("base64url");
const unb64 = s => new Uint8Array(Buffer.from(s, "base64url"));
const send = (k, v = "") => child.stdin.write(v === "" ? `${k}\n` : `${k} ${v}\n`);
async function recv(kind) {
  const { value, done } = await lines.next();
  if (done) throw new Error(`native peer closed while waiting for ${kind}`);
  const [k, v = ""] = value.split(" ");
  if (k !== kind) throw new Error(`expected ${kind}, got ${value}`);
  return v;
}
const assert = (c, m) => { if (!c) throw new Error(`assertion failed: ${m}`); };
const eq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58(bytes) {
  const d = [];
  for (const byte of bytes) { let c = byte; for (let j = 0; j < d.length; j++) { c += d[j] << 8; d[j] = c % 58; c = (c / 58) | 0; } while (c) { d.push(c % 58); c = (c / 58) | 0; } }
  return d.reverse().map(x => B58[x]).join("");
}
const edKeys = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
const did = "did:key:z" + b58([0xed, 0x01, ...new Uint8Array(await crypto.subtle.exportKey("raw", edKeys.publicKey))]);
const signer = webCryptoBindingSigner(did, edKeys.privateKey);

async function drive(hs) {
  while (!hs.isFinished) {
    if (hs.isMyTurn) send("HS", b64(hs.writeMessage()));
    else hs.readMessage(unb64(await recv("HS")));
  }
  return hs.finish();
}

async function exchange(session, count) {
  for (let n = 0; n < count; n++) {
    const obj = { jsonrpc: "2.0", id: n, method: "tools/call", params: { name: "tc-note__get", text: "あ💡x".repeat(1500 * (n + 1)) } };
    const bytes = new TextEncoder().encode(JSON.stringify(obj));
    const chunks = [];
    for (let o = 0; o < bytes.length; o += MAX_FRAME_PLAINTEXT) chunks.push(bytes.subarray(o, o + MAX_FRAME_PLAINTEXT));
    send("MSG", chunks.length);
    for (const c of chunks) send("TX", b64(session.cipher.seal(c)));
    const m = Number((await recv("MSG")));
    const parts = [];
    for (let i = 0; i < m; i++) parts.push(session.cipher.open(unb64(await recv("TX"))));
    const reply = JSON.parse(Buffer.concat(parts).toString("utf8"));
    const digest = Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
    assert(reply.by === "native" && reply.bytes === bytes.length && reply.sha256 === digest, "echo digest");
    assert(isDeepStrictEqual(reply.echo, obj), "echo body");
    console.log(`[driver]   message ${n}: ${bytes.length} B in ${chunks.length} chunk(s) -> reply ${m} chunk(s) ok`);
  }
}

try {
  const nativeStatic = unb64(await recv("KEY"));
  const nativeDid = await recv("DID");
  const local = await generateStaticKeypair();

  // Phase 1: XXpsk3, browser initiator.
  const r1 = await drive(await pairInitiator({ localStatic: local, prologue: { roomId: ROOM, initiatorNodeId: BROWSER, responderNodeId: NATIVE }, code: CODE }));
  assert(eq(r1.remoteStatic, nativeStatic), "XX learned native static key");
  const p1 = await bindSession(r1, { signer, expectedRemoteDid: nativeDid });
  send("TX", b64(p1.localBinding));
  const s1 = await p1.accept(unb64(await recv("TX")));
  console.log(`[driver] XXpsk3 ok, remote did ${s1.remoteDid}`);
  await exchange(s1, 4);
  send("NEXT", "");

  // Phase 2: KK with stored keys, browser responder.
  const r2 = await drive(await reconnectResponder({ localStatic: local, remoteStatic: r1.remoteStatic, prologue: { roomId: ROOM, initiatorNodeId: NATIVE, responderNodeId: BROWSER } }));
  const p2 = await bindSession(r2, { signer, expectedRemoteDid: nativeDid });
  send("TX", b64(p2.localBinding));
  const s2 = await p2.accept(unb64(await recv("TX")));
  console.log(`[driver] KK ok, remote did ${s2.remoteDid}`);
  await exchange(s2, 3);
  send("END", "");
  assert((await recv("OK")) === "done", "final ack");
  // Sanity: helpers are wire-compatible with what bindSession produced.
  const h = crypto.getRandomValues(new Uint8Array(32));
  await verifyBinding(decodeBinding(encodeBinding(await signBinding(signer, h, "initiator"))), h, "initiator");
  console.log("[driver] INTEROP PASS");
} catch (e) {
  console.error("[driver] INTEROP FAIL:", e);
  process.exitCode = 1;
} finally {
  child.stdin.end();
  if (child.exitCode === null) child.kill();
}
