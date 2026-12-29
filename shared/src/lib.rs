use serde::{Deserialize, Serialize};

/// Top-level WebSocket message sent from `opnsense-agent` to `opnsense-server`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AgentEnvelope {
    Hello(HelloPayload),
    Tick(TickPayload),
    Devices(DevicesPayload),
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
}

// --- REST & Browser Live WS Types ---

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct HealthResponse {
    pub ok: bool,
    pub agent_connected: bool,
    pub last_tick_age_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct StatusResponse {
    pub agent_connected: bool,
    pub last_tick_age_ms: Option<i64>,
    pub hello: Option<HelloPayload>,
    pub latest_tick: Option<TickPayload>,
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
    },
    Tick(TickPayload),
    Devices(DevicesPayload),
    AgentStatus {
        connected: bool,
        hello: Option<HelloPayload>,
    },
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
}
