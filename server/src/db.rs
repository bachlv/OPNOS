use std::path::Path;
use std::sync::{Arc, Mutex};

use opnsense_shared::{
    DeviceInfo, GatewayHistoryPoint, HistoryPoint, InterfaceHistoryPoint,
};
use rusqlite::{params, Connection};

const RETENTION_MS: i64 = 7 * 86_400 * 1000;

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
             );",
        )?;

        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    pub fn insert_rollup(&self, point: &HistoryPoint) -> Result<(), rusqlite::Error> {
        let interfaces_json =
            serde_json::to_string(&point.interfaces).unwrap_or_else(|_| "[]".to_string());
        let gateways_json =
            serde_json::to_string(&point.gateways).unwrap_or_else(|_| "[]".to_string());

        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.execute(
            "INSERT OR REPLACE INTO rollups (
                ts_unix_ms, cpu_total_pct, cpu_user_pct, cpu_sys_pct, cpu_intr_pct,
                mem_used_bytes, load_1m, interfaces_json, gateways_json
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                point.ts_unix_ms,
                point.cpu_total_pct,
                point.cpu_user_pct,
                point.cpu_sys_pct,
                point.cpu_intr_pct,
                point.mem_used_bytes as i64,
                point.load_1m,
                interfaces_json,
                gateways_json,
            ],
        )?;
        Ok(())
    }

    pub fn prune_old_rollups(&self, now_ms: i64) -> Result<usize, rusqlite::Error> {
        let cutoff = now_ms.saturating_sub(RETENTION_MS);
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.execute("DELETE FROM rollups WHERE ts_unix_ms < ?1", params![cutoff])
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

        let rows = stmt.query_map(params![since_ms], |row| {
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
        })?;

        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn replace_devices(
        &self,
        ts_unix_ms: i64,
        devices: &[DeviceInfo],
    ) -> Result<(), rusqlite::Error> {
        let mut conn = self.conn.lock().expect("db mutex poisoned");
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM devices", [])?;
        {
            let mut stmt = tx.prepare(
                "INSERT INTO devices (mac, updated_at_ms, device_json) VALUES (?1, ?2, ?3)",
            )?;
            for dev in devices {
                let json = serde_json::to_string(dev).unwrap_or_else(|_| "{}".to_string());
                stmt.execute(params![dev.mac, ts_unix_ms, json])?;
            }
        }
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
    fn sqlite_devices_replace_and_load() {
        let db = Database::open(":memory:").unwrap();
        let devs = vec![DeviceInfo {
            mac: "aa:bb:cc:dd:ee:ff".into(),
            ipv4s: vec!["192.168.10.5".into()],
            ipv6s: vec![],
            hostname: Some("server1".into()),
            vendor: Some("Intel".into()),
            iface: "igc0".into(),
            iface_label: "LAN".into(),
            lease_expiry_unix: Some(1_800_000_000),
            status: DeviceStatus::Online,
        }];
        db.replace_devices(1_700_000_000_000, &devs).unwrap();
        let (ts, loaded) = db.load_devices().unwrap();
        assert_eq!(ts, Some(1_700_000_000_000));
        assert_eq!(loaded, devs);
    }
}
