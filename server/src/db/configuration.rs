use rusqlite::params;

use super::Database;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdoptedAgentRow {
    pub pubkey: String,
    pub fingerprint: String,
    pub hostname: Option<String>,
    pub agent_version: Option<String>,
    pub adopted_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenWrtApRow {
    pub id: String,
    pub name: String,
    pub location: String,
    pub url: String,
    pub username: String,
    pub password_enc: String,
    pub uplink_mode: String,
    pub enabled: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

impl Database {
    pub fn load_adopted_agents(&self) -> Result<Vec<AdoptedAgentRow>, rusqlite::Error> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut stmt = conn.prepare(
            "SELECT pubkey, fingerprint, hostname, agent_version, adopted_at_ms
             FROM adopted_agents
             ORDER BY adopted_at_ms ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(AdoptedAgentRow {
                pubkey: row.get(0)?,
                fingerprint: row.get(1)?,
                hostname: row.get(2)?,
                agent_version: row.get(3)?,
                adopted_at_ms: row.get(4)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn upsert_adopted_agent(&self, row: &AdoptedAgentRow) -> Result<(), rusqlite::Error> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.execute(
            "INSERT INTO adopted_agents (pubkey, fingerprint, hostname, agent_version, adopted_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(pubkey) DO UPDATE SET
                 fingerprint = excluded.fingerprint,
                 hostname = COALESCE(excluded.hostname, adopted_agents.hostname),
                 agent_version = COALESCE(excluded.agent_version, adopted_agents.agent_version)",
            params![
                row.pubkey,
                row.fingerprint,
                row.hostname,
                row.agent_version,
                row.adopted_at_ms,
            ],
        )?;
        Ok(())
    }

    pub fn delete_adopted_agent(&self, pubkey: &str) -> Result<bool, rusqlite::Error> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let deleted = conn.execute(
            "DELETE FROM adopted_agents WHERE pubkey = ?1",
            params![pubkey],
        )?;
        Ok(deleted > 0)
    }

    pub fn load_openwrt_aps(&self) -> Result<Vec<OpenWrtApRow>, rusqlite::Error> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut stmt = conn.prepare(
            "SELECT id, name, location, url, username, password_enc, uplink_mode, enabled, created_at, updated_at
             FROM openwrt_aps
             ORDER BY created_at ASC, id ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(OpenWrtApRow {
                id: row.get(0)?,
                name: row.get(1)?,
                location: row.get(2)?,
                url: row.get(3)?,
                username: row.get(4)?,
                password_enc: row.get(5)?,
                uplink_mode: row.get(6)?,
                enabled: row.get::<_, i64>(7)? != 0,
                created_at: row.get(8)?,
                updated_at: row.get(9)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn insert_openwrt_ap(&self, row: &OpenWrtApRow) -> Result<(), rusqlite::Error> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.execute(
            "INSERT INTO openwrt_aps (id, name, location, url, username, password_enc, uplink_mode, enabled, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                row.id,
                row.name,
                row.location,
                row.url,
                row.username,
                row.password_enc,
                row.uplink_mode,
                if row.enabled { 1i64 } else { 0i64 },
                row.created_at,
                row.updated_at,
            ],
        )?;
        Ok(())
    }

    pub fn update_openwrt_ap(&self, row: &OpenWrtApRow) -> Result<bool, rusqlite::Error> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let updated = conn.execute(
            "UPDATE openwrt_aps
             SET name = ?2, location = ?3, url = ?4, username = ?5, password_enc = ?6,
                 uplink_mode = ?7, enabled = ?8, updated_at = ?9
             WHERE id = ?1",
            params![
                row.id,
                row.name,
                row.location,
                row.url,
                row.username,
                row.password_enc,
                row.uplink_mode,
                if row.enabled { 1i64 } else { 0i64 },
                row.updated_at,
            ],
        )?;
        Ok(updated > 0)
    }

    pub fn delete_openwrt_ap(&self, id: &str) -> Result<bool, rusqlite::Error> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let deleted = conn.execute("DELETE FROM openwrt_aps WHERE id = ?1", params![id])?;
        Ok(deleted > 0)
    }
}
