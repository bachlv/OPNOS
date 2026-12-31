use opnsense_shared::{DevicesPayload, PresenceEvent, PresenceResponse};
use rusqlite::{params, OptionalExtension};
use serde::Serialize;

use super::{Database, RETENTION_MS};
use crate::presence::Checkpoint;

const MAX_EVENTS: usize = 5_000;

fn decode<T: serde::de::DeserializeOwned>(value: &str) -> rusqlite::Result<T> {
    serde_json::from_str(value).map_err(|err| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(err))
    })
}

fn encode<T: Serialize>(value: &T) -> rusqlite::Result<String> {
    serde_json::to_string(value)
        .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))
}

impl Database {
    /// Commits the detection checkpoint and new events together, independent of rollup flushing.
    pub fn record_presence(&self, source: &str, snapshot: &DevicesPayload) -> rusqlite::Result<()> {
        let Some(complete) = snapshot.presence_complete else {
            return Ok(());
        };
        let mut conn = self.conn.lock().expect("db mutex poisoned");
        let tx = conn.transaction()?;
        let previous: Option<String> = tx
            .query_row(
                "SELECT checkpoint_json FROM presence_checkpoint WHERE id = 1",
                [],
                |row| row.get(0),
            )
            .optional()?;
        let previous = previous.as_deref().map(decode::<Checkpoint>).transpose()?;
        let Some((checkpoint, events)) = Checkpoint::observe(previous, source, snapshot, complete)
        else {
            return Ok(());
        };

        tx.execute(
            "INSERT INTO presence_checkpoint (id, checkpoint_json) VALUES (1, ?1)
             ON CONFLICT(id) DO UPDATE SET checkpoint_json = excluded.checkpoint_json",
            [encode(&checkpoint)?],
        )?;
        for event in events {
            tx.execute(
                "INSERT INTO presence_events (ts, mac, detail_json) VALUES (?1, ?2, ?3)",
                params![event.ts_unix_ms, event.mac, encode(&event)?],
            )?;
        }
        tx.commit()
    }

    pub fn query_presence(
        &self,
        mac: Option<&str>,
        since: Option<i64>,
        before: Option<i64>,
        now: i64,
    ) -> rusqlite::Result<PresenceResponse> {
        let cutoff = now.saturating_sub(RETENTION_MS);
        let mac = mac.map(str::to_ascii_lowercase);
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut stmt = conn.prepare(
            "SELECT detail_json FROM presence_events
             WHERE ts >= ?1 AND ts < ?2 AND (?3 IS NULL OR mac = ?3)
             ORDER BY ts DESC, mac LIMIT ?4",
        )?;
        let events = stmt.query_map(
            params![
                since.unwrap_or(cutoff).max(cutoff),
                before.unwrap_or(i64::MAX),
                mac,
                MAX_EVENTS + 1
            ],
            |row| decode(&row.get::<_, String>(0)?),
        )?;
        let mut events = events.collect::<rusqlite::Result<Vec<PresenceEvent>>>()?;
        let truncated = events.len() > MAX_EVENTS;
        events.truncate(MAX_EVENTS);
        Ok(PresenceResponse { events, truncated })
    }
}
