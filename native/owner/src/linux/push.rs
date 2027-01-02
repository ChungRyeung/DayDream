//! In-memory VAPID identity for the Linux service. Public SEC1 coordinates
//! and the fixed-width ES256 signature are the only exported values.
use p256::ecdsa::{Signature, SigningKey, signature::hazmat::PrehashSigner};
use rand_core::{OsRng, RngCore};

pub struct PushIdentity(SigningKey);
impl PushIdentity {
    pub fn generate() -> Option<Self> {
        // Return an unavailable identity on system entropy failure.
        let mut seed = p256::FieldBytes::default();
        OsRng.try_fill_bytes(&mut seed).ok()?;
        let key = SigningKey::from_bytes(&seed);
        use p256::elliptic_curve::zeroize::Zeroize;
        seed.zeroize();
        key.ok().map(Self)
    }
    pub fn public(&self) -> Option<[u8; 65]> {
        self.0
            .verifying_key()
            .to_encoded_point(false)
            .as_bytes()
            .try_into()
            .ok()
    }
    pub fn sign(&self, digest: &[u8; 32]) -> Option<[u8; 64]> {
        let result: Signature = self.0.sign_prehash(digest).ok()?;
        Some(result.to_bytes().into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use p256::ecdsa::{VerifyingKey, signature::hazmat::PrehashVerifier};
    #[test]
    fn service_signature_round_trip() {
        let signer = PushIdentity::generate().unwrap();
        let public = VerifyingKey::from_sec1_bytes(&signer.public().unwrap()).unwrap();
        let digest = [1; 32];
        let signature = Signature::from_slice(&signer.sign(&digest).unwrap()).unwrap();
        public.verify_prehash(&digest, &signature).unwrap();
    }
}
