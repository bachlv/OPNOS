use std::net::Ipv6Addr;

use opnsense_shared::InterfaceRate;

/// Raw CPU tick counters from FreeBSD `kern.cp_time`: [user, nice, sys, intr, idle].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CpuTicks {
    pub user: u64,
    pub nice: u64,
    pub sys: u64,
    pub intr: u64,
    pub idle: u64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct CpuUsagePct {
    pub total: f64,
    pub user: f64,
    pub nice: f64,
    pub sys: f64,
    pub intr: f64,
    pub idle: f64,
}

/// Computes CPU utilization percentages from two consecutive `kern.cp_time` snapshots.
pub fn compute_cpu_delta(prev: CpuTicks, curr: CpuTicks) -> CpuUsagePct {
    let du = curr.user.saturating_sub(prev.user) as f64;
    let dn = curr.nice.saturating_sub(prev.nice) as f64;
    let ds = curr.sys.saturating_sub(prev.sys) as f64;
    let di = curr.intr.saturating_sub(prev.intr) as f64;
    let didle = curr.idle.saturating_sub(prev.idle) as f64;

    let total_ticks = du + dn + ds + di + didle;
    if total_ticks <= 0.0 {
        return CpuUsagePct {
            total: 0.0,
            user: 0.0,
            nice: 0.0,
            sys: 0.0,
            intr: 0.0,
            idle: 100.0,
        };
    }

    let user = (du / total_ticks) * 100.0;
    let nice = (dn / total_ticks) * 100.0;
    let sys = (ds / total_ticks) * 100.0;
    let intr = (di / total_ticks) * 100.0;
    let idle = (didle / total_ticks) * 100.0;
    let total = (100.0 - idle).clamp(0.0, 100.0);

    CpuUsagePct {
        total: round2(total),
        user: round2(user),
        nice: round2(nice),
        sys: round2(sys),
        intr: round2(intr),
        idle: round2(idle),
    }
}

/// Raw per-interface counters from FreeBSD `getifaddrs` (`if_data`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RawIfCounters {
    pub rx_bytes: u64,
    pub tx_bytes: u64,
    pub rx_packets: u64,
    pub tx_packets: u64,
    pub rx_errors: u64,
    pub tx_errors: u64,
    pub rx_drops: u64,
    pub tx_drops: u64,
    pub link_up: bool,
}

/// Computes throughput in bits/sec and packets/sec from two consecutive counter readings.
/// If a counter resets (e.g. PPPoE reconnect or WireGuard restart), delta falls back to 0.
pub fn compute_interface_rate(
    iface: &str,
    label: &str,
    prev: Option<&RawIfCounters>,
    curr: &RawIfCounters,
    elapsed_secs: f64,
) -> InterfaceRate {
    let (rx_bps, tx_bps, rx_pps, tx_pps) = match prev {
        Some(p) if elapsed_secs > 0.0 => {
            let drx_b = counter_delta(p.rx_bytes, curr.rx_bytes);
            let dtx_b = counter_delta(p.tx_bytes, curr.tx_bytes);
            let drx_p = counter_delta(p.rx_packets, curr.rx_packets);
            let dtx_p = counter_delta(p.tx_packets, curr.tx_packets);

            (
                ((drx_b as f64 * 8.0) / elapsed_secs).round() as u64,
                ((dtx_b as f64 * 8.0) / elapsed_secs).round() as u64,
                (drx_p as f64 / elapsed_secs).round() as u64,
                (dtx_p as f64 / elapsed_secs).round() as u64,
            )
        }
        _ => (0, 0, 0, 0),
    };

    InterfaceRate {
        iface: iface.to_string(),
        label: label.to_string(),
        rx_bps,
        tx_bps,
        rx_pps,
        tx_pps,
        rx_bytes_total: curr.rx_bytes,
        tx_bytes_total: curr.tx_bytes,
        rx_packets_total: curr.rx_packets,
        tx_packets_total: curr.tx_packets,
        rx_errors: curr.rx_errors,
        tx_errors: curr.tx_errors,
        rx_drops: curr.rx_drops,
        tx_drops: curr.tx_drops,
        link_up: curr.link_up,
    }
}

fn counter_delta(prev: u64, curr: u64) -> u64 {
    if curr >= prev {
        curr - prev
    } else {
        // Interface counter reset (e.g., interface flap/recreation)
        0
    }
}

fn round2(val: f64) -> f64 {
    (val * 100.0).round() / 100.0
}

/// Returns true if an IPv6 address is a globally routable unicast address (2000::/3).
pub fn is_global_unicast_v6(ip: Ipv6Addr) -> bool {
    if ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() {
        return false;
    }
    let first = ip.segments()[0];
    // Exclude link-local (fe80::/10) and ULA (fc00::/7)
    (first & 0xffc0) != 0xfe80 && (first & 0xfe00) != 0xfc00
}

/// Masks a global unicast IPv6 address to the given prefix length (defaulting to /64 when
/// outside 32..=64) and formats it as `<network>/<prefix_len>`.
pub fn format_ipv6_prefix(ip: Ipv6Addr, prefix_len: u8) -> Option<String> {
    if !is_global_unicast_v6(ip) {
        return None;
    }
    let len = if (32..=64).contains(&prefix_len) {
        prefix_len
    } else {
        64
    };
    let bits = u128::from(ip);
    let mask = !0u128 << (128 - len as u32);
    let net = Ipv6Addr::from(bits & mask);
    Some(format!("{net}/{len}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cpu_delta_normal_workload() {
        let prev = CpuTicks {
            user: 1000,
            nice: 100,
            sys: 500,
            intr: 200,
            idle: 8200,
        };
        let curr = CpuTicks {
            user: 1250, // +250 (25%)
            nice: 150,  // +50  (5%)
            sys: 650,   // +150 (15%)
            intr: 250,  // +50  (5%)
            idle: 8700, // +500 (50%)
        };
        let pct = compute_cpu_delta(prev, curr);
        assert_eq!(pct.user, 25.0);
        assert_eq!(pct.nice, 5.0);
        assert_eq!(pct.sys, 15.0);
        assert_eq!(pct.intr, 5.0);
        assert_eq!(pct.idle, 50.0);
        assert_eq!(pct.total, 50.0);
    }

    #[test]
    fn cpu_delta_zero_diff_is_idle() {
        let snap = CpuTicks {
            user: 10,
            nice: 0,
            sys: 5,
            intr: 2,
            idle: 100,
        };
        let pct = compute_cpu_delta(snap, snap);
        assert_eq!(pct.total, 0.0);
        assert_eq!(pct.idle, 100.0);
    }

    #[test]
    fn interface_rate_calculates_bps_and_pps() {
        let prev = RawIfCounters {
            rx_bytes: 1_000_000,
            tx_bytes: 500_000,
            rx_packets: 1000,
            tx_packets: 500,
            rx_errors: 1,
            tx_errors: 0,
            rx_drops: 2,
            tx_drops: 0,
            link_up: true,
        };
        let curr = RawIfCounters {
            rx_bytes: 2_250_000, // +1,250,000 bytes in 1s = 10,000,000 bps (10 Mbps)
            tx_bytes: 750_000,   // +250,000 bytes in 1s = 2,000,000 bps (2 Mbps)
            rx_packets: 2000,
            tx_packets: 750,
            rx_errors: 1,
            tx_errors: 0,
            rx_drops: 2,
            tx_drops: 0,
            link_up: true,
        };
        let rate = compute_interface_rate("pppoe0", "WAN", Some(&prev), &curr, 1.0);
        assert_eq!(rate.rx_bps, 10_000_000);
        assert_eq!(rate.tx_bps, 2_000_000);
        assert_eq!(rate.rx_pps, 1000);
        assert_eq!(rate.tx_pps, 250);
        assert!(rate.link_up);
    }

    #[test]
    fn interface_rate_handles_counter_reset() {
        let prev = RawIfCounters {
            rx_bytes: 9_000_000,
            tx_bytes: 8_000_000,
            rx_packets: 9000,
            tx_packets: 8000,
            ..Default::default()
        };
        let curr = RawIfCounters {
            rx_bytes: 1_000,
            tx_bytes: 500,
            rx_packets: 10,
            tx_packets: 5,
            link_up: true,
            ..Default::default()
        };
        let rate = compute_interface_rate("wg1", "ProtonSG", Some(&prev), &curr, 1.0);
        assert_eq!(rate.rx_bps, 0);
        assert_eq!(rate.tx_bps, 0);
        assert_eq!(rate.rx_pps, 0);
        assert_eq!(rate.tx_pps, 0);
    }

    #[test]
    fn formats_global_ipv6_prefix_and_ignores_local() {
        let global: Ipv6Addr = "2001:db8:100:10:200:5eff:fe00:5301".parse().unwrap();
        assert_eq!(
            format_ipv6_prefix(global, 64).as_deref(),
            Some("2001:db8:100:10::/64")
        );
        assert_eq!(
            format_ipv6_prefix(global, 56).as_deref(),
            Some("2001:db8:100::/56")
        );
        assert_eq!(
            format_ipv6_prefix(global, 128).as_deref(),
            Some("2001:db8:100:10::/64")
        );

        let link_local: Ipv6Addr = "fe80::1".parse().unwrap();
        assert_eq!(format_ipv6_prefix(link_local, 64), None);

        let ula: Ipv6Addr = "fd00:1234::1".parse().unwrap();
        assert_eq!(format_ipv6_prefix(ula, 64), None);
    }
}
