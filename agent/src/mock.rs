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
    seeded: bool,
}

impl MockCollector {
    pub fn new() -> Self {
        let now = now_unix_secs();
        Self {
            tick_num: 0,
            boot_time_unix: now - (4 * 86_400 + 13 * 3600 + 27 * 60),
            totals: HashMap::new(),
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
        vec![
            DeviceInfo {
                mac: "00:00:5e:00:53:01".into(),
                ipv4s: vec!["192.168.10.20".into()],
                ipv6s: vec!["2001:db8:20::20".into(), "fe80::200:5eff:fe00:5301".into()],
                hostname: Some("studio-mac".into()),
                vendor: Some("Apple, Inc.".into()),
                iface: "igc0".into(),
                iface_label: "LAN".into(),
                lease_expiry_unix: Some(exp),
                status: DeviceStatus::Online,
            },
            DeviceInfo {
                mac: "00:00:5e:00:53:02".into(),
                ipv4s: vec!["192.168.10.42".into()],
                ipv6s: vec!["2001:db8:20::42".into(), "fe80::200:5eff:fe00:5302".into()],
                hostname: Some("macbook-pro".into()),
                vendor: Some("Apple, Inc.".into()),
                iface: "igc0".into(),
                iface_label: "LAN".into(),
                lease_expiry_unix: Some(exp - 3600),
                status: DeviceStatus::Online,
            },
            DeviceInfo {
                mac: "00:00:5e:00:53:03".into(),
                ipv4s: vec!["192.168.10.55".into()],
                ipv6s: vec!["fe80::200:5eff:fe00:5303".into()],
                hostname: Some("ipad-pro".into()),
                vendor: Some("Apple, Inc.".into()),
                iface: "igc0".into(),
                iface_label: "LAN".into(),
                lease_expiry_unix: Some(exp - 7200),
                status: DeviceStatus::Online,
            },
            DeviceInfo {
                mac: "00:00:5e:00:53:04".into(),
                ipv4s: vec!["192.168.10.68".into()],
                ipv6s: vec![],
                hostname: Some("apple-tv".into()),
                vendor: Some("Apple, Inc.".into()),
                iface: "igc0".into(),
                iface_label: "LAN".into(),
                lease_expiry_unix: Some(exp - 5400),
                status: DeviceStatus::Online,
            },
            DeviceInfo {
                mac: "00:00:5e:00:53:05".into(),
                ipv4s: vec!["192.168.10.84".into()],
                ipv6s: vec!["2001:db8:20::84".into()],
                hostname: Some("workstation".into()),
                vendor: Some("Intel Corporate".into()),
                iface: "igc0".into(),
                iface_label: "LAN".into(),
                lease_expiry_unix: Some(exp - 1800),
                status: DeviceStatus::Online,
            },
            DeviceInfo {
                mac: "00:00:5e:00:53:06".into(),
                ipv4s: vec!["192.168.20.10".into()],
                ipv6s: vec![],
                hostname: Some("backup-nas".into()),
                vendor: Some("Intel Corporate".into()),
                iface: "igc1".into(),
                iface_label: "NAS".into(),
                lease_expiry_unix: None,
                status: DeviceStatus::Online,
            },
            DeviceInfo {
                mac: "00:00:5e:00:53:07".into(),
                ipv4s: vec!["192.168.40.10".into()],
                ipv6s: vec!["fe80::200:5eff:fe00:5307".into()],
                hostname: Some("pve-node1".into()),
                vendor: Some("Proxmox Server Solutions".into()),
                iface: "vtnet1".into(),
                iface_label: "PRXMX".into(),
                lease_expiry_unix: None,
                status: DeviceStatus::Online,
            },
            DeviceInfo {
                mac: "00:00:5e:00:53:08".into(),
                ipv4s: vec!["192.168.30.15".into()],
                ipv6s: vec![],
                hostname: Some("smart-hub".into()),
                vendor: Some("Signify B.V.".into()),
                iface: "vlan0.2".into(),
                iface_label: "IoT".into(),
                lease_expiry_unix: Some(exp - 3600),
                status: DeviceStatus::Online,
            },
            DeviceInfo {
                mac: "00:00:5e:00:53:09".into(),
                ipv4s: vec!["192.168.30.48".into()],
                ipv6s: vec![],
                hostname: Some("robot-vacuum".into()),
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
