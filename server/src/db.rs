use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};

use opnsense_shared::{
    DeviceInfo, GatewayHistoryPoint, HistoryPoint, InterfaceHistoryPoint,
};
use rusqlite::{params, Connection, Transaction};

const RETENTION_MS: i64 = 7 * 86_400 * 1000;

#[derive(Debug, Clone, PartialEq)]
pub struct ClientTrafficRollupRow {
    pub ts: i64,
    pub mac: String,
    pub rx_bytes: u64,
    pub tx_bytes: u64,
    pub rx_bps: f64,
    pub tx_bps: f64,
}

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

#[derive(Clone)]
pub struct Database {
    conn: Arc<Mutex<Connection>>,
}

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

             CREATE TABLE IF NOT EXISTS adopted_agents (
                 pubkey TEXT PRIMARY KEY,
                 fingerprint TEXT NOT NULL,
                 hostname TEXT,
                 agent_version TEXT,
                 adopted_at_ms INTEGER NOT NULL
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

    pub fn wal_checkpoint_truncate(&self) -> Result<(i64, i64, i64), rusqlite::Error> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
    }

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
        let deleted = conn.execute("DELETE FROM adopted_agents WHERE pubkey = ?1", params![pubkey])?;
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

fn insert_rollups_in_tx(tx: &Transaction<'_>, points: &[HistoryPoint]) -> Result<(), rusqlite::Error> {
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

#[cfg(test)]
mod tests {
    use super::*;
    use opnsense_shared::DeviceStatus;

    #[test]
    fn sqlite_rollup_insert_query_and_prune() {
        let db = Database::open(":memory:").unwrap();

        let old_ts = 1_000_000;
        let recent_ts = old_ts + 8 * 86_400 * 1000;

        let make_point = |ts: i64, cpu: f64| HistoryPoint {
            ts_unix_ms: ts,
            cpu_total_pct: cpu,
            cpu_user_pct: cpu * 0.6,
            cpu_sys_pct: cpu * 0.3,
            cpu_intr_pct: cpu * 0.1,
            mem_used_bytes: 1_500_000_000,
            load_1m: 0.42,
            interfaces: vec![InterfaceHistoryPoint {
                iface: "pppoe0".into(),
                label: "WAN".into(),
                rx_bps: 100_000_000,
                tx_bps: 25_000_000,
            }],
            gateways: vec![GatewayHistoryPoint {
                name: "ProtonSG_v4".into(),
                rtt_ms: 51.2,
                loss_pct: 0.0,
            }],
        };

        db.insert_rollup(&make_point(old_ts, 12.0)).unwrap();
        db.insert_rollup(&make_point(recent_ts, 34.5)).unwrap();

        let all = db.query_rollups(0).unwrap();
        assert_eq!(all.len(), 2);

        let pruned = db.prune_old_rollups(recent_ts).unwrap();
        assert_eq!(pruned, 1);

        let remaining = db.query_rollups(0).unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].ts_unix_ms, recent_ts);
        assert_eq!(remaining[0].cpu_total_pct, 34.5);
        assert_eq!(remaining[0].interfaces[0].rx_bps, 100_000_000);
    }

    #[test]
    fn sqlite_insert_rollups_batch_and_dedup() {
        let db = Database::open(":memory:").unwrap();

        let make_point = |ts: i64, cpu: f64| HistoryPoint {
            ts_unix_ms: ts,
            cpu_total_pct: cpu,
            cpu_user_pct: cpu * 0.5,
            cpu_sys_pct: cpu * 0.3,
            cpu_intr_pct: cpu * 0.2,
            mem_used_bytes: 1_000_000,
            load_1m: 0.25,
            interfaces: vec![],
            gateways: vec![],
        };

        // Empty batch is a no-op
        db.insert_rollups_batch(&[]).unwrap();
        assert!(db.query_rollups(0).unwrap().is_empty());

        // Batch insert multiple rollups in one transaction
        let batch = vec![
            make_point(10_000, 10.0),
            make_point(20_000, 20.0),
            make_point(30_000, 30.0),
            make_point(20_000, 25.0), // replaces 20_000
        ];
        db.insert_rollups_batch(&batch).unwrap();

        let loaded = db.query_rollups(0).unwrap();
        assert_eq!(loaded.len(), 3);
        assert_eq!(loaded[0].ts_unix_ms, 10_000);
        assert_eq!(loaded[1].ts_unix_ms, 20_000);
        assert_eq!(loaded[1].cpu_total_pct, 25.0);
        assert_eq!(loaded[2].ts_unix_ms, 30_000);
    }

    fn test_dev(mac: &str, ip: &str, host: &str, vendor: &str, lease: Option<i64>) -> DeviceInfo {
        DeviceInfo {
            mac: mac.into(),
            ipv4s: vec![ip.into()],
            ipv6s: vec![],
            hostname: Some(host.into()),
            vendor: Some(vendor.into()),
            iface: "igc0".into(),
            iface_label: "LAN".into(),
            lease_expiry_unix: lease,
            status: DeviceStatus::Online,
            rx_bps: 0.0,
            tx_bps: 0.0,
            total_rx_bytes: 0,
            total_tx_bytes: 0,
            active_flows: 0,
            history_rx: vec![],
            history_tx: vec![],
            first_seen_unix_ms: None,
            last_seen_unix_ms: None,
        }
    }

    #[test]
    fn sqlite_devices_sync_upsert_and_remove_stale() {
        let db = Database::open(":memory:").unwrap();
        let dev_a = test_dev(
            "00:00:5e:00:53:01",
            "192.168.10.5",
            "server1",
            "Intel",
            Some(1_800_000_000),
        );
        let dev_b = test_dev(
            "00:00:5e:00:53:02",
            "192.168.10.6",
            "nas",
            "Supermicro",
            None,
        );

        // Initial insert of A and B
        db.sync_devices(1_700_000_000_000, &[dev_a.clone(), dev_b.clone()])
            .unwrap();
        let (ts, loaded) = db.load_devices().unwrap();
        assert_eq!(ts, Some(1_700_000_000_000));
        assert_eq!(loaded, vec![dev_a.clone(), dev_b.clone()]);

        // Sync with A unchanged, B removed, C added, and verify A's updated_at_ms was untouched
        let dev_c = test_dev(
            "00:00:5e:00:53:03",
            "192.168.10.7",
            "ap1",
            "Ubiquiti",
            None,
        );
        db.sync_devices(1_700_000_060_000, &[dev_a.clone(), dev_c.clone()])
            .unwrap();

        let (ts2, loaded2) = db.load_devices().unwrap();
        assert_eq!(ts2, Some(1_700_000_060_000));
        assert_eq!(loaded2, vec![dev_a.clone(), dev_c.clone()]);

        // Verify A kept its original updated_at_ms (row not rewritten) while C got the new timestamp
        {
            let conn = db.conn.lock().unwrap();
            let ts_a: i64 = conn
                .query_row(
                    "SELECT updated_at_ms FROM devices WHERE mac = ?1",
                    params![dev_a.mac],
                    |r| r.get(0),
                )
                .unwrap();
            let ts_c: i64 = conn
                .query_row(
                    "SELECT updated_at_ms FROM devices WHERE mac = ?1",
                    params![dev_c.mac],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(ts_a, 1_700_000_000_000);
            assert_eq!(ts_c, 1_700_000_060_000);
        }

        // Update A's hostname via ON CONFLICT DO UPDATE
        let mut dev_a_updated = dev_a.clone();
        dev_a_updated.hostname = Some("server1-renamed".into());
        db.sync_devices(1_700_000_120_000, &[dev_a_updated.clone(), dev_c.clone()])
            .unwrap();

        let (ts3, loaded3) = db.load_devices().unwrap();
        assert_eq!(ts3, Some(1_700_000_120_000));
        assert_eq!(loaded3, vec![dev_a_updated, dev_c]);
    }

    #[test]
    fn sqlite_wal_checkpoint_truncate_compacts_wal_file() {
        let db_path = std::env::temp_dir().join(format!(
            "opnsense_wal_ckpt_{}.db",
            std::process::id()
        ));
        let wal_path = format!("{}-wal", db_path.display());
        let shm_path = format!("{}-shm", db_path.display());
        let _ = std::fs::remove_file(&db_path);
        let _ = std::fs::remove_file(&wal_path);
        let _ = std::fs::remove_file(&shm_path);

        let db = Database::open(db_path.to_str().unwrap()).unwrap();
        let point = HistoryPoint {
            ts_unix_ms: 1_700_000_000_000,
            cpu_total_pct: 15.0,
            cpu_user_pct: 10.0,
            cpu_sys_pct: 5.0,
            cpu_intr_pct: 0.0,
            mem_used_bytes: 2_000_000_000,
            load_1m: 0.5,
            interfaces: vec![],
            gateways: vec![],
        };
        db.insert_rollups_batch(&[point]).unwrap();

        let (busy, _, _) = db.wal_checkpoint_truncate().unwrap();
        assert_eq!(busy, 0);
        if let Ok(meta) = std::fs::metadata(&wal_path) {
            assert_eq!(meta.len(), 0, "WAL file should be truncated to 0 bytes");
        }

        drop(db);
        let _ = std::fs::remove_file(&db_path);
        let _ = std::fs::remove_file(&wal_path);
        let _ = std::fs::remove_file(&shm_path);
    }

    #[test]
    fn sqlite_client_traffic_rollups_insert_sum_query_and_prune() {
        let db = Database::open(":memory:").unwrap();
        let now = 1_800_000_000_000_i64;
        let old_ts = now - 8 * 86_400 * 1000;
        let t1 = now - 300_000;
        let t2 = now - 60_000;

        db.insert_client_traffic_batch(&[
            ClientTrafficRollupRow {
                ts: old_ts,
                mac: "00:00:5e:00:53:01".into(),
                rx_bytes: 999_999,
                tx_bytes: 111_111,
                rx_bps: 16_666.0,
                tx_bps: 1_851.0,
            },
            ClientTrafficRollupRow {
                ts: t1,
                mac: "00:00:5e:00:53:01".into(),
                rx_bytes: 600_000,
                tx_bytes: 120_000,
                rx_bps: 10_000.0,
                tx_bps: 2_000.0,
            },
            ClientTrafficRollupRow {
                ts: t2,
                mac: "00:00:5e:00:53:01".into(),
                rx_bytes: 300_000,
                tx_bytes: 60_000,
                rx_bps: 5_000.0,
                tx_bps: 1_000.0,
            },
        ])
        .unwrap();

        // Mid-minute conflict upsert adds bytes cleanly
        db.insert_client_traffic_batch(&[ClientTrafficRollupRow {
            ts: t2,
            mac: "00:00:5e:00:53:01".into(),
            rx_bytes: 300_000,
            tx_bytes: 60_000,
            rx_bps: 5_000.0,
            tx_bps: 1_000.0,
        }])
        .unwrap();

        let totals_24h = db.load_client_24h_totals(now - 86_400_000).unwrap();
        assert_eq!(
            totals_24h.get("00:00:5e:00:53:01"),
            Some(&(1_200_000, 240_000))
        );

        let rows = db
            .query_client_traffic_rollups("00:00:5e:00:53:01", now - 3_600_000)
            .unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[1].rx_bytes, 600_000);
        assert_eq!(rows[1].rx_bps, 10_000.0);

        let pruned = db.prune_old_client_traffic(now).unwrap();
        assert_eq!(pruned, 1);
        assert_eq!(
            db.query_client_traffic_rollups("00:00:5e:00:53:01", 0)
                .unwrap()
                .len(),
            2
        );
    }

    #[test]
    fn sqlite_adopted_agents_crud() {
        let db = Database::open(":memory:").unwrap();
        assert!(db.load_adopted_agents().unwrap().is_empty());

        let row = AdoptedAgentRow {
            pubkey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=".into(),
            fingerprint: "0102:0304:0506:0708".into(),
            hostname: Some("opnsense.example.com".into()),
            agent_version: Some("0.1.0".into()),
            adopted_at_ms: 1_700_000_000_000,
        };
        db.upsert_adopted_agent(&row).unwrap();

        let loaded = db.load_adopted_agents().unwrap();
        assert_eq!(loaded, vec![row.clone()]);

        assert!(db.delete_adopted_agent(&row.pubkey).unwrap());
        assert!(!db.delete_adopted_agent(&row.pubkey).unwrap());
        assert!(db.load_adopted_agents().unwrap().is_empty());
    }
}
