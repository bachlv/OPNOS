use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

use opnsense_shared::{
    ActiveConnection, ClientTrafficSample, ClientTrafficSeed, DeviceInfo, DeviceStatus,
    DnsQueryEvent, GatewayHealth, GatewaySource, GatewayStatus, HelloPayload, InterfaceRate,
    SystemSnapshot,
};

pub struct MockCollector {
    tick_num: u64,
    traffic_tick: u64,
    dns_tick: u64,
    boot_time_unix: i64,
    totals: HashMap<String, (u64, u64, u64, u64)>,
    flow_totals: HashMap<String, u64>,
    seeded: bool,
}

impl MockCollector {
    pub fn new() -> Self {
        let now = now_unix_secs();
        Self {
            tick_num: 0,
            traffic_tick: 0,
            dns_tick: 0,
            boot_time_unix: now - (4 * 86_400 + 13 * 3600 + 27 * 60),
            totals: HashMap::new(),
            flow_totals: HashMap::new(),
            seeded: false,
        }
    }

    pub fn take_seed_needed(&mut self) -> bool {
        if self.seeded {
            false
        } else {
            self.seeded = true;
            true
        }
    }

    pub fn collect_hello(&self) -> HelloPayload {
        HelloPayload {
            agent_version: format!("{}-mock", env!("CARGO_PKG_VERSION")),
            hostname: "opnsense.local".to_string(),
            os_version: "FreeBSD 15.1-RELEASE-p8".to_string(),
            cpu_model: "Intel(R) N150".to_string(),
            cpu_cores: 4,
            total_mem_bytes: 4 * 1024 * 1024 * 1024,
            boot_time_unix: self.boot_time_unix,
        }
    }

    pub fn collect_tick(
        &mut self,
        ifaces: &[(String, String)],
    ) -> (SystemSnapshot, Vec<InterfaceRate>, Vec<GatewayStatus>) {
        self.tick_num += 1;
        let t = self.tick_num as f64;

        let user = round2(10.5 + 6.5 * (t * 0.17).sin().abs() + 2.2 * (t * 0.53).cos().abs());
        let nice = round2(0.4 + 0.3 * (t * 0.11).sin().abs());
        let sys = round2(5.2 + 2.8 * (t * 0.23).cos().abs());
        let intr = round2(1.8 + 2.1 * (t * 0.31).sin().abs());
        let total = round2((user + nice + sys + intr).min(98.0));
        let idle = round2((100.0 - total).max(0.0));

        let mem_total = 4u64 * 1024 * 1024 * 1024;
        let mem_wired = 940 * 1024 * 1024 + ((t * 0.05).sin().abs() * 32.0 * 1024.0 * 1024.0) as u64;
        let mem_active = 680 * 1024 * 1024 + ((t * 0.13).cos().abs() * 140.0 * 1024.0 * 1024.0) as u64;
        let mem_inactive = 1_120 * 1024 * 1024;
        let mem_used = mem_wired + mem_active;
        let mem_free = mem_total.saturating_sub(mem_used + mem_inactive);

        let system = SystemSnapshot {
            cpu_total_pct: total,
            cpu_user_pct: user,
            cpu_nice_pct: nice,
            cpu_sys_pct: sys,
            cpu_intr_pct: intr,
            cpu_idle_pct: idle,
            load_1m: round2(0.32 + 0.24 * (t * 0.09).sin().abs()),
            load_5m: round2(0.39 + 0.11 * (t * 0.04).cos().abs()),
            load_15m: 0.37,
            mem_total_bytes: mem_total,
            mem_used_bytes: mem_used,
            mem_active_bytes: mem_active,
            mem_wired_bytes: mem_wired,
            mem_inactive_bytes: mem_inactive,
            mem_free_bytes: mem_free,
            uptime_secs: (now_unix_secs() - self.boot_time_unix).max(0) as u64,
            wan_ipv4: Some("203.0.113.24".to_string()),
            wan_ipv6_prefix: Some("2001:db8:20::/64".to_string()),
        };

        let mut rates = Vec::with_capacity(ifaces.len());
        for (idx, (iface, label)) in ifaces.iter().enumerate() {
            let phase = t * 0.19 + (idx as f64) * 1.1;
            let (base_rx_mbps, base_tx_mbps) = match label.as_str() {
                "WAN" | "GPON" => (185.0, 68.0),
                "LAN" => (148.0, 52.0),
                "NAS" => (410.0, 225.0),
                "PRXMX" => (86.0, 64.0),
                "IoT" => (4.2, 1.8),
                "WG-SG" | "ProtonSG" => (34.0, 12.5),
                "WG-Backup" | "ProtonVN" => (14.0, 4.8),
                "TLSCL" => (6.5, 5.2),
                _ => (10.0, 3.0),
            };
            // Multi-scale envelope + realistic bursts so 2m and 15m histograms look organic
            let slow_env = 0.35 + 0.65 * ((t * 0.014 + (idx as f64) * 0.7).sin() * 0.5 + 0.5);
            let burst_rx = ((t * 0.043 + (idx as f64) * 0.9).sin().max(0.0)).powi(4) * 0.85;
            let burst_tx = ((t * 0.037 + 1.4 + (idx as f64) * 0.6).cos().max(0.0)).powi(4) * 0.90;
            let rx_wave = (0.14
                + 0.34 * phase.sin().abs()
                + 0.22 * (phase * 1.93 + 0.6).cos().abs())
                * slow_env
                + burst_rx;
            let tx_wave = (0.12
                + 0.32 * (phase * 1.27 + 0.4).cos().abs()
                + 0.20 * (phase * 2.41).sin().abs())
                * (0.40 + 0.60 * ((t * 0.019 + 1.1).cos() * 0.5 + 0.5))
                + burst_tx;

            let rx_bps = ((base_rx_mbps * rx_wave) * 1_000_000.0) as u64;
            let tx_bps = ((base_tx_mbps * tx_wave) * 1_000_000.0) as u64;
            let rx_pps = (rx_bps / 8 / 980).max(12);
            let tx_pps = (tx_bps / 8 / 760).max(8);

            let entry = self
                .totals
                .entry(iface.clone())
                .or_insert((12_400_000_000, 4_200_000_000, 14_000_000, 6_100_000));
            entry.0 = entry.0.saturating_add(rx_bps / 8);
            entry.1 = entry.1.saturating_add(tx_bps / 8);
            entry.2 = entry.2.saturating_add(rx_pps);
            entry.3 = entry.3.saturating_add(tx_pps);

            rates.push(InterfaceRate {
                iface: iface.clone(),
                label: label.clone(),
                rx_bps,
                tx_bps,
                rx_pps,
                tx_pps,
                rx_bytes_total: entry.0,
                tx_bytes_total: entry.1,
                rx_packets_total: entry.2,
                tx_packets_total: entry.3,
                rx_errors: 0,
                tx_errors: 0,
                rx_drops: if label == "WAN" { 2 } else { 0 },
                tx_drops: 0,
                link_up: true,
            });
        }

        let gateways = vec![
            GatewayStatus {
                name: "WAN_PPPOE".to_string(),
                source: GatewaySource::Dpinger,
                target: None,
                rtt_ms: round2(3.6 + 0.8 * (t * 0.2).sin().abs()),
                stddev_ms: round2(0.28 + 0.14 * (t * 0.4).cos().abs()),
                loss_pct: 0.0,
                status: GatewayHealth::Up,
            },
            GatewayStatus {
                name: "WG-SG_v4".to_string(),
                source: GatewaySource::Dpinger,
                target: None,
                rtt_ms: round2(41.5 + 3.6 * (t * 0.15).sin().abs()),
                stddev_ms: round2(0.64 + 0.35 * (t * 0.3).cos().abs()),
                loss_pct: 0.0,
                status: GatewayHealth::Up,
            },
            GatewayStatus {
                name: "WG-SG_v6".to_string(),
                source: GatewaySource::Dpinger,
                target: None,
                rtt_ms: round2(43.2 + 3.4 * (t * 0.14).cos().abs()),
                stddev_ms: round2(0.72 + 0.28 * (t * 0.25).sin().abs()),
                loss_pct: 0.0,
                status: GatewayHealth::Up,
            },
            GatewayStatus {
                name: "WG-Backup_v4".to_string(),
                source: GatewaySource::Dpinger,
                target: None,
                rtt_ms: round2(18.4 + 2.1 * (t * 0.19).cos().abs()),
                stddev_ms: round2(0.42 + 0.18 * (t * 0.27).sin().abs()),
                loss_pct: 0.0,
                status: GatewayHealth::Up,
            },
            GatewayStatus {
                name: "Cloudflare".to_string(),
                source: GatewaySource::TcpProbe,
                target: Some("1.1.1.1:443".to_string()),
                rtt_ms: round2(4.4 + 0.9 * (t * 0.12).sin().abs()),
                stddev_ms: 0.38,
                loss_pct: 0.0,
                status: GatewayHealth::Up,
            },
            GatewayStatus {
                name: "Google".to_string(),
                source: GatewaySource::TcpProbe,
                target: Some("8.8.8.8:443".to_string()),
                rtt_ms: round2(8.9 + 1.5 * (t * 0.16).cos().abs()),
                stddev_ms: 0.56,
                loss_pct: 0.0,
                status: GatewayHealth::Up,
            },
        ];

        (system, rates, gateways)
    }

    pub fn collect_devices(&self) -> Vec<DeviceInfo> {
        let exp = now_unix_secs() + 43_200;
        let base_dev = |mac: &str,
                        ipv4s: Vec<&str>,
                        ipv6s: Vec<&str>,
                        hostname: &str,
                        vendor: &str,
                        iface: &str,
                        iface_label: &str,
                        lease_expiry_unix: Option<i64>,
                        status: DeviceStatus| DeviceInfo {
            mac: mac.into(),
            ipv4s: ipv4s.into_iter().map(String::from).collect(),
            ipv6s: ipv6s.into_iter().map(String::from).collect(),
            hostname: Some(hostname.into()),
            vendor: Some(vendor.into()),
            iface: iface.into(),
            iface_label: iface_label.into(),
            lease_expiry_unix,
            status,
            rx_bps: 0.0,
            tx_bps: 0.0,
            total_rx_bytes: 0,
            total_tx_bytes: 0,
            active_flows: 0,
            history_rx: Vec::new(),
            history_tx: Vec::new(),
            first_seen_unix_ms: None,
            last_seen_unix_ms: None,
        };

        vec![
            base_dev(
                "00:00:5e:00:53:01",
                vec!["192.168.10.20"],
                vec!["2001:db8:20::20", "fe80::200:5eff:fe00:5301"],
                "studio-mac",
                "Apple, Inc.",
                "igc0",
                "LAN",
                Some(exp),
                DeviceStatus::Online,
            ),
            base_dev(
                "00:00:5e:00:53:02",
                vec!["192.168.10.42"],
                vec!["2001:db8:20::42", "fe80::200:5eff:fe00:5302"],
                "macbook-pro",
                "Apple, Inc.",
                "igc0",
                "LAN",
                Some(exp - 3600),
                DeviceStatus::Online,
            ),
            base_dev(
                "00:00:5e:00:53:03",
                vec!["192.168.10.55"],
                vec!["fe80::200:5eff:fe00:5303"],
                "ipad-pro",
                "Apple, Inc.",
                "igc0",
                "LAN",
                Some(exp - 7200),
                DeviceStatus::Online,
            ),
            base_dev(
                "00:00:5e:00:53:04",
                vec!["192.168.10.68"],
                vec![],
                "apple-tv",
                "Apple, Inc.",
                "igc0",
                "LAN",
                Some(exp - 5400),
                DeviceStatus::Online,
            ),
            base_dev(
                "00:00:5e:00:53:05",
                vec!["192.168.10.84"],
                vec!["2001:db8:20::84"],
                "workstation",
                "Intel Corporate",
                "igc0",
                "LAN",
                Some(exp - 1800),
                DeviceStatus::Online,
            ),
            base_dev(
                "00:00:5e:00:53:06",
                vec!["192.168.20.10"],
                vec![],
                "backup-nas",
                "Intel Corporate",
                "igc1",
                "NAS",
                None,
                DeviceStatus::Online,
            ),
            base_dev(
                "00:00:5e:00:53:07",
                vec!["192.168.40.10"],
                vec!["fe80::200:5eff:fe00:5307"],
                "pve-node1",
                "Proxmox Server Solutions",
                "vtnet1",
                "PRXMX",
                None,
                DeviceStatus::Online,
            ),
            base_dev(
                "00:00:5e:00:53:08",
                vec!["192.168.30.15"],
                vec![],
                "smart-hub",
                "Signify B.V.",
                "vlan0.2",
                "IoT",
                Some(exp - 3600),
                DeviceStatus::Online,
            ),
            base_dev(
                "00:00:5e:00:53:09",
                vec!["192.168.30.48"],
                vec![],
                "robot-vacuum",
                "Beijing Roborock Technology",
                "vlan0.2",
                "IoT",
                Some(exp - 25000),
                DeviceStatus::Stale,
            ),
        ]
    }

    pub fn mock_client_seed_totals(&self) -> Vec<ClientTrafficSeed> {
        const GB: u64 = 1_000_000_000;
        const MB: u64 = 1_000_000;
        vec![
            ClientTrafficSeed { mac: "00:00:5e:00:53:01".into(), total_rx_bytes: 18 * GB + 400 * MB, total_tx_bytes: 4 * GB + 200 * MB },
            ClientTrafficSeed { mac: "00:00:5e:00:53:02".into(), total_rx_bytes: 12 * GB + 600 * MB, total_tx_bytes: 3 * GB + 100 * MB },
            ClientTrafficSeed { mac: "00:00:5e:00:53:03".into(), total_rx_bytes: 3 * GB + 400 * MB, total_tx_bytes: 420 * MB },
            ClientTrafficSeed { mac: "00:00:5e:00:53:04".into(), total_rx_bytes: 42 * GB + 800 * MB, total_tx_bytes: 1 * GB + 100 * MB },
            ClientTrafficSeed { mac: "00:00:5e:00:53:05".into(), total_rx_bytes: 64 * GB + 500 * MB, total_tx_bytes: 21 * GB + 800 * MB },
            ClientTrafficSeed { mac: "00:00:5e:00:53:06".into(), total_rx_bytes: 148 * GB + 200 * MB, total_tx_bytes: 214 * GB + 600 * MB },
            ClientTrafficSeed { mac: "00:00:5e:00:53:07".into(), total_rx_bytes: 28 * GB + 400 * MB, total_tx_bytes: 19 * GB + 700 * MB },
            ClientTrafficSeed { mac: "00:00:5e:00:53:08".into(), total_rx_bytes: 68 * MB, total_tx_bytes: 42 * MB },
            ClientTrafficSeed { mac: "00:00:5e:00:53:09".into(), total_rx_bytes: 12 * MB, total_tx_bytes: 8 * MB },
        ]
    }

    /// Generates smooth, varied per-client live rates (bytes/sec), byte deltas, and active PF flows.
    pub fn collect_client_traffic(&mut self, dt_secs: f64) -> Vec<ClientTrafficSample> {
        self.traffic_tick += 1;
        let t = self.traffic_tick as f64;
        let dt = dt_secs.max(0.5);

        // (mac, base_rx_bytes_per_sec, base_tx_bytes_per_sec, base_flows, online)
        let profiles: &[(&str, f64, f64, u32, bool)] = &[
            ("00:00:5e:00:53:01", 4_500_000.0, 1_200_000.0, 34, true),  // studio-mac
            ("00:00:5e:00:53:02", 2_800_000.0, 850_000.0, 26, true),    // macbook-pro
            ("00:00:5e:00:53:03", 650_000.0, 110_000.0, 11, true),      // ipad-pro
            ("00:00:5e:00:53:04", 3_600_000.0, 95_000.0, 9, true),      // apple-tv
            ("00:00:5e:00:53:05", 7_200_000.0, 2_600_000.0, 44, true),  // workstation
            ("00:00:5e:00:53:06", 11_500_000.0, 18_200_000.0, 24, true),// backup-nas
            ("00:00:5e:00:53:07", 2_100_000.0, 1_900_000.0, 31, true),  // pve-node1
            ("00:00:5e:00:53:08", 4_200.0, 2_800.0, 4, true),           // smart-hub
            ("00:00:5e:00:53:09", 0.0, 0.0, 0, false),                  // robot-vacuum (stale)
        ];

        profiles
            .iter()
            .enumerate()
            .map(|(idx, &(mac, base_rx, base_tx, base_flows, online))| {
                if !online {
                    return ClientTrafficSample {
                        mac: mac.into(),
                        rx_bps: 0.0,
                        tx_bps: 0.0,
                        delta_rx_bytes: 0,
                        delta_tx_bytes: 0,
                        active_flows: 0,
                    };
                }
                let phase = t * 0.23 + (idx as f64) * 1.17;
                let slow_env = 0.35 + 0.65 * ((t * 0.05 + (idx as f64) * 0.8).sin() * 0.5 + 0.5);
                let burst_rx = ((t * 0.13 + (idx as f64) * 0.9).sin().max(0.0)).powi(3) * 0.85;
                let burst_tx = ((t * 0.11 + 1.2 + (idx as f64) * 0.7).cos().max(0.0)).powi(3) * 0.80;

                let rx_wave = (0.18 + 0.42 * phase.sin().abs() + 0.20 * (phase * 1.7).cos().abs())
                    * slow_env
                    + burst_rx;
                let tx_wave = (0.16 + 0.38 * (phase * 1.3 + 0.5).cos().abs() + 0.18 * (phase * 2.1).sin().abs())
                    * slow_env
                    + burst_tx;

                let rx_bps = round2(base_rx * rx_wave);
                let tx_bps = round2(base_tx * tx_wave);
                let delta_rx_bytes = (rx_bps * dt).round().max(0.0) as u64;
                let delta_tx_bytes = (tx_bps * dt).round().max(0.0) as u64;
                let flow_jitter = ((phase * 0.9).sin() * ((base_flows as f64) * 0.22)).round() as i32;
                let active_flows = (base_flows as i32 + flow_jitter).max(1) as u32;

                ClientTrafficSample {
                    mac: mac.into(),
                    rx_bps,
                    tx_bps,
                    delta_rx_bytes,
                    delta_tx_bytes,
                    active_flows,
                }
            })
            .collect()
    }

    /// Generates realistic, RFC-safe active connections per mock client (RFC 5737 / RFC 1918 only).
    pub fn collect_client_flows(&mut self, dt_secs: f64) -> Vec<ActiveConnection> {
        let t = self.traffic_tick as f64;
        let dt = dt_secs.max(1.0);

        struct MockFlowSpec {
            id: &'static str,
            client_mac: &'static str,
            client_ip: &'static str,
            remote_ip: &'static str,
            remote_port: u16,
            destination: &'static str,
            protocol: &'static str,
            egress: &'static str,
            action: &'static str,
            state: &'static str,
            base_rx: f64,
            base_tx: f64,
            seed_bytes: u64,
            base_age: u64,
            idle_offset_secs: i64,
        }

        const SPECS: &[MockFlowSpec] = &[
            // studio-mac — varied bandwidth vs total vs recency so all 3 sort modes visibly reorder
            MockFlowSpec {
                id: "mock0101:aa01",
                client_mac: "00:00:5e:00:53:01",
                client_ip: "192.168.10.20",
                remote_ip: "198.51.100.25",
                remote_port: 443,
                destination: "www.figma.com",
                protocol: "TCP/TLS",
                egress: "ProtonSG",
                action: "vpn",
                state: "ESTABLISHED",
                base_rx: 2_450_000.0,
                base_tx: 485_000.0,
                seed_bytes: 18_400_000,
                base_age: 1420,
                idle_offset_secs: 6,
            },
            MockFlowSpec {
                id: "mock0102:aa01",
                client_mac: "00:00:5e:00:53:01",
                client_ip: "192.168.10.20",
                remote_ip: "198.51.100.34",
                remote_port: 443,
                destination: "objects.githubusercontent.com",
                protocol: "TCP/TLS",
                egress: "ProtonSG",
                action: "vpn",
                state: "ESTABLISHED",
                base_rx: 640_000.0,
                base_tx: 48_000.0,
                seed_bytes: 49_600_000,
                base_age: 315,
                idle_offset_secs: 18,
            },
            MockFlowSpec {
                id: "mock0103:aa01",
                client_mac: "00:00:5e:00:53:01",
                client_ip: "192.168.10.20",
                remote_ip: "192.168.20.10",
                remote_port: 445,
                destination: "media.home.example",
                protocol: "TCP",
                egress: "Local (NAS)",
                action: "local",
                state: "ESTABLISHED",
                base_rx: 420_000.0,
                base_tx: 95_000.0,
                seed_bytes: 412_000_000,
                base_age: 4820,
                idle_offset_secs: 52,
            },
            MockFlowSpec {
                id: "mock0104:aa01",
                client_mac: "00:00:5e:00:53:01",
                client_ip: "192.168.10.20",
                remote_ip: "203.0.113.42",
                remote_port: 443,
                destination: "open.spotify.com",
                protocol: "UDP/QUIC",
                egress: "WAN",
                action: "direct",
                state: "ESTABLISHED",
                base_rx: 145_000.0,
                base_tx: 14_000.0,
                seed_bytes: 4_850_000,
                base_age: 2640,
                idle_offset_secs: 95,
            },
            MockFlowSpec {
                id: "mock0105:aa01",
                client_mac: "00:00:5e:00:53:01",
                client_ip: "192.168.10.20",
                remote_ip: "198.51.100.14",
                remote_port: 443,
                destination: "www.wikipedia.org",
                protocol: "TCP/TLS",
                egress: "WAN",
                action: "direct",
                state: "ESTABLISHED",
                base_rx: 28_000.0,
                base_tx: 6_500.0,
                seed_bytes: 820_000,
                base_age: 14,
                idle_offset_secs: 0,
            },
            MockFlowSpec {
                id: "mock0106:aa01",
                client_mac: "00:00:5e:00:53:01",
                client_ip: "192.168.10.20",
                remote_ip: "192.168.40.10",
                remote_port: 22,
                destination: "pve-node1.home.example",
                protocol: "TCP/SSH",
                egress: "Local (PRXMX)",
                action: "local",
                state: "ESTABLISHED",
                base_rx: 6_400.0,
                base_tx: 3_200.0,
                seed_bytes: 340_000,
                base_age: 980,
                idle_offset_secs: 210,
            },
            // macbook-pro
            MockFlowSpec {
                id: "mock0201:aa02",
                client_mac: "00:00:5e:00:53:02",
                client_ip: "192.168.10.42",
                remote_ip: "198.51.100.34",
                remote_port: 443,
                destination: "objects.githubusercontent.com",
                protocol: "TCP/TLS",
                egress: "ProtonSG",
                action: "vpn",
                state: "ESTABLISHED",
                base_rx: 780_000.0,
                base_tx: 210_000.0,
                seed_bytes: 12_900_000,
                base_age: 640,
                idle_offset_secs: 11,
            },
            MockFlowSpec {
                id: "mock0202:aa02",
                client_mac: "00:00:5e:00:53:02",
                client_ip: "192.168.10.42",
                remote_ip: "192.0.2.88",
                remote_port: 443,
                destination: "api.anthropic.com",
                protocol: "TCP/TLS",
                egress: "ProtonSG",
                action: "vpn",
                state: "ESTABLISHED",
                base_rx: 125_000.0,
                base_tx: 64_000.0,
                seed_bytes: 3_200_000,
                base_age: 210,
                idle_offset_secs: 1,
            },
            MockFlowSpec {
                id: "mock0203:aa02",
                client_mac: "00:00:5e:00:53:02",
                client_ip: "192.168.10.42",
                remote_ip: "192.168.40.15",
                remote_port: 8123,
                destination: "ha.home.example",
                protocol: "TCP",
                egress: "Local (PRXMX)",
                action: "local",
                state: "ESTABLISHED",
                base_rx: 18_500.0,
                base_tx: 4_200.0,
                seed_bytes: 28_400_000,
                base_age: 3600,
                idle_offset_secs: 64,
            },
            MockFlowSpec {
                id: "mock0204:aa02",
                client_mac: "00:00:5e:00:53:02",
                client_ip: "192.168.10.42",
                remote_ip: "203.0.113.19",
                remote_port: 443,
                destination: "cdn.jsdelivr.net",
                protocol: "UDP/QUIC",
                egress: "WAN",
                action: "direct",
                state: "SINGLE",
                base_rx: 42_000.0,
                base_tx: 5_100.0,
                seed_bytes: 480_000,
                base_age: 45,
                idle_offset_secs: 0,
            },
            // workstation
            MockFlowSpec {
                id: "mock0501:aa05",
                client_mac: "00:00:5e:00:53:05",
                client_ip: "192.168.10.84",
                remote_ip: "192.168.20.10",
                remote_port: 443,
                destination: "media.home.example",
                protocol: "TCP/TLS",
                egress: "Local (NAS)",
                action: "local",
                state: "ESTABLISHED",
                base_rx: 3_400_000.0,
                base_tx: 1_200_000.0,
                seed_bytes: 284_000_000,
                base_age: 5400,
                idle_offset_secs: 4,
            },
            MockFlowSpec {
                id: "mock0502:aa05",
                client_mac: "00:00:5e:00:53:05",
                client_ip: "192.168.10.84",
                remote_ip: "198.51.100.77",
                remote_port: 443,
                destination: "registry-1.docker.io",
                protocol: "TCP/TLS",
                egress: "ProtonVN",
                action: "vpn",
                state: "ESTABLISHED",
                base_rx: 1_450_000.0,
                base_tx: 95_000.0,
                seed_bytes: 64_500_000,
                base_age: 410,
                idle_offset_secs: 0,
            },
            MockFlowSpec {
                id: "mock0503:aa05",
                client_mac: "00:00:5e:00:53:05",
                client_ip: "192.168.10.84",
                remote_ip: "198.51.100.25",
                remote_port: 443,
                destination: "www.figma.com",
                protocol: "TCP/TLS",
                egress: "ProtonSG",
                action: "vpn",
                state: "ESTABLISHED",
                base_rx: 210_000.0,
                base_tx: 48_000.0,
                seed_bytes: 6_800_000,
                base_age: 880,
                idle_offset_secs: 135,
            },
            // apple-tv
            MockFlowSpec {
                id: "mock0401:aa04",
                client_mac: "00:00:5e:00:53:04",
                client_ip: "192.168.10.68",
                remote_ip: "192.168.20.10",
                remote_port: 8096,
                destination: "media.home.example",
                protocol: "TCP",
                egress: "Local (NAS)",
                action: "local",
                state: "ESTABLISHED",
                base_rx: 2_800_000.0,
                base_tx: 64_000.0,
                seed_bytes: 420_000_000,
                base_age: 1920,
                idle_offset_secs: 2,
            },
            MockFlowSpec {
                id: "mock0402:aa04",
                client_mac: "00:00:5e:00:53:04",
                client_ip: "192.168.10.68",
                remote_ip: "203.0.113.90",
                remote_port: 443,
                destination: "www.youtube.com",
                protocol: "UDP/QUIC",
                egress: "WAN",
                action: "direct",
                state: "ESTABLISHED",
                base_rx: 940_000.0,
                base_tx: 22_000.0,
                seed_bytes: 38_000_000,
                base_age: 740,
                idle_offset_secs: 28,
            },
            // backup-nas
            MockFlowSpec {
                id: "mock0601:aa06",
                client_mac: "00:00:5e:00:53:06",
                client_ip: "192.168.20.10",
                remote_ip: "192.0.2.44",
                remote_port: 443,
                destination: "s3.backup.example",
                protocol: "TCP/TLS",
                egress: "WAN",
                action: "direct",
                state: "ESTABLISHED",
                base_rx: 480_000.0,
                base_tx: 6_200_000.0,
                seed_bytes: 980_000_000,
                base_age: 7200,
                idle_offset_secs: 0,
            },
            // smart-hub
            MockFlowSpec {
                id: "mock0801:aa08",
                client_mac: "00:00:5e:00:53:08",
                client_ip: "192.168.30.15",
                remote_ip: "192.168.40.15",
                remote_port: 1883,
                destination: "ha.home.example",
                protocol: "TCP",
                egress: "Local (PRXMX)",
                action: "local",
                state: "ESTABLISHED",
                base_rx: 1_800.0,
                base_tx: 1_400.0,
                seed_bytes: 215_000,
                base_age: 14_400,
                idle_offset_secs: 15,
            },
        ];

        let now_ms = now_unix_ms();
        let mut flows: Vec<ActiveConnection> = SPECS
            .iter()
            .enumerate()
            .map(|(idx, s)| {
                let phase = t * 0.31 + (idx as f64) * 1.37;
                let wave = 0.25 + 0.75 * (phase.sin().abs() * 0.65 + (phase * 1.7).cos().abs() * 0.35);
                let rx_bps = round2(s.base_rx * wave);
                let tx_bps = round2(s.base_tx * (0.4 + 0.6 * (phase * 0.9).cos().abs()));
                let rate_bps = round2(rx_bps + tx_bps);
                let delta_bytes = (rate_bps * dt).round().max(0.0) as u64;
                let total_bytes = {
                    let entry = self
                        .flow_totals
                        .entry(s.id.to_string())
                        .or_insert(s.seed_bytes);
                    *entry = entry.saturating_add(delta_bytes);
                    *entry
                };
                let last_active_unix_ms = now_ms.saturating_sub(s.idle_offset_secs.saturating_mul(1000));

                ActiveConnection {
                    id: s.id.to_string(),
                    client_mac: s.client_mac.to_string(),
                    client_ip: s.client_ip.to_string(),
                    remote_ip: s.remote_ip.to_string(),
                    remote_port: s.remote_port,
                    destination: s.destination.to_string(),
                    protocol: s.protocol.to_string(),
                    egress: s.egress.to_string(),
                    action: s.action.to_string(),
                    state: s.state.to_string(),
                    rate_bps,
                    rx_bps,
                    tx_bps,
                    total_bytes,
                    age_secs: s.base_age + self.traffic_tick * 2,
                    last_active_unix_ms,
                }
            })
            .collect();

        flows.sort_by(|a, b| {
            a.client_mac
                .cmp(&b.client_mac)
                .then_with(|| b.rate_bps.total_cmp(&a.rate_bps))
                .then_with(|| b.total_bytes.cmp(&a.total_bytes))
        });
        flows
    }

    /// Generates realistic, RFC-safe DNS query events (either an initial startup backfill
    /// or a small live streaming batch every 2s).
    pub fn collect_dns_events(&mut self, seed: bool) -> Vec<DnsQueryEvent> {
        const CLIENTS: &[(&str, &str)] = &[
            ("00:00:5e:00:53:01", "192.168.10.20"), // studio-mac
            ("00:00:5e:00:53:02", "192.168.10.42"), // macbook-pro
            ("00:00:5e:00:53:04", "192.168.10.68"), // apple-tv
            ("00:00:5e:00:53:05", "192.168.10.84"), // workstation
            ("00:00:5e:00:53:06", "192.168.20.10"), // backup-nas
            ("00:00:5e:00:53:08", "192.168.30.15"), // smart-hub
        ];

        // (query_type, domain, result, answer, blocklist, resolve_ms)
        const TEMPLATES: &[(&str, &str, &str, Option<&str>, Option<&str>, i32)] = &[
            ("A", "www.figma.com", "forwarded", Some("198.51.100.25"), None, 21),
            ("HTTPS", "objects.githubusercontent.com", "cached", Some("198.51.100.34"), None, 1),
            ("A", "www.wikipedia.org", "forwarded", Some("198.51.100.14"), None, 18),
            ("A", "media.home.example", "local", Some("192.168.20.10"), None, 0),
            ("A", "ha.home.example", "local", Some("192.168.40.15"), None, 0),
            ("A", "open.spotify.com", "cached", Some("203.0.113.42"), None, 1),
            ("A", "ads.tracker.example", "blocked", None, Some("hagezi-pro"), 0),
            ("AAAA", "api.github.com", "forwarded", Some("2001:db8:1::34"), None, 24),
            ("A", "cdn.jsdelivr.net", "cached", Some("203.0.113.19"), None, 1),
            ("HTTPS", "api.anthropic.com", "forwarded", Some("192.0.2.88"), None, 19),
            ("A", "telemetry.metrics.example", "blocked", None, Some("oisd-big"), 0),
            ("A", "pve-node1.home.example", "local", Some("192.168.40.10"), None, 0),
            ("A", "www.youtube.com", "cached", Some("203.0.113.90"), None, 1),
            ("AAAA", "www.cloudflare.com", "forwarded", Some("2001:db8:1::11"), None, 12),
            ("PTR", "10.20.168.192.in-addr.arpa", "local", None, None, 0),
            ("A", "registry-1.docker.io", "forwarded", Some("198.51.100.77"), None, 27),
        ];

        let now = now_unix_secs();
        let mut out = Vec::new();

        if seed {
            // Seed 6 recent DNS rows per active mock client spanning the last ~55 seconds
            for step in (0..36_usize).rev() {
                let (mac, ip) = CLIENTS[step % CLIENTS.len()];
                let (qtype, domain, result, answer, blocklist, ms) =
                    TEMPLATES[(step * 3 + step / CLIENTS.len()) % TEMPLATES.len()];
                out.push(DnsQueryEvent {
                    seq: 0,
                    ts_unix: now - (step as i64) * 2,
                    client_mac: Some(mac.to_string()),
                    client_ip: ip.to_string(),
                    query_type: qtype.to_string(),
                    domain: domain.to_string(),
                    result: result.to_string(),
                    answer: answer.map(String::from),
                    blocklist: blocklist.map(String::from),
                    rcode: 0,
                    resolve_ms: ms,
                });
            }
            return out;
        }

        self.dns_tick += 1;
        let base = self.dns_tick as usize;
        // Emit 3 new live DNS events per poll across rotating mock clients
        for offset in 0..3_usize {
            let idx = (base * 3 + offset) % CLIENTS.len();
            let tmpl_idx = (base * 5 + offset * 7) % TEMPLATES.len();
            let (mac, ip) = CLIENTS[idx];
            let (qtype, domain, result, answer, blocklist, ms) = TEMPLATES[tmpl_idx];
            out.push(DnsQueryEvent {
                seq: 0,
                ts_unix: now,
                client_mac: Some(mac.to_string()),
                client_ip: ip.to_string(),
                query_type: qtype.to_string(),
                domain: domain.to_string(),
                result: result.to_string(),
                answer: answer.map(String::from),
                blocklist: blocklist.map(String::from),
                rcode: 0,
                resolve_ms: ms,
            });
        }
        out
    }
}

fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn now_unix_ms() -> i64 {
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

    #[test]
    fn mock_flows_populate_varied_last_active_and_reorder_across_sort_modes() {
        let mut mock = MockCollector::new();
        let flows = mock.collect_client_flows(2.0);
        let studio: Vec<&ActiveConnection> = flows
            .iter()
            .filter(|f| f.client_mac == "00:00:5e:00:53:01")
            .collect();
        assert!(studio.len() >= 5);
        assert!(studio.iter().all(|f| f.last_active_unix_ms > 0));

        let top_bw = studio
            .iter()
            .max_by(|a, b| a.rate_bps.total_cmp(&b.rate_bps))
            .unwrap();
        let top_total = studio.iter().max_by_key(|f| f.total_bytes).unwrap();
        let top_recent = studio.iter().max_by_key(|f| f.last_active_unix_ms).unwrap();

        // Sorting by Bandwidth, Total, and Recent must produce distinct leaders!
        assert_ne!(top_bw.id, top_total.id);
        assert_ne!(top_bw.id, top_recent.id);
        assert_ne!(top_total.id, top_recent.id);
    }
}
