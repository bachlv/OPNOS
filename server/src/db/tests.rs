use opnsense_shared::{
    DeviceInfo, DeviceStatus, GatewayHistoryPoint, HistoryPoint, InterfaceHistoryPoint,
};
use rusqlite::params;

use super::{AdoptedAgentRow, ClientTrafficRollupRow, Database};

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
    let dev_c = test_dev("00:00:5e:00:53:03", "192.168.10.7", "ap1", "Ubiquiti", None);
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
    let db_path = std::env::temp_dir().join(format!("opnsense_wal_ckpt_{}.db", std::process::id()));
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
