mod agent_session;
mod api;
mod auth;
pub mod db;
mod presence;
pub mod state;

use std::path::{Path as FsPath, PathBuf};
use std::sync::Arc;

use axum::{middleware, Router};
use opnsense_shared::noise::{StaticKeypair, NOISE_PATTERN};
use tower_http::services::{ServeDir, ServeFile};
use tracing::info;

use crate::db::Database;
use crate::state::AppState;
pub use auth::setup_administrator;

pub const DEFAULT_DB_FLUSH_INTERVAL_SECS: u64 = 300;

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub listen_addr: String,
    pub db_path: String,
    /// Deprecated legacy plaintext bearer token; ignored under Noise_IK mode.
    pub agent_token: String,
    /// Path to persistent server static X25519 key (mode 0600).
    /// Defaults to `<dir_of_DB_PATH>/server.key`.
    pub server_key_path: Option<String>,
    /// Optional comma-separated list of pre-authorized agent X25519 pubkeys (Base64).
    pub allowed_agent_pubkeys: Vec<String>,
    pub web_dir: String,
    pub web_origin: String,
    pub db_flush_interval_secs: u64,
}

impl ServerConfig {
    pub fn from_env() -> Self {
        let db_flush_interval_secs = std::env::var("DB_FLUSH_INTERVAL_SECS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|&v| v > 0)
            .unwrap_or(DEFAULT_DB_FLUSH_INTERVAL_SECS);
        let server_key_path = std::env::var("SERVER_KEY_PATH")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let allowed_agent_pubkeys = std::env::var("ALLOWED_AGENT_PUBKEYS")
            .ok()
            .map(|raw| parse_csv_keys(&raw))
            .unwrap_or_default();

        Self {
            listen_addr: std::env::var("LISTEN_ADDR")
                .unwrap_or_else(|_| "0.0.0.0:8090".to_string()),
            db_path: std::env::var("DB_PATH")
                .unwrap_or_else(|_| "/data/opnsense-os.db".to_string()),
            agent_token: std::env::var("AGENT_TOKEN").unwrap_or_default(),
            server_key_path,
            allowed_agent_pubkeys,
            web_dir: std::env::var("WEB_DIR").unwrap_or_else(|_| "./web/dist".to_string()),
            web_origin: std::env::var("WEB_ORIGIN")
                .unwrap_or_else(|_| "http://localhost:8090".to_string()),
            db_flush_interval_secs,
        }
    }

    pub fn resolved_key_path(&self) -> Option<PathBuf> {
        if let Some(ref custom) = self.server_key_path {
            return Some(PathBuf::from(custom));
        }
        if self.db_path == ":memory:" {
            return None;
        }
        let parent = FsPath::new(&self.db_path)
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| FsPath::new("."));
        Some(parent.join("server.key"))
    }
}

pub fn parse_csv_keys(raw: &str) -> Vec<String> {
    raw.split(',')
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .collect()
}

pub fn build_router(state: Arc<AppState>, config: &ServerConfig) -> Result<Router, String> {
    let auth = auth::WebAuth::new(state.db.clone(), &config.web_origin)?;
    let operator = api::operator_routes()
        .route_layer(middleware::from_fn_with_state(
            auth.clone(),
            auth::require_session,
        ))
        .merge(auth::routes(auth))
        .layer(middleware::from_fn(auth::no_store));

    let index_html = PathBuf::from(&config.web_dir).join("index.html");
    let static_service = ServeDir::new(&config.web_dir).fallback(ServeFile::new(index_html));

    Ok(operator
        .merge(api::public_routes())
        .with_state(state)
        .fallback_service(static_service))
}

pub fn create_state(config: &ServerConfig) -> Result<Arc<AppState>, String> {
    let db = Database::open(&config.db_path)
        .map_err(|e| format!("failed to open SQLite database {}: {e}", config.db_path))?;

    let (server_keypair, generated, key_desc) = match config.resolved_key_path() {
        Some(path) => {
            let (kp, created) = StaticKeypair::load_or_generate(&path).map_err(|e| {
                format!("failed to load/generate server key {}: {e}", path.display())
            })?;
            (kp, created, path.display().to_string())
        }
        None => {
            let kp = StaticKeypair::generate()
                .map_err(|e| format!("failed to generate ephemeral server key: {e}"))?;
            (kp, true, ":memory:".to_string())
        }
    };

    info!(
        protocol = NOISE_PATTERN,
        key_path = %key_desc,
        generated,
        server_pubkey = %server_keypair.pubkey_b64(),
        server_fingerprint = %server_keypair.fingerprint(),
        "initialized Noise_IK server static identity"
    );

    Ok(AppState::new_with_noise(
        config.agent_token.clone(),
        db,
        server_keypair,
        config.allowed_agent_pubkeys.clone(),
    ))
}
