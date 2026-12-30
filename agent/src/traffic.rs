use std::collections::{BTreeMap, HashMap};
use std::net::IpAddr;

use opnsense_shared::{ClientTrafficSample, DeviceInfo};
use tokio::process::Command;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PfDirection {
    /// `<-` (inbound on `origif`, client initiated)
    In,
    /// `->` (outbound on `origif`, remote initiated to client)
    Out,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PfStateEntry {
    pub direction: PfDirection,
    pub right_ip: IpAddr,
    pub age_secs: u64,
    pub bytes_0: u64,
    pub bytes_1: u64,
    pub id: String,
    pub creatorid: String,
    pub origif: String,
}

#[derive(Default)]
struct PartialState {
    direction: Option<PfDirection>,
    right_ip: Option<IpAddr>,
    age_secs: Option<u64>,
    bytes: Option<(u64, u64)>,
    id: Option<String>,
    creatorid: Option<String>,
    origif: Option<String>,
}

impl PartialState {
    fn finalize(self) -> Option<PfStateEntry> {
        let (bytes_0, bytes_1) = self.bytes?;
        Some(PfStateEntry {
            direction: self.direction?,
            right_ip: self.right_ip?,
            age_secs: self.age_secs.unwrap_or(0),
            bytes_0,
            bytes_1,
            id: self.id?,
            creatorid: self.creatorid?,
            origif: self.origif?,
        })
    }
}

/// Extracts an `IpAddr` from a FreeBSD `pfctl -ss -vv` endpoint token:
/// - IPv4 with port: `192.168.10.42:50228`
/// - IPv4 bare (ICMP): `192.168.10.42`
/// - IPv6 with port: `2001:db8:20::42[56710]`
/// - IPv6 bracketed with port: `[2001:db8:20::42]:56710`
/// - IPv6 bare (ICMPv6): `2001:db8:20::42`
/// - Optional `%iface` scope zone is stripped.
pub fn parse_endpoint_ip(token: &str) -> Option<IpAddr> {
    let raw = token.trim().trim_end_matches(',');
    if raw.is_empty() {
        return None;
    }

    // Handle bracketed IPv6 `[addr]:port`
    if let Some(rest) = raw.strip_prefix('[') {
        if let Some((ip_part, _)) = rest.split_once(']') {
            let ip_part = ip_part.split('%').next().unwrap_or(ip_part);
            return ip_part.parse::<IpAddr>().ok();
        }
    }

    // Handle FreeBSD pfctl IPv6 `addr[port]` (or IPv4 `addr[id]`)
    if let Some((before_bracket, _)) = raw.split_once('[') {
        let ip_part = before_bracket.split('%').next().unwrap_or(before_bracket);
        return ip_part.parse::<IpAddr>().ok();
    }

    // Try direct parse (handles bare IPv4 and bare IPv6)
    let without_scope = raw.split('%').next().unwrap_or(raw);
    if let Ok(ip) = without_scope.parse::<IpAddr>() {
        return Some(ip);
    }

    // Handle IPv4 `a.b.c.d:port` (exactly one colon)
    if raw.matches(':').count() == 1 {
        if let Some((ip_part, _port)) = raw.split_once(':') {
            return ip_part.parse::<IpAddr>().ok();
        }
    }

    None
}

fn parse_header_line(line: &str) -> Option<(PfDirection, IpAddr)> {
    let (direction, right_rest) = if let Some((_, rest)) = line.split_once(" <- ") {
        (PfDirection::In, rest)
    } else if let Some((_, rest)) = line.split_once(" -> ") {
        (PfDirection::Out, rest)
    } else {
        return None;
    };

    let right_token = right_rest.split_whitespace().next()?;
    let right_ip = parse_endpoint_ip(right_token)?;
    Some((direction, right_ip))
}

/// Parses `age HH:MM:SS` into total seconds (supports >99 hours like `142:11:37`).
fn parse_age_secs(token: &str) -> Option<u64> {
    let cleaned = token.trim().trim_end_matches(',');
    let mut parts = cleaned.split(':');
    let h: u64 = parts.next()?.parse().ok()?;
    let m: u64 = parts.next()?.parse().ok()?;
    let s: u64 = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some(h.saturating_mul(3600).saturating_add(m.saturating_mul(60)).saturating_add(s))
}

fn parse_counters_line(line: &str, state: &mut PartialState) {
    let tokens: Vec<&str> = line.split_whitespace().collect();
    let mut i = 0;
    while i < tokens.len() {
        let tok = tokens[i];
        if tok == "age" && i + 1 < tokens.len() {
            if let Some(secs) = parse_age_secs(tokens[i + 1]) {
                state.age_secs = Some(secs);
            }
            i += 2;
            continue;
        }
        if tok.trim_end_matches(',') == "bytes" && i > 0 {
            let pair = tokens[i - 1].trim_end_matches(',');
            if let Some((b0_str, b1_str)) = pair.split_once(':') {
                if let (Ok(b0), Ok(b1)) = (b0_str.parse::<u64>(), b1_str.parse::<u64>()) {
                    state.bytes = Some((b0, b1));
                }
            }
        }
        i += 1;
    }
}

fn parse_id_line(line: &str, state: &mut PartialState) {
    let tokens: Vec<&str> = line.split_whitespace().collect();
    let mut i = 0;
    while i + 1 < tokens.len() {
        match tokens[i] {
            "id:" => {
                state.id = Some(tokens[i + 1].trim_end_matches(',').to_string());
                i += 2;
            }
            "creatorid:" => {
                state.creatorid = Some(tokens[i + 1].trim_end_matches(',').to_string());
                i += 2;
            }
            _ => {
                i += 1;
            }
        }
    }
}

fn parse_origif_line(line: &str, state: &mut PartialState) {
    let tokens: Vec<&str> = line.split_whitespace().collect();
    for i in 0..tokens.len().saturating_sub(1) {
        if tokens[i] == "origif:" {
            let iface = tokens[i + 1].trim_end_matches(',');
            if !iface.is_empty() {
                state.origif = Some(iface.to_string());
            }
            break;
        }
    }
}

/// Parses the full stdout of FreeBSD `/sbin/pfctl -ss -vv` into structured state entries.
pub fn parse_pfctl_states(output: &str) -> Vec<PfStateEntry> {
    let mut entries = Vec::new();
    let mut current: Option<PartialState> = None;

    for raw_line in output.lines() {
        if raw_line.trim().is_empty() {
            continue;
        }

        let is_indented = raw_line.starts_with(char::is_whitespace);
        if !is_indented {
            if let Some(prev) = current.take() {
                if let Some(entry) = prev.finalize() {
                    entries.push(entry);
                }
            }
            if let Some((direction, right_ip)) = parse_header_line(raw_line) {
                current = Some(PartialState {
                    direction: Some(direction),
                    right_ip: Some(right_ip),
                    ..Default::default()
                });
            }
            continue;
        }

        let Some(ref mut state) = current else {
            continue;
        };

        let trimmed = raw_line.trim();
        if trimmed.starts_with("age ") || trimmed.contains(" bytes") {
            parse_counters_line(trimmed, state);
        }
        if trimmed.contains("id:") && trimmed.contains("creatorid:") {
            parse_id_line(trimmed, state);
        }
        if trimmed.contains("origif:") {
            parse_origif_line(trimmed, state);
        }
    }

    if let Some(prev) = current {
        if let Some(entry) = prev.finalize() {
            entries.push(entry);
        }
    }

    entries
}

/// Builds an `IpAddr -> (mac, device_interface)` lookup map from the current device table,
/// covering both IPv4 and all IPv6 addresses for every known device.
pub fn build_ip_device_map(devices: &[DeviceInfo]) -> HashMap<IpAddr, (String, String)> {
    let mut map = HashMap::with_capacity(devices.len() * 2);
    for dev in devices {
        if dev.iface.is_empty() || dev.iface == "unassigned" {
            continue;
        }
        for ip_str in dev.ipv4s.iter().chain(dev.ipv6s.iter()) {
            let clean = ip_str.split('%').next().unwrap_or(ip_str).trim();
            if let Ok(ip) = clean.parse::<IpAddr>() {
                map.insert(ip, (dev.mac.clone(), dev.iface.clone()));
            }
        }
    }
    map
}

/// Tracks FreeBSD PF state byte counters across poll intervals to produce lossless,
/// zero-double-count per-client traffic deltas and live rates.
pub struct PfTrafficTracker {
    initialized: bool,
    /// `(id, creatorid) -> (last_client_tx, last_client_rx)`
    prev_states: HashMap<(String, String), (u64, u64)>,
}

impl Default for PfTrafficTracker {
    fn default() -> Self {
        Self::new()
    }
}

impl PfTrafficTracker {
    pub fn new() -> Self {
        Self {
            initialized: false,
            prev_states: HashMap::new(),
        }
    }

    pub fn tracked_state_count(&self) -> usize {
        self.prev_states.len()
    }

    /// Processes a parsed `pfctl -ss -vv` snapshot against the current device table.
    ///
    /// - First poll baselines all existing states at 0 delta (prevents startup spikes)
    ///   while still reporting `active_flows`.
    /// - Subsequent polls compute counter deltas for seen states, count full counters for
    ///   brand-new short-lived states (`age_secs <= poll_interval_secs + 2`), and prune
    ///   disappeared states so memory stays strictly `O(active_states)`.
    pub fn process_snapshot(
        &mut self,
        states: &[PfStateEntry],
        devices: &[DeviceInfo],
        dt_secs: f64,
        poll_interval_secs: u64,
    ) -> Vec<ClientTrafficSample> {
        let ip_map = build_ip_device_map(devices);
        let dt = dt_secs.max(0.1);
        let is_first_poll = !self.initialized;
        self.initialized = true;

        let mut new_states: HashMap<(String, String), (u64, u64)> =
            HashMap::with_capacity(states.len());
        // mac -> (delta_rx, delta_tx, active_flows)
        let mut per_mac: BTreeMap<String, (u64, u64, u32)> = BTreeMap::new();

        for dev in devices {
            per_mac.entry(dev.mac.clone()).or_insert((0, 0, 0));
        }

        for st in states {
            let Some((mac, dev_iface)) = ip_map.get(&st.right_ip) else {
                continue;
            };
            // CRITICAL zero-double-count rule: only attribute if origif matches the client's interface
            if st.origif != *dev_iface {
                continue;
            }

            let (curr_tx, curr_rx) = match st.direction {
                PfDirection::In => (st.bytes_0, st.bytes_1),
                PfDirection::Out => (st.bytes_1, st.bytes_0),
            };

            let key = (st.id.clone(), st.creatorid.clone());
            let (delta_tx, delta_rx) = if is_first_poll {
                (0, 0)
            } else if let Some(&(prev_tx, prev_rx)) = self.prev_states.get(&key) {
                (
                    curr_tx.saturating_sub(prev_tx),
                    curr_rx.saturating_sub(prev_rx),
                )
            } else if st.age_secs <= poll_interval_secs.saturating_add(2) {
                (curr_tx, curr_rx)
            } else {
                (0, 0)
            };

            new_states.insert(key, (curr_tx, curr_rx));

            let entry = per_mac.entry(mac.clone()).or_insert((0, 0, 0));
            entry.0 = entry.0.saturating_add(delta_rx);
            entry.1 = entry.1.saturating_add(delta_tx);
            entry.2 = entry.2.saturating_add(1);
        }

        // Replace prev_states to prune disappeared flows -> strictly O(active_states)
        self.prev_states = new_states;

        per_mac
            .into_iter()
            .map(|(mac, (delta_rx_bytes, delta_tx_bytes, active_flows))| {
                let rx_bps = round2((delta_rx_bytes as f64) / dt);
                let tx_bps = round2((delta_tx_bytes as f64) / dt);
                ClientTrafficSample {
                    mac,
                    rx_bps,
                    tx_bps,
                    delta_rx_bytes,
                    delta_tx_bytes,
                    active_flows,
                }
            })
            .collect()
    }
}

/// Executes `/sbin/pfctl -ss -vv` directly (no shell) and parses the live state table.
pub async fn collect_pf_states() -> Result<Vec<PfStateEntry>, String> {
    let output = Command::new("/sbin/pfctl")
        .args(["-ss", "-vv"])
        .output()
        .await
        .map_err(|e| format!("failed to run /sbin/pfctl -ss -vv: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "/sbin/pfctl exited with {}: {}",
            output.status,
            stderr.trim()
        ));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    Ok(parse_pfctl_states(&stdout))
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use opnsense_shared::DeviceStatus;

    fn make_dev(mac: &str, ipv4: &str, ipv6: Option<&str>, iface: &str, label: &str) -> DeviceInfo {
        DeviceInfo {
            mac: mac.into(),
            ipv4s: vec![ipv4.into()],
            ipv6s: ipv6.into_iter().map(String::from).collect(),
            hostname: Some("client".into()),
            vendor: None,
            iface: iface.into(),
            iface_label: label.into(),
            lease_expiry_unix: None,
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

    #[test]
    fn parses_ipv4_ipv6_nat_and_intervlan_pfctl_output() {
        let sample = "\
all tcp 198.51.100.25:443 <- 192.168.10.42:50228       ESTABLISHED:ESTABLISHED
   age 00:11:37, expires in 23:59:51, 132:200 pkts, 18287:214973 bytes, rule 180, allow-opts
   id: 79001a6c00000000 creatorid: b4c7ca2d
   origif: igc0
all tcp 203.0.113.24:17885 (192.168.10.42:50228) -> 198.51.100.25:443       ESTABLISHED:ESTABLISHED
   age 00:11:37, expires in 23:59:51, 132:200 pkts, 18287:214973 bytes, rule 120
   id: 79001a6c00000001 creatorid: b4c7ca2d
   origif: pppoe0
all tcp 192.168.10.42:57048 -> 192.168.20.10:443       ESTABLISHED:ESTABLISHED
   age 00:00:03, expires in 23:59:57, 10:20 pkts, 4000:80000 bytes, rule 182
   id: 79001a6c00000002 creatorid: b4c7ca2d
   origif: igc1
all tcp 2001:db8:1::[443] <- 2001:db8:20::42[56710]       ESTABLISHED:ESTABLISHED
   age 00:00:02, expires in 23:59:58, 5:15 pkts, 1200:9600 bytes, rule 185
   id: 79001a6c00000003 creatorid: b4c7ca2d
   origif: igc0
all udp fd00:db8:50::2[53696] -> 2001:db8:20::42[41641]       SINGLE:NO_TRAFFIC
   age 00:00:01, expires in 00:00:29, 4:1 pkts, 5000:300 bytes, rule 190
   id: 79001a6c00000004 creatorid: b4c7ca2d
   origif: igc0
";
        let parsed = parse_pfctl_states(sample);
        assert_eq!(parsed.len(), 5);

        // 1. IPv4 IN
        assert_eq!(parsed[0].direction, PfDirection::In);
        assert_eq!(parsed[0].right_ip, "192.168.10.42".parse::<IpAddr>().unwrap());
        assert_eq!(parsed[0].age_secs, 11 * 60 + 37);
        assert_eq!(parsed[0].bytes_0, 18287);
        assert_eq!(parsed[0].bytes_1, 214973);
        assert_eq!(parsed[0].id, "79001a6c00000000");
        assert_eq!(parsed[0].creatorid, "b4c7ca2d");
        assert_eq!(parsed[0].origif, "igc0");

        // 2. IPv4 WAN NAT OUT
        assert_eq!(parsed[1].direction, PfDirection::Out);
        assert_eq!(parsed[1].right_ip, "198.51.100.25".parse::<IpAddr>().unwrap());
        assert_eq!(parsed[1].origif, "pppoe0");

        // 3. Inter-VLAN OUT to NAS
        assert_eq!(parsed[2].direction, PfDirection::Out);
        assert_eq!(parsed[2].right_ip, "192.168.20.10".parse::<IpAddr>().unwrap());
        assert_eq!(parsed[2].origif, "igc1");

        // 4. IPv6 IN
        assert_eq!(parsed[3].direction, PfDirection::In);
        assert_eq!(parsed[3].right_ip, "2001:db8:20::42".parse::<IpAddr>().unwrap());
        assert_eq!(parsed[3].bytes_0, 1200);
        assert_eq!(parsed[3].bytes_1, 9600);

        // 5. IPv6 OUT
        assert_eq!(parsed[4].direction, PfDirection::Out);
        assert_eq!(parsed[4].right_ip, "2001:db8:20::42".parse::<IpAddr>().unwrap());
        assert_eq!(parsed[4].bytes_0, 5000);
        assert_eq!(parsed[4].bytes_1, 300);
    }

    #[test]
    fn zero_double_count_nat_and_intervlan_attribution() {
        let client_lan = make_dev(
            "00:00:5e:00:53:02",
            "192.168.10.42",
            Some("2001:db8:20::42"),
            "igc0",
            "LAN",
        );
        let nas = make_dev("00:00:5e:00:53:06", "192.168.20.10", None, "igc1", "NAS");
        let devices = vec![client_lan.clone(), nas.clone()];

        let mut tracker = PfTrafficTracker::new();

        // Poll 1: baseline existing flows -> 0 delta, non-zero active_flows
        let snap1 = parse_pfctl_states(
            "\
all tcp 198.51.100.25:443 <- 192.168.10.42:50228       ESTABLISHED:ESTABLISHED
   age 00:11:37, expires in 23:59:51, 132:200 pkts, 10000:200000 bytes, rule 180
   id: 0001 creatorid: aaaa
   origif: igc0
all tcp 203.0.113.24:17885 (192.168.10.42:50228) -> 198.51.100.25:443       ESTABLISHED:ESTABLISHED
   age 00:11:37, expires in 23:59:51, 132:200 pkts, 10000:200000 bytes, rule 120
   id: 0002 creatorid: aaaa
   origif: pppoe0
all tcp 192.168.20.10:443 <- 192.168.10.42:57048       ESTABLISHED:ESTABLISHED
   age 00:05:00, expires in 23:59:51, 50:100 pkts, 5000:100000 bytes, rule 180
   id: 0003 creatorid: aaaa
   origif: igc0
all tcp 192.168.10.42:57048 -> 192.168.20.10:443       ESTABLISHED:ESTABLISHED
   age 00:05:00, expires in 23:59:51, 50:100 pkts, 5000:100000 bytes, rule 182
   id: 0004 creatorid: aaaa
   origif: igc1
",
        );

        let res1 = tracker.process_snapshot(&snap1, &devices, 2.0, 2);
        let c1 = res1.iter().find(|s| s.mac == client_lan.mac).unwrap();
        let n1 = res1.iter().find(|s| s.mac == nas.mac).unwrap();
        // First poll MUST emit 0 delta (no startup spike!)
        assert_eq!(c1.delta_rx_bytes, 0);
        assert_eq!(c1.delta_tx_bytes, 0);
        assert_eq!(c1.active_flows, 2); // WAN IN + inter-VLAN IN (pppoe0 NAT ignored!)
        assert_eq!(n1.delta_rx_bytes, 0);
        assert_eq!(n1.delta_tx_bytes, 0);
        assert_eq!(n1.active_flows, 1); // inter-VLAN OUT on igc1
        assert_eq!(tracker.tracked_state_count(), 3); // pppoe0 state not tracked

        // Poll 2 (2s later):
        // - WAN flow grows by +2000 tx, +40000 rx (and mirrored pppoe0 state grows identically -> must be ignored!)
        // - Inter-VLAN flow grows by +1000 client->nas, +20000 nas->client
        // - Brand new short-lived IPv6 IN flow (age 1s <= 4s): +500 tx, +6000 rx -> counted in full!
        // - Brand new old flow (age 120s > 4s): ignored for delta (baselined at 0)!
        // - Brand new short-lived IPv6 OUT flow (age 2s <= 4s): b0=8000 (client rx), b1=400 (client tx)
        // - Wrong origif state targeting 192.168.10.42 on wg1 -> must be ignored!
        let snap2 = parse_pfctl_states(
            "\
all tcp 198.51.100.25:443 <- 192.168.10.42:50228       ESTABLISHED:ESTABLISHED
   age 00:11:39, expires in 23:59:51, 140:240 pkts, 12000:240000 bytes, rule 180
   id: 0001 creatorid: aaaa
   origif: igc0
all tcp 203.0.113.24:17885 (192.168.10.42:50228) -> 198.51.100.25:443       ESTABLISHED:ESTABLISHED
   age 00:11:39, expires in 23:59:51, 140:240 pkts, 12000:240000 bytes, rule 120
   id: 0002 creatorid: aaaa
   origif: pppoe0
all tcp 192.168.20.10:443 <- 192.168.10.42:57048       ESTABLISHED:ESTABLISHED
   age 00:05:02, expires in 23:59:51, 60:120 pkts, 6000:120000 bytes, rule 180
   id: 0003 creatorid: aaaa
   origif: igc0
all tcp 192.168.10.42:57048 -> 192.168.20.10:443       ESTABLISHED:ESTABLISHED
   age 00:05:02, expires in 23:59:51, 60:120 pkts, 6000:120000 bytes, rule 182
   id: 0004 creatorid: aaaa
   origif: igc1
all tcp 2001:db8:1::[443] <- 2001:db8:20::42[56710]       ESTABLISHED:ESTABLISHED
   age 00:00:01, expires in 23:59:58, 5:15 pkts, 500:6000 bytes, rule 185
   id: 0005 creatorid: aaaa
   origif: igc0
all udp fd00:db8:50::2[53696] -> 2001:db8:20::42[41641]       ESTABLISHED:ESTABLISHED
   age 00:00:02, expires in 00:00:29, 8:2 pkts, 8000:400 bytes, rule 190
   id: 0006 creatorid: aaaa
   origif: igc0
all tcp 198.51.100.99:443 <- 192.168.10.42:49000       ESTABLISHED:ESTABLISHED
   age 00:02:00, expires in 23:59:00, 99:99 pkts, 999999:999999 bytes, rule 180
   id: 0007 creatorid: aaaa
   origif: igc0
all tcp 198.51.100.88:443 -> 192.168.10.42:443       ESTABLISHED:ESTABLISHED
   age 00:00:01, expires in 23:59:00, 10:10 pkts, 50000:50000 bytes, rule 180
   id: 0008 creatorid: aaaa
   origif: wg1
",
        );

        let res2 = tracker.process_snapshot(&snap2, &devices, 2.0, 2);
        let c2 = res2.iter().find(|s| s.mac == client_lan.mac).unwrap();
        let n2 = res2.iter().find(|s| s.mac == nas.mac).unwrap();

        // Client LAN deltas:
        // rx = 40000 (WAN) + 20000 (inter-VLAN) + 6000 (v6 IN) + 8000 (v6 OUT) + 0 (old flow) = 74000
        // tx = 2000 (WAN) + 1000 (inter-VLAN) + 500 (v6 IN) + 400 (v6 OUT) + 0 (old flow) = 3900
        assert_eq!(c2.delta_rx_bytes, 74_000);
        assert_eq!(c2.delta_tx_bytes, 3_900);
        assert_eq!(c2.rx_bps, 37_000.0);
        assert_eq!(c2.tx_bps, 1_950.0);
        assert_eq!(c2.active_flows, 5); // 0001, 0003, 0005, 0006, 0007 (0002 pppoe0 & 0008 wg1 ignored)

        // NAS deltas (OUT on igc1: rx = b0 delta = 1000, tx = b1 delta = 20000)
        assert_eq!(n2.delta_rx_bytes, 1_000);
        assert_eq!(n2.delta_tx_bytes, 20_000);
        assert_eq!(n2.rx_bps, 500.0);
        assert_eq!(n2.tx_bps, 10_000.0);
        assert_eq!(n2.active_flows, 1);

        // Poll 3: all flows closed -> tracker prunes all entries cleanly
        let res3 = tracker.process_snapshot(&[], &devices, 2.0, 2);
        assert_eq!(tracker.tracked_state_count(), 0);
        let c3 = res3.iter().find(|s| s.mac == client_lan.mac).unwrap();
        assert_eq!(c3.active_flows, 0);
        assert_eq!(c3.rx_bps, 0.0);
        assert_eq!(c3.tx_bps, 0.0);
    }

    #[test]
    fn parses_bare_icmp_and_long_age_hours() {
        let sample = "\
all icmp 198.51.100.1 <- 192.168.10.42       0:0
   age 142:05:10, expires in 00:00:08, 10:10 pkts, 840:840 bytes, rule 50
   id: abc123 creatorid: deadbeef
   origif: igc0
all ipv6-icmp 2001:db8:1::1 <- 2001:db8:20::42       0:0
   age 00:00:01, expires in 00:00:09, 1:1 pkts, 64:64 bytes, rule 51
   id: abc124 creatorid: deadbeef
   origif: igc0
";
        let parsed = parse_pfctl_states(sample);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].age_secs, 142 * 3600 + 5 * 60 + 10);
        assert_eq!(parsed[0].right_ip, "192.168.10.42".parse::<IpAddr>().unwrap());
        assert_eq!(parsed[1].right_ip, "2001:db8:20::42".parse::<IpAddr>().unwrap());
    }
}
