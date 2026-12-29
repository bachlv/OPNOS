use std::collections::{BTreeMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use opnsense_shared::{
    DeviceInfo, DeviceStatus, DevicesPayload, GatewayHistoryPoint, HelloPayload, HistoryPoint,
    InterfaceHistoryPoint, LiveFrame, TickPayload,
};
use tokio::sync::{broadcast, Mutex, RwLock};

use crate::db::Database;

pub const RING_CAPACITY: usize = 3600;
const ROLLUP_INTERVAL_MS: i64 = 10_000;
const PRUNE_INTERVAL_MS: i64 = 3_600_000;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct FlushStats {
    pub rollups_flushed: usize,
    pub devices_synced: bool,
    pub pruned_rollups: Option<usize>,
    pub checkpointed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct DeviceFingerprint {
    mac: String,
    ipv4s: Vec<String>,
    ipv6s: Vec<String>,
    hostname: Option<String>,
    vendor: Option<String>,
    iface: String,
    iface_label: String,
    status: DeviceStatus,
}

fn device_fingerprints(devices: &[DeviceInfo]) -> BTreeMap<String, DeviceFingerprint> {
    let mut map = BTreeMap::new();
    for dev in devices {
        let mut ipv4s = dev.ipv4s.clone();
        ipv4s.sort();
        let mut ipv6s = dev.ipv6s.clone();
        ipv6s.sort();
        map.insert(
            dev.mac.clone(),
            DeviceFingerprint {
                mac: dev.mac.clone(),
                ipv4s,
                ipv6s,
                hostname: dev.hostname.clone(),
                vendor: dev.vendor.clone(),
                iface: dev.iface.clone(),
                iface_label: dev.iface_label.clone(),
                status: dev.status,
            },
        );
    }
    map
}

#[derive(Default)]
pub struct InnerState {
    pub agent_connected: bool,
    pub active_conn_id: u64,
    pub hello: Option<HelloPayload>,
    pub latest_tick: Option<TickPayload>,
    pub last_tick_received_ms: Option<i64>,
    pub ring: VecDeque<HistoryPoint>,
    pub devices: Vec<DeviceInfo>,
    pub devices_ts_unix_ms: Option<i64>,
    pub pending_rollups: Vec<HistoryPoint>,
    pub devices_dirty: bool,
    last_persisted_devices: BTreeMap<String, DeviceFingerprint>,
    last_prune_ms: Option<i64>,
    rollup_bucket: Vec<HistoryPoint>,
    last_rollup_ts_ms: Option<i64>,
}

pub struct AppState {
    pub token: String,
    pub db: Database,
    pub inner: RwLock<InnerState>,
    pub live_tx: broadcast::Sender<LiveFrame>,
    conn_counter: AtomicU64,
    flush_lock: Mutex<()>,
}

impl AppState {
    pub fn new(token: String, db: Database) -> Arc<Self> {
        let (live_tx, _) = broadcast::channel(128);
        let mut inner = InnerState::default();
        if let Ok((ts, devs)) = db.load_devices() {
            inner.devices_ts_unix_ms = ts;
            inner.last_persisted_devices = device_fingerprints(&devs);
            inner.devices = devs;
            inner.devices_dirty = false;
        }
        Arc::new(Self {
            token,
            db,
            inner: RwLock::new(inner),
            live_tx,
            conn_counter: AtomicU64::new(1),
            flush_lock: Mutex::new(()),
        })
    }

    pub fn next_conn_id(&self) -> u64 {
        self.conn_counter.fetch_add(1, Ordering::Relaxed)
    }

    pub async fn mark_agent_connected(&self, conn_id: u64) {
        let hello = {
            let mut st = self.inner.write().await;
            st.agent_connected = true;
            st.active_conn_id = conn_id;
            st.hello.clone()
        };
        let _ = self.live_tx.send(LiveFrame::AgentStatus {
            connected: true,
            hello,
        });
    }

    pub async fn mark_agent_disconnected(&self, conn_id: u64) {
        let should_broadcast = {
            let mut st = self.inner.write().await;
            if st.active_conn_id == conn_id {
                st.agent_connected = false;
                true
            } else {
                false
            }
        };
        if should_broadcast {
            let hello = self.inner.read().await.hello.clone();
            let _ = self.live_tx.send(LiveFrame::AgentStatus {
                connected: false,
                hello,
            });
        }
    }

    pub async fn handle_hello(&self, hello: HelloPayload) {
        {
            let mut st = self.inner.write().await;
            st.hello = Some(hello.clone());
        }
        let _ = self.live_tx.send(LiveFrame::AgentStatus {
            connected: true,
            hello: Some(hello),
        });
    }

    pub async fn handle_tick(&self, tick: TickPayload) {
        let now_ms = now_unix_ms();
        let point = HistoryPoint::from(&tick);

        {
            let mut st = self.inner.write().await;
            st.latest_tick = Some(tick.clone());
            st.last_tick_received_ms = Some(now_ms);
            if st.ring.len() >= RING_CAPACITY {
                st.ring.pop_front();
            }
            st.ring.push_back(point.clone());

            st.rollup_bucket.push(point);
            let should_rollup = match st.last_rollup_ts_ms {
                None => true,
                Some(last) => tick.ts_unix_ms.saturating_sub(last) >= ROLLUP_INTERVAL_MS,
            };

            if should_rollup && !st.rollup_bucket.is_empty() {
                let avg = average_points(&st.rollup_bucket);
                st.rollup_bucket.clear();
                st.last_rollup_ts_ms = Some(tick.ts_unix_ms);
                st.pending_rollups.push(avg);
            }
        }

        let _ = self.live_tx.send(LiveFrame::Tick(tick));
    }

    pub async fn handle_devices(&self, payload: DevicesPayload) {
        {
            let mut st = self.inner.write().await;
            let incoming_fp = device_fingerprints(&payload.devices);
            st.devices_dirty = incoming_fp != st.last_persisted_devices;
            st.devices = payload.devices.clone();
            st.devices_ts_unix_ms = Some(payload.ts_unix_ms);
        }

        let _ = self.live_tx.send(LiveFrame::Devices(payload));
    }

    /// Finalizes any in-progress partial 10s rollup bucket into `pending_rollups`
    /// (called on graceful shutdown so the last few seconds of ticks are persisted).
    pub async fn finalize_rollup_bucket(&self) {
        let mut st = self.inner.write().await;
        if !st.rollup_bucket.is_empty() {
            let avg = average_points(&st.rollup_bucket);
            let ts = avg.ts_unix_ms;
            st.rollup_bucket.clear();
            st.last_rollup_ts_ms = Some(ts);
            st.pending_rollups.push(avg);
        }
    }

    /// Flushes buffered 10s rollups, changed devices, and (at most hourly) retention
    /// pruning + WAL checkpoint to SQLite.
    pub async fn flush_to_db(&self) -> FlushStats {
        self.flush_to_db_at(now_unix_ms()).await
    }

    pub async fn flush_to_db_at(&self, now_ms: i64) -> FlushStats {
        let _flush_guard = self.flush_lock.lock().await;

        let (rollups, devices_to_sync, should_prune) = {
            let st = self.inner.read().await;
            let rollups = st.pending_rollups.clone();
            let devices_to_sync = if st.devices_dirty {
                Some((st.devices_ts_unix_ms.unwrap_or(now_ms), st.devices.clone()))
            } else {
                None
            };
            let should_prune = match st.last_prune_ms {
                None => true,
                Some(last) => now_ms.saturating_sub(last) >= PRUNE_INTERVAL_MS,
            };
            (rollups, devices_to_sync, should_prune)
        };

        let rollup_count = rollups.len();
        if rollup_count == 0 && devices_to_sync.is_none() && !should_prune {
            return FlushStats::default();
        }

        let db = self.db.clone();
        let flushed_devices_fp = devices_to_sync
            .as_ref()
            .map(|(_, devs)| device_fingerprints(devs));

        let db_result = tokio::task::spawn_blocking(move || {
            let mut rollups_ok = true;
            let mut rollups_written = 0usize;
            if !rollups.is_empty() {
                match db.insert_rollups_batch(&rollups) {
                    Ok(()) => {
                        rollups_written = rollups.len();
                    }
                    Err(err) => {
                        rollups_ok = false;
                        tracing::warn!(
                            error = %err,
                            count = rollups.len(),
                            "failed to batch insert rollups"
                        );
                    }
                }
            }

            let mut devices_ok = false;
            if let Some((ts_ms, ref devs)) = devices_to_sync {
                match db.sync_devices(ts_ms, devs) {
                    Ok(()) => {
                        devices_ok = true;
                    }
                    Err(err) => {
                        tracing::warn!(error = %err, count = devs.len(), "failed to sync devices");
                    }
                }
            }

            let mut pruned = None;
            let mut checkpointed = false;
            if should_prune {
                match db.prune_old_rollups(now_ms) {
                    Ok(deleted) => {
                        pruned = Some(deleted);
                    }
                    Err(err) => {
                        tracing::warn!(error = %err, "failed to prune old rollups");
                    }
                }
                match db.wal_checkpoint_truncate() {
                    Ok((busy, log, ckpt)) => {
                        checkpointed = true;
                        tracing::debug!(
                            busy,
                            log_frames = log,
                            checkpointed_frames = ckpt,
                            "completed hourly WAL checkpoint"
                        );
                    }
                    Err(err) => {
                        tracing::warn!(error = %err, "failed to run WAL checkpoint");
                    }
                }
            }

            (rollups_ok, rollups_written, devices_ok, pruned, checkpointed)
        })
        .await;

        let (rollups_ok, rollups_written, devices_ok, pruned, checkpointed) = match db_result {
            Ok(res) => res,
            Err(err) => {
                tracing::warn!(error = %err, "DB flush task failed");
                return FlushStats::default();
            }
        };

        {
            let mut st = self.inner.write().await;
            if rollups_ok && rollup_count > 0 {
                let drain_n = rollup_count.min(st.pending_rollups.len());
                st.pending_rollups.drain(..drain_n);
            }
            if devices_ok {
                if let Some(fp) = flushed_devices_fp {
                    st.last_persisted_devices = fp;
                    st.devices_dirty =
                        device_fingerprints(&st.devices) != st.last_persisted_devices;
                }
            }
            if pruned.is_some() || checkpointed {
                st.last_prune_ms = Some(now_ms);
            }
        }

        if rollups_written > 0 || devices_ok || pruned.unwrap_or(0) > 0 || checkpointed {
            tracing::debug!(
                rollups_flushed = rollups_written,
                devices_synced = devices_ok,
                pruned_rollups = ?pruned,
                checkpointed,
                "flushed buffered telemetry to SQLite"
            );
        }

        FlushStats {
            rollups_flushed: rollups_written,
            devices_synced: devices_ok,
            pruned_rollups: pruned,
            checkpointed,
        }
    }

    async fn query_rollups_with_pending(&self, since_ms: i64) -> Vec<HistoryPoint> {
        // Snapshot pending rollups BEFORE querying SQLite so a concurrent flush
        // (which commits to SQLite before draining pending_rollups) cannot hide points.
        let pending: Vec<HistoryPoint> = {
            let st = self.inner.read().await;
            st.pending_rollups
                .iter()
                .filter(|p| p.ts_unix_ms >= since_ms)
                .cloned()
                .collect()
        };

        let db = self.db.clone();
        let persisted = tokio::task::spawn_blocking(move || db.query_rollups(since_ms))
            .await
            .ok()
            .and_then(|r| r.ok())
            .unwrap_or_default();

        if pending.is_empty() {
            return persisted;
        }

        let mut merged: BTreeMap<i64, HistoryPoint> = BTreeMap::new();
        for p in persisted {
            merged.insert(p.ts_unix_ms, p);
        }
        for p in pending {
            merged.insert(p.ts_unix_ms, p);
        }
        merged.into_values().collect()
    }

    pub async fn snapshot_frame(&self) -> LiveFrame {
        let st = self.inner.read().await;
        let now_ms = now_unix_ms();
        let since_2m = now_ms - 120_000;
        let history: Vec<HistoryPoint> = st
            .ring
            .iter()
            .filter(|p| p.ts_unix_ms >= since_2m)
            .cloned()
            .collect();

        LiveFrame::Snapshot {
            agent_connected: st.agent_connected,
            hello: st.hello.clone(),
            latest_tick: st.latest_tick.clone(),
            devices: st.devices.clone(),
            devices_ts_unix_ms: st.devices_ts_unix_ms,
            history,
        }
    }

    pub async fn query_history(&self, range: &str) -> (String, u64, Vec<HistoryPoint>) {
        let now_ms = now_unix_ms();
        match range {
            "2m" => {
                let since = now_ms - 120_000;
                let st = self.inner.read().await;
                let pts = st
                    .ring
                    .iter()
                    .filter(|p| p.ts_unix_ms >= since)
                    .cloned()
                    .collect();
                ("2m".to_string(), 1, pts)
            }
            "15m" => {
                let since = now_ms - 900_000;
                let raw: Vec<HistoryPoint> = {
                    let st = self.inner.read().await;
                    st.ring
                        .iter()
                        .filter(|p| p.ts_unix_ms >= since)
                        .cloned()
                        .collect()
                };
                ("15m".to_string(), 3, downsample_points(&raw, 3_000))
            }
            "1h" => {
                let since = now_ms - 3_600_000;
                let raw: Vec<HistoryPoint> = {
                    let st = self.inner.read().await;
                    st.ring
                        .iter()
                        .filter(|p| p.ts_unix_ms >= since)
                        .cloned()
                        .collect()
                };
                ("1h".to_string(), 10, downsample_points(&raw, 10_000))
            }
            "6h" => {
                let since = now_ms - 6 * 3_600_000;
                let raw = self.query_rollups_with_pending(since).await;
                ("6h".to_string(), 60, downsample_points(&raw, 60_000))
            }
            "24h" => {
                let since = now_ms - 24 * 3_600_000;
                let raw = self.query_rollups_with_pending(since).await;
                ("24h".to_string(), 240, downsample_points(&raw, 240_000))
            }
            _ => {
                let since = now_ms - 120_000;
                let st = self.inner.read().await;
                let pts = st
                    .ring
                    .iter()
                    .filter(|p| p.ts_unix_ms >= since)
                    .cloned()
                    .collect();
                ("2m".to_string(), 1, pts)
            }
        }
    }
}

pub fn downsample_points(points: &[HistoryPoint], bucket_ms: i64) -> Vec<HistoryPoint> {
    if points.is_empty() || bucket_ms <= 0 {
        return points.to_vec();
    }
    let mut buckets: BTreeMap<i64, Vec<HistoryPoint>> = BTreeMap::new();
    for p in points {
        let key = (p.ts_unix_ms / bucket_ms) * bucket_ms;
        buckets.entry(key).or_default().push(p.clone());
    }
    buckets
        .into_values()
        .map(|group| average_points(&group))
        .collect()
}

pub fn average_points(points: &[HistoryPoint]) -> HistoryPoint {
    let n = points.len().max(1) as f64;
    let last_ts = points.last().map(|p| p.ts_unix_ms).unwrap_or(0);

    let cpu_total_pct = round2(points.iter().map(|p| p.cpu_total_pct).sum::<f64>() / n);
    let cpu_user_pct = round2(points.iter().map(|p| p.cpu_user_pct).sum::<f64>() / n);
    let cpu_sys_pct = round2(points.iter().map(|p| p.cpu_sys_pct).sum::<f64>() / n);
    let cpu_intr_pct = round2(points.iter().map(|p| p.cpu_intr_pct).sum::<f64>() / n);
    let load_1m = round2(points.iter().map(|p| p.load_1m).sum::<f64>() / n);
    let mem_used_bytes = (points
        .iter()
        .map(|p| p.mem_used_bytes as u128)
        .sum::<u128>()
        / (points.len().max(1) as u128)) as u64;

    // Preserve interface order from last sample while averaging bps
    let mut iface_sums: BTreeMap<String, (String, u128, u128, u64)> = BTreeMap::new();
    for p in points {
        for i in &p.interfaces {
            let entry = iface_sums
                .entry(i.iface.clone())
                .or_insert_with(|| (i.label.clone(), 0, 0, 0));
            entry.1 += i.rx_bps as u128;
            entry.2 += i.tx_bps as u128;
            entry.3 += 1;
        }
    }
    let ordered_ifaces: Vec<String> = points
        .last()
        .map(|p| p.interfaces.iter().map(|i| i.iface.clone()).collect())
        .unwrap_or_default();

    let mut interfaces = Vec::with_capacity(iface_sums.len());
    for iface in ordered_ifaces {
        if let Some((label, rx, tx, count)) = iface_sums.remove(&iface) {
            let c = count.max(1) as u128;
            interfaces.push(InterfaceHistoryPoint {
                iface,
                label,
                rx_bps: (rx / c) as u64,
                tx_bps: (tx / c) as u64,
            });
        }
    }
    for (iface, (label, rx, tx, count)) in iface_sums {
        let c = count.max(1) as u128;
        interfaces.push(InterfaceHistoryPoint {
            iface,
            label,
            rx_bps: (rx / c) as u64,
            tx_bps: (tx / c) as u64,
        });
    }

    let mut gw_sums: BTreeMap<String, (f64, f64, u64)> = BTreeMap::new();
    for p in points {
        for g in &p.gateways {
            let entry = gw_sums.entry(g.name.clone()).or_insert((0.0, 0.0, 0));
            entry.0 += g.rtt_ms;
            entry.1 += g.loss_pct;
            entry.2 += 1;
        }
    }
    let gateways = gw_sums
        .into_iter()
        .map(|(name, (rtt, loss, count))| {
            let c = count.max(1) as f64;
            GatewayHistoryPoint {
                name,
                rtt_ms: round2(rtt / c),
                loss_pct: round2(loss / c),
            }
        })
        .collect();

    HistoryPoint {
        ts_unix_ms: last_ts,
        cpu_total_pct,
        cpu_user_pct,
        cpu_sys_pct,
        cpu_intr_pct,
        mem_used_bytes,
        load_1m,
        interfaces,
        gateways,
    }
}

pub fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use opnsense_shared::SystemSnapshot;

    fn make_tick(ts_unix_ms: i64, cpu: f64) -> TickPayload {
        TickPayload {
            ts_unix_ms,
            system: SystemSnapshot {
                cpu_total_pct: cpu,
                cpu_user_pct: cpu * 0.6,
                cpu_nice_pct: 0.0,
                cpu_sys_pct: cpu * 0.3,
                cpu_intr_pct: cpu * 0.1,
                cpu_idle_pct: (100.0 - cpu).max(0.0),
                load_1m: 0.5,
                load_5m: 0.4,
                load_15m: 0.3,
                mem_total_bytes: 4_000_000_000,
                mem_used_bytes: 1_500_000_000,
                mem_active_bytes: 1_000_000_000,
                mem_wired_bytes: 500_000_000,
                mem_inactive_bytes: 500_000_000,
                mem_free_bytes: 2_000_000_000,
                uptime_secs: 3600,
                wan_ipv4: None,
                wan_ipv6_prefix: None,
            },
            interfaces: vec![],
            gateways: vec![],
        }
    }

    fn make_device(mac: &str, hostname: &str, lease_expiry: Option<i64>) -> DeviceInfo {
        DeviceInfo {
            mac: mac.to_string(),
            ipv4s: vec!["192.168.10.10".into(), "192.168.10.11".into()],
            ipv6s: vec!["fe80::1".into()],
            hostname: Some(hostname.to_string()),
            vendor: Some("Intel".into()),
            iface: "igc0".into(),
            iface_label: "LAN".into(),
            lease_expiry_unix: lease_expiry,
            status: DeviceStatus::Online,
        }
    }

    #[tokio::test]
    async fn pending_rollups_buffered_visible_in_history_and_drained_on_flush() {
        let db = Database::open(":memory:").unwrap();
        let now = now_unix_ms();

        // Seed an older persisted rollup 2 hours ago directly in SQLite
        let persisted_ts = now - 2 * 3_600_000;
        let persisted_point = HistoryPoint::from(&make_tick(persisted_ts, 12.0));
        db.insert_rollup(&persisted_point).unwrap();

        let state = AppState::new("tok".into(), db);

        // Push ticks spaced 10s apart so 3 rollups are created in RAM only
        let t1 = now - 25_000;
        let t2 = now - 15_000;
        let t3 = now - 5_000;
        state.handle_tick(make_tick(t1, 20.0)).await;
        state.handle_tick(make_tick(t2, 30.0)).await;
        state.handle_tick(make_tick(t3, 40.0)).await;

        // Rollups must still be buffered in RAM and NOT yet written to SQLite
        {
            let st = state.inner.read().await;
            assert_eq!(st.pending_rollups.len(), 3);
        }
        assert_eq!(state.db.query_rollups(0).unwrap().len(), 1);

        // /api/history?range=6h and 24h must immediately return BOTH persisted + buffered points
        let (range_6h, res_6h, pts_6h) = state.query_history("6h").await;
        assert_eq!(range_6h, "6h");
        assert_eq!(res_6h, 60);
        assert!(
            pts_6h.len() >= 2,
            "expected persisted + pending buckets in 6h history, got {}",
            pts_6h.len()
        );
        assert_eq!(pts_6h.first().unwrap().ts_unix_ms, persisted_ts);
        assert!(pts_6h.last().unwrap().ts_unix_ms >= t1);

        let (range_24h, res_24h, pts_24h) = state.query_history("24h").await;
        assert_eq!(range_24h, "24h");
        assert_eq!(res_24h, 240);
        assert!(pts_24h.len() >= 2);
        assert!(pts_24h.last().unwrap().ts_unix_ms >= t1);

        // Flush drains pending_rollups cleanly into SQLite
        let stats = state.flush_to_db().await;
        assert_eq!(stats.rollups_flushed, 3);
        {
            let st = state.inner.read().await;
            assert!(st.pending_rollups.is_empty());
        }
        assert_eq!(state.db.query_rollups(0).unwrap().len(), 4);

        // Subsequent flush with no new rollups does 0 rollup writes
        let stats2 = state.flush_to_db().await;
        assert_eq!(stats2.rollups_flushed, 0);

        // Partial <10s bucket is finalized cleanly on shutdown via finalize_rollup_bucket
        state.handle_tick(make_tick(t3 + 2_000, 55.0)).await;
        assert!(state.inner.read().await.pending_rollups.is_empty());
        state.finalize_rollup_bucket().await;
        assert_eq!(state.inner.read().await.pending_rollups.len(), 1);
        let stats3 = state.flush_to_db().await;
        assert_eq!(stats3.rollups_flushed, 1);
        assert!(state.inner.read().await.pending_rollups.is_empty());
        assert_eq!(state.db.query_rollups(0).unwrap().len(), 5);
    }

    #[tokio::test]
    async fn query_rollups_with_pending_deduplicates_and_sorts_by_timestamp() {
        let db = Database::open(":memory:").unwrap();
        let p1 = HistoryPoint::from(&make_tick(10_000, 10.0));
        let p2_old = HistoryPoint::from(&make_tick(20_000, 20.0));
        db.insert_rollups_batch(&[p1, p2_old]).unwrap();

        let state = AppState::new("tok".into(), db);
        {
            let mut st = state.inner.write().await;
            // Overlap at 20_000 with newer value + newer point at 30_000 + out-of-order point at 15_000
            st.pending_rollups
                .push(HistoryPoint::from(&make_tick(30_000, 30.0)));
            st.pending_rollups
                .push(HistoryPoint::from(&make_tick(20_000, 25.0)));
            st.pending_rollups
                .push(HistoryPoint::from(&make_tick(15_000, 15.0)));
        }

        let merged = state.query_rollups_with_pending(0).await;
        let timestamps: Vec<i64> = merged.iter().map(|p| p.ts_unix_ms).collect();
        assert_eq!(timestamps, vec![10_000, 15_000, 20_000, 30_000]);
        assert_eq!(merged[2].cpu_total_pct, 25.0);
    }

    #[tokio::test]
    async fn devices_dirty_check_skips_unchanged_and_persists_meaningful_changes() {
        let db = Database::open(":memory:").unwrap();
        let state = AppState::new("tok".into(), db);

        let dev1 = make_device("aa:bb:cc:dd:ee:01", "router", Some(1_800_000_000));
        let dev2 = make_device("aa:bb:cc:dd:ee:02", "nas", Some(1_800_000_500));

        // 1. First device report marks dirty but does NOT write to SQLite immediately
        state
            .handle_devices(DevicesPayload {
                ts_unix_ms: 1_700_000_000_000,
                devices: vec![dev1.clone(), dev2.clone()],
            })
            .await;
        assert!(state.inner.read().await.devices_dirty);
        assert!(state.db.load_devices().unwrap().1.is_empty());

        // Flush writes them and clears dirty flag
        let stats = state.flush_to_db_at(1_700_000_000_000).await;
        assert!(stats.devices_synced);
        assert!(!state.inner.read().await.devices_dirty);
        assert_eq!(state.db.load_devices().unwrap().1.len(), 2);

        // 2. Identical devices with different lease_expiry_unix, reordered devices, and reordered ipv4s
        let mut dev1_lease_only = dev1.clone();
        dev1_lease_only.lease_expiry_unix = Some(1_800_000_120);
        dev1_lease_only.ipv4s.reverse();
        state
            .handle_devices(DevicesPayload {
                ts_unix_ms: 1_700_000_030_000,
                devices: vec![dev2.clone(), dev1_lease_only],
            })
            .await;
        assert!(
            !state.inner.read().await.devices_dirty,
            "lease-expiry-only or ordering change must not dirty devices"
        );
        let stats2 = state.flush_to_db_at(1_700_000_030_000).await;
        assert!(!stats2.devices_synced);
        // DB timestamp must remain at the first flush timestamp
        assert_eq!(state.db.load_devices().unwrap().0, Some(1_700_000_000_000));

        // 3. Meaningful change (status Online -> Stale and dev2 removed) sets dirty & syncs
        let mut dev1_stale = dev1.clone();
        dev1_stale.status = DeviceStatus::Stale;
        state
            .handle_devices(DevicesPayload {
                ts_unix_ms: 1_700_000_060_000,
                devices: vec![dev1_stale.clone()],
            })
            .await;
        assert!(state.inner.read().await.devices_dirty);
        let stats3 = state.flush_to_db_at(1_700_000_060_000).await;
        assert!(stats3.devices_synced);
        assert!(!state.inner.read().await.devices_dirty);
        let (ts, loaded) = state.db.load_devices().unwrap();
        assert_eq!(ts, Some(1_700_000_060_000));
        assert_eq!(loaded, vec![dev1_stale.clone()]);

        // 4. Restarting AppState from existing DB must NOT mark devices dirty when same devices arrive
        let restarted = AppState::new("tok".into(), state.db.clone());
        restarted
            .handle_devices(DevicesPayload {
                ts_unix_ms: 1_700_000_090_000,
                devices: vec![dev1_stale],
            })
            .await;
        assert!(!restarted.inner.read().await.devices_dirty);
    }

    #[tokio::test]
    async fn flush_prunes_and_checkpoints_at_most_once_per_hour() {
        let db = Database::open(":memory:").unwrap();
        let now = 2_000_000_000_000_i64;
        let old_ts = now - 8 * 86_400 * 1000;

        db.insert_rollup(&HistoryPoint::from(&make_tick(old_ts, 10.0)))
            .unwrap();
        let state = AppState::new("tok".into(), db);

        // First flush runs hourly prune + WAL checkpoint
        let s1 = state.flush_to_db_at(now).await;
        assert_eq!(s1.pruned_rollups, Some(1));
        assert!(s1.checkpointed);

        // Insert another old row and flush 10 minutes later -> must NOT prune or checkpoint
        state
            .db
            .insert_rollup(&HistoryPoint::from(&make_tick(old_ts + 1000, 11.0)))
            .unwrap();
        let s2 = state.flush_to_db_at(now + 600_000).await;
        assert_eq!(s2.pruned_rollups, None);
        assert!(!s2.checkpointed);
        assert_eq!(state.db.query_rollups(0).unwrap().len(), 1);

        // Flush at +1 hour -> runs prune + WAL checkpoint again
        let s3 = state.flush_to_db_at(now + PRUNE_INTERVAL_MS).await;
        assert_eq!(s3.pruned_rollups, Some(1));
        assert!(s3.checkpointed);
        assert!(state.db.query_rollups(0).unwrap().is_empty());
    }
}
