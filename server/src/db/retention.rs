use rusqlite::params;

use super::Database;

pub(crate) const RETENTION_MS: i64 = 7 * 86_400 * 1000;

impl Database {
    pub fn wal_checkpoint_truncate(&self) -> Result<(i64, i64, i64), rusqlite::Error> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
    }

    pub fn prune_old_rollups(&self, now_ms: i64) -> Result<usize, rusqlite::Error> {
        let cutoff = now_ms.saturating_sub(RETENTION_MS);
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.execute("DELETE FROM rollups WHERE ts_unix_ms < ?1", params![cutoff])
    }

    pub fn prune_old_client_traffic(&self, now_ms: i64) -> Result<usize, rusqlite::Error> {
        let cutoff = now_ms.saturating_sub(RETENTION_MS);
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.execute(
            "DELETE FROM client_traffic_rollups WHERE ts < ?1",
            params![cutoff],
        )
    }

    pub fn prune_presence(&self, now: i64) -> rusqlite::Result<usize> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.execute(
            "DELETE FROM presence_events WHERE ts < ?1",
            [now.saturating_sub(RETENTION_MS)],
        )
    }
}
