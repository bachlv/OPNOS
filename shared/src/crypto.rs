use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use blake2::{Blake2s256, Digest};
use chacha20poly1305::aead::{Aead, KeyInit};
use chacha20poly1305::{ChaCha20Poly1305, Key, Nonce};

// Part of the v1 ciphertext format. Stored AP credentials depend on these bytes.
const SECRET_DOMAIN_SEP: &[u8] = b"opnsense-os:openwrt-ap-secret:v1";
const SECRET_PREFIX: &str = "v1:";
const NONCE_LEN: usize = 12;

/// Derives a 32-byte symmetric key for encrypting stored AP credentials at rest
/// from the server's persistent Noise X25519 static private key using BLAKE2s-256.
pub fn derive_ap_secret_key(server_private_key: &[u8; 32]) -> [u8; 32] {
    let mut hasher = Blake2s256::new();
    hasher.update(SECRET_DOMAIN_SEP);
    hasher.update(server_private_key);
    let digest = hasher.finalize();
    let mut key = [0u8; 32];
    key.copy_from_slice(&digest);
    key
}

/// Encrypts a plaintext credential string with ChaCha20-Poly1305 and a fresh 96-bit
/// CSPRNG nonce, returning `"v1:<base64(nonce || ciphertext_with_tag)>"`.
pub fn encrypt_secret(server_private_key: &[u8; 32], plaintext: &str) -> Result<String, String> {
    let key_bytes = derive_ap_secret_key(server_private_key);
    let cipher = ChaCha20Poly1305::new(Key::from_slice(&key_bytes));

    let mut nonce_bytes = [0u8; NONCE_LEN];
    getrandom::getrandom(&mut nonce_bytes)
        .map_err(|e| format!("CSPRNG failed generating nonce: {e}"))?;
    let nonce = Nonce::from_slice(&nonce_bytes);

    let ciphertext = cipher
        .encrypt(nonce, plaintext.as_bytes())
        .map_err(|_| "ChaCha20-Poly1305 encryption failed".to_string())?;

    let mut combined = Vec::with_capacity(NONCE_LEN + ciphertext.len());
    combined.extend_from_slice(&nonce_bytes);
    combined.extend_from_slice(&ciphertext);

    Ok(format!("{SECRET_PREFIX}{}", BASE64.encode(combined)))
}

/// Decrypts an encrypted credential string produced by [`encrypt_secret`].
pub fn decrypt_secret(server_private_key: &[u8; 32], encoded: &str) -> Result<String, String> {
    let rest = encoded
        .strip_prefix(SECRET_PREFIX)
        .ok_or_else(|| "unsupported secret ciphertext version".to_string())?;
    let raw = BASE64
        .decode(rest.trim())
        .map_err(|e| format!("invalid base64 in encrypted secret: {e}"))?;
    if raw.len() < NONCE_LEN + 16 {
        return Err("encrypted secret payload too short".to_string());
    }

    let (nonce_bytes, ciphertext) = raw.split_at(NONCE_LEN);
    let key_bytes = derive_ap_secret_key(server_private_key);
    let cipher = ChaCha20Poly1305::new(Key::from_slice(&key_bytes));

    let plaintext = cipher
        .decrypt(Nonce::from_slice(nonce_bytes), ciphertext)
        .map_err(|_| "failed to decrypt AP credential (wrong server key or tampered data)".to_string())?;

    String::from_utf8(plaintext)
        .map_err(|e| format!("decrypted AP credential is not valid UTF-8: {e}"))
}

/// Generates 4 CSPRNG bytes formatted as 8 lowercase hex characters.
pub fn random_hex_suffix() -> String {
    let mut rnd = [0u8; 4];
    let _ = getrandom::getrandom(&mut rnd);
    format!("{:02x}{:02x}{:02x}{:02x}", rnd[0], rnd[1], rnd[2], rnd[3])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::noise::StaticKeypair;

    #[test]
    fn secret_encrypt_decrypt_roundtrip_and_unique_nonces() {
        let kp = StaticKeypair::generate().unwrap();
        let secret = "replace-with-strong-random-token";

        let enc1 = encrypt_secret(kp.private_bytes(), secret).unwrap();
        let enc2 = encrypt_secret(kp.private_bytes(), secret).unwrap();

        assert!(enc1.starts_with("v1:"));
        assert_ne!(enc1, enc2, "fresh CSPRNG nonces must produce distinct ciphertexts");
        assert!(!enc1.contains(secret), "ciphertext must not contain plaintext");

        let dec1 = decrypt_secret(kp.private_bytes(), &enc1).unwrap();
        let dec2 = decrypt_secret(kp.private_bytes(), &enc2).unwrap();
        assert_eq!(dec1, secret);
        assert_eq!(dec2, secret);
    }

    #[test]
    fn secret_decrypt_rejects_wrong_key_and_tampering() {
        let kp1 = StaticKeypair::generate().unwrap();
        let kp2 = StaticKeypair::generate().unwrap();

        let enc = encrypt_secret(kp1.private_bytes(), "test-password-123").unwrap();
        assert!(decrypt_secret(kp2.private_bytes(), &enc).is_err());

        // Flip a byte in the ciphertext payload
        let raw_b64 = enc.strip_prefix("v1:").unwrap();
        let mut bytes = BASE64.decode(raw_b64).unwrap();
        let last = bytes.len() - 1;
        bytes[last] ^= 0x01;
        let tampered = format!("v1:{}", BASE64.encode(bytes));
        assert!(decrypt_secret(kp1.private_bytes(), &tampered).is_err());
        assert!(decrypt_secret(kp1.private_bytes(), "v2:aaaa").is_err());
    }
}
