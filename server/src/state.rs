use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::net::IpAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use opnsense_shared::crypto::{decrypt_secret, encrypt_secret};
use opnsense_shared::noise::{
    decode_key_b64, encode_key_b64, pubkey_fingerprint, HandshakeMeta, StaticKeypair,
    NOISE_PATTERN,
};
use opnsense_shared::ubus::{
    extract_url_host, normalize_ubus_url, resolve_ap_uplinks, UbusClient,
};
use opnsense_shared::{
    AccessPointView, ActiveConnection, AdoptedAgentInfo, ApStationInfo, ApTelemetryPayload,
    ApTelemetrySnapshot, ClientHistoryPoint, ClientHistoryResponse, ClientTrafficLiveEntry,
    ClientTrafficLivePayload, ClientTrafficPayload, CreateApRequest, DeviceInfo, DeviceStatus,
    DevicesPayload, DnsQueryEvent, GatewayHistoryPoint, HelloPayload, HistoryPoint,
    InterfaceHistoryPoint, LiveFrame, OpenWrtApConfig, PendingAgentInfo, ServerEnvelope,
    TestApHttpRequest, TestApResponsePayload, TestApResult, TestApRpcRequest, TickPayload,
    TopologyApNode, TopologyClientNode, TopologyGateway, TopologyResponse, TransportStatus,
    UpdateApRequest,
};
use tokio::sync::{broadcast, mpsc, oneshot, watch, Mutex, RwLock};

use crate::db::{AdoptedAgentRow, ClientTrafficRollupRow, Database, OpenWrtApRow};
use crate::identity::NoiseIdentity;

pub const RING_CAPACITY: usize = 3600;
pub const SPARKLINE_CAPACITY: usize = 30;
pub const CLIENT_DNS_CAPACITY: usize = 250;
pub const GLOBAL_DNS_CAPACITY: usize = 1000;
const MAX_PENDING_AGENTS: usize = 64;
const CLIENT_LIVE_RING_CAPACITY: usize = 450;
const CLIENT_ROLLUP_BUCKET_MS: i64 = 60_000;
const TWENTY_FOUR_HOURS_MS: i64 = 86_400_000;
const ROLLUP_INTERVAL_MS: i64 = 10_000;
const PRUNE_INTERVAL_MS: i64 = 3_600_000;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct FlushStats {
    pub rollups_flushed: usize,
    pub client_rollups_flushed: usize,
    pub devices_synced: bool,
    pub pruned_rollups: Option<usize>,
    pub pruned_client_rollups: Option<usize>,
    pub checkpointed: bool,
}

#[derive(Debug, Default, Clone)]
pub struct ClientLiveState {
    pub rx_bps: f64,
    pub tx_bps: f64,
    pub active_flows: u32,
    pub history_rx: VecDeque<f64>,
    pub history_tx: VecDeque<f64>,
    pub live_points: VecDeque<ClientHistoryPoint>,
    pub total_rx_bytes: u64,
    pub total_tx_bytes: u64,
    pub first_seen_unix_ms: Option<i64>,
    pub last_seen_unix_ms: Option<i64>,
}

#[derive(Debug, Default, Clone)]
pub struct ClientRollupAccum {
    pub rx_bytes: u64,
    pub tx_bytes: u64,
    pub rx_bps_sum: f64,
    pub tx_bps_sum: f64,
    pub count: u32,
}

impl ClientRollupAccum {
    pub fn avg_rx_bps(&self) -> f64 {
        if self.count == 0 {
            0.0
        } else {
            round2(self.rx_bps_sum / (self.count as f64))
        }
    }

    pub fn avg_tx_bps(&self) -> f64 {
        if self.count == 0 {
            0.0
        } else {
            round2(self.tx_bps_sum / (self.count as f64))
        }
    }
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

#[derive(Debug, Clone)]
pub struct AdoptedAgentRecord {
    pub pubkey: String,
    pub fingerprint: String,
    pub hostname: Option<String>,
    pub agent_version: Option<String>,
    pub adopted_at_ms: i64,
    pub last_seen_ms: Option<i64>,
}

#[derive(Default)]
pub struct InnerState {
    pub agent_connected: bool,
    pub active_conn_id: u64,
    pub active_agent_pubkey: Option<String>,
    pub active_agent_cancel: Option<watch::Sender<bool>>,
    pub active_agent_cmd_tx: Option<mpsc::Sender<ServerEnvelope>>,
    pub pending_test_ap: HashMap<String, oneshot::Sender<TestApResult>>,
    pub adopted_agents: BTreeMap<String, AdoptedAgentRecord>,
    pub env_agent_meta: HashMap<String, (Option<String>, Option<String>, i64)>,
    pub pending_agents: BTreeMap<String, PendingAgentInfo>,
    pub openwrt_aps: Vec<OpenWrtApRow>,
    /// Live AP telemetry, radios, mesh peers, and stations strictly in RAM (zero per-poll DB writes).
    pub ap_telemetry: HashMap<String, ApTelemetrySnapshot>,
    pub hello: Option<HelloPayload>,
    pub latest_tick: Option<TickPayload>,
    pub last_tick_received_ms: Option<i64>,
    pub ring: VecDeque<HistoryPoint>,
    pub devices: Vec<DeviceInfo>,
    pub devices_ts_unix_ms: Option<i64>,
    pub pending_rollups: Vec<HistoryPoint>,
    pub devices_dirty: bool,
    pub client_traffic: HashMap<String, ClientLiveState>,
    /// Pure-RAM active PF connections keyed by lowercase MAC (replaced each PF poll).
    pub client_flows: HashMap<String, Vec<ActiveConnection>>,
    /// Pure-RAM per-client DNS ring buffer keyed by lowercase MAC (last 250 queries each).
    pub client_dns: HashMap<String, VecDeque<DnsQueryEvent>>,
    /// Pure-RAM global DNS ring buffer (last 1000 queries across all clients).
    pub global_dns: VecDeque<DnsQueryEvent>,
    pub pending_client_rollups: BTreeMap<(i64, String), ClientRollupAccum>,
    persisted_client_24h_totals: HashMap<String, (u64, u64)>,
    client_seed_totals: HashMap<String, (u64, u64)>,
    flush_all_client_buckets: bool,
    last_persisted_devices: BTreeMap<String, DeviceFingerprint>,
    last_prune_ms: Option<i64>,
    rollup_bucket: Vec<HistoryPoint>,
    last_rollup_ts_ms: Option<i64>,
}

pub struct AppState {
    pub token: String,
    pub(crate) identity: NoiseIdentity,
    pub env_allowed_pubkeys: HashSet<String>,
    pub db: Database,
    pub ubus_client: UbusClient,
    pub inner: RwLock<InnerState>,
    pub live_tx: broadcast::Sender<LiveFrame>,
    conn_counter: AtomicU64,
    dns_seq: AtomicU64,
    rpc_seq: AtomicU64,
    flush_lock: Mutex<()>,
}

impl AppState {
    pub fn new(token: String, db: Database) -> Arc<Self> {
        let kp = StaticKeypair::generate().expect("failed to generate ephemeral Noise keypair");
        Self::new_with_noise(token, db, kp, Vec::new())
    }

    pub fn new_with_noise(
        token: String,
        db: Database,
        server_keypair: StaticKeypair,
        env_allowed_pubkeys: Vec<String>,
    ) -> Arc<Self> {
        Self::new_with_identity(
            token,
            db,
            NoiseIdentity::ready(server_keypair),
            env_allowed_pubkeys,
        )
    }

    pub(crate) fn new_with_identity(
        token: String,
        db: Database,
        identity: NoiseIdentity,
        env_allowed_pubkeys: Vec<String>,
    ) -> Arc<Self> {
        let (live_tx, _) = broadcast::channel(256);
        let mut inner = InnerState::default();

        if let Ok(adopted_rows) = db.load_adopted_agents() {
            for row in adopted_rows {
                inner.adopted_agents.insert(
                    row.pubkey.clone(),
                    AdoptedAgentRecord {
                        pubkey: row.pubkey,
                        fingerprint: row.fingerprint,
                        hostname: row.hostname,
                        agent_version: row.agent_version,
                        adopted_at_ms: row.adopted_at_ms,
                        last_seen_ms: None,
                    },
                );
            }
        }

        if let Ok(ap_rows) = db.load_openwrt_aps() {
            inner.openwrt_aps = ap_rows;
        }

        let mut env_set = HashSet::new();
        for raw in env_allowed_pubkeys {
            match decode_key_b64(&raw) {
                Ok(bytes) => {
                    env_set.insert(encode_key_b64(&bytes));
                }
                Err(err) => {
                    tracing::warn!(error = %err, "ignoring invalid entry in ALLOWED_AGENT_PUBKEYS");
                }
            }
        }

        if let Ok((ts, devs)) = db.load_devices() {
            inner.devices_ts_unix_ms = ts;
            inner.last_persisted_devices = device_fingerprints(&devs);
            for dev in &devs {
                let mac = dev.mac.to_ascii_lowercase();
                let entry = inner.client_traffic.entry(mac).or_default();
                if entry.first_seen_unix_ms.is_none() {
                    entry.first_seen_unix_ms = ts;
                }
                if matches!(dev.status, DeviceStatus::Online) && entry.last_seen_unix_ms.is_none() {
                    entry.last_seen_unix_ms = ts;
                }
            }
            inner.devices = devs;
            inner.devices_dirty = false;
        }
        let since_24h = now_unix_ms().saturating_sub(TWENTY_FOUR_HOURS_MS);
        if let Ok(totals) = db.load_client_24h_totals(since_24h) {
            for (mac, &(rx, tx)) in &totals {
                let entry = inner
                    .client_traffic
                    .entry(mac.to_ascii_lowercase())
                    .or_default();
                entry.total_rx_bytes = rx;
                entry.total_tx_bytes = tx;
            }
            inner.persisted_client_24h_totals = totals;
        }
        Arc::new(Self {
            token,
            identity,
            env_allowed_pubkeys: env_set,
            db,
            ubus_client: UbusClient::new(),
            inner: RwLock::new(inner),
            live_tx,
            conn_counter: AtomicU64::new(1),
            dns_seq: AtomicU64::new(1),
            rpc_seq: AtomicU64::new(1),
            flush_lock: Mutex::new(()),
        })
    }

    pub fn server_keypair(&self) -> Option<&StaticKeypair> {
        self.identity.current()
    }

    fn server_private_key(&self) -> Result<&[u8; 32], String> {
        self.server_keypair()
            .map(StaticKeypair::private_bytes)
            .ok_or_else(|| "Server Noise identity is not initialized".to_string())
    }

    pub fn next_conn_id(&self) -> u64 {
        self.conn_counter.fetch_add(1, Ordering::Relaxed)
    }

    pub async fn is_agent_authorized(&self, pubkey_b64: &str) -> bool {
        if self.env_allowed_pubkeys.contains(pubkey_b64) {
            return true;
        }
        let st = self.inner.read().await;
        st.adopted_agents.contains_key(pubkey_b64)
    }

    pub async fn record_pending_agent(
        &self,
        pubkey_b64: String,
        fingerprint: String,
        meta: &HandshakeMeta,
        remote_addr: Option<String>,
    ) {
        let now_ms = now_unix_ms();
        let transport = {
            let mut st = self.inner.write().await;
            if self.env_allowed_pubkeys.contains(&pubkey_b64)
                || st.adopted_agents.contains_key(&pubkey_b64)
            {
                return;
            }
            if !st.pending_agents.contains_key(&pubkey_b64)
                && st.pending_agents.len() >= MAX_PENDING_AGENTS
            {
                if let Some(oldest_key) = st
                    .pending_agents
                    .iter()
                    .min_by_key(|(_, info)| info.last_seen_ms)
                    .map(|(k, _)| k.clone())
                {
                    st.pending_agents.remove(&oldest_key);
                }
            }
            st.pending_agents
                .entry(pubkey_b64.clone())
                .and_modify(|existing| {
                    existing.last_seen_ms = now_ms;
                    if meta.hostname.is_some() {
                        existing.hostname = meta.hostname.clone();
                    }
                    if meta.agent_version.is_some() {
                        existing.agent_version = meta.agent_version.clone();
                    }
                    if remote_addr.is_some() {
                        existing.remote_addr = remote_addr.clone();
                    }
                })
                .or_insert_with(|| PendingAgentInfo {
                    pubkey: pubkey_b64,
                    fingerprint,
                    hostname: meta.hostname.clone(),
                    agent_version: meta.agent_version.clone(),
                    remote_addr,
                    first_seen_ms: now_ms,
                    last_seen_ms: now_ms,
                });
            self.build_transport_status(&st)
        };
        let _ = self.live_tx.send(LiveFrame::TransportStatus(transport));
    }

    pub async fn adopt_agent(
        &self,
        raw_pubkey: &str,
        hostname_override: Option<String>,
    ) -> Result<TransportStatus, String> {
        let bytes = decode_key_b64(raw_pubkey).map_err(|e| e.to_string())?;
        let canonical = encode_key_b64(&bytes);
        let fp = pubkey_fingerprint(&bytes);
        let now_ms = now_unix_ms();

        let (hostname, agent_version) = {
            let st = self.inner.read().await;
            let pending = st.pending_agents.get(&canonical);
            let existing = st.adopted_agents.get(&canonical);
            let hostname = hostname_override
                .filter(|s| !s.trim().is_empty())
                .or_else(|| pending.and_then(|p| p.hostname.clone()))
                .or_else(|| existing.and_then(|e| e.hostname.clone()));
            let agent_version = pending
                .and_then(|p| p.agent_version.clone())
                .or_else(|| existing.and_then(|e| e.agent_version.clone()));
            (hostname, agent_version)
        };

        let row = AdoptedAgentRow {
            pubkey: canonical.clone(),
            fingerprint: fp.clone(),
            hostname: hostname.clone(),
            agent_version: agent_version.clone(),
            adopted_at_ms: now_ms,
        };

        let db = self.db.clone();
        let row_for_db = row.clone();
        tokio::task::spawn_blocking(move || db.upsert_adopted_agent(&row_for_db))
            .await
            .map_err(|e| format!("adoption task failed: {e}"))?
            .map_err(|e| format!("failed to persist adopted agent: {e}"))?;

        let transport = {
            let mut st = self.inner.write().await;
            st.pending_agents.remove(&canonical);
            let prev_last_seen = st
                .adopted_agents
                .get(&canonical)
                .and_then(|r| r.last_seen_ms);
            st.adopted_agents.insert(
                canonical,
                AdoptedAgentRecord {
                    pubkey: row.pubkey,
                    fingerprint: row.fingerprint,
                    hostname: row.hostname,
                    agent_version: row.agent_version,
                    adopted_at_ms: row.adopted_at_ms,
                    last_seen_ms: prev_last_seen,
                },
            );
            self.build_transport_status(&st)
        };

        let _ = self.live_tx.send(LiveFrame::TransportStatus(transport.clone()));
        Ok(transport)
    }

    pub async fn revoke_agent(&self, raw_pubkey: &str) -> Result<TransportStatus, String> {
        let bytes = decode_key_b64(raw_pubkey).map_err(|e| e.to_string())?;
        let canonical = encode_key_b64(&bytes);

        if self.env_allowed_pubkeys.contains(&canonical) {
            return Err("env_managed: remove key from ALLOWED_AGENT_PUBKEYS to revoke".to_string());
        }

        let db = self.db.clone();
        let key_for_db = canonical.clone();
        tokio::task::spawn_blocking(move || db.delete_adopted_agent(&key_for_db))
            .await
            .map_err(|e| format!("revoke task failed: {e}"))?
            .map_err(|e| format!("failed to delete adopted agent: {e}"))?;

        let (transport, cancel_to_fire) = {
            let mut st = self.inner.write().await;
            st.adopted_agents.remove(&canonical);
            let cancel = if st.active_agent_pubkey.as_deref() == Some(canonical.as_str()) {
                st.active_agent_cancel.take()
            } else {
                None
            };
            (self.build_transport_status(&st), cancel)
        };

        if let Some(tx) = cancel_to_fire {
            let _ = tx.send(true);
        }

        let _ = self.live_tx.send(LiveFrame::TransportStatus(transport.clone()));
        Ok(transport)
    }

    pub async fn dismiss_pending_agent(&self, raw_pubkey: &str) -> TransportStatus {
        let canonical = decode_key_b64(raw_pubkey)
            .map(|b| encode_key_b64(&b))
            .unwrap_or_else(|_| raw_pubkey.trim().to_string());
        let transport = {
            let mut st = self.inner.write().await;
            st.pending_agents.remove(&canonical);
            self.build_transport_status(&st)
        };
        let _ = self.live_tx.send(LiveFrame::TransportStatus(transport.clone()));
        transport
    }

    pub async fn transport_status(&self) -> TransportStatus {
        let st = self.inner.read().await;
        self.build_transport_status(&st)
    }

    fn build_transport_status(&self, st: &InnerState) -> TransportStatus {
        let active_pubkey = if st.agent_connected {
            st.active_agent_pubkey.clone()
        } else {
            None
        };
        let active_fp = active_pubkey
            .as_deref()
            .and_then(|pk| decode_key_b64(pk).ok())
            .map(|bytes| pubkey_fingerprint(&bytes));

        let mut adopted_list = Vec::with_capacity(
            st.adopted_agents.len() + self.env_allowed_pubkeys.len(),
        );

        let mut env_keys: Vec<&String> = self.env_allowed_pubkeys.iter().collect();
        env_keys.sort();
        for pk in env_keys {
            let fp = decode_key_b64(pk)
                .map(|b| pubkey_fingerprint(&b))
                .unwrap_or_else(|_| "invalid".into());
            let (hostname, agent_version, last_seen_ms) = st
                .env_agent_meta
                .get(pk)
                .map(|(h, v, ts)| (h.clone(), v.clone(), Some(*ts)))
                .unwrap_or((None, None, None));
            adopted_list.push(AdoptedAgentInfo {
                pubkey: pk.clone(),
                fingerprint: fp,
                hostname,
                agent_version,
                source: "env".into(),
                adopted_at_ms: 0,
                last_seen_ms,
                connected: active_pubkey.as_deref() == Some(pk.as_str()),
            });
        }

        for rec in st.adopted_agents.values() {
            if self.env_allowed_pubkeys.contains(&rec.pubkey) {
                continue;
            }
            adopted_list.push(AdoptedAgentInfo {
                pubkey: rec.pubkey.clone(),
                fingerprint: rec.fingerprint.clone(),
                hostname: rec.hostname.clone(),
                agent_version: rec.agent_version.clone(),
                source: "adopted".into(),
                adopted_at_ms: rec.adopted_at_ms,
                last_seen_ms: rec.last_seen_ms,
                connected: active_pubkey.as_deref() == Some(rec.pubkey.as_str()),
            });
        }

        let pending_agents: Vec<PendingAgentInfo> = st.pending_agents.values().cloned().collect();
        let keypair = self.server_keypair();

        TransportStatus {
            protocol: NOISE_PATTERN.to_string(),
            encrypted: true,
            server_pubkey: keypair.map(StaticKeypair::pubkey_b64).unwrap_or_default(),
            server_fingerprint: keypair.map(StaticKeypair::fingerprint).unwrap_or_default(),
            active_agent_pubkey: active_pubkey,
            active_agent_fingerprint: active_fp,
            adopted_agents: adopted_list,
            pending_agents,
        }
    }

    pub async fn mark_agent_connected_noise(
        &self,
        conn_id: u64,
        pubkey_b64: String,
        server_public_key: &[u8; 32],
        meta: &HandshakeMeta,
        cancel_tx: watch::Sender<bool>,
        cmd_tx: mpsc::Sender<ServerEnvelope>,
    ) -> bool {
        let now_ms = now_unix_ms();
        let (hello, transport, prev_cancel) = {
            let mut st = self.inner.write().await;
            if self.server_keypair().map(StaticKeypair::public_bytes) != Some(server_public_key) {
                return false;
            }
            let prev_cancel = if st.active_conn_id != conn_id {
                st.active_agent_cancel.take()
            } else {
                None
            };
            st.agent_connected = true;
            st.active_conn_id = conn_id;
            st.active_agent_pubkey = Some(pubkey_b64.clone());
            st.active_agent_cancel = Some(cancel_tx);
            st.active_agent_cmd_tx = Some(cmd_tx);
            st.pending_agents.remove(&pubkey_b64);

            if let Some(rec) = st.adopted_agents.get_mut(&pubkey_b64) {
                rec.last_seen_ms = Some(now_ms);
                if meta.hostname.is_some() {
                    rec.hostname = meta.hostname.clone();
                }
                if meta.agent_version.is_some() {
                    rec.agent_version = meta.agent_version.clone();
                }
            }
            if self.env_allowed_pubkeys.contains(&pubkey_b64) {
                st.env_agent_meta.insert(
                    pubkey_b64,
                    (meta.hostname.clone(), meta.agent_version.clone(), now_ms),
                );
            }
            (st.hello.clone(), self.build_transport_status(&st), prev_cancel)
        };
        if let Some(tx) = prev_cancel {
            let _ = tx.send(true);
        }
        let _ = self.live_tx.send(LiveFrame::AgentStatus {
            connected: true,
            hello,
        });
        let _ = self.live_tx.send(LiveFrame::TransportStatus(transport));
        true
    }

    pub async fn mark_agent_disconnected(&self, conn_id: u64) {
        let now_ms = now_unix_ms();
        let broadcast_data = {
            let mut st = self.inner.write().await;
            if st.active_conn_id == conn_id {
                if let Some(pk) = st.active_agent_pubkey.clone() {
                    if let Some(rec) = st.adopted_agents.get_mut(&pk) {
                        rec.last_seen_ms = Some(now_ms);
                    }
                    if let Some(meta) = st.env_agent_meta.get_mut(&pk) {
                        meta.2 = now_ms;
                    }
                }
                st.agent_connected = false;
                st.active_agent_pubkey = None;
                st.active_agent_cancel = None;
                st.active_agent_cmd_tx = None;
                st.pending_test_ap.clear();
                Some((st.hello.clone(), self.build_transport_status(&st)))
            } else {
                None
            }
        };
        if let Some((hello, transport)) = broadcast_data {
            let _ = self.live_tx.send(LiveFrame::AgentStatus {
                connected: false,
                hello,
            });
            let _ = self.live_tx.send(LiveFrame::TransportStatus(transport));
        }
    }

    pub async fn handle_hello(&self, hello: HelloPayload) {
        let (transport, row_to_persist) = {
            let mut st = self.inner.write().await;
            st.hello = Some(hello.clone());
            let mut row_to_persist = None;
            if let Some(pk) = st.active_agent_pubkey.clone() {
                let now_ms = now_unix_ms();
                if let Some(rec) = st.adopted_agents.get_mut(&pk) {
                    let meta_changed = rec.hostname.as_deref() != Some(hello.hostname.as_str())
                        || rec.agent_version.as_deref() != Some(hello.agent_version.as_str());
                    rec.hostname = Some(hello.hostname.clone());
                    rec.agent_version = Some(hello.agent_version.clone());
                    rec.last_seen_ms = Some(now_ms);
                    if meta_changed {
                        row_to_persist = Some(AdoptedAgentRow {
                            pubkey: rec.pubkey.clone(),
                            fingerprint: rec.fingerprint.clone(),
                            hostname: rec.hostname.clone(),
                            agent_version: rec.agent_version.clone(),
                            adopted_at_ms: rec.adopted_at_ms,
                        });
                    }
                }
                if self.env_allowed_pubkeys.contains(&pk) {
                    st.env_agent_meta.insert(
                        pk,
                        (
                            Some(hello.hostname.clone()),
                            Some(hello.agent_version.clone()),
                            now_ms,
                        ),
                    );
                }
            }
            (self.build_transport_status(&st), row_to_persist)
        };
        if let Some(row) = row_to_persist {
            let db = self.db.clone();
            let _ = tokio::task::spawn_blocking(move || db.upsert_adopted_agent(&row)).await;
        }
        let _ = self.live_tx.send(LiveFrame::AgentStatus {
            connected: true,
            hello: Some(hello),
        });
        let _ = self.live_tx.send(LiveFrame::TransportStatus(transport));
    }

    pub async fn handle_tick(&self, tick: TickPayload) {
        let now_ms = now_unix_ms();
        let point = HistoryPoint::from(&tick);

        {
            let mut st = self.inner.write().await;
            st.latest_tick = Some(tick.clone());
            st.last_tick_received_ms = Some(now_ms);
            if let Some(pk) = st.active_agent_pubkey.clone() {
                if let Some(rec) = st.adopted_agents.get_mut(&pk) {
                    rec.last_seen_ms = Some(now_ms);
                }
                if let Some(meta) = st.env_agent_meta.get_mut(&pk) {
                    meta.2 = now_ms;
                }
            }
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

    pub async fn record_device_presence(&self, conn_id: u64, source: &str, snapshot: &DevicesPayload) {
        if snapshot.presence_complete.is_none() {
            return;
        }
        // Keep a superseded connection from replacing the active collector's checkpoint.
        let st = self.inner.read().await;
        if !st.agent_connected || st.active_conn_id != conn_id {
            return;
        }
        let db = self.db.clone();
        let source = source.to_owned();
        let observations = snapshot.clone();
        match tokio::task::spawn_blocking(move || db.record_presence(&source, &observations)).await {
            Ok(Ok(())) => {}
            Ok(Err(err)) => tracing::warn!(error = %err, "failed to record device presence"),
            Err(err) => tracing::warn!(error = %err, "device presence task failed"),
        }
        drop(st);
    }

    pub async fn handle_devices(&self, payload: DevicesPayload) {
        let (enriched_payload, topo) = {
            let mut st = self.inner.write().await;
            let incoming_fp = device_fingerprints(&payload.devices);
            st.devices_dirty = incoming_fp != st.last_persisted_devices;
            for dev in &payload.devices {
                let mac = dev.mac.to_ascii_lowercase();
                let live = st.client_traffic.entry(mac).or_default();
                if live.first_seen_unix_ms.is_none() {
                    live.first_seen_unix_ms = Some(payload.ts_unix_ms);
                }
                if matches!(dev.status, DeviceStatus::Online) {
                    live.last_seen_unix_ms = Some(payload.ts_unix_ms);
                }
            }
            st.devices = payload.devices;
            st.devices_ts_unix_ms = Some(payload.ts_unix_ms);
            let enriched = DevicesPayload {
                presence_complete: None,
                ts_unix_ms: payload.ts_unix_ms,
                devices: enrich_devices(&st.devices, &st.client_traffic),
            };
            let topo = self.build_topology_locked(&st);
            (enriched, topo)
        };

        let _ = self.live_tx.send(LiveFrame::Devices(enriched_payload));
        let _ = self.live_tx.send(LiveFrame::Topology(topo));
    }

    pub async fn handle_client_traffic(&self, payload: ClientTrafficPayload) {
        let live_entries = {
            let mut st = self.inner.write().await;

            if !payload.seed_totals.is_empty() {
                for seed in payload.seed_totals {
                    let mac = seed.mac.to_ascii_lowercase();
                    st.client_seed_totals
                        .insert(mac.clone(), (seed.total_rx_bytes, seed.total_tx_bytes));
                    recompute_client_24h_total(&mut st, &mac);
                }
            }

            let bucket_ts =
                (payload.ts_unix_ms / CLIENT_ROLLUP_BUCKET_MS) * CLIENT_ROLLUP_BUCKET_MS;
            let live_cutoff_ms = payload.ts_unix_ms.saturating_sub(15 * 60_000);
            let mut entries = Vec::with_capacity(payload.clients.len());

            for sample in payload.clients {
                let mac = sample.mac.to_ascii_lowercase();
                let rx_bps = if sample.rx_bps.is_finite() && sample.rx_bps > 0.0 {
                    round2(sample.rx_bps)
                } else {
                    0.0
                };
                let tx_bps = if sample.tx_bps.is_finite() && sample.tx_bps > 0.0 {
                    round2(sample.tx_bps)
                } else {
                    0.0
                };

                if sample.delta_rx_bytes > 0
                    || sample.delta_tx_bytes > 0
                    || rx_bps > 0.0
                    || tx_bps > 0.0
                {
                    let accum = st
                        .pending_client_rollups
                        .entry((bucket_ts, mac.clone()))
                        .or_default();
                    accum.rx_bytes = accum.rx_bytes.saturating_add(sample.delta_rx_bytes);
                    accum.tx_bytes = accum.tx_bytes.saturating_add(sample.delta_tx_bytes);
                    accum.rx_bps_sum += rx_bps;
                    accum.tx_bps_sum += tx_bps;
                    accum.count = accum.count.saturating_add(1);
                }

                let (total_rx_bytes, total_tx_bytes) = {
                    let live = st.client_traffic.entry(mac.clone()).or_default();
                    live.rx_bps = rx_bps;
                    live.tx_bps = tx_bps;
                    live.active_flows = sample.active_flows;

                    if live.history_rx.len() >= SPARKLINE_CAPACITY {
                        live.history_rx.pop_front();
                    }
                    live.history_rx.push_back(rx_bps);

                    if live.history_tx.len() >= SPARKLINE_CAPACITY {
                        live.history_tx.pop_front();
                    }
                    live.history_tx.push_back(tx_bps);

                    while let Some(front) = live.live_points.front() {
                        if front.ts < live_cutoff_ms || live.live_points.len() >= CLIENT_LIVE_RING_CAPACITY {
                            live.live_points.pop_front();
                        } else {
                            break;
                        }
                    }
                    live.live_points.push_back(ClientHistoryPoint {
                        ts: payload.ts_unix_ms,
                        rx_bps,
                        tx_bps,
                    });

                    live.total_rx_bytes = live.total_rx_bytes.saturating_add(sample.delta_rx_bytes);
                    live.total_tx_bytes = live.total_tx_bytes.saturating_add(sample.delta_tx_bytes);

                    if live.first_seen_unix_ms.is_none() {
                        live.first_seen_unix_ms = Some(payload.ts_unix_ms);
                    }
                    if sample.active_flows > 0
                        || sample.delta_rx_bytes > 0
                        || sample.delta_tx_bytes > 0
                    {
                        live.last_seen_unix_ms = Some(payload.ts_unix_ms);
                    }

                    (live.total_rx_bytes, live.total_tx_bytes)
                };

                entries.push(ClientTrafficLiveEntry {
                    mac,
                    rx_bps,
                    tx_bps,
                    total_rx_bytes,
                    total_tx_bytes,
                    active_flows: sample.active_flows,
                });
            }

            entries
        };

        if !live_entries.is_empty() {
            let _ = self.live_tx.send(LiveFrame::ClientTraffic(ClientTrafficLivePayload {
                ts_unix_ms: payload.ts_unix_ms,
                clients: live_entries,
            }));
        }
    }

    /// Replaces the pure-RAM active connection snapshot per client and broadcasts it live
    /// to connected UI WebSocket subscribers. Zero SQLite writes.
    pub async fn handle_client_flows(&self, mut flows: Vec<ActiveConnection>) {
        let mut by_mac: HashMap<String, Vec<ActiveConnection>> = HashMap::new();
        for flow in &mut flows {
            flow.client_mac = flow.client_mac.trim().to_ascii_lowercase();
            by_mac
                .entry(flow.client_mac.clone())
                .or_default()
                .push(flow.clone());
        }
        for list in by_mac.values_mut() {
            list.sort_by(|a, b| {
                b.rate_bps
                    .total_cmp(&a.rate_bps)
                    .then_with(|| b.total_bytes.cmp(&a.total_bytes))
                    .then_with(|| a.id.cmp(&b.id))
            });
        }

        {
            let mut st = self.inner.write().await;
            st.client_flows = by_mac;
        }

        let _ = self.live_tx.send(LiveFrame::ClientFlows { flows });
    }

    /// Buffers incoming DNS query events purely in RAM (per-client ring of 250, global ring
    /// of 1000), assigns monotonic `seq`, fills missing `client_mac` from the device IP table,
    /// and broadcasts live to UI WebSocket subscribers. Zero SQLite writes.
    pub async fn handle_dns_events(&self, mut events: Vec<DnsQueryEvent>) {
        if events.is_empty() {
            return;
        }

        {
            let mut st = self.inner.write().await;
            let ip_to_mac = build_device_ip_mac_index(&st.devices);

            for ev in &mut events {
                ev.seq = self.dns_seq.fetch_add(1, Ordering::Relaxed);
                ev.client_mac = match ev.client_mac.take() {
                    Some(m) if !m.trim().is_empty() => Some(m.trim().to_ascii_lowercase()),
                    _ => resolve_mac_by_ip(&ip_to_mac, &ev.client_ip),
                };

                if st.global_dns.len() >= GLOBAL_DNS_CAPACITY {
                    st.global_dns.pop_front();
                }
                st.global_dns.push_back(ev.clone());

                if let Some(ref mac) = ev.client_mac {
                    let ring = st.client_dns.entry(mac.clone()).or_default();
                    if ring.len() >= CLIENT_DNS_CAPACITY {
                        ring.pop_front();
                    }
                    ring.push_back(ev.clone());
                }
            }
        }

        let _ = self.live_tx.send(LiveFrame::DnsEvents { events });
    }

    pub async fn get_client_flows(&self, raw_mac: &str) -> (String, Vec<ActiveConnection>) {
        let mac = raw_mac.trim().to_ascii_lowercase();
        let st = self.inner.read().await;
        let flows = st.client_flows.get(&mac).cloned().unwrap_or_default();
        (mac, flows)
    }

    pub async fn get_all_flows(&self) -> Vec<ActiveConnection> {
        let st = self.inner.read().await;
        let mut all: Vec<ActiveConnection> = st
            .client_flows
            .values()
            .flat_map(|v| v.iter().cloned())
            .collect();
        all.sort_by(|a, b| {
            b.rate_bps
                .total_cmp(&a.rate_bps)
                .then_with(|| b.total_bytes.cmp(&a.total_bytes))
                .then_with(|| a.id.cmp(&b.id))
        });
        all
    }

    /// Returns up to `limit` newest DNS query events for `raw_mac` (newest first).
    pub async fn get_client_dns(&self, raw_mac: &str, limit: usize) -> (String, Vec<DnsQueryEvent>) {
        let mac = raw_mac.trim().to_ascii_lowercase();
        let cap = limit.clamp(1, CLIENT_DNS_CAPACITY);
        let st = self.inner.read().await;
        let events = st
            .client_dns
            .get(&mac)
            .map(|ring| ring.iter().rev().take(cap).cloned().collect())
            .unwrap_or_default();
        (mac, events)
    }

    pub async fn enriched_devices(&self) -> (Option<i64>, Vec<DeviceInfo>) {
        let st = self.inner.read().await;
        (
            st.devices_ts_unix_ms,
            enrich_devices(&st.devices, &st.client_traffic),
        )
    }

    /// Finalizes any in-progress partial 10s system rollup bucket and marks active 60s
    /// client traffic buckets ready to flush (called on graceful shutdown).
    pub async fn finalize_rollup_bucket(&self) {
        let mut st = self.inner.write().await;
        if !st.rollup_bucket.is_empty() {
            let avg = average_points(&st.rollup_bucket);
            let ts = avg.ts_unix_ms;
            st.rollup_bucket.clear();
            st.last_rollup_ts_ms = Some(ts);
            st.pending_rollups.push(avg);
        }
        st.flush_all_client_buckets = true;
    }

    /// Flushes buffered 10s system rollups, 60s per-client traffic rollups, changed devices,
    /// and (at most hourly) retention pruning + WAL checkpoint to SQLite in a single batch commit.
    pub async fn flush_to_db(&self) -> FlushStats {
        self.flush_to_db_at(now_unix_ms()).await
    }

    pub async fn flush_to_db_at(&self, now_ms: i64) -> FlushStats {
        let _flush_guard = self.flush_lock.lock().await;

        let current_minute_ts = (now_ms / CLIENT_ROLLUP_BUCKET_MS) * CLIENT_ROLLUP_BUCKET_MS;

        let (rollups, client_keys, client_rollups, devices_to_sync, should_prune) = {
            let st = self.inner.read().await;
            let rollups = st.pending_rollups.clone();

            let mut client_keys = Vec::new();
            let mut client_rollups = Vec::new();
            for ((bucket_ts, mac), accum) in &st.pending_client_rollups {
                if st.flush_all_client_buckets || *bucket_ts < current_minute_ts {
                    client_keys.push((*bucket_ts, mac.clone()));
                    client_rollups.push(ClientTrafficRollupRow {
                        ts: *bucket_ts,
                        mac: mac.clone(),
                        rx_bytes: accum.rx_bytes,
                        tx_bytes: accum.tx_bytes,
                        rx_bps: accum.avg_rx_bps(),
                        tx_bps: accum.avg_tx_bps(),
                    });
                }
            }

            let devices_to_sync = if st.devices_dirty {
                Some((st.devices_ts_unix_ms.unwrap_or(now_ms), st.devices.clone()))
            } else {
                None
            };
            let should_prune = match st.last_prune_ms {
                None => true,
                Some(last) => now_ms.saturating_sub(last) >= PRUNE_INTERVAL_MS,
            };
            (
                rollups,
                client_keys,
                client_rollups,
                devices_to_sync,
                should_prune,
            )
        };

        let rollup_count = rollups.len();
        let client_rollup_count = client_rollups.len();
        if rollup_count == 0
            && client_rollup_count == 0
            && devices_to_sync.is_none()
            && !should_prune
        {
            return FlushStats::default();
        }

        let db = self.db.clone();
        let flushed_devices_fp = devices_to_sync
            .as_ref()
            .map(|(_, devs)| device_fingerprints(devs));
        let since_24h = now_ms.saturating_sub(TWENTY_FOUR_HOURS_MS);

        let db_result = tokio::task::spawn_blocking(move || {
            let mut batch_ok = true;
            let mut rollups_written = 0usize;
            let mut client_rollups_written = 0usize;
            let mut devices_ok = false;

            if !rollups.is_empty() || !client_rollups.is_empty() || devices_to_sync.is_some() {
                let devices_ref = devices_to_sync
                    .as_ref()
                    .map(|(ts, devs)| (*ts, devs.as_slice()));
                match db.flush_telemetry_batch(&rollups, &client_rollups, devices_ref) {
                    Ok(()) => {
                        rollups_written = rollups.len();
                        client_rollups_written = client_rollups.len();
                        devices_ok = devices_to_sync.is_some();
                    }
                    Err(err) => {
                        batch_ok = false;
                        tracing::warn!(
                            error = %err,
                            rollups = rollups.len(),
                            client_rollups = client_rollups.len(),
                            "failed to flush telemetry batch to SQLite"
                        );
                    }
                }
            }

            let mut pruned = None;
            let mut pruned_client = None;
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
                match db.prune_old_client_traffic(now_ms) {
                    Ok(deleted) => {
                        pruned_client = Some(deleted);
                    }
                    Err(err) => {
                        tracing::warn!(error = %err, "failed to prune old client traffic rollups");
                    }
                }
                if let Err(err) = db.prune_presence(now_ms) {
                    tracing::warn!(error = %err, "failed to prune old presence events");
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

            let refreshed_24h = if (batch_ok && client_rollups_written > 0) || should_prune {
                db.load_client_24h_totals(since_24h).ok()
            } else {
                None
            };

            (
                batch_ok,
                rollups_written,
                client_rollups_written,
                devices_ok,
                pruned,
                pruned_client,
                checkpointed,
                refreshed_24h,
            )
        })
        .await;

        let (
            batch_ok,
            rollups_written,
            client_rollups_written,
            devices_ok,
            pruned,
            pruned_client,
            checkpointed,
            refreshed_24h,
        ) = match db_result {
            Ok(res) => res,
            Err(err) => {
                tracing::warn!(error = %err, "DB flush task failed");
                return FlushStats::default();
            }
        };

        {
            let mut st = self.inner.write().await;
            if batch_ok {
                if rollup_count > 0 {
                    let drain_n = rollup_count.min(st.pending_rollups.len());
                    st.pending_rollups.drain(..drain_n);
                }
                if client_rollup_count > 0 {
                    for key in &client_keys {
                        st.pending_client_rollups.remove(key);
                    }
                }
                if st.flush_all_client_buckets {
                    st.flush_all_client_buckets = false;
                }
                if devices_ok {
                    if let Some(fp) = flushed_devices_fp {
                        st.last_persisted_devices = fp;
                        st.devices_dirty =
                            device_fingerprints(&st.devices) != st.last_persisted_devices;
                    }
                }
            }
            if let Some(totals) = refreshed_24h {
                st.persisted_client_24h_totals = totals;
                recompute_all_client_24h_totals(&mut st, since_24h);
            }
            if pruned.is_some() || pruned_client.is_some() || checkpointed {
                st.last_prune_ms = Some(now_ms);
            }
        }

        if rollups_written > 0
            || client_rollups_written > 0
            || devices_ok
            || pruned.unwrap_or(0) > 0
            || pruned_client.unwrap_or(0) > 0
            || checkpointed
        {
            tracing::debug!(
                rollups_flushed = rollups_written,
                client_rollups_flushed = client_rollups_written,
                devices_synced = devices_ok,
                pruned_rollups = ?pruned,
                pruned_client_rollups = ?pruned_client,
                checkpointed,
                "flushed buffered telemetry to SQLite"
            );
        }

        FlushStats {
            rollups_flushed: rollups_written,
            client_rollups_flushed: client_rollups_written,
            devices_synced: devices_ok,
            pruned_rollups: pruned,
            pruned_client_rollups: pruned_client,
            checkpointed,
        }
    }

    /// Merges persisted SQLite 10s rollups (`[since_ms, oldest_ram_ts)`), unflushed RAM rollups
    /// (`[since_ms, oldest_ram_ts)`), and the in-RAM live ring buffer (`[oldest_ram_ts, now]`),
    /// deduplicated and sorted ascending by timestamp.
    async fn query_merged_history(&self, since_ms: i64) -> Vec<HistoryPoint> {
        // Snapshot RAM ring + unflushed pending rollups BEFORE querying SQLite so a concurrent
        // flush (which commits to SQLite before draining pending_rollups) cannot hide points.
        let (oldest_ram_ts, pending_pre_ring, ring_points): (
            Option<i64>,
            Vec<HistoryPoint>,
            Vec<HistoryPoint>,
        ) = {
            let st = self.inner.read().await;
            let oldest_ram_ts = st.ring.front().map(|p| p.ts_unix_ms);
            let ring_points: Vec<HistoryPoint> = st
                .ring
                .iter()
                .filter(|p| p.ts_unix_ms >= since_ms)
                .cloned()
                .collect();
            let pending_pre_ring: Vec<HistoryPoint> = match oldest_ram_ts {
                Some(cutoff) if cutoff <= since_ms => Vec::new(),
                Some(cutoff) => st
                    .pending_rollups
                    .iter()
                    .filter(|p| p.ts_unix_ms >= since_ms && p.ts_unix_ms < cutoff)
                    .cloned()
                    .collect(),
                None => st
                    .pending_rollups
                    .iter()
                    .filter(|p| p.ts_unix_ms >= since_ms)
                    .cloned()
                    .collect(),
            };
            (oldest_ram_ts, pending_pre_ring, ring_points)
        };

        // If the in-RAM live ring buffer already starts at or before since_ms, it has full
        // high-resolution coverage of the entire requested window without hitting SQLite.
        if let Some(cutoff) = oldest_ram_ts {
            if cutoff <= since_ms {
                let mut merged: BTreeMap<i64, HistoryPoint> = BTreeMap::new();
                for p in ring_points {
                    merged.insert(p.ts_unix_ms, p);
                }
                return merged.into_values().collect();
            }
        }

        let db = self.db.clone();
        let persisted = tokio::task::spawn_blocking(move || match oldest_ram_ts {
            Some(cutoff) => db.query_rollups_range(since_ms, cutoff),
            None => db.query_rollups(since_ms),
        })
        .await
        .ok()
        .and_then(|r| r.ok())
        .unwrap_or_default();

        let mut merged: BTreeMap<i64, HistoryPoint> = BTreeMap::new();
        for p in persisted {
            merged.insert(p.ts_unix_ms, p);
        }
        for p in pending_pre_ring {
            merged.insert(p.ts_unix_ms, p);
        }
        for p in ring_points {
            merged.insert(p.ts_unix_ms, p);
        }
        merged.into_values().collect()
    }

    pub async fn snapshot_frame(&self) -> LiveFrame {
        let (_, _, history) = self.query_history("2m").await;
        let st = self.inner.read().await;
        let transport = self.build_transport_status(&st);
        let aps = self.build_ap_views_locked(&st);
        let topology = self.build_topology_locked(&st);

        LiveFrame::Snapshot {
            agent_connected: st.agent_connected,
            hello: st.hello.clone(),
            latest_tick: st.latest_tick.clone(),
            devices: enrich_devices(&st.devices, &st.client_traffic),
            devices_ts_unix_ms: st.devices_ts_unix_ms,
            history,
            transport: Some(transport),
            aps,
            topology: Some(topology),
        }
    }

    // --- OpenWrt Access Point Management & Topology ---

    fn decrypt_ap_configs_locked(&self, st: &InnerState, enabled_only: bool) -> Vec<OpenWrtApConfig> {
        let Ok(private_key) = self.server_private_key() else {
            return Vec::new();
        };
        let mut out = Vec::with_capacity(st.openwrt_aps.len());
        for row in &st.openwrt_aps {
            if enabled_only && !row.enabled {
                continue;
            }
            let password = match decrypt_secret(private_key, &row.password_enc) {
                Ok(p) => p,
                Err(err) => {
                    tracing::warn!(ap_id = %row.id, error = %err, "failed to decrypt OpenWrt AP password");
                    continue;
                }
            };
            out.push(OpenWrtApConfig {
                id: row.id.clone(),
                name: row.name.clone(),
                location: row.location.clone(),
                url: row.url.clone(),
                username: row.username.clone(),
                password,
                uplink_mode: row.uplink_mode.clone(),
                enabled: row.enabled,
            });
        }
        out
    }

    fn ap_configs_metadata_locked(st: &InnerState) -> Vec<OpenWrtApConfig> {
        st.openwrt_aps
            .iter()
            .map(|row| OpenWrtApConfig {
                id: row.id.clone(),
                name: row.name.clone(),
                location: row.location.clone(),
                url: row.url.clone(),
                username: row.username.clone(),
                password: String::new(),
                uplink_mode: row.uplink_mode.clone(),
                enabled: row.enabled,
            })
            .collect()
    }

    pub async fn active_ap_configs_for_agent(&self) -> Vec<OpenWrtApConfig> {
        let st = self.inner.read().await;
        self.decrypt_ap_configs_locked(&st, true)
    }

    pub async fn push_ap_configs_to_agent(&self) {
        let (cmd_tx, aps) = {
            let st = self.inner.read().await;
            (
                st.active_agent_cmd_tx.clone(),
                self.decrypt_ap_configs_locked(&st, true),
            )
        };
        if let Some(tx) = cmd_tx {
            let _ = tx.send(ServerEnvelope::SyncApConfigs { aps }).await;
        }
    }

    fn build_ap_views_locked(&self, st: &InnerState) -> Vec<AccessPointView> {
        let meta_configs = Self::ap_configs_metadata_locked(st);
        let uplinks = resolve_ap_uplinks(&meta_configs, &st.ap_telemetry);

        st.openwrt_aps
            .iter()
            .map(|row| {
                let snap = st.ap_telemetry.get(&row.id);
                let resolved = uplinks.get(&row.id);
                let effective_uplink = resolved
                    .map(|r| r.effective_uplink.clone())
                    .unwrap_or_else(|| "gateway".to_string());
                let detected_uplink = resolved
                    .map(|r| r.detected_uplink.clone())
                    .or_else(|| snap.and_then(|s| s.detected_uplink.clone()));

                AccessPointView {
                    id: row.id.clone(),
                    name: row.name.clone(),
                    location: row.location.clone(),
                    url: row.url.clone(),
                    username: row.username.clone(),
                    uplink_mode: row.uplink_mode.clone(),
                    enabled: row.enabled,
                    created_at: row.created_at,
                    updated_at: row.updated_at,
                    online: row.enabled && snap.is_some_and(|s| s.online),
                    hostname: snap.and_then(|s| s.hostname.clone()),
                    model: snap.and_then(|s| s.model.clone()),
                    firmware: snap.and_then(|s| s.firmware.clone()),
                    uptime_secs: snap.and_then(|s| s.uptime_secs),
                    radios: snap.map(|s| s.radios.clone()).unwrap_or_default(),
                    client_count: snap.map(|s| s.stations.len() as u32).unwrap_or(0),
                    effective_uplink,
                    detected_uplink,
                    last_poll_ts: snap.map(|s| s.polled_at_ms),
                    last_error: snap.and_then(|s| s.last_error.clone()),
                }
            })
            .collect()
    }

    pub async fn list_aps(&self) -> Vec<AccessPointView> {
        let st = self.inner.read().await;
        self.build_ap_views_locked(&st)
    }

    pub async fn create_ap(&self, req: CreateApRequest) -> Result<AccessPointView, String> {
        let name = req.name.trim().to_string();
        if name.is_empty() {
            return Err("AP name is required".to_string());
        }
        let location = req.location.trim().to_string();
        let url_clean = sanitize_ap_base_url(&req.url)?;
        let username = req.username.trim().to_string();
        if username.is_empty() {
            return Err("ubus username is required".to_string());
        }
        if req.password.trim().is_empty() {
            return Err("ubus password is required".to_string());
        }
        let uplink_mode = validate_uplink_mode(&req.uplink_mode, None)?;
        let password_enc = encrypt_secret(self.server_private_key()?, &req.password)?;
        let now_ms = now_unix_ms();
        let id = generate_ap_id(&name);

        let row = OpenWrtApRow {
            id: id.clone(),
            name,
            location,
            url: url_clean,
            username,
            password_enc,
            uplink_mode,
            enabled: req.enabled,
            created_at: now_ms,
            updated_at: now_ms,
        };

        let db = self.db.clone();
        let row_db = row.clone();
        tokio::task::spawn_blocking(move || db.insert_openwrt_ap(&row_db))
            .await
            .map_err(|e| format!("AP create task failed: {e}"))?
            .map_err(|e| format!("failed to persist OpenWrt AP: {e}"))?;

        let (view, all_views, topo) = {
            let mut st = self.inner.write().await;
            st.openwrt_aps.push(row);
            let views = self.build_ap_views_locked(&st);
            let view = views
                .iter()
                .find(|v| v.id == id)
                .cloned()
                .ok_or_else(|| "created AP not found".to_string())?;
            let topo = self.build_topology_locked(&st);
            (view, views, topo)
        };

        self.push_ap_configs_to_agent().await;
        let _ = self.live_tx.send(LiveFrame::Aps { aps: all_views });
        let _ = self.live_tx.send(LiveFrame::Topology(topo));
        Ok(view)
    }

    pub async fn update_ap(
        &self,
        id: &str,
        req: UpdateApRequest,
    ) -> Result<Option<AccessPointView>, String> {
        let name = req.name.trim().to_string();
        if name.is_empty() {
            return Err("AP name is required".to_string());
        }
        let location = req.location.trim().to_string();
        let url_clean = sanitize_ap_base_url(&req.url)?;
        let username = req.username.trim().to_string();
        if username.is_empty() {
            return Err("ubus username is required".to_string());
        }
        let uplink_mode = validate_uplink_mode(&req.uplink_mode, Some(id))?;

        let existing = {
            let st = self.inner.read().await;
            st.openwrt_aps.iter().find(|r| r.id == id).cloned()
        };
        let Some(existing) = existing else {
            return Ok(None);
        };

        let password_enc = match req.password.as_deref() {
            Some(p) if !p.trim().is_empty() => {
                encrypt_secret(self.server_private_key()?, p)?
            }
            _ => existing.password_enc.clone(),
        };

        let updated_row = OpenWrtApRow {
            id: existing.id.clone(),
            name,
            location,
            url: url_clean,
            username,
            password_enc,
            uplink_mode,
            enabled: req.enabled,
            created_at: existing.created_at,
            updated_at: now_unix_ms(),
        };

        let db = self.db.clone();
        let row_db = updated_row.clone();
        tokio::task::spawn_blocking(move || db.update_openwrt_ap(&row_db))
            .await
            .map_err(|e| format!("AP update task failed: {e}"))?
            .map_err(|e| format!("failed to update OpenWrt AP: {e}"))?;

        let (view, all_views, topo) = {
            let mut st = self.inner.write().await;
            if let Some(slot) = st.openwrt_aps.iter_mut().find(|r| r.id == id) {
                *slot = updated_row;
            }
            if !req.enabled {
                st.ap_telemetry.remove(id);
            }
            let views = self.build_ap_views_locked(&st);
            let view = views.iter().find(|v| v.id == id).cloned();
            let topo = self.build_topology_locked(&st);
            (view, views, topo)
        };

        self.push_ap_configs_to_agent().await;
        let _ = self.live_tx.send(LiveFrame::Aps { aps: all_views });
        let _ = self.live_tx.send(LiveFrame::Topology(topo));
        Ok(view)
    }

    pub async fn delete_ap(&self, id: &str) -> Result<bool, String> {
        let db = self.db.clone();
        let id_owned = id.to_string();
        let deleted = tokio::task::spawn_blocking(move || db.delete_openwrt_ap(&id_owned))
            .await
            .map_err(|e| format!("AP delete task failed: {e}"))?
            .map_err(|e| format!("failed to delete OpenWrt AP: {e}"))?;

        if !deleted {
            return Ok(false);
        }

        let target_ref = format!("ap:{id}");
        let mut reset_rows = Vec::new();
        let (all_views, topo) = {
            let mut st = self.inner.write().await;
            st.openwrt_aps.retain(|r| r.id != id);
            st.ap_telemetry.remove(id);
            for row in &mut st.openwrt_aps {
                if row.uplink_mode == target_ref {
                    row.uplink_mode = "auto".to_string();
                    row.updated_at = now_unix_ms();
                    reset_rows.push(row.clone());
                }
            }
            let views = self.build_ap_views_locked(&st);
            let topo = self.build_topology_locked(&st);
            (views, topo)
        };

        if !reset_rows.is_empty() {
            let db = self.db.clone();
            let _ = tokio::task::spawn_blocking(move || {
                for row in &reset_rows {
                    let _ = db.update_openwrt_ap(row);
                }
            })
            .await;
        }

        self.push_ap_configs_to_agent().await;
        let _ = self.live_tx.send(LiveFrame::Aps { aps: all_views });
        let _ = self.live_tx.send(LiveFrame::Topology(topo));
        Ok(true)
    }

    pub async fn test_ap(&self, req: TestApHttpRequest) -> Result<TestApResult, String> {
        let url_clean = sanitize_ap_base_url(&req.url)?;
        let username = req.username.trim().to_string();
        if username.is_empty() {
            return Err("ubus username is required".to_string());
        }

        let password = match req.password.as_deref() {
            Some(p) if !p.trim().is_empty() => p.to_string(),
            _ => {
                let Some(ref ap_id) = req.ap_id else {
                    return Err("ubus password is required".to_string());
                };
                let enc = {
                    let st = self.inner.read().await;
                    st.openwrt_aps
                        .iter()
                        .find(|r| r.id == *ap_id)
                        .map(|r| r.password_enc.clone())
                }
                .ok_or_else(|| "referenced AP not found".to_string())?;
                decrypt_secret(self.server_private_key()?, &enc)?
            }
        };

        // Proxy over encrypted Noise_IK channel to opnsense-agent when connected
        let maybe_rpc = {
            let mut st = self.inner.write().await;
            if let Some(cmd_tx) = st.active_agent_cmd_tx.clone() {
                let seq = self.rpc_seq.fetch_add(1, Ordering::Relaxed);
                let request_id = format!("test-ap-{seq}");
                let (resp_tx, resp_rx) = oneshot::channel();
                st.pending_test_ap.insert(request_id.clone(), resp_tx);
                Some((cmd_tx, request_id, resp_rx))
            } else {
                None
            }
        };

        if let Some((cmd_tx, request_id, resp_rx)) = maybe_rpc {
            let send_res = cmd_tx
                .send(ServerEnvelope::TestApRequest(TestApRpcRequest {
                    request_id: request_id.clone(),
                    url: url_clean.clone(),
                    username: username.clone(),
                    password: password.clone(),
                }))
                .await;
            if send_res.is_ok() {
                match tokio::time::timeout(Duration::from_secs(10), resp_rx).await {
                    Ok(Ok(result)) => return Ok(result),
                    Ok(Err(_)) | Err(_) => {
                        let mut st = self.inner.write().await;
                        st.pending_test_ap.remove(&request_id);
                        tracing::warn!(
                            request_id = %request_id,
                            "TestApRequest via agent timed out or closed; falling back to direct ubus test"
                        );
                    }
                }
            } else {
                let mut st = self.inner.write().await;
                st.pending_test_ap.remove(&request_id);
            }
        }

        // Direct fallback from opnsense-server
        Ok(self.ubus_client.test_ap(&url_clean, &username, &password).await)
    }

    /// Stores incoming OpenWrt AP telemetry purely in RAM (zero SQLite writes) and
    /// broadcasts updated AP views and merged topology to live UI clients.
    pub async fn handle_ap_telemetry(&self, payload: ApTelemetryPayload) {
        let (views, topo) = {
            let mut st = self.inner.write().await;
            let known_ids: HashSet<String> = st.openwrt_aps.iter().map(|r| r.id.clone()).collect();
            for snap in payload.aps {
                if known_ids.contains(&snap.ap_id) {
                    st.ap_telemetry.insert(snap.ap_id.clone(), snap);
                }
            }
            let views = self.build_ap_views_locked(&st);
            let topo = self.build_topology_locked(&st);
            (views, topo)
        };

        let _ = self.live_tx.send(LiveFrame::Aps { aps: views });
        let _ = self.live_tx.send(LiveFrame::Topology(topo));
    }

    pub async fn handle_test_ap_response(&self, resp: TestApResponsePayload) {
        let tx = {
            let mut st = self.inner.write().await;
            st.pending_test_ap.remove(&resp.request_id)
        };
        if let Some(tx) = tx {
            let _ = tx.send(resp.result);
        }
    }

    pub async fn build_topology(&self) -> TopologyResponse {
        let st = self.inner.read().await;
        self.build_topology_locked(&st)
    }

    fn build_topology_locked(&self, st: &InnerState) -> TopologyResponse {
        let now_ms = now_unix_ms();

        // 1. Gateway summary from Hello + WAN interface
        let hostname = st
            .hello
            .as_ref()
            .map(|h| h.hostname.clone())
            .unwrap_or_else(|| "OPNsense".to_string());
        let model = st
            .hello
            .as_ref()
            .map(|h| h.cpu_model.clone())
            .unwrap_or_else(|| "OPNsense".to_string());
        let wan_iface = st.latest_tick.as_ref().and_then(|t| {
            t.interfaces
                .iter()
                .find(|i| i.label.eq_ignore_ascii_case("WAN") || i.iface == "pppoe0")
                .or_else(|| t.interfaces.first())
        });
        let gateway = TopologyGateway {
            hostname,
            model,
            wan_online: wan_iface.map(|w| w.link_up).unwrap_or(st.agent_connected),
            wan_rx_bps: wan_iface.map(|w| w.rx_bps).unwrap_or(0),
            wan_tx_bps: wan_iface.map(|w| w.tx_bps).unwrap_or(0),
        };

        // 2. Resolve AP uplinks & build station MAC index + AP self-identity filter sets
        let enabled_rows: Vec<&OpenWrtApRow> =
            st.openwrt_aps.iter().filter(|r| r.enabled).collect();
        let meta_configs: Vec<OpenWrtApConfig> = enabled_rows
            .iter()
            .map(|row| OpenWrtApConfig {
                id: row.id.clone(),
                name: row.name.clone(),
                location: row.location.clone(),
                url: row.url.clone(),
                username: row.username.clone(),
                password: String::new(),
                uplink_mode: row.uplink_mode.clone(),
                enabled: row.enabled,
            })
            .collect();
        let uplinks = resolve_ap_uplinks(&meta_configs, &st.ap_telemetry);

        let mut ap_self_macs: HashSet<String> = HashSet::new();
        let mut ap_self_ips: HashSet<String> = HashSet::new();
        let mut station_by_mac: HashMap<String, (String, String, ApStationInfo)> = HashMap::new();

        for row in &enabled_rows {
            if let Some(host) = extract_url_host(&row.url) {
                ap_self_ips.insert(host);
            }
            if let Some(snap) = st.ap_telemetry.get(&row.id) {
                for m in &snap.local_macs {
                    ap_self_macs.insert(m.to_ascii_lowercase());
                }
                for radio in &snap.radios {
                    if let Some(ref bssid) = radio.bssid {
                        ap_self_macs.insert(bssid.to_ascii_lowercase());
                    }
                }
                if snap.online {
                    for sta in &snap.stations {
                        let mac = sta.mac.to_ascii_lowercase();
                        // If a roaming client momentarily appears on two APs, prefer freshest (lowest inactive_ms)
                        match station_by_mac.get(&mac) {
                            Some((_, _, existing))
                                if existing.inactive_ms.unwrap_or(u64::MAX)
                                    <= sta.inactive_ms.unwrap_or(u64::MAX) => {}
                            _ => {
                                station_by_mac
                                    .insert(mac, (row.id.clone(), row.name.clone(), sta.clone()));
                            }
                        }
                    }
                }
            }
        }

        // 3. Merge OPNsense devices + live traffic with OpenWrt Wi-Fi stations by MAC
        let enriched = enrich_devices(&st.devices, &st.client_traffic);
        let mut seen_client_macs: HashSet<String> = HashSet::new();
        let mut clients: Vec<TopologyClientNode> = Vec::with_capacity(enriched.len());

        for dev in enriched {
            let mac = dev.mac.to_ascii_lowercase();
            // Exclude paired OpenWrt APs themselves from appearing as duplicate client leaves
            let is_paired_ap = ap_self_macs.contains(&mac)
                || dev
                    .ipv4s
                    .iter()
                    .any(|ip| ap_self_ips.contains(&ip.to_ascii_lowercase()));
            if is_paired_ap {
                continue;
            }
            seen_client_macs.insert(mac.clone());

            let wifi = station_by_mac.get(&mac);
            let (ap_id, ap_name, band, ssid, rssi_dbm, phy_rate_mbps, network) =
                if let Some((aid, aname, sta)) = wifi {
                    let net = if dev.iface_label.eq_ignore_ascii_case("IoT")
                        || sta.network.as_deref().is_some_and(|n| n.eq_ignore_ascii_case("iot"))
                    {
                        "IoT".to_string()
                    } else {
                        dev.iface_label.clone()
                    };
                    let phy = match (sta.rx_rate_mbps, sta.tx_rate_mbps) {
                        (Some(r), Some(t)) => Some(r.max(t)),
                        (Some(r), None) => Some(r),
                        (None, Some(t)) => Some(t),
                        (None, None) => None,
                    };
                    (
                        Some(aid.clone()),
                        Some(aname.clone()),
                        sta.band.clone(),
                        sta.ssid.clone(),
                        sta.rssi_dbm,
                        phy,
                        net,
                    )
                } else {
                    (
                        None,
                        None,
                        "wired".to_string(),
                        None,
                        None,
                        None,
                        dev.iface_label.clone(),
                    )
                };

            let online = matches!(dev.status, DeviceStatus::Online) || wifi.is_some();
            let device_type =
                classify_topology_device_type(dev.hostname.as_deref(), dev.vendor.as_deref(), &network);

            clients.push(TopologyClientNode {
                mac,
                ipv4s: dev.ipv4s,
                hostname: dev.hostname,
                vendor: dev.vendor,
                iface: dev.iface,
                network,
                online,
                rx_bps: dev.rx_bps,
                tx_bps: dev.tx_bps,
                active_flows: dev.active_flows,
                ap_id,
                ap_name,
                band,
                ssid,
                rssi_dbm,
                phy_rate_mbps,
                device_type,
            });
        }

        // Include any Wi-Fi station currently associated on an AP that hasn't entered OPNsense ARP yet
        for (mac, (aid, aname, sta)) in &station_by_mac {
            if seen_client_macs.contains(mac) || ap_self_macs.contains(mac) {
                continue;
            }
            let network = if sta.network.as_deref().is_some_and(|n| n.eq_ignore_ascii_case("iot")) {
                "IoT".to_string()
            } else {
                "LAN".to_string()
            };
            let phy = match (sta.rx_rate_mbps, sta.tx_rate_mbps) {
                (Some(r), Some(t)) => Some(r.max(t)),
                (Some(r), None) => Some(r),
                (None, Some(t)) => Some(t),
                (None, None) => None,
            };
            let device_type = classify_topology_device_type(None, None, &network);
            clients.push(TopologyClientNode {
                mac: mac.clone(),
                ipv4s: Vec::new(),
                hostname: None,
                vendor: None,
                iface: sta.ifname.clone(),
                network,
                online: true,
                rx_bps: 0.0,
                tx_bps: 0.0,
                active_flows: 0,
                ap_id: Some(aid.clone()),
                ap_name: Some(aname.clone()),
                band: sta.band.clone(),
                ssid: sta.ssid.clone(),
                rssi_dbm: sta.rssi_dbm,
                phy_rate_mbps: phy,
                device_type,
            });
        }

        clients.sort_by(|a, b| {
            b.online
                .cmp(&a.online)
                .then_with(|| (b.rx_bps + b.tx_bps).total_cmp(&(a.rx_bps + a.tx_bps)))
                .then_with(|| a.mac.cmp(&b.mac))
        });

        // 4. Build TopologyApNode list with direct + downstream mesh subtree traffic rollups
        let mut direct_stats: HashMap<String, (u32, f64, f64)> = HashMap::new();
        for c in &clients {
            if let Some(ref aid) = c.ap_id {
                let entry = direct_stats.entry(aid.clone()).or_insert((0, 0.0, 0.0));
                if c.online {
                    entry.0 += 1;
                }
                entry.1 += c.rx_bps;
                entry.2 += c.tx_bps;
            }
        }

        // Propagate child mesh AP traffic upward to parent APs (acyclic via resolve_ap_uplinks)
        let mut subtree_rates: HashMap<String, (f64, f64)> = enabled_rows
            .iter()
            .map(|r| {
                let (_, rx, tx) = direct_stats.get(&r.id).copied().unwrap_or((0, 0.0, 0.0));
                (r.id.clone(), (rx, tx))
            })
            .collect();

        for row in &enabled_rows {
            let (_, rx, tx) = direct_stats.get(&row.id).copied().unwrap_or((0, 0.0, 0.0));
            if rx == 0.0 && tx == 0.0 {
                continue;
            }
            let mut cur_id = row.id.clone();
            let mut hops = 0usize;
            while hops < enabled_rows.len() {
                hops += 1;
                let Some(parent) = uplinks
                    .get(&cur_id)
                    .and_then(|u| u.effective_uplink.strip_prefix("ap:"))
                else {
                    break;
                };
                if let Some(acc) = subtree_rates.get_mut(parent) {
                    acc.0 += rx;
                    acc.1 += tx;
                }
                cur_id = parent.to_string();
            }
        }

        let aps: Vec<TopologyApNode> = enabled_rows
            .iter()
            .map(|row| {
                let snap = st.ap_telemetry.get(&row.id);
                let resolved = uplinks.get(&row.id);
                let parent_id = resolved
                    .map(|r| r.effective_uplink.clone())
                    .unwrap_or_else(|| "gateway".to_string());
                let is_mesh_backhaul = resolved.is_some_and(|r| r.is_mesh_backhaul);
                let mesh_rssi_dbm = resolved.and_then(|r| r.mesh_rssi_dbm);
                let (direct_count, _, _) =
                    direct_stats.get(&row.id).copied().unwrap_or((0, 0.0, 0.0));
                let (rx_bps, tx_bps) = subtree_rates.get(&row.id).copied().unwrap_or((0.0, 0.0));

                TopologyApNode {
                    id: row.id.clone(),
                    name: row.name.clone(),
                    location: row.location.clone(),
                    url: row.url.clone(),
                    online: snap.is_some_and(|s| s.online),
                    model: snap.and_then(|s| s.model.clone()),
                    firmware: snap.and_then(|s| s.firmware.clone()),
                    uplink_mode: row.uplink_mode.clone(),
                    parent_id,
                    is_mesh_backhaul,
                    mesh_rssi_dbm,
                    radios: snap.map(|s| s.radios.clone()).unwrap_or_default(),
                    client_count: direct_count,
                    rx_bps: round2(rx_bps),
                    tx_bps: round2(tx_bps),
                }
            })
            .collect();

        TopologyResponse {
            ts_unix_ms: now_ms,
            gateway,
            aps,
            clients,
        }
    }

    pub async fn query_client_history(&self, raw_mac: &str, range: &str) -> ClientHistoryResponse {
        let mac = raw_mac.trim().to_ascii_lowercase();
        let now_ms = now_unix_ms();
        let (canonical_range, window_ms, bucket_ms) = match range {
            "15m" => ("15m", 15 * 60_000_i64, 5_000_i64),
            "1h" => ("1h", 3_600_000_i64, 60_000_i64),
            "6h" => ("6h", 6 * 3_600_000_i64, 300_000_i64),
            "24h" => ("24h", 24 * 3_600_000_i64, 900_000_i64),
            _ => ("1h", 3_600_000_i64, 60_000_i64),
        };
        let since_ms = now_ms.saturating_sub(window_ms);

        // Snapshot pending RAM rollups + 15m live points BEFORE querying SQLite (race-free).
        let (pending_rows, live_points, seed_totals) = {
            let st = self.inner.read().await;
            let pending_rows: Vec<ClientTrafficRollupRow> = st
                .pending_client_rollups
                .iter()
                .filter(|((ts, m), _)| *ts >= since_ms && m == &mac)
                .map(|((ts, m), accum)| ClientTrafficRollupRow {
                    ts: *ts,
                    mac: m.clone(),
                    rx_bytes: accum.rx_bytes,
                    tx_bytes: accum.tx_bytes,
                    rx_bps: accum.avg_rx_bps(),
                    tx_bps: accum.avg_tx_bps(),
                })
                .collect();
            let live_points: Vec<ClientHistoryPoint> = st
                .client_traffic
                .get(&mac)
                .map(|live| {
                    live.live_points
                        .iter()
                        .filter(|p| p.ts >= since_ms)
                        .cloned()
                        .collect()
                })
                .unwrap_or_default();
            let seed_totals = st.client_seed_totals.get(&mac).copied();
            (pending_rows, live_points, seed_totals)
        };

        let db = self.db.clone();
        let mac_query = mac.clone();
        let persisted_rows = tokio::task::spawn_blocking(move || {
            db.query_client_traffic_rollups(&mac_query, since_ms)
        })
        .await
        .ok()
        .and_then(|r| r.ok())
        .unwrap_or_default();

        // Merge persisted SQLite rows + unflushed RAM buckets by 60s bucket timestamp
        let mut merged_buckets: BTreeMap<i64, ClientTrafficRollupRow> = BTreeMap::new();
        for row in persisted_rows {
            merged_buckets.insert(row.ts, row);
        }
        for row in pending_rows {
            merged_buckets
                .entry(row.ts)
                .and_modify(|existing| {
                    // Only combine if the same minute was partially flushed before restart;
                    // for identical pending/persisted snapshot during concurrent flush, max prevents double-count.
                    existing.rx_bytes = existing.rx_bytes.max(row.rx_bytes);
                    existing.tx_bytes = existing.tx_bytes.max(row.tx_bytes);
                    existing.rx_bps = row.rx_bps;
                    existing.tx_bps = row.tx_bps;
                })
                .or_insert(row);
        }

        let mut total_rx_bytes: u64 = 0;
        let mut total_tx_bytes: u64 = 0;
        for row in merged_buckets.values() {
            total_rx_bytes = total_rx_bytes.saturating_add(row.rx_bytes);
            total_tx_bytes = total_tx_bytes.saturating_add(row.tx_bytes);
        }
        if canonical_range == "24h" {
            if let Some((seed_rx, seed_tx)) = seed_totals {
                total_rx_bytes = total_rx_bytes.saturating_add(seed_rx);
                total_tx_bytes = total_tx_bytes.saturating_add(seed_tx);
            }
        }

        let points = if canonical_range == "15m" && !live_points.is_empty() {
            let earliest_live_ts = live_points.first().map(|p| p.ts).unwrap_or(now_ms);
            let mut combined: Vec<ClientHistoryPoint> = merged_buckets
                .values()
                .filter(|r| r.ts + CLIENT_ROLLUP_BUCKET_MS <= earliest_live_ts)
                .map(|r| ClientHistoryPoint {
                    ts: r.ts,
                    rx_bps: r.rx_bps,
                    tx_bps: r.tx_bps,
                })
                .collect();
            combined.extend(downsample_client_points(&live_points, bucket_ms));
            combined
        } else {
            let raw_points: Vec<ClientHistoryPoint> = merged_buckets
                .values()
                .map(|r| ClientHistoryPoint {
                    ts: r.ts,
                    rx_bps: r.rx_bps,
                    tx_bps: r.tx_bps,
                })
                .collect();
            downsample_client_points(&raw_points, bucket_ms)
        };

        ClientHistoryResponse {
            mac,
            range: canonical_range.to_string(),
            total_rx_bytes,
            total_tx_bytes,
            points,
        }
    }

    pub async fn query_history(&self, range: &str) -> (String, u64, Vec<HistoryPoint>) {
        self.query_history_at(range, now_unix_ms()).await
    }

    pub async fn query_history_at(
        &self,
        range: &str,
        now_ms: i64,
    ) -> (String, u64, Vec<HistoryPoint>) {
        let (canonical, window_ms, resolution_secs, bucket_ms) = match range {
            "2m" => ("2m", 120_000_i64, 1_u64, 1_000_i64),
            "15m" => ("15m", 900_000_i64, 5_u64, 5_000_i64),
            "1h" => ("1h", 3_600_000_i64, 20_u64, 20_000_i64),
            "6h" => ("6h", 6 * 3_600_000_i64, 60_u64, 60_000_i64),
            "24h" => ("24h", 24 * 3_600_000_i64, 240_u64, 240_000_i64),
            _ => ("2m", 120_000_i64, 1_u64, 1_000_i64),
        };
        let since = now_ms.saturating_sub(window_ms);
        let raw = self.query_merged_history(since).await;
        (
            canonical.to_string(),
            resolution_secs,
            downsample_points(&raw, bucket_ms),
        )
    }
}

pub fn downsample_client_points(
    points: &[ClientHistoryPoint],
    bucket_ms: i64,
) -> Vec<ClientHistoryPoint> {
    if points.is_empty() || bucket_ms <= 0 {
        return points.to_vec();
    }
    let mut buckets: BTreeMap<i64, (f64, f64, u32)> = BTreeMap::new();
    for p in points {
        let key = (p.ts / bucket_ms) * bucket_ms;
        let entry = buckets.entry(key).or_insert((0.0, 0.0, 0));
        entry.0 += p.rx_bps;
        entry.1 += p.tx_bps;
        entry.2 += 1;
    }
    buckets
        .into_iter()
        .map(|(ts, (rx_sum, tx_sum, count))| {
            let c = count.max(1) as f64;
            ClientHistoryPoint {
                ts,
                rx_bps: round2(rx_sum / c),
                tx_bps: round2(tx_sum / c),
            }
        })
        .collect()
}

fn enrich_devices(
    devices: &[DeviceInfo],
    client_traffic: &HashMap<String, ClientLiveState>,
) -> Vec<DeviceInfo> {
    devices
        .iter()
        .map(|dev| {
            let mut out = dev.clone();
            let mac = dev.mac.to_ascii_lowercase();
            if let Some(live) = client_traffic.get(&mac) {
                out.rx_bps = live.rx_bps;
                out.tx_bps = live.tx_bps;
                out.total_rx_bytes = live.total_rx_bytes;
                out.total_tx_bytes = live.total_tx_bytes;
                out.active_flows = live.active_flows;
                out.history_rx = live.history_rx.iter().copied().collect();
                out.history_tx = live.history_tx.iter().copied().collect();
                out.first_seen_unix_ms = live.first_seen_unix_ms;
                out.last_seen_unix_ms = live.last_seen_unix_ms;
            }
            out
        })
        .collect()
}

fn recompute_client_24h_total(st: &mut InnerState, mac: &str) {
    let since_24h = now_unix_ms().saturating_sub(TWENTY_FOUR_HOURS_MS);
    let (mut rx, mut tx) = st
        .persisted_client_24h_totals
        .get(mac)
        .copied()
        .unwrap_or((0, 0));
    if let Some(&(seed_rx, seed_tx)) = st.client_seed_totals.get(mac) {
        rx = rx.saturating_add(seed_rx);
        tx = tx.saturating_add(seed_tx);
    }
    for ((ts, m), accum) in &st.pending_client_rollups {
        if *ts >= since_24h && m == mac {
            rx = rx.saturating_add(accum.rx_bytes);
            tx = tx.saturating_add(accum.tx_bytes);
        }
    }
    let live = st.client_traffic.entry(mac.to_string()).or_default();
    live.total_rx_bytes = rx;
    live.total_tx_bytes = tx;
}

fn recompute_all_client_24h_totals(st: &mut InnerState, since_24h: i64) {
    let mut totals: HashMap<String, (u64, u64)> = st.persisted_client_24h_totals.clone();
    for (mac, &(seed_rx, seed_tx)) in &st.client_seed_totals {
        let e = totals.entry(mac.clone()).or_insert((0, 0));
        e.0 = e.0.saturating_add(seed_rx);
        e.1 = e.1.saturating_add(seed_tx);
    }
    for ((ts, mac), accum) in &st.pending_client_rollups {
        if *ts >= since_24h {
            let e = totals.entry(mac.clone()).or_insert((0, 0));
            e.0 = e.0.saturating_add(accum.rx_bytes);
            e.1 = e.1.saturating_add(accum.tx_bytes);
        }
    }
    for (mac, live) in &mut st.client_traffic {
        let (rx, tx) = totals.get(mac).copied().unwrap_or((0, 0));
        live.total_rx_bytes = rx;
        live.total_tx_bytes = tx;
    }
    for (mac, (rx, tx)) in totals {
        let live = st.client_traffic.entry(mac).or_default();
        live.total_rx_bytes = rx;
        live.total_tx_bytes = tx;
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

fn build_device_ip_mac_index(devices: &[DeviceInfo]) -> (HashMap<IpAddr, String>, HashMap<String, String>) {
    let mut by_addr = HashMap::with_capacity(devices.len() * 2);
    let mut by_str = HashMap::with_capacity(devices.len() * 2);
    for dev in devices {
        let mac = dev.mac.to_ascii_lowercase();
        for ip_str in dev.ipv4s.iter().chain(dev.ipv6s.iter()) {
            let clean = ip_str.split('%').next().unwrap_or(ip_str).trim();
            if clean.is_empty() {
                continue;
            }
            by_str.insert(clean.to_ascii_lowercase(), mac.clone());
            if let Ok(ip) = clean.parse::<IpAddr>() {
                by_addr.insert(ip, mac.clone());
            }
        }
    }
    (by_addr, by_str)
}

fn resolve_mac_by_ip(
    index: &(HashMap<IpAddr, String>, HashMap<String, String>),
    raw_ip: &str,
) -> Option<String> {
    let clean = raw_ip.split('%').next().unwrap_or(raw_ip).trim();
    if let Ok(ip) = clean.parse::<IpAddr>() {
        if let Some(mac) = index.0.get(&ip) {
            return Some(mac.clone());
        }
    }
    index.1.get(&clean.to_ascii_lowercase()).cloned()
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

fn sanitize_ap_base_url(raw: &str) -> Result<String, String> {
    let normalized = normalize_ubus_url(raw)?;
    Ok(normalized
        .strip_suffix("/ubus")
        .unwrap_or(&normalized)
        .to_string())
}

fn validate_uplink_mode(raw: &str, self_id: Option<&str>) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "auto" {
        return Ok("auto".to_string());
    }
    if trimmed == "gateway" {
        return Ok("gateway".to_string());
    }
    if let Some(parent_id) = trimmed.strip_prefix("ap:") {
        if parent_id.is_empty() {
            return Err("uplink_mode ap:<id> requires a parent AP id".to_string());
        }
        if self_id == Some(parent_id) {
            return Err("AP cannot use itself as uplink parent".to_string());
        }
        return Ok(trimmed.to_string());
    }
    Err("uplink_mode must be 'auto', 'gateway', or 'ap:<id>'".to_string())
}

fn generate_ap_id(name: &str) -> String {
    let slug: String = name
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect::<String>()
        .split('-')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let prefix = if slug.is_empty() {
        "ap".to_string()
    } else {
        slug.chars().take(20).collect()
    };
    let suffix = opnsense_shared::crypto::random_hex_suffix();
    format!("{prefix}-{suffix}")
}

pub fn classify_topology_device_type(
    hostname: Option<&str>,
    vendor: Option<&str>,
    network: &str,
) -> String {
    let hay = format!(
        "{} {} {}",
        hostname.unwrap_or(""),
        vendor.unwrap_or(""),
        network
    )
    .to_ascii_lowercase();
    let net_up = network.to_ascii_uppercase();

    if hay.contains("macbook")
        || hay.contains("mbp")
        || hay.contains("mba")
        || hay.contains("mac-mini")
        || hay.contains("macmini")
        || hay.contains("studio-mac")
        || hay.contains("imac")
        || hay.contains("ipad")
        || hay.contains("iphone")
        || hay.contains("watch")
        || hay.contains("pixel")
        || hay.contains("galaxy")
        || hay.contains("phone")
        || hay.contains("laptop")
        || hay.contains("thinkpad")
        || hay.contains("workstation")
        || hay.contains("desktop")
        || hay.contains("windows")
    {
        return "personal".to_string();
    }
    if hay.contains("apple-tv")
        || hay.contains("appletv")
        || hay.contains("homepod")
        || hay.contains("ps5")
        || hay.contains("playstation")
        || hay.contains("xbox")
        || hay.contains("nintendo")
        || hay.contains("tv")
        || hay.contains("bravia")
        || hay.contains("roku")
        || hay.contains("chromecast")
        || hay.contains("projector")
        || hay.contains("speaker")
        || hay.contains("sonos")
    {
        return "media".to_string();
    }
    if net_up == "NAS"
        || net_up == "PRXMX"
        || hay.contains("truenas")
        || hay.contains("synology")
        || hay.contains("qnap")
        || hay.contains("nas")
        || hay.contains("proxmox")
        || hay.contains("pve")
        || hay.contains("server")
        || hay.contains("ubuntu")
        || hay.contains("debian")
        || hay.contains("docker")
    {
        return "server".to_string();
    }
    if hay.contains("switch")
        || hay.contains("router")
        || hay.contains("mikrotik")
        || hay.contains("ubiquiti")
        || hay.contains("opnsense")
    {
        return "network".to_string();
    }
    if net_up == "IOT"
        || hay.contains("roborock")
        || hay.contains("vacuum")
        || hay.contains("cam")
        || hay.contains("hue")
        || hay.contains("signify")
        || hay.contains("plug")
        || hay.contains("shelly")
        || hay.contains("sonoff")
        || hay.contains("aqara")
        || hay.contains("tuya")
        || hay.contains("esp32")
        || hay.contains("espressif")
        || hay.contains("sensor")
        || hay.contains("hub")
        || hay.contains("midea")
        || hay.contains("daikin")
    {
        return "iot".to_string();
    }
    if hay.contains("apple") || hay.contains("intel") {
        return "personal".to_string();
    }
    "iot".to_string()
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

        let merged = state.query_merged_history(0).await;
        let timestamps: Vec<i64> = merged.iter().map(|p| p.ts_unix_ms).collect();
        assert_eq!(timestamps, vec![10_000, 15_000, 20_000, 30_000]);
        assert_eq!(merged[2].cpu_total_pct, 25.0);
    }

    #[tokio::test]
    async fn short_ranges_merge_pre_restart_sqlite_rollups_with_post_restart_ram() {
        let db = Database::open(":memory:").unwrap();
        let now = now_unix_ms();

        // Seed 60 minutes of pre-restart 10s rollups up to 40s ago directly in SQLite
        let mut pre_restart = Vec::new();
        let mut ts = now - 3_600_000;
        while ts <= now - 40_000 {
            let mut pt = HistoryPoint::from(&make_tick(ts, 18.0));
            pt.interfaces.push(InterfaceHistoryPoint {
                iface: "pppoe0".into(),
                label: "WAN".into(),
                rx_bps: 42_000_000,
                tx_bps: 8_000_000,
            });
            pre_restart.push(pt);
            ts += 10_000;
        }
        let seeded_count = pre_restart.len();
        db.insert_rollups_batch(&pre_restart).unwrap();

        // Simulate restart: brand-new AppState with empty RAM ring & pending_rollups
        let state = AppState::new("tok".into(), db);

        // Push 35 seconds of post-restart 1s ticks into RAM (unflushed)
        for sec in (0..35_i64).rev() {
            let tick_ts = now - sec * 1_000;
            let mut tick = make_tick(tick_ts, 32.0);
            tick.interfaces.push(opnsense_shared::InterfaceRate {
                iface: "pppoe0".into(),
                label: "WAN".into(),
                rx_bps: 85_000_000,
                tx_bps: 12_000_000,
                rx_pps: 10_000,
                tx_pps: 2_000,
                rx_bytes_total: 1_000_000_000,
                tx_bytes_total: 250_000_000,
                rx_packets_total: 1_000_000,
                tx_packets_total: 200_000,
                rx_errors: 0,
                tx_errors: 0,
                rx_drops: 0,
                tx_drops: 0,
                link_up: true,
            });
            state.handle_tick(tick).await;
        }

        // Verify zero extra SQLite writes occurred during queries/ticks
        assert_eq!(state.db.query_rollups(0).unwrap().len(), seeded_count);

        // 2m: merges pre-restart SQLite rollups [now-120s, now-40s] + post-restart RAM [now-34s, now]
        let (r2m, res2m, pts2m) = state.query_history_at("2m", now).await;
        assert_eq!(r2m, "2m");
        assert_eq!(res2m, 1);
        assert!(pts2m.len() <= 122);
        assert!(
            pts2m.first().unwrap().ts_unix_ms <= now - 110_000,
            "2m must include pre-restart SQLite rollups"
        );
        assert!(
            pts2m.last().unwrap().ts_unix_ms >= now - 1_000,
            "2m must include post-restart live RAM ticks"
        );
        assert!(pts2m.windows(2).all(|w| w[0].ts_unix_ms < w[1].ts_unix_ms));

        // WebSocket snapshot_frame() must also carry merged 2m pre-restart + live points
        match state.snapshot_frame().await {
            LiveFrame::Snapshot { history, .. } => {
                assert!(history.first().unwrap().ts_unix_ms <= now - 100_000);
                assert!(history.last().unwrap().ts_unix_ms >= now - 2_000);
            }
            other => panic!("expected Snapshot, got {other:?}"),
        }

        // 15m: merges pre-restart SQLite rollups + post-restart RAM ticks, downsampled to 5s (~180 max)
        let (r15m, res15m, pts15m) = state.query_history_at("15m", now).await;
        assert_eq!(r15m, "15m");
        assert_eq!(res15m, 5);
        assert!(pts15m.len() >= 80 && pts15m.len() <= 182);
        assert!(
            pts15m.first().unwrap().ts_unix_ms <= now - 880_000,
            "15m must include full pre-restart SQLite history"
        );
        assert!(
            pts15m.last().unwrap().ts_unix_ms >= now - 5_000,
            "15m must include post-restart live RAM ticks"
        );
        assert!(pts15m.windows(2).all(|w| w[0].ts_unix_ms < w[1].ts_unix_ms));

        // 1h: merges pre-restart SQLite rollups + post-restart RAM ticks, downsampled to 20s (~180 pts)
        let (r1h, res1h, pts1h) = state.query_history_at("1h", now).await;
        assert_eq!(r1h, "1h");
        assert_eq!(res1h, 20);
        assert!(
            pts1h.len() >= 175 && pts1h.len() <= 182,
            "1h should produce ~180 even 20s buckets, got {}",
            pts1h.len()
        );
        assert!(
            pts1h.first().unwrap().ts_unix_ms <= now - 3_570_000,
            "1h must include full pre-restart SQLite history"
        );
        assert!(
            pts1h.last().unwrap().ts_unix_ms >= now - 20_000,
            "1h must include post-restart live RAM ticks"
        );
        assert!(pts1h.windows(2).all(|w| w[0].ts_unix_ms < w[1].ts_unix_ms));

        // Confirm zero additional SQLite writes occurred
        assert_eq!(state.db.query_rollups(0).unwrap().len(), seeded_count);
    }

    #[tokio::test]
    async fn client_history_merges_sqlite_and_ram_across_restart_for_all_ranges() {
        use opnsense_shared::ClientTrafficSample;

        let db = Database::open(":memory:").unwrap();
        let now = now_unix_ms();
        let mac = "00:00:5e:00:53:09";

        let min_bucket = |offset_ms: i64| {
            ((now - offset_ms) / CLIENT_ROLLUP_BUCKET_MS) * CLIENT_ROLLUP_BUCKET_MS
        };
        let b_10h = min_bucket(10 * 3_600_000);
        let b_3h = min_bucket(3 * 3_600_000);
        let b_35m = min_bucket(35 * 60_000);
        let b_10m = min_bucket(10 * 60_000);

        // Pre-restart persisted SQLite client rollups
        db.insert_client_traffic_batch(&[
            ClientTrafficRollupRow {
                ts: b_10h,
                mac: mac.into(),
                rx_bytes: 500_000,
                tx_bytes: 100_000,
                rx_bps: 8_333.0,
                tx_bps: 1_666.0,
            },
            ClientTrafficRollupRow {
                ts: b_3h,
                mac: mac.into(),
                rx_bytes: 400_000,
                tx_bytes: 80_000,
                rx_bps: 6_666.0,
                tx_bps: 1_333.0,
            },
            ClientTrafficRollupRow {
                ts: b_35m,
                mac: mac.into(),
                rx_bytes: 300_000,
                tx_bytes: 60_000,
                rx_bps: 5_000.0,
                tx_bps: 1_000.0,
            },
            ClientTrafficRollupRow {
                ts: b_10m,
                mac: mac.into(),
                rx_bytes: 200_000,
                tx_bytes: 40_000,
                rx_bps: 3_333.0,
                tx_bps: 666.0,
            },
        ])
        .unwrap();

        // Simulate restart
        let state = AppState::new("tok".into(), db);

        // Post-restart live samples in the last 30s (unflushed in RAM)
        for i in 0..5_i64 {
            let ts = now - (4 - i) * 5_000;
            state
                .handle_client_traffic(ClientTrafficPayload {
                    ts_unix_ms: ts,
                    seed_totals: vec![],
                    clients: vec![ClientTrafficSample {
                        mac: mac.into(),
                        rx_bps: 12_000.0,
                        tx_bps: 2_000.0,
                        delta_rx_bytes: 20_000,
                        delta_tx_bytes: 4_000,
                        active_flows: 4,
                    }],
                })
                .await;
        }

        // 15m: includes pre-restart b_10m + post-restart 5s live points
        let h15 = state.query_client_history(mac, "15m").await;
        assert_eq!(h15.total_rx_bytes, 300_000);
        assert_eq!(h15.points.first().unwrap().ts, b_10m);
        assert!(h15.points.last().unwrap().ts >= now - 10_000);
        assert!(h15.points.windows(2).all(|w| w[0].ts < w[1].ts));

        // 1h: includes b_35m, b_10m, and unflushed current-minute RAM bucket
        let h1h = state.query_client_history(mac, "1h").await;
        assert_eq!(h1h.total_rx_bytes, 600_000);
        assert_eq!(h1h.points.first().unwrap().ts, b_35m);
        assert!(h1h.points.len() >= 3);
        assert!(h1h.points.windows(2).all(|w| w[0].ts < w[1].ts));

        // 6h: includes b_3h, b_35m, b_10m, and unflushed RAM bucket
        let h6h = state.query_client_history(mac, "6h").await;
        assert_eq!(h6h.total_rx_bytes, 1_000_000);
        assert!(h6h.points.len() >= 4);
        assert!(h6h.points.windows(2).all(|w| w[0].ts < w[1].ts));

        // 24h: includes all 4 SQLite buckets + unflushed RAM bucket (15m bucketing may merge b_10m and now)
        let h24h = state.query_client_history(mac, "24h").await;
        assert_eq!(h24h.total_rx_bytes, 1_500_000);
        assert!(h24h.points.len() >= 4);
        assert!(h24h.points.windows(2).all(|w| w[0].ts < w[1].ts));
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
                presence_complete: None,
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
                presence_complete: None,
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
                presence_complete: None,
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
                presence_complete: None,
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

    #[tokio::test]
    async fn client_traffic_sparkline_24h_totals_flush_hydration_and_history() {
        use opnsense_shared::ClientTrafficSample;

        let db = Database::open(":memory:").unwrap();
        let now = now_unix_ms();
        let mac = "00:00:5e:00:53:01";

        // Seed an older persisted client rollup 3 hours ago directly in SQLite
        let older_bucket = ((now - 3 * 3_600_000) / CLIENT_ROLLUP_BUCKET_MS) * CLIENT_ROLLUP_BUCKET_MS;
        db.insert_client_traffic_batch(&[ClientTrafficRollupRow {
            ts: older_bucket,
            mac: mac.into(),
            rx_bytes: 1_000_000,
            tx_bytes: 250_000,
            rx_bps: 16_666.67,
            tx_bps: 4_166.67,
        }])
        .unwrap();

        let state = AppState::new("tok".into(), db.clone());

        // Startup hydration must immediately load 24h totals from SQLite
        state
            .handle_devices(DevicesPayload {
                presence_complete: None,
                ts_unix_ms: now - 120_000,
                devices: vec![make_device(mac, "studio-mac", None)],
            })
            .await;
        let (_, devs_initial) = state.enriched_devices().await;
        assert_eq!(devs_initial[0].total_rx_bytes, 1_000_000);
        assert_eq!(devs_initial[0].total_tx_bytes, 250_000);

        // Push 35 live samples across two minutes (previous completed minute + current minute)
        // to test sparkline ring buffer capping at 30 and pending rollup accumulation.
        let prev_min_start = ((now / CLIENT_ROLLUP_BUCKET_MS) - 1) * CLIENT_ROLLUP_BUCKET_MS;
        for i in 0..35_i64 {
            let ts = if i < 20 {
                prev_min_start + i * 2_000
            } else {
                prev_min_start + 60_000 + (i - 20) * 2_000
            };
            state
                .handle_client_traffic(ClientTrafficPayload {
                    ts_unix_ms: ts,
                    seed_totals: vec![],
                    clients: vec![ClientTrafficSample {
                        mac: mac.into(),
                        rx_bps: 5_000.0 + (i as f64) * 100.0,
                        tx_bps: 1_000.0 + (i as f64) * 50.0,
                        delta_rx_bytes: 10_000,
                        delta_tx_bytes: 2_000,
                        active_flows: 12,
                    }],
                })
                .await;
        }

        let (_, devs) = state.enriched_devices().await;
        assert_eq!(devs[0].history_rx.len(), SPARKLINE_CAPACITY);
        assert_eq!(devs[0].history_tx.len(), SPARKLINE_CAPACITY);
        assert_eq!(devs[0].active_flows, 12);
        // 1_000_000 persisted + 35 * 10_000 live = 1_350_000
        assert_eq!(devs[0].total_rx_bytes, 1_350_000);
        assert_eq!(devs[0].total_tx_bytes, 320_000);
        // Still buffered in RAM (SQLite only has the 1 seeded row so far)
        assert_eq!(
            state.db.query_client_traffic_rollups(mac, 0).unwrap().len(),
            1
        );

        // /api/devices/{mac}/history?range=6h must combine SQLite + unflushed RAM rollups!
        let hist_6h = state.query_client_history(mac, "6h").await;
        assert_eq!(hist_6h.range, "6h");
        assert_eq!(hist_6h.total_rx_bytes, 1_350_000);
        assert_eq!(hist_6h.total_tx_bytes, 320_000);
        assert!(hist_6h.points.len() >= 2);

        // /api/devices/{mac}/history?range=15m uses high-res live points
        let hist_15m = state.query_client_history(mac, "15m").await;
        assert_eq!(hist_15m.range, "15m");
        assert_eq!(hist_15m.total_rx_bytes, 350_000);
        assert_eq!(hist_15m.total_tx_bytes, 70_000);
        assert!(hist_15m.points.len() >= 5);

        // Periodic flush writes ONLY completed minute bucket (prev_min_start), keeping active minute in RAM
        let stats1 = state.flush_to_db_at(now).await;
        assert_eq!(stats1.client_rollups_flushed, 1);
        assert_eq!(
            state.db.query_client_traffic_rollups(mac, 0).unwrap().len(),
            2
        );
        // Total 24h must remain exact (no double counting after flush!)
        let (_, devs_after_flush) = state.enriched_devices().await;
        assert_eq!(devs_after_flush[0].total_rx_bytes, 1_350_000);
        assert_eq!(devs_after_flush[0].total_tx_bytes, 320_000);

        // Shutdown finalize + flush persists the remaining active minute bucket
        state.finalize_rollup_bucket().await;
        let stats2 = state.flush_to_db_at(now).await;
        assert_eq!(stats2.client_rollups_flushed, 1);
        assert!(state.inner.read().await.pending_client_rollups.is_empty());
        assert_eq!(
            state.db.query_client_traffic_rollups(mac, 0).unwrap().len(),
            3
        );

        // Simulate restart: new AppState hydrates exact 24h totals from SQLite
        let restarted = AppState::new("tok".into(), db);
        let (_, restarted_devs) = restarted.enriched_devices().await;
        assert_eq!(restarted_devs[0].total_rx_bytes, 1_350_000);
        assert_eq!(restarted_devs[0].total_tx_bytes, 320_000);
    }

    #[tokio::test]
    async fn client_flows_and_dns_ring_buffers_are_pure_ram_and_bounded() {
        let db = Database::open(":memory:").unwrap();
        let state = AppState::new("tok".into(), db);
        let mac = "00:00:5e:00:53:01";

        state
            .handle_devices(DevicesPayload {
                presence_complete: None,
                ts_unix_ms: 1_700_000_000_000,
                devices: vec![make_device(mac, "studio-mac", None)],
            })
            .await;

        let mut rx = state.live_tx.subscribe();

        // 1. Active flows update replaces snapshot and broadcasts
        state
            .handle_client_flows(vec![
                ActiveConnection {
                    id: "1:a".into(),
                    client_mac: mac.to_uppercase(),
                    client_ip: "192.168.10.10".into(),
                    remote_ip: "198.51.100.25".into(),
                    remote_port: 443,
                    destination: "www.figma.com".into(),
                    protocol: "TCP/TLS".into(),
                    egress: "ProtonSG".into(),
                    action: "vpn".into(),
                    state: "ESTABLISHED".into(),
                    rate_bps: 1000.0,
                    rx_bps: 800.0,
                    tx_bps: 200.0,
                    total_bytes: 50_000,
                    age_secs: 10,
                    last_active_unix_ms: 1_700_000_010_000,
                },
                ActiveConnection {
                    id: "2:a".into(),
                    client_mac: mac.into(),
                    client_ip: "192.168.10.10".into(),
                    remote_ip: "198.51.100.30".into(),
                    remote_port: 443,
                    destination: "objects.githubusercontent.com".into(),
                    protocol: "TCP/TLS".into(),
                    egress: "ProtonSG".into(),
                    action: "vpn".into(),
                    state: "ESTABLISHED".into(),
                    rate_bps: 50_000.0,
                    rx_bps: 45_000.0,
                    tx_bps: 5_000.0,
                    total_bytes: 900_000,
                    age_secs: 20,
                    last_active_unix_ms: 1_700_000_020_000,
                },
            ])
            .await;

        let (resolved_mac, flows) = state.get_client_flows("00:00:5E:00:53:01").await;
        assert_eq!(resolved_mac, mac);
        assert_eq!(flows.len(), 2);
        assert_eq!(flows[0].id, "2:a"); // sorted by rate_bps desc

        let all_flows = state.get_all_flows().await;
        assert_eq!(all_flows.len(), 2);

        match rx.recv().await.unwrap() {
            LiveFrame::ClientFlows { flows } => assert_eq!(flows.len(), 2),
            other => panic!("expected ClientFlows frame, got {other:?}"),
        }

        // 2. Push 300 DNS events with client_mac=None -> resolved from device IP, bounded at 250!
        let batch: Vec<DnsQueryEvent> = (0..300_i64)
            .map(|i| DnsQueryEvent {
                seq: 0,
                ts_unix: 1_700_000_000 + i,
                client_mac: None,
                client_ip: "192.168.10.10".into(),
                query_type: "A".into(),
                domain: format!("host-{i}.example.com"),
                result: "forwarded".into(),
                answer: Some("198.51.100.14".into()),
                blocklist: None,
                rcode: 0,
                resolve_ms: 12,
            })
            .collect();
        state.handle_dns_events(batch).await;

        match rx.recv().await.unwrap() {
            LiveFrame::DnsEvents { events } => {
                assert_eq!(events.len(), 300);
                assert_eq!(events[0].seq, 1);
                assert_eq!(events[299].seq, 300);
                assert_eq!(events[0].client_mac.as_deref(), Some(mac));
            }
            other => panic!("expected DnsEvents frame, got {other:?}"),
        }

        let (_, dns_200) = state.get_client_dns(mac, 200).await;
        assert_eq!(dns_200.len(), 200);
        // Newest first!
        assert_eq!(dns_200[0].seq, 300);
        assert_eq!(dns_200[0].domain, "host-299.example.com");

        let (_, dns_all) = state.get_client_dns(mac, 500).await;
        assert_eq!(dns_all.len(), CLIENT_DNS_CAPACITY);
        assert_eq!(dns_all.last().unwrap().seq, 51);

    }
}
