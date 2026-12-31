pub mod noise;

use serde::{Deserialize, Serialize};

/// Top-level WebSocket message sent from `opnsense-agent` to `opnsense-server`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AgentEnvelope {
    Hello(HelloPayload),
    Tick(TickPayload),
    Devices(DevicesPayload),
    ClientTraffic(ClientTrafficPayload),
    ClientFlows { flows: Vec<ActiveConnection> },
    DnsEvents { events: Vec<DnsQueryEvent> },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct HelloPayload {
    pub agent_version: String,
    pub hostname: String,
    pub os_version: String,
    pub cpu_model: String,
    pub cpu_cores: u32,
    pub total_mem_bytes: u64,
    pub boot_time_unix: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TickPayload {
    pub ts_unix_ms: i64,
    pub system: SystemSnapshot,
    pub interfaces: Vec<InterfaceRate>,
    pub gateways: Vec<GatewayStatus>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DevicesPayload {
    pub ts_unix_ms: i64,
    pub devices: Vec<DeviceInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SystemSnapshot {
    pub cpu_total_pct: f64,
    pub cpu_user_pct: f64,
    pub cpu_nice_pct: f64,
    pub cpu_sys_pct: f64,
    pub cpu_intr_pct: f64,
    pub cpu_idle_pct: f64,
    pub load_1m: f64,
    pub load_5m: f64,
    pub load_15m: f64,
    pub mem_total_bytes: u64,
    pub mem_used_bytes: u64,
    pub mem_active_bytes: u64,
    pub mem_wired_bytes: u64,
    pub mem_inactive_bytes: u64,
    pub mem_free_bytes: u64,
    pub uptime_secs: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wan_ipv4: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wan_ipv6_prefix: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct InterfaceRate {
    pub iface: String,
    pub label: String,
    /// Receive throughput in bits per second.
    pub rx_bps: u64,
    /// Transmit throughput in bits per second.
    pub tx_bps: u64,
    /// Receive packets per second.
    pub rx_pps: u64,
    /// Transmit packets per second.
    pub tx_pps: u64,
    pub rx_bytes_total: u64,
    pub tx_bytes_total: u64,
    pub rx_packets_total: u64,
    pub tx_packets_total: u64,
    pub rx_errors: u64,
    pub tx_errors: u64,
    pub rx_drops: u64,
    pub tx_drops: u64,
    pub link_up: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum GatewaySource {
    Dpinger,
    TcpProbe,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum GatewayHealth {
    Up,
    Degraded,
    Down,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct GatewayStatus {
    pub name: String,
    pub source: GatewaySource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    pub rtt_ms: f64,
    pub stddev_ms: f64,
    pub loss_pct: f64,
    pub status: GatewayHealth,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DeviceStatus {
    Online,
    Stale,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DeviceInfo {
    pub mac: String,
    pub ipv4s: Vec<String>,
    pub ipv6s: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hostname: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vendor: Option<String>,
    pub iface: String,
    pub iface_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lease_expiry_unix: Option<i64>,
    pub status: DeviceStatus,
    /// Client download rate in bytes/sec.
    #[serde(default)]
    pub rx_bps: f64,
    /// Client upload rate in bytes/sec.
    #[serde(default)]
    pub tx_bps: f64,
    /// Rolling 24h cumulative client download bytes.
    #[serde(default)]
    pub total_rx_bytes: u64,
    /// Rolling 24h cumulative client upload bytes.
    #[serde(default)]
    pub total_tx_bytes: u64,
    /// Active PF states attributed to this client.
    #[serde(default)]
    pub active_flows: u32,
    /// Recent ~30 live RX bytes/sec samples for inline table sparklines (populated by server).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub history_rx: Vec<f64>,
    /// Recent ~30 live TX bytes/sec samples for inline table sparklines (populated by server).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub history_tx: Vec<f64>,
    /// First time this client was observed (Unix ms, populated by server).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_seen_unix_ms: Option<i64>,
    /// Last time this client was seen online or active (Unix ms, populated by server).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_seen_unix_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ClientTrafficSample {
    pub mac: String,
    /// Client download rate in bytes/sec.
    pub rx_bps: f64,
    /// Client upload rate in bytes/sec.
    pub tx_bps: f64,
    /// Incremental client download bytes since previous PF poll.
    pub delta_rx_bytes: u64,
    /// Incremental client upload bytes since previous PF poll.
    pub delta_tx_bytes: u64,
    /// Active PF states attributed to this client.
    pub active_flows: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ClientTrafficSeed {
    pub mac: String,
    pub total_rx_bytes: u64,
    pub total_tx_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ClientTrafficPayload {
    pub ts_unix_ms: i64,
    /// Optional pre-seeded 24h cumulative totals (used by mock mode on startup).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub seed_totals: Vec<ClientTrafficSeed>,
    pub clients: Vec<ClientTrafficSample>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ClientTrafficLiveEntry {
    pub mac: String,
    /// Client download rate in bytes/sec.
    pub rx_bps: f64,
    /// Client upload rate in bytes/sec.
    pub tx_bps: f64,
    /// Rolling 24h cumulative client download bytes.
    pub total_rx_bytes: u64,
    /// Rolling 24h cumulative client upload bytes.
    pub total_tx_bytes: u64,
    /// Active PF states attributed to this client.
    pub active_flows: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ClientTrafficLivePayload {
    pub ts_unix_ms: i64,
    pub clients: Vec<ClientTrafficLiveEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ClientHistoryPoint {
    /// Bucket timestamp in Unix milliseconds.
    pub ts: i64,
    /// Average client download rate in bytes/sec.
    pub rx_bps: f64,
    /// Average client upload rate in bytes/sec.
    pub tx_bps: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ClientHistoryResponse {
    pub mac: String,
    pub range: String,
    pub total_rx_bytes: u64,
    pub total_tx_bytes: u64,
    pub points: Vec<ClientHistoryPoint>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ActiveConnection {
    pub id: String,
    pub client_mac: String,
    pub client_ip: String,
    pub remote_ip: String,
    pub remote_port: u16,
    pub destination: String,
    pub protocol: String,
    pub egress: String,
    pub action: String,
    pub state: String,
    pub rate_bps: f64,
    pub rx_bps: f64,
    pub tx_bps: f64,
    pub total_bytes: u64,
    pub age_secs: u64,
    #[serde(default)]
    pub last_active_unix_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DnsQueryEvent {
    #[serde(default)]
    pub seq: u64,
    pub ts_unix: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_mac: Option<String>,
    pub client_ip: String,
    pub query_type: String,
    pub domain: String,
    pub result: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocklist: Option<String>,
    #[serde(default)]
    pub rcode: i32,
    #[serde(default)]
    pub resolve_ms: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ClientFlowsResponse {
    pub mac: String,
    pub flows: Vec<ActiveConnection>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ClientDnsResponse {
    pub mac: String,
    pub events: Vec<DnsQueryEvent>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AllFlowsResponse {
    pub flows: Vec<ActiveConnection>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AdoptedAgentInfo {
    pub pubkey: String,
    pub fingerprint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hostname: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_version: Option<String>,
    /// `"adopted"` (persisted in SQLite) or `"env"` (`ALLOWED_AGENT_PUBKEYS`).
    pub source: String,
    pub adopted_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_seen_ms: Option<i64>,
    pub connected: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PendingAgentInfo {
    pub pubkey: String,
    pub fingerprint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hostname: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_addr: Option<String>,
    pub first_seen_ms: i64,
    pub last_seen_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TransportStatus {
    pub protocol: String,
    pub encrypted: bool,
    pub server_pubkey: String,
    pub server_fingerprint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_agent_pubkey: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_agent_fingerprint: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub adopted_agents: Vec<AdoptedAgentInfo>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending_agents: Vec<PendingAgentInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AdoptAgentRequest {
    pub pubkey: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hostname: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RevokeAgentRequest {
    pub pubkey: String,
}

// --- REST & Browser Live WS Types ---

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct HealthResponse {
    pub ok: bool,
    pub agent_connected: bool,
    pub last_tick_age_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transport_protocol: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct StatusResponse {
    pub agent_connected: bool,
    pub last_tick_age_ms: Option<i64>,
    pub hello: Option<HelloPayload>,
    pub latest_tick: Option<TickPayload>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transport: Option<TransportStatus>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct InterfaceHistoryPoint {
    pub iface: String,
    pub label: String,
    pub rx_bps: u64,
    pub tx_bps: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct GatewayHistoryPoint {
    pub name: String,
    pub rtt_ms: f64,
    pub loss_pct: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct HistoryPoint {
    pub ts_unix_ms: i64,
    pub cpu_total_pct: f64,
    pub cpu_user_pct: f64,
    pub cpu_sys_pct: f64,
    pub cpu_intr_pct: f64,
    pub mem_used_bytes: u64,
    pub load_1m: f64,
    pub interfaces: Vec<InterfaceHistoryPoint>,
    pub gateways: Vec<GatewayHistoryPoint>,
}

impl From<&TickPayload> for HistoryPoint {
    fn from(tick: &TickPayload) -> Self {
        Self {
            ts_unix_ms: tick.ts_unix_ms,
            cpu_total_pct: tick.system.cpu_total_pct,
            cpu_user_pct: tick.system.cpu_user_pct,
            cpu_sys_pct: tick.system.cpu_sys_pct,
            cpu_intr_pct: tick.system.cpu_intr_pct,
            mem_used_bytes: tick.system.mem_used_bytes,
            load_1m: tick.system.load_1m,
            interfaces: tick
                .interfaces
                .iter()
                .map(|i| InterfaceHistoryPoint {
                    iface: i.iface.clone(),
                    label: i.label.clone(),
                    rx_bps: i.rx_bps,
                    tx_bps: i.tx_bps,
                })
                .collect(),
            gateways: tick
                .gateways
                .iter()
                .map(|g| GatewayHistoryPoint {
                    name: g.name.clone(),
                    rtt_ms: g.rtt_ms,
                    loss_pct: g.loss_pct,
                })
                .collect(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct HistoryResponse {
    pub range: String,
    pub resolution_secs: u64,
    pub points: Vec<HistoryPoint>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DevicesResponse {
    pub ts_unix_ms: Option<i64>,
    pub devices: Vec<DeviceInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum LiveFrame {
    Snapshot {
        agent_connected: bool,
        hello: Option<HelloPayload>,
        latest_tick: Option<TickPayload>,
        devices: Vec<DeviceInfo>,
        devices_ts_unix_ms: Option<i64>,
        history: Vec<HistoryPoint>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        transport: Option<TransportStatus>,
    },
    Tick(TickPayload),
    Devices(DevicesPayload),
    ClientTraffic(ClientTrafficLivePayload),
    ClientFlows {
        flows: Vec<ActiveConnection>,
    },
    DnsEvents {
        events: Vec<DnsQueryEvent>,
    },
    AgentStatus {
        connected: bool,
        hello: Option<HelloPayload>,
    },
    TransportStatus(TransportStatus),
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn envelope_roundtrip_tagged_json() {
        let hello = AgentEnvelope::Hello(HelloPayload {
            agent_version: "0.1.0".into(),
            hostname: "opnsense.local".into(),
            os_version: "FreeBSD 15.1-RELEASE-p8".into(),
            cpu_model: "Intel(R) N150".into(),
            cpu_cores: 4,
            total_mem_bytes: 4 * 1024 * 1024 * 1024,
            boot_time_unix: 1_700_000_000,
        });
        let json = serde_json::to_string(&hello).unwrap();
        assert!(json.contains("\"type\":\"hello\""));
        assert!(json.contains("\"hostname\":\"opnsense.local\""));
        let decoded: AgentEnvelope = serde_json::from_str(&json).unwrap();
        assert_eq!(hello, decoded);
    }

    #[test]
    fn device_info_backward_compat_defaults() {
        let legacy_json = r#"{
            "mac": "00:00:5e:00:53:01",
            "ipv4s": ["192.168.10.20"],
            "ipv6s": [],
            "hostname": "studio-mac",
            "vendor": "Apple, Inc.",
            "iface": "igc0",
            "iface_label": "LAN",
            "lease_expiry_unix": 1798621200,
            "status": "online"
        }"#;
        let dev: DeviceInfo = serde_json::from_str(legacy_json).unwrap();
        assert_eq!(dev.rx_bps, 0.0);
        assert_eq!(dev.tx_bps, 0.0);
        assert_eq!(dev.total_rx_bytes, 0);
        assert_eq!(dev.total_tx_bytes, 0);
        assert_eq!(dev.active_flows, 0);
        assert!(dev.history_rx.is_empty());
        assert!(dev.history_tx.is_empty());
        assert!(dev.first_seen_unix_ms.is_none());
        assert!(dev.last_seen_unix_ms.is_none());

        // Empty history_rx/history_tx must be skipped during serialization
        let serialized = serde_json::to_string(&dev).unwrap();
        assert!(!serialized.contains("history_rx"));
        assert!(!serialized.contains("history_tx"));
    }

    #[test]
    fn client_traffic_and_history_roundtrip() {
        let env = AgentEnvelope::ClientTraffic(ClientTrafficPayload {
            ts_unix_ms: 1_700_000_000_000,
            seed_totals: vec![],
            clients: vec![ClientTrafficSample {
                mac: "00:00:5e:00:53:01".into(),
                rx_bps: 125_000.5,
                tx_bps: 42_000.0,
                delta_rx_bytes: 250_001,
                delta_tx_bytes: 84_000,
                active_flows: 14,
            }],
        });
        let json = serde_json::to_string(&env).unwrap();
        assert!(json.contains("\"type\":\"client_traffic\""));
        assert!(!json.contains("seed_totals"));
        let decoded: AgentEnvelope = serde_json::from_str(&json).unwrap();
        assert_eq!(env, decoded);

        let resp = ClientHistoryResponse {
            mac: "00:00:5e:00:53:01".into(),
            range: "1h".into(),
            total_rx_bytes: 1_234_567,
            total_tx_bytes: 456_789,
            points: vec![ClientHistoryPoint {
                ts: 1_700_000_000_000,
                rx_bps: 1000.0,
                tx_bps: 500.0,
            }],
        };
        let resp_json = serde_json::to_string(&resp).unwrap();
        assert!(resp_json.contains("\"points\":[{\"ts\":"));
        let decoded_resp: ClientHistoryResponse = serde_json::from_str(&resp_json).unwrap();
        assert_eq!(resp, decoded_resp);
    }

    #[test]
    fn active_connection_and_dns_event_roundtrip() {
        let flow = ActiveConnection {
            id: "79001a6c00000000:b4c7ca2d".into(),
            client_mac: "00:00:5e:00:53:01".into(),
            client_ip: "192.168.10.20".into(),
            remote_ip: "198.51.100.25".into(),
            remote_port: 443,
            destination: "www.figma.com".into(),
            protocol: "TCP/TLS".into(),
            egress: "ProtonSG".into(),
            action: "vpn".into(),
            state: "ESTABLISHED".into(),
            rate_bps: 125_000.0,
            rx_bps: 100_000.0,
            tx_bps: 25_000.0,
            total_bytes: 3_200_000,
            age_secs: 420,
            last_active_unix_ms: 1_700_000_123_000,
        };
        let flow_env = AgentEnvelope::ClientFlows {
            flows: vec![flow.clone()],
        };
        let flow_json = serde_json::to_string(&flow_env).unwrap();
        assert!(flow_json.contains("\"type\":\"client_flows\""));
        assert!(flow_json.contains("\"last_active_unix_ms\":1700000123000"));
        let decoded_flow: AgentEnvelope = serde_json::from_str(&flow_json).unwrap();
        assert_eq!(flow_env, decoded_flow);

        // Backward compat: missing last_active_unix_ms defaults to 0
        let legacy_flow_json = flow_json.replace(",\"last_active_unix_ms\":1700000123000", "");
        let decoded_legacy: AgentEnvelope = serde_json::from_str(&legacy_flow_json).unwrap();
        match decoded_legacy {
            AgentEnvelope::ClientFlows { flows } => {
                assert_eq!(flows[0].last_active_unix_ms, 0);
            }
            other => panic!("expected ClientFlows, got {other:?}"),
        }

        let dns = DnsQueryEvent {
            seq: 42,
            ts_unix: 1_700_000_000,
            client_mac: Some("00:00:5e:00:53:01".into()),
            client_ip: "192.168.10.20".into(),
            query_type: "A".into(),
            domain: "www.wikipedia.org".into(),
            result: "forwarded".into(),
            answer: Some("198.51.100.14".into()),
            blocklist: None,
            rcode: 0,
            resolve_ms: 18,
        };
        let dns_env = AgentEnvelope::DnsEvents {
            events: vec![dns.clone()],
        };
        let dns_json = serde_json::to_string(&dns_env).unwrap();
        assert!(dns_json.contains("\"type\":\"dns_events\""));
        assert!(!dns_json.contains("blocklist"));
        let decoded_dns: AgentEnvelope = serde_json::from_str(&dns_json).unwrap();
        assert_eq!(dns_env, decoded_dns);

        let live_flows = LiveFrame::ClientFlows { flows: vec![flow] };
        let lf_json = serde_json::to_string(&live_flows).unwrap();
        assert!(lf_json.contains("\"type\":\"client_flows\""));
        assert_eq!(
            serde_json::from_str::<LiveFrame>(&lf_json).unwrap(),
            live_flows
        );

        let live_dns = LiveFrame::DnsEvents { events: vec![dns] };
        let ld_json = serde_json::to_string(&live_dns).unwrap();
        assert!(ld_json.contains("\"type\":\"dns_events\""));
        assert_eq!(serde_json::from_str::<LiveFrame>(&ld_json).unwrap(), live_dns);
    }
}
