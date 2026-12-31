use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use blake2::{Blake2s256, Digest};
use serde::{Deserialize, Serialize};
use snow::params::DHChoice;
use snow::resolvers::{CryptoResolver, DefaultResolver};
use snow::{Builder, HandshakeState, TransportState};

/// Noise protocol pattern: 1-RTT mutual authentication with server static key known upfront
/// and initiator (agent) static key encrypted in message 1.
pub const NOISE_PATTERN: &str = "Noise_IK_25519_ChaChaPoly_BLAKE2s";

/// Maximum Noise transport packet size per the Noise Protocol Framework specification.
pub const NOISE_MAX_PACKET_LEN: usize = 65_535;

/// ChaCha20-Poly1305 AEAD tag length in bytes.
pub const NOISE_TAG_LEN: usize = 16;

/// Maximum plaintext bytes per Noise transport packet (65535 - 16 = 65519).
pub const NOISE_MAX_PLAINTEXT_LEN: usize = NOISE_MAX_PACKET_LEN - NOISE_TAG_LEN;

/// Chunk header version byte.
const CHUNK_VERSION: u8 = 1;

/// Chunk header layout inside each Noise transport plaintext:
/// `[version: u8, msg_id: u32 BE, chunk_idx: u16 BE, total_chunks: u16 BE]` = 9 bytes.
pub const CHUNK_HEADER_LEN: usize = 9;

/// Maximum payload bytes carried in a single Noise transport chunk (65519 - 9 = 65510).
pub const MAX_CHUNK_PAYLOAD_LEN: usize = NOISE_MAX_PLAINTEXT_LEN - CHUNK_HEADER_LEN;

/// Maximum chunks permitted in a single logical message (~16 MiB upper bound).
pub const MAX_CHUNKS_PER_MESSAGE: usize = 256;

/// Maximum reassembled logical message size in bytes (16 MiB).
pub const MAX_REASSEMBLED_MESSAGE_LEN: usize = 16 * 1024 * 1024;

/// Maximum handshake payload bytes in Noise msg 1 (minimal non-sensitive metadata only).
pub const MAX_HANDSHAKE_META_LEN: usize = 512;

/// WebSocket close code used when an agent's static key passed msg 1 but is not yet adopted.
pub const WS_CLOSE_PENDING_ADOPTION: u16 = 4403;

/// WebSocket close reason for unadopted agents.
pub const WS_REASON_PENDING_ADOPTION: &str = "pending_adoption";

/// Minimal non-sensitive metadata sent in Noise_IK message 1 (before `ee` forward secrecy
/// completes in message 2). Never place secrets, tokens, or telemetry here.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct HandshakeMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hostname: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_version: Option<String>,
}

#[derive(Debug)]
pub enum NoiseError {
    Snow(snow::Error),
    Io(std::io::Error),
    InvalidKey(String),
    Framing(String),
    Protocol(String),
}

impl fmt::Display for NoiseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Snow(e) => write!(f, "noise crypto error: {e}"),
            Self::Io(e) => write!(f, "key I/O error: {e}"),
            Self::InvalidKey(msg) => write!(f, "invalid X25519 key: {msg}"),
            Self::Framing(msg) => write!(f, "noise framing error: {msg}"),
            Self::Protocol(msg) => write!(f, "noise protocol error: {msg}"),
        }
    }
}

impl std::error::Error for NoiseError {}

impl From<snow::Error> for NoiseError {
    fn from(value: snow::Error) -> Self {
        Self::Snow(value)
    }
}

impl From<std::io::Error> for NoiseError {
    fn from(value: std::io::Error) -> Self {
        Self::Io(value)
    }
}

/// Persistent static X25519 keypair.
///
/// Intentionally does not implement `Debug` with raw private key material to avoid
/// accidental leakage into logs.
#[derive(Clone)]
pub struct StaticKeypair {
    private: [u8; 32],
    public: [u8; 32],
}

impl fmt::Debug for StaticKeypair {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StaticKeypair")
            .field("public_b64", &self.pubkey_b64())
            .field("fingerprint", &self.fingerprint())
            .finish()
    }
}

impl StaticKeypair {
    /// Generates a fresh random static X25519 keypair using `snow`'s CSPRNG.
    pub fn generate() -> Result<Self, NoiseError> {
        let params = NOISE_PATTERN
            .parse()
            .map_err(|e: snow::Error| NoiseError::Snow(e))?;
        let kp = Builder::new(params).generate_keypair()?;
        let private: [u8; 32] = kp
            .private
            .try_into()
            .map_err(|_| NoiseError::InvalidKey("generated private key length != 32".into()))?;
        let public: [u8; 32] = kp
            .public
            .try_into()
            .map_err(|_| NoiseError::InvalidKey("generated public key length != 32".into()))?;
        Ok(Self { private, public })
    }

    /// Reconstructs a keypair from a 32-byte X25519 private key by deriving its public key.
    pub fn from_private_bytes(private: [u8; 32]) -> Result<Self, NoiseError> {
        if private.iter().all(|&b| b == 0) {
            return Err(NoiseError::InvalidKey(
                "private key cannot be all zeroes".into(),
            ));
        }
        let mut dh = DefaultResolver
            .resolve_dh(&DHChoice::Curve25519)
            .ok_or_else(|| NoiseError::Protocol("Curve25519 DH resolver unavailable".into()))?;
        dh.set(&private);
        let public: [u8; 32] = dh
            .pubkey()
            .try_into()
            .map_err(|_| NoiseError::InvalidKey("derived public key length != 32".into()))?;
        Ok(Self { private, public })
    }

    pub fn private_bytes(&self) -> &[u8; 32] {
        &self.private
    }

    pub fn public_bytes(&self) -> &[u8; 32] {
        &self.public
    }

    pub fn pubkey_b64(&self) -> String {
        encode_key_b64(&self.public)
    }

    pub fn fingerprint(&self) -> String {
        pubkey_fingerprint(&self.public)
    }

    /// Loads an existing private key from `path` (base64-encoded 32 bytes), or generates a
    /// new keypair and writes it to `path` with strict `0600` permissions on Unix.
    /// Returns `(keypair, was_generated)`.
    pub fn load_or_generate(path: &Path) -> Result<(Self, bool), NoiseError> {
        if path.exists() {
            let raw = fs::read_to_string(path)?;
            let private = decode_key_b64(raw.trim())?;
            let kp = Self::from_private_bytes(private)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if let Ok(meta) = fs::metadata(path) {
                    let mode = meta.permissions().mode() & 0o777;
                    if mode & 0o077 != 0 {
                        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
                    }
                }
            }
            return Ok((kp, false));
        }

        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }

        let kp = Self::generate()?;
        let encoded = format!("{}\n", encode_key_b64(&kp.private));

        #[cfg(unix)]
        {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(path)?;
            file.write_all(encoded.as_bytes())?;
            file.sync_all()?;
            fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
        }

        #[cfg(not(unix))]
        {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(path)?;
            file.write_all(encoded.as_bytes())?;
            file.sync_all()?;
        }

        Ok((kp, true))
    }
}

/// Encodes a 32-byte X25519 key as standard Base64.
pub fn encode_key_b64(key: &[u8; 32]) -> String {
    BASE64.encode(key)
}

/// Decodes and strictly validates a Base64-encoded 32-byte X25519 key.
pub fn decode_key_b64(raw: &str) -> Result<[u8; 32], NoiseError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(NoiseError::InvalidKey("empty key".into()));
    }
    let bytes = BASE64
        .decode(trimmed)
        .map_err(|e| NoiseError::InvalidKey(format!("base64 decode failed: {e}")))?;
    let arr: [u8; 32] = bytes.try_into().map_err(|v: Vec<u8>| {
        NoiseError::InvalidKey(format!("expected 32 bytes, got {}", v.len()))
    })?;
    if arr.iter().all(|&b| b == 0) {
        return Err(NoiseError::InvalidKey("key cannot be all zeroes".into()));
    }
    Ok(arr)
}

/// Computes a deterministic, human-readable short fingerprint (`xxxx:xxxx:xxxx:xxxx`)
/// from the first 8 bytes of `BLAKE2s-256(pubkey)`.
pub fn pubkey_fingerprint(pubkey: &[u8; 32]) -> String {
    let digest = Blake2s256::digest(pubkey);
    format!(
        "{:02x}{:02x}:{:02x}{:02x}:{:02x}{:02x}:{:02x}{:02x}",
        digest[0],
        digest[1],
        digest[2],
        digest[3],
        digest[4],
        digest[5],
        digest[6],
        digest[7]
    )
}

/// Convenience helper for computing a fingerprint from a Base64 public key.
pub fn pubkey_b64_fingerprint(pubkey_b64: &str) -> Result<String, NoiseError> {
    let bytes = decode_key_b64(pubkey_b64)?;
    Ok(pubkey_fingerprint(&bytes))
}

/// Initiator (agent) side of a `Noise_IK_25519_ChaChaPoly_BLAKE2s` handshake.
pub struct NoiseInitiatorHandshake {
    state: HandshakeState,
}

impl NoiseInitiatorHandshake {
    pub fn new(
        agent_keypair: &StaticKeypair,
        server_pubkey: &[u8; 32],
    ) -> Result<Self, NoiseError> {
        let params = NOISE_PATTERN.parse()?;
        let state = Builder::new(params)
            .local_private_key(agent_keypair.private_bytes())
            .remote_public_key(server_pubkey)
            .build_initiator()?;
        Ok(Self { state })
    }

    /// Writes Noise_IK message 1 (`-> e, es, s, ss`) with optional non-sensitive metadata.
    pub fn write_msg1(&mut self, meta: Option<&HandshakeMeta>) -> Result<Vec<u8>, NoiseError> {
        let payload = match meta {
            Some(m) => {
                let bytes = serde_json::to_vec(m)
                    .map_err(|e| NoiseError::Protocol(format!("serialize handshake meta: {e}")))?;
                if bytes.len() > MAX_HANDSHAKE_META_LEN {
                    return Err(NoiseError::Protocol(format!(
                        "handshake metadata exceeds {} bytes",
                        MAX_HANDSHAKE_META_LEN
                    )));
                }
                bytes
            }
            None => Vec::new(),
        };

        let mut buf = vec![0u8; 1024];
        let len = self.state.write_message(&payload, &mut buf)?;
        buf.truncate(len);
        Ok(buf)
    }

    /// Reads Noise_IK message 2 (`<- e, ee, se`) and transitions into transport mode.
    pub fn read_msg2_into_transport(
        mut self,
        msg2: &[u8],
    ) -> Result<NoiseTransport, NoiseError> {
        if msg2.len() > NOISE_MAX_PACKET_LEN {
            return Err(NoiseError::Protocol("handshake msg2 exceeds max size".into()));
        }
        let mut payload = vec![0u8; 1024];
        let _ = self.state.read_message(msg2, &mut payload)?;
        if !self.state.is_handshake_finished() {
            return Err(NoiseError::Protocol(
                "handshake not finished after msg2".into(),
            ));
        }
        let transport = self.state.into_transport_mode()?;
        Ok(NoiseTransport::new(transport))
    }
}

/// Result of the server successfully decrypting Noise_IK message 1.
pub struct ResponderPendingAuth {
    state: HandshakeState,
    remote_pubkey: [u8; 32],
    meta: HandshakeMeta,
}

impl ResponderPendingAuth {
    pub fn remote_pubkey(&self) -> &[u8; 32] {
        &self.remote_pubkey
    }

    pub fn remote_pubkey_b64(&self) -> String {
        encode_key_b64(&self.remote_pubkey)
    }

    pub fn remote_fingerprint(&self) -> String {
        pubkey_fingerprint(&self.remote_pubkey)
    }

    pub fn meta(&self) -> &HandshakeMeta {
        &self.meta
    }

    /// Completes the handshake by writing Noise_IK message 2 (`<- e, ee, se`) and
    /// transitioning into encrypted transport mode. Only call this AFTER verifying that
    /// `remote_pubkey` is adopted/authorized.
    pub fn accept_and_write_msg2(mut self) -> Result<(Vec<u8>, NoiseTransport), NoiseError> {
        let mut buf = vec![0u8; 1024];
        let len = self.state.write_message(&[], &mut buf)?;
        buf.truncate(len);
        if !self.state.is_handshake_finished() {
            return Err(NoiseError::Protocol(
                "handshake not finished after writing msg2".into(),
            ));
        }
        let transport = self.state.into_transport_mode()?;
        Ok((buf, NoiseTransport::new(transport)))
    }
}

/// Responder (server) side of a `Noise_IK_25519_ChaChaPoly_BLAKE2s` handshake.
pub struct NoiseResponderHandshake {
    state: HandshakeState,
}

impl NoiseResponderHandshake {
    pub fn new(server_keypair: &StaticKeypair) -> Result<Self, NoiseError> {
        let params = NOISE_PATTERN.parse()?;
        let state = Builder::new(params)
            .local_private_key(server_keypair.private_bytes())
            .build_responder()?;
        Ok(Self { state })
    }

    /// Reads and authenticates Noise_IK message 1 (`-> e, es, s, ss`), returning the
    /// initiator's authenticated static X25519 public key and optional non-sensitive metadata.
    pub fn read_msg1(mut self, msg1: &[u8]) -> Result<ResponderPendingAuth, NoiseError> {
        if msg1.len() > NOISE_MAX_PACKET_LEN {
            return Err(NoiseError::Protocol("handshake msg1 exceeds max size".into()));
        }
        let mut payload = vec![0u8; MAX_HANDSHAKE_META_LEN + 64];
        let len = self.state.read_message(msg1, &mut payload)?;
        payload.truncate(len);

        let remote_slice = self
            .state
            .get_remote_static()
            .ok_or_else(|| NoiseError::Protocol("missing remote static key in IK msg1".into()))?;
        let remote_pubkey: [u8; 32] = remote_slice
            .try_into()
            .map_err(|_| NoiseError::InvalidKey("remote static key length != 32".into()))?;

        let meta = if payload.is_empty() {
            HandshakeMeta::default()
        } else {
            serde_json::from_slice::<HandshakeMeta>(&payload).unwrap_or_default()
        };

        Ok(ResponderPendingAuth {
            state: self.state,
            remote_pubkey,
            meta,
        })
    }
}

struct ReassemblyState {
    msg_id: u32,
    total_chunks: u16,
    next_chunk_idx: u16,
    buffer: Vec<u8>,
}

/// Chunked Noise transport session over WebSocket Binary frames.
///
/// Automatically splits logical messages exceeding `MAX_CHUNK_PAYLOAD_LEN` (65,510 bytes)
/// into multiple sequential Noise transport packets (each <= 65,535 bytes encrypted) and
/// reassembles incoming chunks strictly in order.
pub struct NoiseTransport {
    state: TransportState,
    next_msg_id: u32,
    reassembly: Option<ReassemblyState>,
}

impl NoiseTransport {
    fn new(state: TransportState) -> Self {
        Self {
            state,
            next_msg_id: 1,
            reassembly: None,
        }
    }

    /// Encrypts an arbitrarily sized logical message into one or more Noise transport frames
    /// ready to be sent as WebSocket Binary messages.
    pub fn encrypt_message(&mut self, plaintext: &[u8]) -> Result<Vec<Vec<u8>>, NoiseError> {
        if plaintext.len() > MAX_REASSEMBLED_MESSAGE_LEN {
            return Err(NoiseError::Framing(format!(
                "message size {} exceeds max {} bytes",
                plaintext.len(),
                MAX_REASSEMBLED_MESSAGE_LEN
            )));
        }

        let total_chunks = if plaintext.is_empty() {
            1usize
        } else {
            plaintext.len().div_ceil(MAX_CHUNK_PAYLOAD_LEN)
        };
        if total_chunks > MAX_CHUNKS_PER_MESSAGE {
            return Err(NoiseError::Framing(format!(
                "message requires {} chunks, exceeding limit {}",
                total_chunks, MAX_CHUNKS_PER_MESSAGE
            )));
        }

        let msg_id = self.next_msg_id;
        self.next_msg_id = self.next_msg_id.wrapping_add(1);

        let mut frames = Vec::with_capacity(total_chunks);
        let mut chunk_plain = Vec::with_capacity(
            CHUNK_HEADER_LEN + plaintext.len().min(MAX_CHUNK_PAYLOAD_LEN),
        );

        for chunk_idx in 0..total_chunks {
            let start = chunk_idx * MAX_CHUNK_PAYLOAD_LEN;
            let end = (start + MAX_CHUNK_PAYLOAD_LEN).min(plaintext.len());
            let slice = if start < plaintext.len() {
                &plaintext[start..end]
            } else {
                &[]
            };

            chunk_plain.clear();
            chunk_plain.push(CHUNK_VERSION);
            chunk_plain.extend_from_slice(&msg_id.to_be_bytes());
            chunk_plain.extend_from_slice(&(chunk_idx as u16).to_be_bytes());
            chunk_plain.extend_from_slice(&(total_chunks as u16).to_be_bytes());
            chunk_plain.extend_from_slice(slice);

            let mut cipher = vec![0u8; chunk_plain.len() + NOISE_TAG_LEN];
            let written = self.state.write_message(&chunk_plain, &mut cipher)?;
            cipher.truncate(written);
            frames.push(cipher);
        }

        Ok(frames)
    }

    /// Decrypts one incoming WebSocket Binary frame and feeds it into the chunk reassembler.
    ///
    /// Returns:
    /// - `Ok(Some(message))` when the final chunk of a logical message completes.
    /// - `Ok(None)` when a valid non-final chunk was decrypted and buffered.
    /// - `Err(_)` on any AEAD authentication failure, replay, or framing violation
    ///   (callers MUST immediately close the WebSocket connection).
    pub fn decrypt_frame(&mut self, ciphertext: &[u8]) -> Result<Option<Vec<u8>>, NoiseError> {
        if ciphertext.len() < CHUNK_HEADER_LEN + NOISE_TAG_LEN
            || ciphertext.len() > NOISE_MAX_PACKET_LEN
        {
            return Err(NoiseError::Framing(format!(
                "invalid Noise transport frame length: {}",
                ciphertext.len()
            )));
        }

        let mut plain = vec![0u8; ciphertext.len()];
        let len = self.state.read_message(ciphertext, &mut plain)?;
        plain.truncate(len);

        if plain.len() < CHUNK_HEADER_LEN {
            return Err(NoiseError::Framing("decrypted chunk shorter than header".into()));
        }

        let version = plain[0];
        if version != CHUNK_VERSION {
            return Err(NoiseError::Framing(format!(
                "unsupported chunk version: {version}"
            )));
        }

        let msg_id = u32::from_be_bytes([plain[1], plain[2], plain[3], plain[4]]);
        let chunk_idx = u16::from_be_bytes([plain[5], plain[6]]);
        let total_chunks = u16::from_be_bytes([plain[7], plain[8]]);
        let data = &plain[CHUNK_HEADER_LEN..];

        if total_chunks == 0 || (total_chunks as usize) > MAX_CHUNKS_PER_MESSAGE {
            return Err(NoiseError::Framing(format!(
                "invalid total_chunks: {total_chunks}"
            )));
        }
        if chunk_idx >= total_chunks {
            return Err(NoiseError::Framing(format!(
                "chunk_idx {chunk_idx} >= total_chunks {total_chunks}"
            )));
        }

        // Fast path for single-chunk messages
        if total_chunks == 1 {
            if self.reassembly.is_some() {
                return Err(NoiseError::Framing(
                    "received new message before prior multi-chunk message completed".into(),
                ));
            }
            return Ok(Some(data.to_vec()));
        }

        if chunk_idx == 0 {
            if self.reassembly.is_some() {
                return Err(NoiseError::Framing(
                    "received chunk 0 before prior multi-chunk message completed".into(),
                ));
            }
            let est_cap = ((total_chunks as usize) * data.len()).min(MAX_REASSEMBLED_MESSAGE_LEN);
            let mut buffer = Vec::with_capacity(est_cap);
            buffer.extend_from_slice(data);
            self.reassembly = Some(ReassemblyState {
                msg_id,
                total_chunks,
                next_chunk_idx: 1,
                buffer,
            });
            return Ok(None);
        }

        let Some(ref mut state) = self.reassembly else {
            return Err(NoiseError::Framing(format!(
                "received continuation chunk {chunk_idx} with no active message"
            )));
        };

        if state.msg_id != msg_id
            || state.total_chunks != total_chunks
            || state.next_chunk_idx != chunk_idx
        {
            return Err(NoiseError::Framing(format!(
                "chunk sequence mismatch: expected msg_id={} idx={}/{}, got msg_id={} idx={}/{}",
                state.msg_id, state.next_chunk_idx, state.total_chunks, msg_id, chunk_idx, total_chunks
            )));
        }

        if state.buffer.len().saturating_add(data.len()) > MAX_REASSEMBLED_MESSAGE_LEN {
            return Err(NoiseError::Framing(format!(
                "reassembled message exceeds max {} bytes",
                MAX_REASSEMBLED_MESSAGE_LEN
            )));
        }

        state.buffer.extend_from_slice(data);
        state.next_chunk_idx += 1;

        if state.next_chunk_idx == state.total_chunks {
            let completed = self.reassembly.take().unwrap();
            Ok(Some(completed.buffer))
        } else {
            Ok(None)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn complete_handshake(
        agent_kp: &StaticKeypair,
        server_kp: &StaticKeypair,
        meta: Option<&HandshakeMeta>,
    ) -> (NoiseTransport, NoiseTransport, HandshakeMeta, [u8; 32]) {
        let mut init = NoiseInitiatorHandshake::new(agent_kp, server_kp.public_bytes()).unwrap();
        let msg1 = init.write_msg1(meta).unwrap();

        let resp = NoiseResponderHandshake::new(server_kp).unwrap();
        let pending = resp.read_msg1(&msg1).unwrap();
        let remote_pub = *pending.remote_pubkey();
        let parsed_meta = pending.meta().clone();
        let (msg2, server_transport) = pending.accept_and_write_msg2().unwrap();

        let agent_transport = init.read_msg2_into_transport(&msg2).unwrap();
        (agent_transport, server_transport, parsed_meta, remote_pub)
    }

    #[test]
    fn keypair_persistence_permissions_and_fingerprint() {
        let dir = std::env::temp_dir().join(format!("opnsense_key_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let key_path = dir.join("nested/server.key");

        let (kp1, created1) = StaticKeypair::load_or_generate(&key_path).unwrap();
        assert!(created1);
        assert_eq!(kp1.pubkey_b64().len(), 44);
        assert_eq!(kp1.fingerprint().len(), 19); // xxxx:xxxx:xxxx:xxxx

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&key_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "key file must have 0600 permissions");
        }

        let (kp2, created2) = StaticKeypair::load_or_generate(&key_path).unwrap();
        assert!(!created2);
        assert_eq!(kp1.public_bytes(), kp2.public_bytes());
        assert_eq!(kp1.fingerprint(), kp2.fingerprint());
        assert_eq!(decode_key_b64(&kp1.pubkey_b64()).unwrap(), *kp1.public_bytes());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn noise_ik_handshake_and_encrypted_roundtrip() {
        let agent_kp = StaticKeypair::generate().unwrap();
        let server_kp = StaticKeypair::generate().unwrap();
        let meta = HandshakeMeta {
            hostname: Some("opnsense.example.com".into()),
            agent_version: Some("0.1.0".into()),
        };

        let (mut agent_tx, mut server_rx, parsed_meta, remote_pub) =
            complete_handshake(&agent_kp, &server_kp, Some(&meta));
        assert_eq!(remote_pub, *agent_kp.public_bytes());
        assert_eq!(parsed_meta, meta);

        // Agent -> Server
        let msg = br#"{"type":"hello","hostname":"opnsense.example.com"}"#;
        let frames = agent_tx.encrypt_message(msg).unwrap();
        assert_eq!(frames.len(), 1);
        // Ciphertext must not leak plaintext
        assert!(!frames[0].windows(5).any(|w| w == b"hello"));
        let dec = server_rx.decrypt_frame(&frames[0]).unwrap().unwrap();
        assert_eq!(dec, msg);

        // Server -> Agent
        let reply = b"ack-ok";
        let rframes = server_rx.encrypt_message(reply).unwrap();
        assert_eq!(rframes.len(), 1);
        let rdec = agent_tx.decrypt_frame(&rframes[0]).unwrap().unwrap();
        assert_eq!(rdec, reply);
    }

    #[test]
    fn chunked_framing_transmits_payloads_over_64kib_cleanly() {
        let agent_kp = StaticKeypair::generate().unwrap();
        let server_kp = StaticKeypair::generate().unwrap();
        let (mut agent_tx, mut server_rx, _, _) = complete_handshake(&agent_kp, &server_kp, None);

        // Test exact boundary (65,510B = 1 chunk), boundary+1 (2 chunks), and 256 KiB (5 chunks)
        for &size in &[0usize, 1, MAX_CHUNK_PAYLOAD_LEN, MAX_CHUNK_PAYLOAD_LEN + 1, 256 * 1024] {
            let payload: Vec<u8> = (0..size).map(|i| ((i * 31 + 7) & 0xff) as u8).collect();
            let frames = agent_tx.encrypt_message(&payload).unwrap();
            let expected_chunks = if size == 0 {
                1
            } else {
                size.div_ceil(MAX_CHUNK_PAYLOAD_LEN)
            };
            assert_eq!(frames.len(), expected_chunks, "size={size}");
            for frame in &frames {
                assert!(
                    frame.len() <= NOISE_MAX_PACKET_LEN,
                    "encrypted frame {} exceeds 65535",
                    frame.len()
                );
            }

            let mut output = None;
            for (i, frame) in frames.iter().enumerate() {
                let res = server_rx.decrypt_frame(frame).unwrap();
                if i + 1 < frames.len() {
                    assert!(res.is_none(), "expected None before final chunk");
                } else {
                    output = res;
                }
            }
            assert_eq!(output.unwrap(), payload, "roundtrip mismatch for size={size}");
        }
    }

    #[test]
    fn wrong_server_pubkey_mitm_is_rejected() {
        let agent_kp = StaticKeypair::generate().unwrap();
        let real_server_kp = StaticKeypair::generate().unwrap();
        let wrong_server_kp = StaticKeypair::generate().unwrap();

        let mut init =
            NoiseInitiatorHandshake::new(&agent_kp, wrong_server_kp.public_bytes()).unwrap();
        let msg1 = init.write_msg1(None).unwrap();

        let resp = NoiseResponderHandshake::new(&real_server_kp).unwrap();
        let res = resp.read_msg1(&msg1);
        assert!(res.is_err(), "server must reject msg1 encrypted for wrong static key");
    }

    #[test]
    fn tampered_ciphertext_and_replay_are_rejected() {
        let agent_kp = StaticKeypair::generate().unwrap();
        let server_kp = StaticKeypair::generate().unwrap();
        let (mut agent_tx, mut server_rx, _, _) = complete_handshake(&agent_kp, &server_kp, None);

        // 1. Valid packet first
        let f1 = agent_tx.encrypt_message(b"first-tick").unwrap();
        assert_eq!(server_rx.decrypt_frame(&f1[0]).unwrap().unwrap(), b"first-tick");

        // 2. Replay of f1 must fail (AEAD nonce has advanced)
        assert!(
            server_rx.decrypt_frame(&f1[0]).is_err(),
            "replayed transport packet must fail AEAD verification"
        );

        // 3. Bit-flip tampering on a fresh packet must fail
        let f2 = agent_tx.encrypt_message(b"second-tick").unwrap();
        let mut tampered = f2[0].clone();
        tampered[10] ^= 0x01;
        assert!(
            server_rx.decrypt_frame(&tampered).is_err(),
            "tampered ciphertext must fail AEAD verification"
        );
    }

    #[test]
    fn tampered_handshake_msg2_is_rejected_by_initiator() {
        let agent_kp = StaticKeypair::generate().unwrap();
        let server_kp = StaticKeypair::generate().unwrap();

        let mut init = NoiseInitiatorHandshake::new(&agent_kp, server_kp.public_bytes()).unwrap();
        let msg1 = init.write_msg1(None).unwrap();

        let resp = NoiseResponderHandshake::new(&server_kp).unwrap();
        let pending = resp.read_msg1(&msg1).unwrap();
        let (mut msg2, _server_transport) = pending.accept_and_write_msg2().unwrap();
        msg2[5] ^= 0x80;

        assert!(
            init.read_msg2_into_transport(&msg2).is_err(),
            "agent must reject tampered msg2"
        );
    }
}
