//! Minimal wasm-bindgen surface over `snow` for secure-channel v1.
//!
//! No cryptography is implemented here: every primitive and the Noise state
//! machine come from `snow`. This crate only restricts the accepted patterns,
//! bounds message sizes and makes any failure terminal (the state is dropped,
//! so a failed handshake or transport can never be reused).

use snow::{Builder, HandshakeState, TransportState};
use wasm_bindgen::prelude::*;

/// Noise patterns accepted by secure-channel v1.
pub const PATTERN_PAIR: &str = "Noise_XXpsk3_25519_ChaChaPoly_SHA256";
pub const PATTERN_RECONNECT: &str = "Noise_IK_25519_ChaChaPoly_SHA256";

/// Noise hard limit for a single message.
const NOISE_MAX: usize = 65535;
const TAG: usize = 16;
const DH_LEN: usize = 32;

fn err(msg: &str) -> JsError {
    JsError::new(msg)
}

fn closed() -> JsError {
    err("noise: session closed")
}

fn check_pattern(pattern: &str) -> Result<snow::params::NoiseParams, JsError> {
    if pattern != PATTERN_PAIR && pattern != PATTERN_RECONNECT {
        return Err(err("noise: unsupported pattern"));
    }
    pattern.parse().map_err(|_| err("noise: invalid pattern"))
}

/// Returns 64 bytes: private key (32) || public key (32), X25519.
#[wasm_bindgen]
pub fn generate_keypair() -> Result<Vec<u8>, JsError> {
    let params = check_pattern(PATTERN_RECONNECT)?;
    let kp = Builder::new(params)
        .generate_keypair()
        .map_err(|_| err("noise: keypair generation failed"))?;
    let mut out = Vec::with_capacity(2 * DH_LEN);
    out.extend_from_slice(&kp.private);
    out.extend_from_slice(&kp.public);
    Ok(out)
}

fn build(
    initiator: bool,
    pattern: &str,
    prologue: &[u8],
    local_private: &[u8],
    remote_public: Option<Vec<u8>>,
    psk: Option<Vec<u8>>,
    psk_position: Option<u8>,
) -> Result<HandshakeState, JsError> {
    let params = check_pattern(pattern)?;
    if local_private.len() != DH_LEN {
        return Err(err("noise: local private key must be 32 bytes"));
    }
    if prologue.len() > NOISE_MAX {
        return Err(err("noise: prologue too long"));
    }
    let mut b = Builder::new(params).prologue(prologue).local_private_key(local_private);
    if let Some(r) = remote_public.as_deref() {
        if r.len() != DH_LEN {
            return Err(err("noise: remote public key must be 32 bytes"));
        }
        b = b.remote_public_key(r);
    }
    match (psk.as_deref(), psk_position) {
        (Some(k), Some(pos)) => {
            if k.len() != 32 {
                return Err(err("noise: psk must be 32 bytes"));
            }
            b = b.psk(pos, k);
        }
        (None, None) => {}
        _ => return Err(err("noise: psk and psk_position must be given together")),
    }
    let hs = if initiator { b.build_initiator() } else { b.build_responder() };
    hs.map_err(|_| err("noise: invalid handshake parameters"))
}

#[wasm_bindgen]
pub struct Handshake {
    inner: Option<HandshakeState>,
}

#[wasm_bindgen]
impl Handshake {
    /// `remote_public`, `psk` and `psk_position` may be `undefined`.
    pub fn initiator(
        pattern: &str,
        prologue: &[u8],
        local_private: &[u8],
        remote_public: Option<Vec<u8>>,
        psk: Option<Vec<u8>>,
        psk_position: Option<u8>,
    ) -> Result<Handshake, JsError> {
        let hs = build(true, pattern, prologue, local_private, remote_public, psk, psk_position)?;
        Ok(Handshake { inner: Some(hs) })
    }

    pub fn responder(
        pattern: &str,
        prologue: &[u8],
        local_private: &[u8],
        remote_public: Option<Vec<u8>>,
        psk: Option<Vec<u8>>,
        psk_position: Option<u8>,
    ) -> Result<Handshake, JsError> {
        let hs = build(false, pattern, prologue, local_private, remote_public, psk, psk_position)?;
        Ok(Handshake { inner: Some(hs) })
    }

    pub fn write_message(&mut self, payload: &[u8]) -> Result<Vec<u8>, JsError> {
        let hs = self.inner.as_mut().ok_or_else(closed)?;
        let mut buf = vec![0u8; NOISE_MAX];
        match hs.write_message(payload, &mut buf) {
            Ok(n) => {
                buf.truncate(n);
                Ok(buf)
            }
            Err(_) => {
                self.inner = None;
                Err(err("noise: handshake write failed"))
            }
        }
    }

    pub fn read_message(&mut self, message: &[u8]) -> Result<Vec<u8>, JsError> {
        let hs = self.inner.as_mut().ok_or_else(closed)?;
        if message.len() > NOISE_MAX {
            self.inner = None;
            return Err(err("noise: handshake message too long"));
        }
        let mut buf = vec![0u8; NOISE_MAX];
        match hs.read_message(message, &mut buf) {
            Ok(n) => {
                buf.truncate(n);
                Ok(buf)
            }
            Err(_) => {
                self.inner = None;
                Err(err("noise: handshake read failed"))
            }
        }
    }

    pub fn is_finished(&self) -> bool {
        self.inner.as_ref().is_some_and(|h| h.is_handshake_finished())
    }

    pub fn is_my_turn(&self) -> bool {
        self.inner.as_ref().is_some_and(|h| h.is_my_turn())
    }

    pub fn is_closed(&self) -> bool {
        self.inner.is_none()
    }

    pub fn handshake_hash(&self) -> Result<Vec<u8>, JsError> {
        Ok(self.inner.as_ref().ok_or_else(closed)?.get_handshake_hash().to_vec())
    }

    /// Remote static public key, once known (`undefined` before that).
    pub fn remote_static(&self) -> Option<Vec<u8>> {
        self.inner.as_ref()?.get_remote_static().map(|k| k.to_vec())
    }

    /// Consumes the handshake (it becomes closed) and returns the transport.
    pub fn into_transport(&mut self) -> Result<Transport, JsError> {
        let hs = self.inner.take().ok_or_else(closed)?;
        if !hs.is_handshake_finished() {
            return Err(err("noise: handshake not finished"));
        }
        let t = hs.into_transport_mode().map_err(|_| err("noise: transport setup failed"))?;
        Ok(Transport { inner: Some(t) })
    }

    pub fn close(&mut self) {
        self.inner = None;
    }
}

#[wasm_bindgen]
pub struct Transport {
    inner: Option<TransportState>,
}

#[wasm_bindgen]
impl Transport {
    /// One Noise transport message; the nonce is snow's internal counter.
    pub fn encrypt(&mut self, plaintext: &[u8]) -> Result<Vec<u8>, JsError> {
        let t = self.inner.as_mut().ok_or_else(closed)?;
        if plaintext.len() > NOISE_MAX - TAG {
            self.inner = None;
            return Err(err("noise: plaintext too long"));
        }
        let mut buf = vec![0u8; plaintext.len() + TAG];
        match t.write_message(plaintext, &mut buf) {
            Ok(n) => {
                buf.truncate(n);
                Ok(buf)
            }
            Err(_) => {
                self.inner = None;
                Err(err("noise: encrypt failed"))
            }
        }
    }

    pub fn decrypt(&mut self, ciphertext: &[u8]) -> Result<Vec<u8>, JsError> {
        let t = self.inner.as_mut().ok_or_else(closed)?;
        if ciphertext.len() < TAG || ciphertext.len() > NOISE_MAX {
            self.inner = None;
            return Err(err("noise: ciphertext length out of range"));
        }
        let mut buf = vec![0u8; ciphertext.len()];
        match t.read_message(ciphertext, &mut buf) {
            Ok(n) => {
                buf.truncate(n);
                Ok(buf)
            }
            Err(_) => {
                self.inner = None;
                Err(err("noise: decrypt failed"))
            }
        }
    }

    pub fn is_closed(&self) -> bool {
        self.inner.is_none()
    }

    pub fn close(&mut self) {
        self.inner = None;
    }
}
