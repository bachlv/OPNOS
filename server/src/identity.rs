use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use opnsense_shared::noise::{NoiseError, StaticKeypair, NOISE_PATTERN};

pub(crate) struct NoiseIdentity {
    path: Option<PathBuf>,
    keypair: OnceLock<StaticKeypair>,
    replacement: OnceLock<StaticKeypair>,
}

impl NoiseIdentity {
    pub(crate) fn ready(keypair: StaticKeypair) -> Self {
        Self {
            path: None,
            keypair: OnceLock::from(keypair),
            replacement: OnceLock::new(),
        }
    }

    pub(crate) fn open(
        path: PathBuf,
        replacement_pubkey: Option<&str>,
    ) -> Result<Self, NoiseError> {
        if let Some(pubkey) = replacement_pubkey {
            let replacement = StaticKeypair::load(&replacement_path(&path))?;
            if replacement.pubkey_b64() != pubkey {
                return Err(NoiseError::InvalidKey(
                    "replacement does not match the saved public key".into(),
                ));
            }
            log_identity(&replacement);
            return Ok(Self::ready(replacement));
        }
        let keypair = match StaticKeypair::load(&path) {
            Ok(keypair) => OnceLock::from(keypair),
            Err(NoiseError::Io(err)) if err.kind() == ErrorKind::NotFound => OnceLock::new(),
            Err(err) => return Err(err),
        };
        let identity = Self {
            path: Some(path),
            keypair,
            replacement: OnceLock::new(),
        };
        if let Some(keypair) = identity.keypair.get() {
            log_identity(keypair);
        }
        Ok(identity)
    }

    pub(crate) fn current(&self) -> Option<&StaticKeypair> {
        self.replacement
            .get()
            .or_else(|| self.keypair.get())
            .or_else(|| self.initialize(false).ok())
    }

    pub(crate) fn initialize(&self, generate: bool) -> Result<&StaticKeypair, NoiseError> {
        if let Some(keypair) = self.replacement.get().or_else(|| self.keypair.get()) {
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

    pub(crate) fn prepare_replacement(
        &self,
        current: &StaticKeypair,
    ) -> Result<StaticKeypair, NoiseError> {
        let path = self.path.as_ref().ok_or_else(|| {
            NoiseError::InvalidKey("server key replacement requires a persistent key path".into())
        })?;
        // Write the candidate durably before committing which key the server should use.
        let (candidate, _) = StaticKeypair::load_or_generate(&replacement_path(path))?;
        if candidate.public_bytes() == current.public_bytes() {
            return Err(NoiseError::InvalidKey(
                "replacement matches the current key".into(),
            ));
        }
        Ok(candidate)
    }

    pub(crate) fn activate_replacement(&self, keypair: StaticKeypair) {
        log_identity(self.replacement.get_or_init(|| keypair));
    }
}

fn replacement_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(".replacement");
    PathBuf::from(name)
}

fn log_identity(keypair: &StaticKeypair) {
    tracing::info!(
        protocol = NOISE_PATTERN,
        server_pubkey = %keypair.pubkey_b64(),
        server_fingerprint = %keypair.fingerprint(),
        "initialized Noise_IK server static identity"
    );
}
