use std::path::Path;
use std::sync::{Arc, Mutex};

use rusqlite::Connection;

use super::Database;

impl Database {
    pub fn open(path: &str) -> Result<Self, rusqlite::Error> {
        if path != ":memory:" {
            if let Some(parent) = Path::new(path).parent() {
                if !parent.as_os_str().is_empty() {
                    let _ = std::fs::create_dir_all(parent);
                }
            }
        }

        let conn = Connection::open(path)?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA busy_timeout = 5000;
             PRAGMA temp_store = MEMORY;

             CREATE TABLE IF NOT EXISTS rollups (
                 ts_unix_ms INTEGER PRIMARY KEY,
                 cpu_total_pct REAL NOT NULL,
                 cpu_user_pct REAL NOT NULL,
                 cpu_sys_pct REAL NOT NULL,
                 cpu_intr_pct REAL NOT NULL,
                 mem_used_bytes INTEGER NOT NULL,
                 load_1m REAL NOT NULL,
                 interfaces_json TEXT NOT NULL,
                 gateways_json TEXT NOT NULL
             );

             CREATE TABLE IF NOT EXISTS devices (
                 mac TEXT PRIMARY KEY,
                 updated_at_ms INTEGER NOT NULL,
                 device_json TEXT NOT NULL
             );

             CREATE TABLE IF NOT EXISTS client_traffic_rollups (
                 ts INTEGER NOT NULL,
                 mac TEXT NOT NULL,
                 rx_bytes INTEGER NOT NULL,
                 tx_bytes INTEGER NOT NULL,
                 rx_bps REAL NOT NULL,
                 tx_bps REAL NOT NULL,
                 PRIMARY KEY (ts, mac)
             );
             CREATE INDEX IF NOT EXISTS idx_client_traffic_mac_ts
                 ON client_traffic_rollups (mac, ts);

             CREATE TABLE IF NOT EXISTS presence_checkpoint (
                 id INTEGER PRIMARY KEY CHECK (id = 1),
                 checkpoint_json TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS presence_events (
                 ts INTEGER NOT NULL,
                 mac TEXT NOT NULL,
                 detail_json TEXT NOT NULL,
                 PRIMARY KEY (ts, mac)
             );
             CREATE INDEX IF NOT EXISTS idx_presence_events_mac_ts ON presence_events (mac, ts);

             CREATE TABLE IF NOT EXISTS adopted_agents (
                 pubkey TEXT PRIMARY KEY,
                 fingerprint TEXT NOT NULL,
                 hostname TEXT,
                 agent_version TEXT,
                 adopted_at_ms INTEGER NOT NULL
             );

             CREATE TABLE IF NOT EXISTS administrator (
                 id INTEGER PRIMARY KEY CHECK (id = 1),
                 email TEXT NOT NULL,
                 password_hash TEXT NOT NULL
             );

             CREATE TABLE IF NOT EXISTS admin_sessions (
                 token_hash BLOB PRIMARY KEY NOT NULL,
                 expires_at_ms INTEGER NOT NULL
             );

             CREATE TABLE IF NOT EXISTS admin_bootstrap (
                 id INTEGER PRIMARY KEY CHECK (id = 1),
                 token_hash BLOB NOT NULL,
                 expires_at_ms INTEGER NOT NULL
             );

             CREATE TABLE IF NOT EXISTS server_identity (
                 id INTEGER PRIMARY KEY CHECK (id = 1),
                 replacement_pubkey TEXT NOT NULL
             );

             CREATE TABLE IF NOT EXISTS openwrt_aps (
                 id TEXT PRIMARY KEY,
                 name TEXT NOT NULL,
                 location TEXT NOT NULL DEFAULT '',
                 url TEXT NOT NULL,
                 username TEXT NOT NULL,
                 password_enc TEXT NOT NULL,
                 uplink_mode TEXT NOT NULL DEFAULT 'auto',
                 enabled INTEGER NOT NULL DEFAULT 1,
                 created_at INTEGER NOT NULL,
                 updated_at INTEGER NOT NULL
             );",
        )?;

        let db = Self {
            conn: Arc::new(Mutex::new(conn)),
        };
        match db.wal_checkpoint_truncate() {
            Ok((busy, log, ckpt)) => {
                tracing::debug!(
                    busy,
                    log_frames = log,
                    checkpointed_frames = ckpt,
                    "completed startup WAL checkpoint"
                );
            }
            Err(err) => {
                tracing::warn!(error = %err, "startup WAL checkpoint failed");
            }
        }
        Ok(db)
    }
}
