mod auth;
mod configuration;
mod presence;
mod retention;
mod schema;
mod telemetry;

use std::sync::{Arc, Mutex};

use rusqlite::Connection;
pub(crate) use auth::{record_server_key_replacement, BootstrapOutcome};

pub use configuration::{AdoptedAgentRow, OpenWrtApRow};
pub(crate) use retention::RETENTION_MS;
pub use telemetry::ClientTrafficRollupRow;

#[derive(Clone)]
pub struct Database {
    conn: Arc<Mutex<Connection>>,
}

#[cfg(test)]
mod tests;
