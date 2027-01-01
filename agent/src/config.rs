use std::collections::HashMap;
use std::env;

use opnos_shared::paths::existing_or_default;

pub const DEFAULT_INTERFACE_MAP: &str =
    "pppoe0=WAN,igc0=LAN,igc1=NAS,vtnet1=PRXMX,vtnet0=GPON,vlan0.2=IoT,wg1=ProtonSG,wg2=ProtonVN,tailscale0=TLSCL";
pub const DEFAULT_WAN_PROBES: &str = "Cloudflare=1.1.1.1:443,Google=8.8.8.8:443";
pub const DEFAULT_AGENT_KEY_PATH: &str = "/usr/local/etc/opnos-agent.key";

#[derive(Debug, Clone)]
pub struct ProbeTarget {
    pub name: String,
    pub addr: String,
}

#[derive(Debug, Clone)]
pub struct AgentConfig {
    pub server_url: String,
    /// Deprecated legacy bearer token; never sent under Noise_IK mode.
    pub token: String,
    /// Pinned server static X25519 public key (Base64) required for Noise_IK transport.
    pub server_pubkey: String,
    /// Path to persistent agent static X25519 private key (mode 0600).
    pub key_path: String,
    /// Ordered list of (iface, label) pairs.
    pub interfaces: Vec<(String, String)>,
    pub interface_map: HashMap<String, String>,
    pub wan_probes: Vec<ProbeTarget>,
    pub tick_interval_ms: u64,
    pub devices_interval_ms: u64,
    pub pf_poll_interval_secs: u64,
    pub probe_interval_ms: u64,
    pub mock_mode: bool,
    pub dpinger_dir: String,
    pub dnsmasq_leases_path: String,
    pub oui_db_path: String,
    pub unbound_conf_path: String,
    pub unbound_host_entries_path: String,
    pub unbound_duckdb_path: String,
    pub unbound_cache_interval_secs: u64,
    pub dns_poll_interval_secs: u64,
}

impl AgentConfig {
    pub fn from_env(mock_flag: bool) -> Self {
        let server_url = env::var("AGENT_SERVER_URL")
            .unwrap_or_else(|_| "ws://192.168.20.2:8090/ws/agent".to_string());
        let token = env::var("AGENT_TOKEN").unwrap_or_default();
        let server_pubkey = env::var("AGENT_SERVER_PUBKEY")
            .unwrap_or_default()
            .trim()
            .to_string();
        let env_mock = env::var("AGENT_MOCK")
            .map(|v| matches!(v.as_str(), "1" | "true" | "TRUE" | "yes"))
            .unwrap_or(false);
        let mock_mode = mock_flag || env_mock || cfg!(not(target_os = "freebsd"));
        let key_path = env::var("AGENT_KEY_PATH")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| {
                if mock_mode && cfg!(not(target_os = "freebsd")) {
                    existing_or_default(&["./opnsense-agent-mock.key"], "./opnos-agent-mock.key")
                } else {
                    existing_or_default(
                        &["/usr/local/etc/opnsense-agent.key", "/usr/local/etc/opnsense-os-agent.key"],
                        DEFAULT_AGENT_KEY_PATH,
                    )
                }
                .to_string()
            });
        let iface_raw =
            env::var("INTERFACE_MAP").unwrap_or_else(|_| DEFAULT_INTERFACE_MAP.to_string());
        let interfaces = parse_kv_list(&iface_raw);
        let interface_map = interfaces.iter().cloned().collect();

        let probes_raw =
            env::var("WAN_PROBES").unwrap_or_else(|_| DEFAULT_WAN_PROBES.to_string());
        let wan_probes = parse_kv_list(&probes_raw)
            .into_iter()
            .map(|(name, addr)| ProbeTarget { name, addr })
            .collect();

        let tick_interval_ms = env::var("TICK_INTERVAL_MS")
            .ok()
            .and_then(|v| v.parse().ok())
            .filter(|&v| v >= 200)
            .unwrap_or(1000);

        let devices_interval_ms = env::var("DEVICES_INTERVAL_MS")
            .ok()
            .and_then(|v| v.parse().ok())
            .filter(|&v| v >= 1000)
            .unwrap_or(10_000);

        let pf_poll_interval_secs = env::var("PF_POLL_INTERVAL_SECS")
            .ok()
            .and_then(|v| v.parse().ok())
            .filter(|&v| v >= 1)
            .unwrap_or(2);

        let probe_interval_ms = env::var("PROBE_INTERVAL_MS")
            .ok()
            .and_then(|v| v.parse().ok())
            .filter(|&v| v >= 1000)
            .unwrap_or(5_000);

        let dpinger_dir =
            env::var("DPINGER_DIR").unwrap_or_else(|_| "/var/run".to_string());
        let dnsmasq_leases_path = env::var("DNSMASQ_LEASES_PATH")
            .unwrap_or_else(|_| "/var/db/dnsmasq.leases".to_string());
        let oui_db_path = env::var("OUI_DB_PATH")
            .unwrap_or_else(|_| "/var/db/hostwatch/hosts.db".to_string());
        let unbound_conf_path = env::var("UNBOUND_CONF_PATH")
            .unwrap_or_else(|_| "/var/unbound/unbound.conf".to_string());
        let unbound_host_entries_path = env::var("UNBOUND_HOST_ENTRIES_PATH")
            .unwrap_or_else(|_| "/var/unbound/host_entries.conf".to_string());
        let unbound_duckdb_path = env::var("UNBOUND_DUCKDB_PATH")
            .unwrap_or_else(|_| "/var/unbound/data/unbound.duckdb".to_string());
        let unbound_cache_interval_secs = env::var("UNBOUND_CACHE_INTERVAL_SECS")
            .ok()
            .and_then(|v| v.parse().ok())
            .filter(|&v| v >= 5)
            .unwrap_or(30);
        let dns_poll_interval_secs = env::var("DNS_POLL_INTERVAL_SECS")
            .ok()
            .and_then(|v| v.parse().ok())
            .filter(|&v| v >= 1)
            .unwrap_or(2);

        Self {
            server_url,
            token,
            server_pubkey,
            key_path,
            interfaces,
            interface_map,
            wan_probes,
            tick_interval_ms,
            devices_interval_ms,
            pf_poll_interval_secs,
            probe_interval_ms,
            mock_mode,
            dpinger_dir,
            dnsmasq_leases_path,
            oui_db_path,
            unbound_conf_path,
            unbound_host_entries_path,
            unbound_duckdb_path,
            unbound_cache_interval_secs,
            dns_poll_interval_secs,
        }
    }
}

pub fn parse_kv_list(raw: &str) -> Vec<(String, String)> {
    raw.split(',')
        .filter_map(|item| {
            let item = item.trim();
            if item.is_empty() {
                return None;
            }
            let (k, v) = item.split_once('=')?;
            let k = k.trim();
            let v = v.trim();
            if k.is_empty() || v.is_empty() {
                return None;
            }
            Some((k.to_string(), v.to_string()))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_default_interface_map() {
        let pairs = parse_kv_list(DEFAULT_INTERFACE_MAP);
        assert_eq!(pairs.len(), 9);
        assert_eq!(pairs[0], ("pppoe0".into(), "WAN".into()));
        assert_eq!(pairs[5], ("vlan0.2".into(), "IoT".into()));
        assert_eq!(pairs[8], ("tailscale0".into(), "TLSCL".into()));
    }

    #[test]
    fn parses_wan_probes() {
        let pairs = parse_kv_list(DEFAULT_WAN_PROBES);
        assert_eq!(pairs.len(), 2);
        assert_eq!(pairs[0], ("Cloudflare".into(), "1.1.1.1:443".into()));
        assert_eq!(pairs[1], ("Google".into(), "8.8.8.8:443".into()));
    }
}
