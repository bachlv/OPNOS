use std::io::ErrorKind;
use std::path::PathBuf;
use std::sync::OnceLock;

use opnsense_shared::noise::{NoiseError, StaticKeypair, NOISE_PATTERN};

pub(crate) struct NoiseIdentity {
    path: Option<PathBuf>,
    keypair: OnceLock<StaticKeypair>,
}

impl NoiseIdentity {
    pub(crate) fn ready(keypair: StaticKeypair) -> Self {
        Self {
            path: None,
            keypair: OnceLock::from(keypair),
        }
    }

    pub(crate) fn open(path: PathBuf) -> Result<Self, NoiseError> {
        let keypair = match StaticKeypair::load(&path) {
            Ok(keypair) => OnceLock::from(keypair),
            Err(NoiseError::Io(err)) if err.kind() == ErrorKind::NotFound => OnceLock::new(),
            Err(err) => return Err(err),
        };
        let identity = Self {
            path: Some(path),
            keypair,
        };
        if let Some(keypair) = identity.keypair.get() {
            log_identity(keypair);
        }
        Ok(identity)
    }

    pub(crate) fn current(&self) -> Option<&StaticKeypair> {
        self.keypair.get().or_else(|| self.initialize(false).ok())
    }

    pub(crate) fn initialize(&self, generate: bool) -> Result<&StaticKeypair, NoiseError> {
        if let Some(keypair) = self.keypair.get() {
            return Ok(keypair);
        }
        let path = self
            .path
            .as_ref()
            .expect("uninitialized identity has a path");
        let keypair = if generate {
            StaticKeypair::load_or_generate(path)?.0
        } else {
            StaticKeypair::load(path)?
        };
        Ok(self.keypair.get_or_init(|| {
            log_identity(&keypair);
            keypair
        }))
    }
}

fn log_identity(keypair: &StaticKeypair) {
    tracing::info!(
        protocol = NOISE_PATTERN,
        server_pubkey = %keypair.pubkey_b64(),
        server_fingerprint = %keypair.fingerprint(),
        "initialized Noise_IK server static identity"
    );
}
