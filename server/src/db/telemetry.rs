use std::collections::{HashMap, HashSet};

use opnsense_shared::{DeviceInfo, GatewayHistoryPoint, HistoryPoint, InterfaceHistoryPoint};
use rusqlite::{params, Transaction};

use super::Database;

#[derive(Debug, Clone, PartialEq)]
pub struct ClientTrafficRollupRow {
    pub ts: i64,
    pub mac: String,
    pub rx_bytes: u64,
    pub tx_bytes: u64,
    pub rx_bps: f64,
    pub tx_bps: f64,
}

impl Database {
    pub fn insert_rollup(&self, point: &HistoryPoint) -> Result<(), rusqlite::Error> {
        self.insert_rollups_batch(std::slice::from_ref(point))
    }

    pub fn insert_rollups_batch(&self, points: &[HistoryPoint]) -> Result<(), rusqlite::Error> {
        if points.is_empty() {
            return Ok(());
        }
        let mut conn = self.conn.lock().expect("db mutex poisoned");
        let tx = conn.transaction()?;
        insert_rollups_in_tx(&tx, points)?;
        tx.commit()?;
        Ok(())
    }

    /// Persists system rollups, per-client 60s traffic rollups, and changed devices in a
    /// SINGLE SQLite transaction so per-client persistence adds ZERO extra commits.
    pub fn flush_telemetry_batch(
        &self,
        rollups: &[HistoryPoint],
        client_rollups: &[ClientTrafficRollupRow],
        devices_to_sync: Option<(i64, &[DeviceInfo])>,
    ) -> Result<(), rusqlite::Error> {
        if rollups.is_empty() && client_rollups.is_empty() && devices_to_sync.is_none() {
            return Ok(());
        }
        let mut conn = self.conn.lock().expect("db mutex poisoned");
        let tx = conn.transaction()?;
        if !rollups.is_empty() {
            insert_rollups_in_tx(&tx, rollups)?;
        }
        if !client_rollups.is_empty() {
            insert_client_traffic_in_tx(&tx, client_rollups)?;
        }
        if let Some((ts_ms, devs)) = devices_to_sync {
            sync_devices_in_tx(&tx, ts_ms, devs)?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn insert_client_traffic_batch(
        &self,
        rows: &[ClientTrafficRollupRow],
    ) -> Result<(), rusqlite::Error> {
        if rows.is_empty() {
            return Ok(());
        }
        let mut conn = self.conn.lock().expect("db mutex poisoned");
        let tx = conn.transaction()?;
        insert_client_traffic_in_tx(&tx, rows)?;
        tx.commit()?;
        Ok(())
    }

    pub fn load_client_24h_totals(
        &self,
        since_ms: i64,
    ) -> Result<HashMap<String, (u64, u64)>, rusqlite::Error> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut stmt = conn.prepare(
            "SELECT mac, COALESCE(SUM(rx_bytes), 0), COALESCE(SUM(tx_bytes), 0)
             FROM client_traffic_rollups
             WHERE ts >= ?1
             GROUP BY mac",
        )?;
        let rows = stmt.query_map(params![since_ms], |row| {
            let mac: String = row.get(0)?;
            let rx: i64 = row.get(1)?;
            let tx: i64 = row.get(2)?;
            Ok((mac, (rx.max(0) as u64, tx.max(0) as u64)))
        })?;
        let mut totals = HashMap::new();
        for row in rows {
            let (mac, pair) = row?;
            totals.insert(mac, pair);
        }
        Ok(totals)
    }

    pub fn query_client_traffic_rollups(
        &self,
        mac: &str,
        since_ms: i64,
    ) -> Result<Vec<ClientTrafficRollupRow>, rusqlite::Error> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut stmt = conn.prepare(
            "SELECT ts, mac, rx_bytes, tx_bytes, rx_bps, tx_bps
             FROM client_traffic_rollups
             WHERE mac = ?1 AND ts >= ?2
             ORDER BY ts ASC",
        )?;
        let rows = stmt.query_map(params![mac, since_ms], |row| {
            Ok(ClientTrafficRollupRow {
                ts: row.get(0)?,
                mac: row.get(1)?,
                rx_bytes: row.get::<_, i64>(2)?.max(0) as u64,
                tx_bytes: row.get::<_, i64>(3)?.max(0) as u64,
                rx_bps: row.get(4)?,
                tx_bps: row.get(5)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn query_rollups(&self, since_ms: i64) -> Result<Vec<HistoryPoint>, rusqlite::Error> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut stmt = conn.prepare(
            "SELECT ts_unix_ms, cpu_total_pct, cpu_user_pct, cpu_sys_pct, cpu_intr_pct,
                    mem_used_bytes, load_1m, interfaces_json, gateways_json
             FROM rollups
             WHERE ts_unix_ms >= ?1
             ORDER BY ts_unix_ms ASC",
        )?;

        let rows = stmt.query_map(params![since_ms], decode_rollup_row)?;

        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn query_rollups_range(
        &self,
        since_ms: i64,
        until_ms_exclusive: i64,
    ) -> Result<Vec<HistoryPoint>, rusqlite::Error> {
        if until_ms_exclusive <= since_ms {
            return Ok(Vec::new());
        }
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut stmt = conn.prepare(
            "SELECT ts_unix_ms, cpu_total_pct, cpu_user_pct, cpu_sys_pct, cpu_intr_pct,
                    mem_used_bytes, load_1m, interfaces_json, gateways_json
             FROM rollups
             WHERE ts_unix_ms >= ?1 AND ts_unix_ms < ?2
             ORDER BY ts_unix_ms ASC",
        )?;

        let rows = stmt.query_map(params![since_ms, until_ms_exclusive], decode_rollup_row)?;

        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn sync_devices(
        &self,
        ts_unix_ms: i64,
        devices: &[DeviceInfo],
    ) -> Result<(), rusqlite::Error> {
        let mut conn = self.conn.lock().expect("db mutex poisoned");
        let tx = conn.transaction()?;
        sync_devices_in_tx(&tx, ts_unix_ms, devices)?;
        tx.commit()?;
        Ok(())
    }

    pub fn load_devices(&self) -> Result<(Option<i64>, Vec<DeviceInfo>), rusqlite::Error> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut stmt =
            conn.prepare("SELECT updated_at_ms, device_json FROM devices ORDER BY mac ASC")?;
        let rows = stmt.query_map([], |row| {
            let ts: i64 = row.get(0)?;
            let raw: String = row.get(1)?;
            Ok((ts, raw))
        })?;

        let mut latest_ts: Option<i64> = None;
        let mut devices = Vec::new();
        for row in rows {
            let (ts, raw) = row?;
            latest_ts = Some(latest_ts.map_or(ts, |cur| cur.max(ts)));
            if let Ok(dev) = serde_json::from_str::<DeviceInfo>(&raw) {
                devices.push(dev);
            }
        }
        Ok((latest_ts, devices))
    }
}

fn decode_rollup_row(row: &rusqlite::Row<'_>) -> Result<HistoryPoint, rusqlite::Error> {
    let interfaces_raw: String = row.get(7)?;
    let gateways_raw: String = row.get(8)?;
    let interfaces: Vec<InterfaceHistoryPoint> =
        serde_json::from_str(&interfaces_raw).unwrap_or_default();
    let gateways: Vec<GatewayHistoryPoint> =
        serde_json::from_str(&gateways_raw).unwrap_or_default();

    Ok(HistoryPoint {
        ts_unix_ms: row.get(0)?,
        cpu_total_pct: row.get(1)?,
        cpu_user_pct: row.get(2)?,
        cpu_sys_pct: row.get(3)?,
        cpu_intr_pct: row.get(4)?,
        mem_used_bytes: row.get::<_, i64>(5)?.max(0) as u64,
        load_1m: row.get(6)?,
        interfaces,
        gateways,
    })
}

fn insert_rollups_in_tx(
    tx: &Transaction<'_>,
    points: &[HistoryPoint],
) -> Result<(), rusqlite::Error> {
    let mut stmt = tx.prepare(
        "INSERT OR REPLACE INTO rollups (
            ts_unix_ms, cpu_total_pct, cpu_user_pct, cpu_sys_pct, cpu_intr_pct,
            mem_used_bytes, load_1m, interfaces_json, gateways_json
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
    )?;
    for point in points {
        let interfaces_json =
            serde_json::to_string(&point.interfaces).unwrap_or_else(|_| "[]".to_string());
        let gateways_json =
            serde_json::to_string(&point.gateways).unwrap_or_else(|_| "[]".to_string());
        stmt.execute(params![
            point.ts_unix_ms,
            point.cpu_total_pct,
            point.cpu_user_pct,
            point.cpu_sys_pct,
            point.cpu_intr_pct,
            point.mem_used_bytes as i64,
            point.load_1m,
            interfaces_json,
            gateways_json,
        ])?;
    }
    Ok(())
}

fn insert_client_traffic_in_tx(
    tx: &Transaction<'_>,
    rows: &[ClientTrafficRollupRow],
) -> Result<(), rusqlite::Error> {
    let mut stmt = tx.prepare(
        "INSERT INTO client_traffic_rollups (ts, mac, rx_bytes, tx_bytes, rx_bps, tx_bps)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(ts, mac) DO UPDATE SET
             rx_bytes = client_traffic_rollups.rx_bytes + excluded.rx_bytes,
             tx_bytes = client_traffic_rollups.tx_bytes + excluded.tx_bytes,
             rx_bps = (client_traffic_rollups.rx_bytes + excluded.rx_bytes) / 60.0,
             tx_bps = (client_traffic_rollups.tx_bytes + excluded.tx_bytes) / 60.0",
    )?;
    for row in rows {
        stmt.execute(params![
            row.ts,
            row.mac,
            row.rx_bytes as i64,
            row.tx_bytes as i64,
            row.rx_bps,
            row.tx_bps,
        ])?;
    }
    Ok(())
}

fn sync_devices_in_tx(
    tx: &Transaction<'_>,
    ts_unix_ms: i64,
    devices: &[DeviceInfo],
) -> Result<(), rusqlite::Error> {
    let incoming_macs: HashSet<&str> = devices.iter().map(|d| d.mac.as_str()).collect();
    let stale_macs: Vec<String> = {
        let mut stmt = tx.prepare("SELECT mac FROM devices")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        let mut stale = Vec::new();
        for row in rows {
            let mac = row?;
            if !incoming_macs.contains(mac.as_str()) {
                stale.push(mac);
            }
        }
        stale
    };

    if !stale_macs.is_empty() {
        let mut del_stmt = tx.prepare("DELETE FROM devices WHERE mac = ?1")?;
        for mac in &stale_macs {
            del_stmt.execute(params![mac])?;
        }
    }

    if !devices.is_empty() {
        let mut upsert_stmt = tx.prepare(
            "INSERT INTO devices (mac, updated_at_ms, device_json)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(mac) DO UPDATE SET
                 updated_at_ms = excluded.updated_at_ms,
                 device_json = excluded.device_json
             WHERE devices.device_json != excluded.device_json",
        )?;
        for dev in devices {
            let json = serde_json::to_string(dev).unwrap_or_else(|_| "{}".to_string());
            upsert_stmt.execute(params![dev.mac, ts_unix_ms, json])?;
        }
    }

    Ok(())
}
