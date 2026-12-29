use std::collections::{BTreeMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use opnsense_shared::{
    DeviceInfo, DevicesPayload, GatewayHistoryPoint, HelloPayload, HistoryPoint,
    InterfaceHistoryPoint, LiveFrame, TickPayload,
};
use tokio::sync::{broadcast, RwLock};

use crate::db::Database;

pub const RING_CAPACITY: usize = 3600;
const ROLLUP_INTERVAL_MS: i64 = 10_000;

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
    rollup_bucket: Vec<HistoryPoint>,
    last_rollup_ts_ms: Option<i64>,
}

pub struct AppState {
    pub token: String,
    pub db: Database,
    pub inner: RwLock<InnerState>,
    pub live_tx: broadcast::Sender<LiveFrame>,
    conn_counter: AtomicU64,
}

impl AppState {
    pub fn new(token: String, db: Database) -> Arc<Self> {
        let (live_tx, _) = broadcast::channel(128);
        let mut inner = InnerState::default();
        if let Ok((ts, devs)) = db.load_devices() {
            inner.devices_ts_unix_ms = ts;
            inner.devices = devs;
        }
        Arc::new(Self {
            token,
            db,
            inner: RwLock::new(inner),
            live_tx,
            conn_counter: AtomicU64::new(1),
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

        let rollup_to_persist = {
            let mut st = self.inner.write().await;
            st.latest_tick = Some(tick.clone());
            st.last_tick_received_ms = Some(now_ms);
            if st.ring.len() >= RING_CAPACITY {
                st.ring.pop_front();
            }
            st.ring.push_back(point.clone());

            st.rollup_bucket.push(point);
            let should_flush = match st.last_rollup_ts_ms {
                None => true,
                Some(last) => tick.ts_unix_ms.saturating_sub(last) >= ROLLUP_INTERVAL_MS,
            };

            if should_flush && !st.rollup_bucket.is_empty() {
                let avg = average_points(&st.rollup_bucket);
                st.rollup_bucket.clear();
                st.last_rollup_ts_ms = Some(tick.ts_unix_ms);
                Some(avg)
            } else {
                None
            }
        };

        let _ = self.live_tx.send(LiveFrame::Tick(tick));

        if let Some(rollup) = rollup_to_persist {
            let db = self.db.clone();
            let prune_now = now_ms;
            let _ = tokio::task::spawn_blocking(move || {
                if let Err(err) = db.insert_rollup(&rollup) {
                    tracing::warn!(error = %err, "failed to insert 10s rollup");
                }
                let _ = db.prune_old_rollups(prune_now);
            })
            .await;
        }
    }

    pub async fn handle_devices(&self, payload: DevicesPayload) {
        {
            let mut st = self.inner.write().await;
            st.devices = payload.devices.clone();
            st.devices_ts_unix_ms = Some(payload.ts_unix_ms);
        }

        let _ = self.live_tx.send(LiveFrame::Devices(payload.clone()));

        let db = self.db.clone();
        let _ = tokio::task::spawn_blocking(move || {
            if let Err(err) = db.replace_devices(payload.ts_unix_ms, &payload.devices) {
                tracing::warn!(error = %err, "failed to persist devices");
            }
        })
        .await;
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
                let db = self.db.clone();
                let raw = tokio::task::spawn_blocking(move || db.query_rollups(since))
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or_default();
                ("6h".to_string(), 60, downsample_points(&raw, 60_000))
            }
            "24h" => {
                let since = now_ms - 24 * 3_600_000;
                let db = self.db.clone();
                let raw = tokio::task::spawn_blocking(move || db.query_rollups(since))
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or_default();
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
