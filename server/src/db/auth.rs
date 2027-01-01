use opnos_shared::crypto::{decrypt_secret, encrypt_secret};
use opnos_shared::noise::{NoiseError, StaticKeypair};
use rusqlite::{params, Connection, OptionalExtension, Result, Transaction, TransactionBehavior};
use subtle::ConstantTimeEq;

use super::Database;
use crate::state::now_unix_ms;

pub(crate) enum BootstrapOutcome<T> {
    Created(T),
    AlreadyConfigured,
    InvalidToken,
    IdentityError(NoiseError),
}

impl Database {
    pub(crate) fn administrator_exists(&self) -> Result<bool> {
        has_administrator(&self.conn.lock().unwrap())
    }

    pub(crate) fn administrator_login(&self) -> Result<Option<String>> {
        self.conn
            .lock()
            .unwrap()
            .query_row("SELECT email FROM administrator WHERE id = 1", [], |row| {
                row.get(0)
            })
            .optional()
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

    pub(crate) fn create_administrator(&self, login: &str, password_hash: &str) -> Result<bool> {
        self.with_setup_write(|conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if has_administrator(&tx)? {
                return Ok(false);
            }
            finish_setup(&tx, login, password_hash)?;
            tx.commit()?;
            Ok(true)
        })
    }

    pub(crate) fn requires_server_identity(&self) -> Result<bool> {
        self.conn.lock().unwrap().query_row(
            "SELECT EXISTS (SELECT 1 FROM adopted_agents) OR EXISTS (SELECT 1 FROM openwrt_aps)",
            [],
            |row| row.get(0),
        )
    }

    pub(crate) fn replacement_server_pubkey(&self) -> Result<Option<String>> {
        self.conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT replacement_pubkey FROM server_identity WHERE id = 1",
                [],
                |row| row.get(0),
            )
            .optional()
    }

    pub(crate) fn issue_bootstrap_token(&self, hash: &[u8], expires_at_ms: i64) -> Result<bool> {
        self.with_setup_write(|conn| {
            let inserted = conn.execute(
                "INSERT INTO admin_bootstrap (id, token_hash, expires_at_ms)
                 SELECT 1, ?1, ?2 WHERE NOT EXISTS (SELECT 1 FROM administrator)
                 ON CONFLICT (id) DO UPDATE SET token_hash = excluded.token_hash,
                                               expires_at_ms = excluded.expires_at_ms",
                params![hash, expires_at_ms],
            )?;
            Ok(inserted == 1)
        })
    }

    pub(crate) fn bootstrap_matches(&self, hash: &[u8], now_ms: i64) -> Result<bool> {
        bootstrap_matches(&self.conn.lock().unwrap(), hash, now_ms)
    }

    pub(crate) fn bootstrap_administrator<T>(
        &self,
        hash: &[u8],
        login: &str,
        password_hash: &str,
        prepare_identity: impl FnOnce(&Transaction<'_>) -> std::result::Result<T, NoiseError>,
    ) -> Result<BootstrapOutcome<T>> {
        self.with_setup_write(|conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if has_administrator(&tx)? {
                return Ok(BootstrapOutcome::AlreadyConfigured);
            }
            if !bootstrap_matches(&tx, hash, now_unix_ms())? {
                return Ok(BootstrapOutcome::InvalidToken);
            }
            let identity = match prepare_identity(&tx) {
                Ok(identity) => identity,
                Err(err) => return Ok(BootstrapOutcome::IdentityError(err)),
            };
            finish_setup(&tx, login, password_hash)?;
            tx.commit()?;
            Ok(BootstrapOutcome::Created(identity))
        })
    }

    fn with_setup_write<T>(
        &self,
        operation: impl FnOnce(&mut Connection) -> Result<T>,
    ) -> Result<T> {
        let mut conn = self.conn.lock().unwrap();
        // Durably commit setup and token changes without changing telemetry's flush policy.
        let previous: i64 = conn.pragma_query_value(None, "synchronous", |row| row.get(0))?;
        conn.pragma_update(None, "synchronous", "FULL")?;
        let result = operation(&mut conn);
        if let Err(err) = conn.pragma_update(None, "synchronous", previous) {
            tracing::warn!(error = %err, "could not restore SQLite synchronous setting after setup");
        }
        result
    }

    pub(crate) fn create_admin_session(
        &self,
        verified_password_hash: &str,
        token_hash: &[u8],
        expires_at_ms: i64,
        now_ms: i64,
        previous_token_hash: Option<&[u8]>,
    ) -> Result<bool> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let password_unchanged = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM administrator WHERE id = 1 AND password_hash = ?1)",
            [verified_password_hash],
            |row| row.get::<_, bool>(0),
        )?;
        if !password_unchanged {
            return Ok(false);
        }
        tx.execute(
            "DELETE FROM admin_sessions WHERE expires_at_ms <= ?1 OR token_hash = ?2",
            params![now_ms, previous_token_hash],
        )?;
        tx.execute(
            "INSERT INTO admin_sessions (token_hash, expires_at_ms) VALUES (?1, ?2)",
            params![token_hash, expires_at_ms],
        )?;
        tx.commit()?;
        Ok(true)
    }

    pub(crate) fn change_administrator_password(
        &self,
        session_token_hash: &[u8],
        verified_password_hash: &str,
        new_password_hash: &str,
        now_ms: i64,
    ) -> Result<bool> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let updated = tx.execute(
            "UPDATE administrator SET password_hash = ?1
             WHERE id = 1 AND password_hash = ?2 AND EXISTS (
                 SELECT 1 FROM admin_sessions WHERE token_hash = ?3 AND expires_at_ms > ?4
             )",
            params![
                new_password_hash,
                verified_password_hash,
                session_token_hash,
                now_ms
            ],
        )?;
        if updated == 0 {
            return Ok(false);
        }
        tx.execute("DELETE FROM admin_sessions", [])?;
        tx.commit()?;
        Ok(true)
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

pub(crate) fn record_server_key_replacement(
    tx: &Transaction<'_>,
    old: &StaticKeypair,
    new: &StaticKeypair,
) -> std::result::Result<Vec<(String, String)>, NoiseError> {
    let mut stmt = tx
        .prepare("SELECT id, password_enc FROM openwrt_aps")
        .map_err(std::io::Error::other)?;
    let mut secrets = stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(std::io::Error::other)?
        .collect::<Result<Vec<_>>>()
        .map_err(std::io::Error::other)?;
    for (id, ciphertext) in &mut secrets {
        let plaintext =
            decrypt_secret(old.private_bytes(), ciphertext).map_err(std::io::Error::other)?;
        *ciphertext =
            encrypt_secret(new.private_bytes(), &plaintext).map_err(std::io::Error::other)?;
        tx.execute(
            "UPDATE openwrt_aps SET password_enc = ?1 WHERE id = ?2",
            params![ciphertext.as_str(), id.as_str()],
        )
        .map_err(std::io::Error::other)?;
    }
    tx.execute(
        "INSERT INTO server_identity (id, replacement_pubkey) VALUES (1, ?1)",
        [new.pubkey_b64()],
    )
    .map_err(std::io::Error::other)?;
    Ok(secrets)
}

fn has_administrator(conn: &Connection) -> Result<bool> {
    conn.query_row("SELECT EXISTS (SELECT 1 FROM administrator)", [], |row| {
        row.get(0)
    })
}

fn bootstrap_matches(conn: &Connection, hash: &[u8], now_ms: i64) -> Result<bool> {
    let expected: Option<Vec<u8>> = conn
        .query_row(
            "SELECT token_hash FROM admin_bootstrap WHERE id = 1 AND expires_at_ms > ?1",
            [now_ms],
            |row| row.get(0),
        )
        .optional()?;
    Ok(expected.is_some_and(|expected| bool::from(expected.as_slice().ct_eq(hash))))
}

fn finish_setup(conn: &Connection, login: &str, password_hash: &str) -> Result<()> {
    // Keep the existing column so email-based accounts migrate without a schema change.
    conn.execute(
        "INSERT INTO administrator (id, email, password_hash) VALUES (1, ?1, ?2)",
        params![login, password_hash],
    )?;
    conn.execute("DELETE FROM admin_bootstrap", [])?;
    Ok(())
}
