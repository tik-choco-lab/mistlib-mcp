//! Native peer for the secure-channel v1 interop test. Line protocol on stdin/stdout:
//!   `KEY <b64>`  native static public key (sent once at start, for the driver's assertions)
//!   `HS <b64>`   handshake message        `TX <b64>`  one Noise transport message
//!   `MSG <n>`    n TX chunks follow        `NEXT` / `END` phase control, `OK` final ack
//! Phase 1: driver = XXpsk3 initiator, native = responder. Phase 2: native = IK initiator.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use sha2::{Digest, Sha256};
use snow::{Builder, HandshakeState, TransportState};
use std::io::{BufRead, Write};

const PAIR: &str = "Noise_XXpsk3_25519_ChaChaPoly_SHA256";
const IK: &str = "Noise_IK_25519_ChaChaPoly_SHA256";
const CHUNK: usize = 12 * 1024 + 512;

struct Io { lines: std::io::Lines<std::io::StdinLock<'static>>, out: std::io::Stdout }
impl Io {
    fn recv(&mut self, kind: &str) -> String {
        let line = self.lines.next().expect("eof").expect("read");
        let (k, v) = line.split_once(' ').unwrap_or((line.as_str(), ""));
        assert_eq!(k, kind, "expected {kind}, got {line}");
        v.to_string()
    }
    fn recv_b(&mut self, kind: &str) -> Vec<u8> { B64.decode(self.recv(kind)).expect("b64") }
    fn send(&mut self, kind: &str, v: &str) { writeln!(self.out, "{kind} {v}").unwrap(); self.out.flush().unwrap(); }
    fn send_b(&mut self, kind: &str, b: &[u8]) { let s = B64.encode(b); self.send(kind, &s); }
}

fn normalize(code: &str) -> String {
    let n: String = code.chars().filter(|c| !c.is_whitespace() && *c != '-').map(|c| c.to_ascii_uppercase())
        .map(|c| match c { 'I' | 'L' => '1', 'O' => '0', c => c }).collect();
    assert!((26..=64).contains(&n.len()) && n.chars().all(|c| "0123456789ABCDEFGHJKMNPQRSTVWXYZ".contains(c)));
    n
}

fn psk(code: &str) -> [u8; 32] {
    let hk = hkdf::Hkdf::<Sha256>::new(Some(b"mist-mcp/secure-channel/v1/pair-psk-salt"), normalize(code).as_bytes());
    let mut okm = [0u8; 32];
    hk.expand(format!("mist-mcp/secure-channel/v1/pair-psk|{PAIR}").as_bytes(), &mut okm).unwrap();
    okm
}

fn prologue(room: &str, ini: &str, resp: &str) -> Vec<u8> {
    let mut p = b"mist-mcp/secure-channel\x00\x01".to_vec();
    for f in [room, ini, resp] {
        assert!(!f.is_empty() && f.len() <= 512);
        p.extend_from_slice(&(f.len() as u16).to_be_bytes());
        p.extend_from_slice(f.as_bytes());
    }
    p
}

fn did_of(vk: &VerifyingKey) -> String {
    let mut b = vec![0xed, 0x01];
    b.extend_from_slice(vk.as_bytes());
    format!("did:key:z{}", bs58::encode(b).into_string())
}

fn vk_of(did: &str) -> VerifyingKey {
    let b = bs58::decode(did.strip_prefix("did:key:z").expect("did:key")).into_vec().unwrap();
    assert!(b.len() == 34 && b[..2] == [0xed, 0x01]);
    VerifyingKey::from_bytes(b[2..].try_into().unwrap()).unwrap()
}

fn binding_msg(h: &[u8], role: &str) -> Vec<u8> {
    let mut m = format!("mist-mcp/secure-channel/v1/binding|{role}").into_bytes();
    m.push(0);
    m.extend_from_slice(h);
    m
}

fn seal(t: &mut TransportState, plain: &[u8]) -> Vec<u8> {
    assert!(plain.len() <= CHUNK);
    let mut buf = vec![0u8; plain.len() + 16];
    let n = t.write_message(plain, &mut buf).unwrap();
    buf.truncate(n);
    buf
}
fn open(t: &mut TransportState, sealed: &[u8]) -> Vec<u8> {
    let mut buf = vec![0u8; sealed.len()];
    let n = t.read_message(sealed, &mut buf).expect("transport decrypt");
    buf.truncate(n);
    buf
}

fn hs_write(io: &mut Io, hs: &mut HandshakeState) { let mut b = vec![0u8; 1024]; let n = hs.write_message(&[], &mut b).unwrap(); io.send_b("HS", &b[..n]); }
fn hs_read(io: &mut Io, hs: &mut HandshakeState) { let m = io.recv_b("HS"); let mut b = vec![0u8; 1024]; let n = hs.read_message(&m, &mut b).expect("handshake read"); assert_eq!(n, 0); }

/// Exchange bindings; returns the verified remote DID.
fn bind(io: &mut Io, t: &mut TransportState, h: &[u8], me: &str, peer: &str, sk: &SigningKey) -> String {
    let sig = sk.sign(&binding_msg(h, me));
    let body = serde_json::json!({ "v": 1, "did": did_of(&sk.verifying_key()), "sig": B64.encode(sig.to_bytes()) }).to_string();
    let sealed = seal(t, body.as_bytes());
    io.send_b("TX", &sealed);
    let plain = open(t, &io.recv_b("TX"));
    let v: serde_json::Value = serde_json::from_slice(&plain).unwrap();
    let o = v.as_object().unwrap();
    assert!(o.len() == 3 && o["v"] == 1);
    let did = o["did"].as_str().unwrap().to_string();
    let sig = Signature::from_slice(&B64.decode(o["sig"].as_str().unwrap()).unwrap()).unwrap();
    vk_of(&did).verify(&binding_msg(h, peer), &sig).expect("binding signature");
    did
}

/// Receive chunked JSON messages and answer each with a chunked JSON echo until `stop`.
fn messages(io: &mut Io, t: &mut TransportState, stop: &str) -> usize {
    let mut count = 0;
    loop {
        let line = io.lines.next().unwrap().unwrap();
        if line == stop { return count; }
        let n: usize = line.strip_prefix("MSG ").expect("MSG").parse().unwrap();
        let mut data = Vec::new();
        for _ in 0..n { data.extend(open(t, &io.recv_b("TX"))); }
        let v: serde_json::Value = serde_json::from_slice(&data).expect("json");
        let reply = serde_json::json!({ "by": "native", "bytes": data.len(),
            "sha256": hex(&Sha256::digest(&data)), "echo": v }).to_string().into_bytes();
        let chunks: Vec<&[u8]> = reply.chunks(CHUNK).collect();
        io.send("MSG", &chunks.len().to_string());
        for c in chunks { let s = seal(t, c); io.send_b("TX", &s); }
        count += 1;
    }
}

fn hex(b: &[u8]) -> String { b.iter().map(|x| format!("{x:02x}")).collect() }

fn main() {
    let a: Vec<String> = std::env::args().collect();
    let (code, room, browser, native) = (&a[1], &a[2], &a[3], &a[4]);
    let mut io = Io { lines: std::io::stdin().lock().lines(), out: std::io::stdout() };
    let kp = Builder::new(IK.parse().unwrap()).generate_keypair().unwrap();
    let sk = SigningKey::generate(&mut rand::rngs::OsRng);
    io.send_b("KEY", &kp.public);
    io.send("DID", &did_of(&sk.verifying_key()));

    // Phase 1: pairing, native = responder.
    let k = psk(code);
    let mut hs = Builder::new(PAIR.parse().unwrap()).prologue(&prologue(room, browser, native))
        .local_private_key(&kp.private).psk(3, &k).build_responder().unwrap();
    hs_read(&mut io, &mut hs);
    hs_write(&mut io, &mut hs);
    hs_read(&mut io, &mut hs);
    assert!(hs.is_handshake_finished());
    let peer_static = hs.get_remote_static().unwrap().to_vec();
    let h = hs.get_handshake_hash().to_vec();
    let mut t = hs.into_transport_mode().unwrap();
    let did1 = bind(&mut io, &mut t, &h, "responder", "initiator", &sk);
    let n1 = messages(&mut io, &mut t, "NEXT");
    eprintln!("[native] XXpsk3 ok: peer did {did1}, {n1} messages, h={}", hex(&h));

    // Phase 2: reconnect, native = initiator, using the stored static keys.
    let mut hs = Builder::new(IK.parse().unwrap()).prologue(&prologue(room, native, browser))
        .local_private_key(&kp.private).remote_public_key(&peer_static).build_initiator().unwrap();
    hs_write(&mut io, &mut hs);
    hs_read(&mut io, &mut hs);
    assert!(hs.is_handshake_finished());
    let h = hs.get_handshake_hash().to_vec();
    let mut t = hs.into_transport_mode().unwrap();
    let did2 = bind(&mut io, &mut t, &h, "initiator", "responder", &sk);
    assert_eq!(did1, did2);
    let n2 = messages(&mut io, &mut t, "END");
    eprintln!("[native] IK ok: {n2} messages, h={}", hex(&h));
    io.send("OK", "done");
}
