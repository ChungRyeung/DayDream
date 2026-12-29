//! In-memory VAPID identity. Windows CNG generates, retains and destroys
//! the signing key. Only public coordinates and ES256 signatures leave CNG.
use windows::Win32::Security::Cryptography::*;

struct Provider(BCRYPT_ALG_HANDLE);
impl Drop for Provider {
    fn drop(&mut self) {
        // SAFETY: only constructed after a successful open, owned once.
        unsafe {
            let _ = BCryptCloseAlgorithmProvider(self.0, 0);
        }
    }
}

pub struct PushIdentity {
    key: BCRYPT_KEY_HANDLE,
    _provider: Provider,
}

impl PushIdentity {
    pub fn generate() -> Option<Self> {
        let mut handle = BCRYPT_ALG_HANDLE::default();
        let mut key = BCRYPT_KEY_HANDLE::default();
        // SAFETY: out parameters are live, initialized handles. The provider
        // outlives its key, including on failed initialization.
        unsafe {
            BCryptOpenAlgorithmProvider(
                &mut handle,
                BCRYPT_ECDSA_P256_ALGORITHM,
                None,
                Default::default(),
            )
            .ok()
            .ok()?;
            let provider = Provider(handle);
            BCryptGenerateKeyPair(provider.0, &mut key, 256, 0)
                .ok()
                .ok()?;
            let identity = Self {
                key,
                _provider: provider,
            };
            BCryptFinalizeKeyPair(identity.key, 0).ok().ok()?;
            Some(identity)
        }
    }

    pub fn public(&self) -> Option<[u8; 65]> {
        let mut blob = [0u8; 72];
        let mut n = 0;
        // SAFETY: CNG receives a correctly sized writable blob and a live
        // key. Export only the documented ECC public blob.
        unsafe {
            BCryptExportKey(
                self.key,
                None,
                BCRYPT_ECCPUBLIC_BLOB,
                Some(&mut blob),
                &mut n,
                0,
            )
            .ok()
            .ok()?;
        }
        if n != 72
            || blob[..4] != BCRYPT_ECDSA_PUBLIC_P256_MAGIC.to_le_bytes()
            || blob[4..8] != 32u32.to_le_bytes()
        {
            return None;
        }
        let mut public = [0u8; 65];
        public[0] = 4;
        public[1..].copy_from_slice(&blob[8..]);
        Some(public)
    }

    pub fn sign(&self, digest: &[u8; 32]) -> Option<[u8; 64]> {
        let mut signature = [0u8; 64];
        let mut n = 0;
        // SAFETY: CNG reads exactly the SHA-256 digest and writes the P-256
        // raw R || S signature into our fixed-size buffer.
        unsafe {
            BCryptSignHash(
                self.key,
                None,
                digest,
                Some(&mut signature),
                &mut n,
                Default::default(),
            )
            .ok()
            .ok()?;
        }
        (n == 64).then_some(signature)
    }
}
impl Drop for PushIdentity {
    fn drop(&mut self) {
        // SAFETY: the key is still owned by this object and destroyed
        // exactly once before Rust drops the provider.
        unsafe {
            let _ = BCryptDestroyKey(self.key);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ephemeral_key_verifies_its_jwt_signature() {
        let id = PushIdentity::generate().unwrap();
        assert_eq!(id.public().unwrap()[0], 4);
        let digest = [3u8; 32];
        let signature = id.sign(&digest).unwrap();
        // SAFETY: key and input are owned and live for the call.
        assert!(
            unsafe { BCryptVerifySignature(id.key, None, &digest, &signature, Default::default()) }
                .is_ok()
        );
    }
}
