use rusqlite::{params, OptionalExtension, Result};

use super::Database;

impl Database {
    pub(crate) fn administrator_exists(&self) -> Result<bool> {
        self.conn.lock().unwrap().query_row(
            "SELECT EXISTS (SELECT 1 FROM administrator WHERE id = 1)",
            [],
            |row| row.get(0),
        )
    }

    pub(crate) fn administrator_credentials(&self) -> Result<Option<(String, String)>> {
        self.conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT email, password_hash FROM administrator WHERE id = 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
    }

    pub(crate) fn create_administrator(&self, email: &str, password_hash: &str) -> Result<bool> {
        let inserted = self.conn.lock().unwrap().execute(
            "INSERT INTO administrator (id, email, password_hash) VALUES (1, ?1, ?2)
             ON CONFLICT (id) DO NOTHING",
            params![email, password_hash],
        )?;
        Ok(inserted == 1)
    }

    pub(crate) fn create_admin_session(
        &self,
        token_hash: &[u8],
        expires_at_ms: i64,
        now_ms: i64,
        previous_token_hash: Option<&[u8]>,
    ) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute(
            "DELETE FROM admin_sessions WHERE expires_at_ms <= ?1 OR token_hash = ?2",
            params![now_ms, previous_token_hash],
        )?;
        tx.execute(
            "INSERT INTO admin_sessions (token_hash, expires_at_ms) VALUES (?1, ?2)",
            params![token_hash, expires_at_ms],
        )?;
        tx.commit()
    }

    pub(crate) fn admin_session_expiry(
        &self,
        token_hash: &[u8],
        now_ms: i64,
    ) -> Result<Option<i64>> {
        self.conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT expires_at_ms FROM admin_sessions WHERE token_hash = ?1 AND expires_at_ms > ?2",
                params![token_hash, now_ms],
                |row| row.get(0),
            )
            .optional()
    }

    pub(crate) fn delete_admin_session(&self, token_hash: &[u8]) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "DELETE FROM admin_sessions WHERE token_hash = ?1",
            [token_hash],
        )?;
        Ok(())
    }
}
