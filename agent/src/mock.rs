use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

use opnsense_shared::{
    DeviceInfo, DeviceStatus, GatewayHealth, GatewaySource, GatewayStatus, HelloPayload,
    InterfaceRate, SystemSnapshot,
};

pub struct MockCollector {
    tick_num: u64,
    boot_time_unix: i64,
    totals: HashMap<String, (u64, u64, u64, u64)>,
}

impl MockCollector {
    pub fn new() -> Self {
        let now = now_unix_secs();
        Self {
            tick_num: 0,
            boot_time_unix: now - (4 * 86_400 + 13 * 3600 + 27 * 60),
            totals: HashMap::new(),
        }
    }

    pub fn collect_hello(&self) -> HelloPayload {
        HelloPayload {
            agent_version: format!("{}-mock", env!("CARGO_PKG_VERSION")),
            hostname: "opnsense.home.arpa".to_string(),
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

        let user = round2(12.0 + 7.5 * (t * 0.17).sin().abs() + 2.5 * (t * 0.53).cos().abs());
        let nice = round2(0.4 + 0.3 * (t * 0.11).sin().abs());
        let sys = round2(6.5 + 3.2 * (t * 0.23).cos().abs());
        let intr = round2(2.2 + 2.8 * (t * 0.31).sin().abs());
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
            load_1m: round2(0.38 + 0.28 * (t * 0.09).sin().abs()),
            load_5m: round2(0.44 + 0.12 * (t * 0.04).cos().abs()),
            load_15m: 0.41,
            mem_total_bytes: mem_total,
            mem_used_bytes: mem_used,
            mem_active_bytes: mem_active,
            mem_wired_bytes: mem_wired,
            mem_inactive_bytes: mem_inactive,
            mem_free_bytes: mem_free,
            uptime_secs: (now_unix_secs() - self.boot_time_unix).max(0) as u64,
            wan_ipv4: Some("203.0.113.42".to_string()),
            wan_ipv6_prefix: Some("2001:db8:100:10::/64".to_string()),
        };

        let mut rates = Vec::with_capacity(ifaces.len());
        for (idx, (iface, label)) in ifaces.iter().enumerate() {
            let phase = t * 0.21 + (idx as f64) * 1.1;
            let (base_rx_mbps, base_tx_mbps) = match label.as_str() {
                "WAN" | "GPON" => (145.0, 42.0),
                "LAN" => (118.0, 38.0),
                "NAS" => (410.0, 225.0),
                "PRXMX" => (86.0, 64.0),
                "IoT" => (4.2, 1.8),
                "ProtonSG" => (28.0, 9.5),
                "ProtonVN" => (12.0, 4.1),
                "TLSCL" => (6.5, 5.2),
                _ => (10.0, 3.0),
            };
            let rx_bps =
                ((base_rx_mbps * (0.55 + 0.45 * phase.sin().abs())) * 1_000_000.0) as u64;
            let tx_bps =
                ((base_tx_mbps * (0.50 + 0.50 * (phase * 1.3).cos().abs())) * 1_000_000.0) as u64;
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
                rx_drops: if label == "WAN" { 3 } else { 0 },
                tx_drops: 0,
                link_up: true,
            });
        }

        let gateways = vec![
            GatewayStatus {
                name: "WAN_PPPOE".to_string(),
                source: GatewaySource::Dpinger,
                target: None,
                rtt_ms: round2(3.8 + 0.9 * (t * 0.2).sin().abs()),
                stddev_ms: round2(0.32 + 0.15 * (t * 0.4).cos().abs()),
                loss_pct: 0.0,
                status: GatewayHealth::Up,
            },
            GatewayStatus {
                name: "ProtonSG_v4".to_string(),
                source: GatewaySource::Dpinger,
                target: None,
                rtt_ms: round2(49.5 + 4.2 * (t * 0.15).sin().abs()),
                stddev_ms: round2(0.71 + 0.4 * (t * 0.3).cos().abs()),
                loss_pct: 0.0,
                status: GatewayHealth::Up,
            },
            GatewayStatus {
                name: "ProtonSG_v6".to_string(),
                source: GatewaySource::Dpinger,
                target: None,
                rtt_ms: round2(51.8 + 3.8 * (t * 0.14).cos().abs()),
                stddev_ms: round2(0.84 + 0.3 * (t * 0.25).sin().abs()),
                loss_pct: 0.0,
                status: GatewayHealth::Up,
            },
            GatewayStatus {
                name: "ProtonVN_v4".to_string(),
                source: GatewaySource::Dpinger,
                target: None,
                rtt_ms: round2(18.2 + 2.4 * (t * 0.19).cos().abs()),
                stddev_ms: round2(0.45 + 0.2 * (t * 0.27).sin().abs()),
                loss_pct: 0.0,
                status: GatewayHealth::Up,
            },
            GatewayStatus {
                name: "Cloudflare".to_string(),
                source: GatewaySource::TcpProbe,
                target: Some("1.1.1.1:443".to_string()),
                rtt_ms: round2(4.6 + 1.1 * (t * 0.12).sin().abs()),
                stddev_ms: 0.41,
                loss_pct: 0.0,
                status: GatewayHealth::Up,
            },
            GatewayStatus {
                name: "Google".to_string(),
                source: GatewaySource::TcpProbe,
                target: Some("8.8.8.8:443".to_string()),
                rtt_ms: round2(9.2 + 1.8 * (t * 0.16).cos().abs()),
                stddev_ms: 0.63,
                loss_pct: 0.0,
                status: GatewayHealth::Up,
            },
        ];

        (system, rates, gateways)
    }

    pub fn collect_devices(&self) -> Vec<DeviceInfo> {
        let exp = now_unix_secs() + 43_200;
        vec![
            DeviceInfo {
                mac: "00:00:5e:00:53:01".into(),
                ipv4s: vec!["192.168.10.98".into()],
                ipv6s: vec!["2001:db8:100:10::98".into(), "fe80::200:5eff:fe00:5301".into()],
                hostname: Some("macbook-pro".into()),
                vendor: Some("Apple, Inc.".into()),
                iface: "igc0".into(),
                iface_label: "LAN".into(),
                lease_expiry_unix: Some(exp),
                status: DeviceStatus::Online,
            },
            DeviceInfo {
                mac: "00:00:5e:00:53:02".into(),
                ipv4s: vec!["192.168.10.104".into()],
                ipv6s: vec!["fe80::200:5eff:fe00:5302".into()],
                hostname: Some("iphone-pro".into()),
                vendor: Some("Apple, Inc.".into()),
                iface: "igc0".into(),
                iface_label: "LAN".into(),
                lease_expiry_unix: Some(exp - 7200),
                status: DeviceStatus::Online,
            },
            DeviceInfo {
                mac: "00:00:5e:00:53:03".into(),
                ipv4s: vec!["192.168.20.2".into()],
                ipv6s: vec![],
                hostname: Some("truenas".into()),
                vendor: Some("Intel Corporate".into()),
                iface: "igc1".into(),
                iface_label: "NAS".into(),
                lease_expiry_unix: None,
                status: DeviceStatus::Online,
            },
            DeviceInfo {
                mac: "00:00:5e:00:53:04".into(),
                ipv4s: vec!["192.168.40.10".into()],
                ipv6s: vec!["fe80::200:5eff:fe00:5304".into()],
                hostname: Some("pve-node1".into()),
                vendor: Some("Proxmox Server Solutions".into()),
                iface: "vtnet1".into(),
                iface_label: "PRXMX".into(),
                lease_expiry_unix: None,
                status: DeviceStatus::Online,
            },
            DeviceInfo {
                mac: "00:00:5e:00:53:05".into(),
                ipv4s: vec!["192.168.40.21".into()],
                ipv6s: vec![],
                hostname: Some("k3s-worker-01".into()),
                vendor: Some("Proxmox Server Solutions".into()),
                iface: "vtnet1".into(),
                iface_label: "PRXMX".into(),
                lease_expiry_unix: Some(exp - 1800),
                status: DeviceStatus::Online,
            },
            DeviceInfo {
                mac: "00:00:5e:00:53:06".into(),
                ipv4s: vec!["192.168.30.15".into()],
                ipv6s: vec![],
                hostname: Some("livingroom-ac".into()),
                vendor: Some("Espressif Inc.".into()),
                iface: "vlan0.2".into(),
                iface_label: "IoT".into(),
                lease_expiry_unix: Some(exp - 12000),
                status: DeviceStatus::Online,
            },
            DeviceInfo {
                mac: "00:00:5e:00:53:07".into(),
                ipv4s: vec!["192.168.30.22".into()],
                ipv6s: vec![],
                hostname: Some("hue-bridge".into()),
                vendor: Some("Signify B.V.".into()),
                iface: "vlan0.2".into(),
                iface_label: "IoT".into(),
                lease_expiry_unix: Some(exp - 3600),
                status: DeviceStatus::Online,
            },
            DeviceInfo {
                mac: "00:00:5e:00:53:08".into(),
                ipv4s: vec!["192.168.30.48".into()],
                ipv6s: vec![],
                hostname: Some("roborock-s8".into()),
                vendor: Some("Beijing Roborock Technology".into()),
                iface: "vlan0.2".into(),
                iface_label: "IoT".into(),
                lease_expiry_unix: Some(exp - 25000),
                status: DeviceStatus::Stale,
            },
        ]
    }
}

fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}
