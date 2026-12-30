use std::collections::{BTreeMap, HashMap, HashSet};
use std::net::IpAddr;
use std::time::{SystemTime, UNIX_EPOCH};

use opnsense_shared::{ActiveConnection, ClientTrafficSample, DeviceInfo};
use tokio::process::Command;

use crate::dns::DnsResolverCache;

pub const MAX_FLOWS_PER_CLIENT: usize = 80;
const TOP_BANDWIDTH_FLOWS: usize = 60;
const TOP_RECENT_FLOWS: usize = 40;
const TCP_ESTABLISHED_TIMEOUT_SECS: u64 = 86_400;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PfDirection {
    /// `<-` (inbound on `origif`, client initiated)
    In,
    /// `->` (outbound on `origif`, remote initiated to client)
    Out,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PfStateEntry {
    pub proto: String,
    pub direction: PfDirection,
    pub left_ip: IpAddr,
    pub left_port: u16,
    pub nat_orig_ip: Option<IpAddr>,
    pub nat_orig_port: Option<u16>,
    pub right_ip: IpAddr,
    pub right_port: u16,
    pub state: String,
    pub route_to_iface: Option<String>,
    pub age_secs: u64,
    pub expires_secs: Option<u64>,
    pub bytes_0: u64,
    pub bytes_1: u64,
    pub id: String,
    pub creatorid: String,
    pub origif: String,
}

#[derive(Default)]
struct PartialState {
    proto: Option<String>,
    direction: Option<PfDirection>,
    left_ip: Option<IpAddr>,
    left_port: u16,
    nat_orig_ip: Option<IpAddr>,
    nat_orig_port: Option<u16>,
    right_ip: Option<IpAddr>,
    right_port: u16,
    state: Option<String>,
    route_to_iface: Option<String>,
    age_secs: Option<u64>,
    expires_secs: Option<u64>,
    bytes: Option<(u64, u64)>,
    id: Option<String>,
    creatorid: Option<String>,
    origif: Option<String>,
}

impl PartialState {
    fn finalize(self) -> Option<PfStateEntry> {
        let (bytes_0, bytes_1) = self.bytes?;
        Some(PfStateEntry {
            proto: self.proto?,
            direction: self.direction?,
            left_ip: self.left_ip?,
            left_port: self.left_port,
            nat_orig_ip: self.nat_orig_ip,
            nat_orig_port: self.nat_orig_port,
            right_ip: self.right_ip?,
            right_port: self.right_port,
            state: self.state.unwrap_or_else(|| "ACTIVE".to_string()),
            route_to_iface: self.route_to_iface,
            age_secs: self.age_secs.unwrap_or(0),
            expires_secs: self.expires_secs,
            bytes_0,
            bytes_1,
            id: self.id?,
            creatorid: self.creatorid?,
            origif: self.origif?,
        })
    }
}

/// Extracts `(IpAddr, port)` from a FreeBSD `pfctl -ss -vv` endpoint token:
/// - IPv4 with port: `192.168.10.42:50228`
/// - IPv4 bare (ICMP): `192.168.10.42` -> port `0`
/// - IPv6 with port: `2001:db8:20::42[56710]`
/// - IPv6 bracketed with port: `[2001:db8:20::42]:56710`
/// - IPv6 bare (ICMPv6): `2001:db8:20::42` -> port `0`
/// - Optional `%iface` scope zone is stripped.
pub fn parse_endpoint(token: &str) -> Option<(IpAddr, u16)> {
    let raw = token
        .trim()
        .trim_start_matches('(')
        .trim_end_matches([',', ')']);
    if raw.is_empty() {
        return None;
    }

    // Handle bracketed IPv6 `[addr]:port`
    if let Some(rest) = raw.strip_prefix('[') {
        if let Some((ip_part, after)) = rest.split_once(']') {
            let ip_part = ip_part.split('%').next().unwrap_or(ip_part);
            let ip = ip_part.parse::<IpAddr>().ok()?;
            let port = after
                .strip_prefix(':')
                .and_then(|p| p.parse::<u16>().ok())
                .unwrap_or(0);
            return Some((ip, port));
        }
    }

    // Handle FreeBSD pfctl IPv6 `addr[port]` (or IPv4 `addr[id]`)
    if let Some((before_bracket, after_bracket)) = raw.split_once('[') {
        let ip_part = before_bracket.split('%').next().unwrap_or(before_bracket);
        let ip = ip_part.parse::<IpAddr>().ok()?;
        let port = after_bracket
            .trim_end_matches(']')
            .parse::<u16>()
            .unwrap_or(0);
        return Some((ip, port));
    }

    // Try direct parse (handles bare IPv4 and bare IPv6)
    let without_scope = raw.split('%').next().unwrap_or(raw);
    if let Ok(ip) = without_scope.parse::<IpAddr>() {
        return Some((ip, 0));
    }

    // Handle IPv4 `a.b.c.d:port` (exactly one colon)
    if raw.matches(':').count() == 1 {
        if let Some((ip_part, port_part)) = raw.split_once(':') {
            let ip = ip_part.parse::<IpAddr>().ok()?;
            let port = port_part.parse::<u16>().unwrap_or(0);
            return Some((ip, port));
        }
    }

    None
}

/// Extracts an `IpAddr` from a FreeBSD `pfctl -ss -vv` endpoint token.
pub fn parse_endpoint_ip(token: &str) -> Option<IpAddr> {
    parse_endpoint(token).map(|(ip, _)| ip)
}

fn normalize_pf_state(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "ACTIVE".to_string();
    }
    if let Some((a, b)) = trimmed.split_once(':') {
        let a = a.trim();
        let b = b.trim();
        if a == b {
            return if a == "0" || a.is_empty() {
                "ACTIVE".to_string()
            } else {
                a.to_string()
            };
        }
        if (a == "NO_TRAFFIC" && b == "SINGLE") || (a == "SINGLE" && b == "NO_TRAFFIC") {
            return "SINGLE".to_string();
        }
        if a == "ESTABLISHED" || b == "ESTABLISHED" {
            return "ESTABLISHED".to_string();
        }
        if a == "SYN_SENT" || b == "SYN_SENT" {
            return "SYN_SENT".to_string();
        }
        if a == "TIME_WAIT" || b == "TIME_WAIT" {
            return "TIME_WAIT".to_string();
        }
        if a == "CLOSING" || b == "CLOSING" {
            return "CLOSING".to_string();
        }
        if a == "FIN_WAIT_2" || b == "FIN_WAIT_2" {
            return "FIN_WAIT_2".to_string();
        }
        if a != "NO_TRAFFIC" && !a.is_empty() && a != "0" {
            return a.to_string();
        }
        if b != "NO_TRAFFIC" && !b.is_empty() && b != "0" {
            return b.to_string();
        }
        return "ACTIVE".to_string();
    }
    trimmed.to_string()
}

struct ParsedHeader {
    proto: String,
    direction: PfDirection,
    left_ip: IpAddr,
    left_port: u16,
    nat_orig_ip: Option<IpAddr>,
    nat_orig_port: Option<u16>,
    right_ip: IpAddr,
    right_port: u16,
    state: String,
}

fn parse_header_line(line: &str) -> Option<ParsedHeader> {
    let (left_side, direction, right_side) = if let Some((l, r)) = line.split_once(" <- ") {
        (l, PfDirection::In, r)
    } else if let Some((l, r)) = line.split_once(" -> ") {
        (l, PfDirection::Out, r)
    } else {
        return None;
    };

    let left_tokens: Vec<&str> = left_side.split_whitespace().collect();
    if left_tokens.len() < 3 {
        return None;
    }
    let proto = left_tokens[1].to_ascii_lowercase();
    let (left_ip, left_port) = parse_endpoint(left_tokens[2])?;
    let (nat_orig_ip, nat_orig_port) = if left_tokens.len() >= 4
        && left_tokens[3].starts_with('(')
    {
        match parse_endpoint(left_tokens[3]) {
            Some((ip, port)) => (Some(ip), Some(port)),
            None => (None, None),
        }
    } else {
        (None, None)
    };

    let right_tokens: Vec<&str> = right_side.split_whitespace().collect();
    let (right_ip, right_port) = parse_endpoint(*right_tokens.first()?)?;
    let raw_state = right_tokens
        .iter()
        .skip(1)
        .rev()
        .find(|t| !t.starts_with('('))
        .copied()
        .unwrap_or("");
    let state = normalize_pf_state(raw_state);

    Some(ParsedHeader {
        proto,
        direction,
        left_ip,
        left_port,
        nat_orig_ip,
        nat_orig_port,
        right_ip,
        right_port,
        state,
    })
}

/// Parses `route-to: <gw>@<iface>` from a PF detail line if present.
fn parse_route_to_iface(line: &str) -> Option<String> {
    let tokens: Vec<&str> = line.split_whitespace().collect();
    for i in 0..tokens.len().saturating_sub(1) {
        if tokens[i] == "route-to:" || tokens[i] == "reply-to:" {
            let target = tokens[i + 1].trim_end_matches(',');
            if let Some((_, iface)) = target.rsplit_once('@') {
                let iface = iface.trim_end_matches(',');
                if !iface.is_empty() {
                    return Some(iface.to_string());
                }
            }
        }
    }
    None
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
        if tok == "expires" && i + 2 < tokens.len() && tokens[i + 1] == "in" {
            if let Some(secs) = parse_age_secs(tokens[i + 2]) {
                state.expires_secs = Some(secs);
            }
            i += 3;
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
            if let Some(hdr) = parse_header_line(raw_line) {
                current = Some(PartialState {
                    proto: Some(hdr.proto),
                    direction: Some(hdr.direction),
                    left_ip: Some(hdr.left_ip),
                    left_port: hdr.left_port,
                    nat_orig_ip: hdr.nat_orig_ip,
                    nat_orig_port: hdr.nat_orig_port,
                    right_ip: Some(hdr.right_ip),
                    right_port: hdr.right_port,
                    state: Some(hdr.state),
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
        if trimmed.contains("route-to:") || trimmed.contains("reply-to:") {
            if let Some(iface) = parse_route_to_iface(trimmed) {
                state.route_to_iface = Some(iface);
            }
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
/// zero-double-count per-client traffic deltas, live rates, and per-flow last-activity timestamps.
pub struct PfTrafficTracker {
    initialized: bool,
    /// `(id, creatorid) -> (last_client_tx, last_client_rx, last_active_unix_ms)`
    prev_states: HashMap<(String, String), (u64, u64, i64)>,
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
        let empty_ifaces = HashMap::new();
        let (samples, _) = self.process_snapshot_with_flows(
            states,
            devices,
            &empty_ifaces,
            None,
            dt_secs,
            poll_interval_secs,
        );
        samples
    }

    /// Processes a parsed `pfctl -ss -vv` snapshot and returns BOTH per-client aggregate
    /// traffic samples AND per-client active connections (up to 80 per client, retaining the
    /// union of top bandwidth and most-recently-active flows) with egress detection and domain resolution.
    pub fn process_snapshot_with_flows(
        &mut self,
        states: &[PfStateEntry],
        devices: &[DeviceInfo],
        interface_map: &HashMap<String, String>,
        dns_cache: Option<&DnsResolverCache>,
        dt_secs: f64,
        poll_interval_secs: u64,
    ) -> (Vec<ClientTrafficSample>, Vec<ActiveConnection>) {
        self.process_snapshot_with_flows_at(
            states,
            devices,
            interface_map,
            dns_cache,
            dt_secs,
            poll_interval_secs,
            current_unix_ms(),
        )
    }

    /// Deterministic-timestamp variant of `process_snapshot_with_flows` (used by tests).
    #[allow(clippy::too_many_arguments)]
    pub fn process_snapshot_with_flows_at(
        &mut self,
        states: &[PfStateEntry],
        devices: &[DeviceInfo],
        interface_map: &HashMap<String, String>,
        dns_cache: Option<&DnsResolverCache>,
        dt_secs: f64,
        poll_interval_secs: u64,
        now_ms: i64,
    ) -> (Vec<ClientTrafficSample>, Vec<ActiveConnection>) {
        let ip_map = build_ip_device_map(devices);
        let ip_zone_map = build_ip_zone_map(devices);
        let outbound_egress = build_outbound_egress_map(states);
        let dt = dt_secs.max(0.1);
        let is_first_poll = !self.initialized;
        self.initialized = true;

        let mut new_states: HashMap<(String, String), (u64, u64, i64)> =
            HashMap::with_capacity(states.len());
        // mac -> (delta_rx, delta_tx, active_flows)
        let mut per_mac: BTreeMap<String, (u64, u64, u32)> = BTreeMap::new();
        let mut per_mac_flows: HashMap<String, Vec<ActiveConnection>> = HashMap::new();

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
            let (delta_tx, delta_rx, last_active_unix_ms) = if is_first_poll {
                (0, 0, estimate_baseline_last_active_ms(st, now_ms))
            } else if let Some(&(prev_tx, prev_rx, prev_last_active)) = self.prev_states.get(&key) {
                let d_tx = curr_tx.saturating_sub(prev_tx);
                let d_rx = curr_rx.saturating_sub(prev_rx);
                let last_active = if d_tx.saturating_add(d_rx) > 0 {
                    now_ms
                } else {
                    prev_last_active
                };
                (d_tx, d_rx, last_active)
            } else if st.age_secs <= poll_interval_secs.saturating_add(2) {
                (curr_tx, curr_rx, now_ms)
            } else {
                (0, 0, estimate_baseline_last_active_ms(st, now_ms))
            };

            new_states.insert(key, (curr_tx, curr_rx, last_active_unix_ms));

            let entry = per_mac.entry(mac.clone()).or_insert((0, 0, 0));
            entry.0 = entry.0.saturating_add(delta_rx);
            entry.1 = entry.1.saturating_add(delta_tx);
            entry.2 = entry.2.saturating_add(1);

            let remote_ip = st.left_ip;
            let remote_port = st.left_port;
            let flow_rx_bps = round2((delta_rx as f64) / dt);
            let flow_tx_bps = round2((delta_tx as f64) / dt);
            let flow_rate_bps = round2(flow_rx_bps + flow_tx_bps);
            let total_bytes = st.bytes_0.saturating_add(st.bytes_1);

            let paired_iface = if st.direction == PfDirection::In {
                outbound_egress
                    .get(&(
                        st.proto.clone(),
                        st.right_ip,
                        st.right_port,
                        remote_ip,
                        remote_port,
                    ))
                    .map(String::as_str)
            } else {
                None
            };
            let egress_iface = st.route_to_iface.as_deref().or(paired_iface);
            let (egress, action) = classify_egress(
                remote_ip,
                egress_iface,
                interface_map,
                &ip_zone_map,
            );
            let protocol = format_protocol(&st.proto, remote_port, st.direction, st.right_port);
            let destination = dns_cache
                .and_then(|c| c.lookup_domain(remote_ip))
                .unwrap_or_else(|| remote_ip.to_string());

            per_mac_flows
                .entry(mac.clone())
                .or_default()
                .push(ActiveConnection {
                    id: format!("{}:{}", st.id, st.creatorid),
                    client_mac: mac.to_ascii_lowercase(),
                    client_ip: st.right_ip.to_string(),
                    remote_ip: remote_ip.to_string(),
                    remote_port,
                    destination,
                    protocol,
                    egress,
                    action,
                    state: st.state.clone(),
                    rate_bps: flow_rate_bps,
                    rx_bps: flow_rx_bps,
                    tx_bps: flow_tx_bps,
                    total_bytes,
                    age_secs: st.age_secs,
                    last_active_unix_ms,
                });
        }

        // Replace prev_states to prune disappeared flows -> strictly O(active_states)
        self.prev_states = new_states;

        let samples = per_mac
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
            .collect();

        let mut all_flows = Vec::new();
        for flows in per_mac_flows.into_values() {
            all_flows.extend(cap_client_flows(flows));
        }

        (samples, all_flows)
    }
}

/// Estimates `last_active_unix_ms` when baselining a pre-existing PF state:
/// - For ESTABLISHED TCP with `expires_secs <= 86400`: estimates idle seconds as
///   `(86400 - expires_secs).min(age_secs)` since FreeBSD resets TCP established timeout
///   to 24h on every packet.
/// - Otherwise falls back to `now_ms - age_secs.min(3600) * 1000`.
fn estimate_baseline_last_active_ms(st: &PfStateEntry, now_ms: i64) -> i64 {
    let idle_secs = if st.proto == "tcp" && st.state == "ESTABLISHED" {
        if let Some(exp) = st.expires_secs.filter(|&e| e <= TCP_ESTABLISHED_TIMEOUT_SECS) {
            (TCP_ESTABLISHED_TIMEOUT_SECS - exp).min(st.age_secs)
        } else {
            st.age_secs.min(3600)
        }
    } else {
        st.age_secs.min(3600)
    };
    now_ms.saturating_sub((idle_secs as i64).saturating_mul(1000))
}

/// Retains up to `MAX_FLOWS_PER_CLIENT` (80) flows per client by preserving BOTH top-bandwidth
/// and most-recently-active connections (union of top 60 by rate/total and top 40 by
/// `last_active_unix_ms`, guaranteeing at least the top 40 recent + top 40 bandwidth fit).
fn cap_client_flows(mut flows: Vec<ActiveConnection>) -> Vec<ActiveConnection> {
    if flows.len() <= MAX_FLOWS_PER_CLIENT {
        flows.sort_by(cmp_flow_bandwidth);
        return flows;
    }

    let mut by_bw: Vec<usize> = (0..flows.len()).collect();
    by_bw.sort_by(|&a, &b| cmp_flow_bandwidth(&flows[a], &flows[b]));

    let mut by_recent: Vec<usize> = (0..flows.len()).collect();
    by_recent.sort_by(|&a, &b| cmp_flow_recent(&flows[a], &flows[b]));

    let mut kept = HashSet::with_capacity(MAX_FLOWS_PER_CLIENT);
    // 1. Guarantee top 40 by bandwidth and top 40 by recency always survive
    for &idx in by_bw.iter().take(MAX_FLOWS_PER_CLIENT - TOP_RECENT_FLOWS) {
        kept.insert(idx);
    }
    for &idx in by_recent.iter().take(TOP_RECENT_FLOWS) {
        kept.insert(idx);
    }
    // 2. Fill remaining budget up to 80 from top 60 bandwidth (and then recency)
    for &idx in by_bw.iter().take(TOP_BANDWIDTH_FLOWS) {
        if kept.len() >= MAX_FLOWS_PER_CLIENT {
            break;
        }
        kept.insert(idx);
    }
    for &idx in &by_recent {
        if kept.len() >= MAX_FLOWS_PER_CLIENT {
            break;
        }
        kept.insert(idx);
    }

    let mut out: Vec<ActiveConnection> = flows
        .into_iter()
        .enumerate()
        .filter_map(|(idx, flow)| if kept.contains(&idx) { Some(flow) } else { None })
        .collect();
    out.sort_by(cmp_flow_bandwidth);
    out
}

fn cmp_flow_bandwidth(a: &ActiveConnection, b: &ActiveConnection) -> std::cmp::Ordering {
    b.rate_bps
        .total_cmp(&a.rate_bps)
        .then_with(|| b.total_bytes.cmp(&a.total_bytes))
        .then_with(|| b.last_active_unix_ms.cmp(&a.last_active_unix_ms))
        .then_with(|| a.id.cmp(&b.id))
}

fn cmp_flow_recent(a: &ActiveConnection, b: &ActiveConnection) -> std::cmp::Ordering {
    b.last_active_unix_ms
        .cmp(&a.last_active_unix_ms)
        .then_with(|| b.rate_bps.total_cmp(&a.rate_bps))
        .then_with(|| b.total_bytes.cmp(&a.total_bytes))
        .then_with(|| a.id.cmp(&b.id))
}

fn current_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn build_ip_zone_map(devices: &[DeviceInfo]) -> HashMap<IpAddr, String> {
    let mut map = HashMap::with_capacity(devices.len() * 2);
    for dev in devices {
        if dev.iface_label.is_empty() {
            continue;
        }
        for ip_str in dev.ipv4s.iter().chain(dev.ipv6s.iter()) {
            let clean = ip_str.split('%').next().unwrap_or(ip_str).trim();
            if let Ok(ip) = clean.parse::<IpAddr>() {
                map.insert(ip, dev.iface_label.clone());
            }
        }
    }
    map
}

/// Indexes paired outbound PF states `(proto, client_ip, client_port, remote_ip, remote_port) -> origif`
/// so NAT'd or routed traffic without an explicit `route-to` tag on the ingress state still resolves
/// its true outbound VPN/WAN/local interface.
fn build_outbound_egress_map(
    states: &[PfStateEntry],
) -> HashMap<(String, IpAddr, u16, IpAddr, u16), String> {
    let mut map = HashMap::new();
    for st in states {
        if st.direction != PfDirection::Out {
            continue;
        }
        let client_ip = st.nat_orig_ip.unwrap_or(st.left_ip);
        let client_port = st.nat_orig_port.unwrap_or(st.left_port);
        let key = (
            st.proto.clone(),
            client_ip,
            client_port,
            st.right_ip,
            st.right_port,
        );
        // Prefer VPN/WAN interfaces over generic entries if duplicate keys ever exist
        map.entry(key)
            .and_modify(|existing: &mut String| {
                if is_vpn_iface(&st.origif) && !is_vpn_iface(existing) {
                    *existing = st.origif.clone();
                }
            })
            .or_insert_with(|| st.origif.clone());
    }
    map
}

fn is_vpn_iface(iface: &str) -> bool {
    let low = iface.to_ascii_lowercase();
    low.starts_with("wg")
        || low.starts_with("tun")
        || low.starts_with("ovpn")
        || low.starts_with("tailscale")
}

pub fn is_local_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_private() || v4.is_loopback() || v4.is_link_local() || v4.is_multicast()
        }
        IpAddr::V6(v6) => {
            let seg0 = v6.segments()[0];
            let is_ula = (seg0 & 0xfe00) == 0xfc00;
            let is_link_local = (seg0 & 0xffc0) == 0xfe80;
            v6.is_loopback() || is_ula || is_link_local || v6.is_multicast()
        }
    }
}

fn infer_local_zone_from_ip(ip: IpAddr, interface_map: &HashMap<String, String>) -> Option<String> {
    let IpAddr::V4(v4) = ip else {
        return None;
    };
    let octets = v4.octets();
    if octets[0] == 192 && octets[1] == 168 {
        let target = match octets[2] {
            10 => Some("LAN"),
            20 => Some("NAS"),
            30 => Some("IoT"),
            40 | 50 => Some("PRXMX"),
            1 => Some("GPON"),
            _ => None,
        };
        if let Some(label) = target {
            if let Some(mapped) = interface_map
                .values()
                .find(|v| v.eq_ignore_ascii_case(label))
            {
                return Some(mapped.clone());
            }
            return Some(label.to_string());
        }
    }
    None
}

pub fn classify_egress(
    remote_ip: IpAddr,
    egress_iface: Option<&str>,
    interface_map: &HashMap<String, String>,
    ip_zone_map: &HashMap<IpAddr, String>,
) -> (String, String) {
    if let Some(iface) = egress_iface {
        let label = interface_map
            .get(iface)
            .cloned()
            .unwrap_or_else(|| iface.to_string());
        if is_vpn_iface(iface) {
            return (label, "vpn".to_string());
        }
        if !is_local_ip(remote_ip) {
            return (label, "direct".to_string());
        }
        return (format!("Local ({label})"), "local".to_string());
    }

    if is_local_ip(remote_ip) {
        if let Some(zone) = ip_zone_map
            .get(&remote_ip)
            .cloned()
            .or_else(|| infer_local_zone_from_ip(remote_ip, interface_map))
        {
            return (format!("Local ({zone})"), "local".to_string());
        }
        return ("Local".to_string(), "local".to_string());
    }

    ("WAN".to_string(), "direct".to_string())
}

pub fn format_protocol(
    proto: &str,
    remote_port: u16,
    direction: PfDirection,
    local_port: u16,
) -> String {
    let pick_port = |known: &[u16]| -> u16 {
        if known.contains(&remote_port) {
            remote_port
        } else if direction == PfDirection::Out && known.contains(&local_port) {
            local_port
        } else {
            remote_port
        }
    };

    match proto {
        "tcp" => match pick_port(&[443, 80, 22, 53, 853]) {
            443 => "TCP/TLS".to_string(),
            80 => "TCP/HTTP".to_string(),
            22 => "TCP/SSH".to_string(),
            53 => "TCP/DNS".to_string(),
            853 => "TCP/DoT".to_string(),
            _ => "TCP".to_string(),
        },
        "udp" => match pick_port(&[443, 53, 123]) {
            443 => "UDP/QUIC".to_string(),
            53 => "UDP/DNS".to_string(),
            123 => "UDP/NTP".to_string(),
            _ => "UDP".to_string(),
        },
        "icmp" | "ipv6-icmp" | "icmp6" => "ICMP".to_string(),
        other => other.to_ascii_uppercase(),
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

    #[test]
    fn active_connections_parse_egress_vpn_route_to_paired_nat_local_and_dns() {
        use crate::dns::{parse_host_entries, parse_unbound_dump_cache};

        let client_lan = make_dev(
            "00:00:5e:00:53:02",
            "192.168.10.42",
            Some("2001:db8:20::42"),
            "igc0",
            "LAN",
        );
        let nas = make_dev("00:00:5e:00:53:06", "192.168.20.10", None, "igc1", "NAS");
        let devices = vec![client_lan.clone(), nas.clone()];

        let mut iface_map = HashMap::new();
        iface_map.insert("pppoe0".into(), "WAN".into());
        iface_map.insert("igc0".into(), "LAN".into());
        iface_map.insert("igc1".into(), "NAS".into());
        iface_map.insert("wg1".into(), "ProtonSG".into());
        iface_map.insert("wg2".into(), "ProtonVN".into());

        let dns = DnsResolverCache::new();
        let (h_ip, h_dom) =
            parse_host_entries(r#"local-data: "nas.home.example. IN A 192.168.20.10""#);
        dns.update_host_entries(h_ip, h_dom);
        let (c_ip, c_dom) = parse_unbound_dump_cache(
            "www.figma.com.\t120\tIN\tA\t198.51.100.25\n\
             objects.githubusercontent.com.\t120\tIN\tA\t198.51.100.30\n\
             www.wikipedia.org.\t120\tIN\tA\t203.0.113.50\n",
        );
        dns.update_dump_cache(c_ip, c_dom);

        let snap1 = parse_pfctl_states(
            "\
all tcp 198.51.100.25:443 <- 192.168.10.42:50228       ESTABLISHED:ESTABLISHED
   age 00:05:00, expires in 23:59:51, 100:200 pkts, 10000:200000 bytes, rule 180, route-to: 10.2.0.1@wg1
   id: 0010 creatorid: aaaa
   origif: igc0
all udp 198.51.100.30:443 <- 192.168.10.42:51000       NO_TRAFFIC:SINGLE
   age 00:01:00, expires in 00:00:50, 20:40 pkts, 5000:50000 bytes, rule 180
   id: 0011 creatorid: aaaa
   origif: igc0
all udp 10.2.1.2:41000 (192.168.10.42:51000) -> 198.51.100.30:443       SINGLE:NO_TRAFFIC
   age 00:01:00, expires in 00:00:50, 20:40 pkts, 5000:50000 bytes, rule 120
   id: 0012 creatorid: aaaa
   origif: wg2
all tcp 203.0.113.50:80 <- 192.168.10.42:52000       TIME_WAIT:TIME_WAIT
   age 00:00:20, expires in 00:01:00, 10:12 pkts, 1000:8000 bytes, rule 180
   id: 0013 creatorid: aaaa
   origif: igc0
all tcp 192.168.20.10:22 <- 192.168.10.42:53000       ESTABLISHED:ESTABLISHED
   age 00:02:00, expires in 23:59:00, 30:40 pkts, 2000:4000 bytes, rule 180
   id: 0014 creatorid: aaaa
   origif: igc0
",
        );

        let mut tracker = PfTrafficTracker::new();
        // Poll 1 baselines
        let _ = tracker.process_snapshot_with_flows(&snap1, &devices, &iface_map, Some(&dns), 2.0, 2);

        // Poll 2 grows counters
        let snap2 = parse_pfctl_states(
            "\
all tcp 198.51.100.25:443 <- 192.168.10.42:50228       ESTABLISHED:ESTABLISHED
   age 00:05:02, expires in 23:59:51, 140:260 pkts, 12000:240000 bytes, rule 180, route-to: 10.2.0.1@wg1
   id: 0010 creatorid: aaaa
   origif: igc0
all udp 198.51.100.30:443 <- 192.168.10.42:51000       NO_TRAFFIC:SINGLE
   age 00:01:02, expires in 00:00:50, 25:50 pkts, 6000:70000 bytes, rule 180
   id: 0011 creatorid: aaaa
   origif: igc0
all udp 10.2.1.2:41000 (192.168.10.42:51000) -> 198.51.100.30:443       SINGLE:NO_TRAFFIC
   age 00:01:02, expires in 00:00:50, 25:50 pkts, 6000:70000 bytes, rule 120
   id: 0012 creatorid: aaaa
   origif: wg2
all tcp 203.0.113.50:80 <- 192.168.10.42:52000       TIME_WAIT:TIME_WAIT
   age 00:00:22, expires in 00:01:00, 10:12 pkts, 1000:8000 bytes, rule 180
   id: 0013 creatorid: aaaa
   origif: igc0
all tcp 192.168.20.10:22 <- 192.168.10.42:53000       ESTABLISHED:ESTABLISHED
   age 00:02:02, expires in 23:59:00, 35:45 pkts, 3000:5000 bytes, rule 180
   id: 0014 creatorid: aaaa
   origif: igc0
",
        );

        let (_samples, flows) =
            tracker.process_snapshot_with_flows(&snap2, &devices, &iface_map, Some(&dns), 2.0, 2);
        assert_eq!(flows.len(), 4);

        // Sorted by rate_bps desc -> figma (21_000 B/s) first, github (10_500 B/s) second, nas (1_000 B/s) third, wikipedia (0 B/s) fourth
        assert_eq!(flows[0].destination, "www.figma.com");
        assert_eq!(flows[0].remote_port, 443);
        assert_eq!(flows[0].protocol, "TCP/TLS");
        assert_eq!(flows[0].egress, "ProtonSG");
        assert_eq!(flows[0].action, "vpn");
        assert_eq!(flows[0].state, "ESTABLISHED");
        assert_eq!(flows[0].rx_bps, 20_000.0);
        assert_eq!(flows[0].tx_bps, 1_000.0);
        assert_eq!(flows[0].rate_bps, 21_000.0);
        assert_eq!(flows[0].total_bytes, 252_000);

        // Paired outbound NAT state on wg2 resolved egress to ProtonVN even without route-to on ingress!
        assert_eq!(flows[1].destination, "objects.githubusercontent.com");
        assert_eq!(flows[1].protocol, "UDP/QUIC");
        assert_eq!(flows[1].egress, "ProtonVN");
        assert_eq!(flows[1].action, "vpn");
        assert_eq!(flows[1].state, "SINGLE");
        assert_eq!(flows[1].rate_bps, 10_500.0);

        // Local NAS override + Local (NAS) egress + SSH protocol
        assert_eq!(flows[2].destination, "nas.home.example");
        assert_eq!(flows[2].protocol, "TCP/SSH");
        assert_eq!(flows[2].egress, "Local (NAS)");
        assert_eq!(flows[2].action, "local");

        // Direct WAN + HTTP + TIME_WAIT
        assert_eq!(flows[3].destination, "www.wikipedia.org");
        assert_eq!(flows[3].protocol, "TCP/HTTP");
        assert_eq!(flows[3].egress, "WAN");
        assert_eq!(flows[3].action, "direct");
        assert_eq!(flows[3].state, "TIME_WAIT");
    }

    #[test]
    fn last_active_tracks_delta_updates_idle_preservation_baseline_and_cap_union() {
        let client_lan = make_dev("00:00:5e:00:53:02", "192.168.10.42", None, "igc0", "LAN");
        let devices = vec![client_lan];
        let iface_map = HashMap::new();
        let mut tracker = PfTrafficTracker::new();

        let t0: i64 = 1_700_000_000_000;
        // Baseline:
        // - id 0001: ESTABLISHED TCP, age 5m (300s), expires in 23:59:51 (86391s) -> est idle = 9s -> t0 - 9000
        // - id 0002: ESTABLISHED TCP, age 10m (600s), expires in 23:58:00 (86280s) -> est idle = 120s -> t0 - 120_000
        // - id 0003: UDP SINGLE, age 30s -> fallback idle = 30s -> t0 - 30_000
        let snap0 = parse_pfctl_states(
            "\
all tcp 198.51.100.10:443 <- 192.168.10.42:50001       ESTABLISHED:ESTABLISHED
   age 00:05:00, expires in 23:59:51, 10:20 pkts, 1000:5000 bytes, rule 180
   id: 0001 creatorid: aaaa
   origif: igc0
all tcp 198.51.100.11:443 <- 192.168.10.42:50002       ESTABLISHED:ESTABLISHED
   age 00:10:00, expires in 23:58:00, 10:20 pkts, 2000:8000 bytes, rule 180
   id: 0002 creatorid: aaaa
   origif: igc0
all udp 198.51.100.12:443 <- 192.168.10.42:50003       NO_TRAFFIC:SINGLE
   age 00:00:30, expires in 00:00:25, 2:2 pkts, 200:200 bytes, rule 180
   id: 0003 creatorid: aaaa
   origif: igc0
",
        );

        let (_, flows0) =
            tracker.process_snapshot_with_flows_at(&snap0, &devices, &iface_map, None, 2.0, 2, t0);
        let f0 = |id: &str| flows0.iter().find(|f| f.id == id).unwrap();
        assert_eq!(f0("0001:aaaa").last_active_unix_ms, t0 - 9_000);
        assert_eq!(f0("0002:aaaa").last_active_unix_ms, t0 - 120_000);
        assert_eq!(f0("0003:aaaa").last_active_unix_ms, t0 - 30_000);

        // Poll 2 at t1 = t0 + 5_000:
        // - 0001 gets traffic delta -> updates to t1
        // - 0002 stays idle (same bytes) -> keeps t0 - 120_000
        // - 0004 brand-new state (age 1s <= 4s) -> sets to t1
        let t1 = t0 + 5_000;
        let snap1 = parse_pfctl_states(
            "\
all tcp 198.51.100.10:443 <- 192.168.10.42:50001       ESTABLISHED:ESTABLISHED
   age 00:05:05, expires in 23:59:59, 15:25 pkts, 1500:6500 bytes, rule 180
   id: 0001 creatorid: aaaa
   origif: igc0
all tcp 198.51.100.11:443 <- 192.168.10.42:50002       ESTABLISHED:ESTABLISHED
   age 00:10:05, expires in 23:57:55, 10:20 pkts, 2000:8000 bytes, rule 180
   id: 0002 creatorid: aaaa
   origif: igc0
all tcp 198.51.100.14:443 <- 192.168.10.42:50004       ESTABLISHED:ESTABLISHED
   age 00:00:01, expires in 23:59:59, 1:1 pkts, 100:200 bytes, rule 180
   id: 0004 creatorid: aaaa
   origif: igc0
",
        );

        let (_, flows1) =
            tracker.process_snapshot_with_flows_at(&snap1, &devices, &iface_map, None, 5.0, 2, t1);
        let f1 = |id: &str| flows1.iter().find(|f| f.id == id).unwrap();
        assert_eq!(f1("0001:aaaa").last_active_unix_ms, t1);
        assert_eq!(f1("0002:aaaa").last_active_unix_ms, t0 - 120_000);
        assert_eq!(f1("0004:aaaa").last_active_unix_ms, t1);

        // Verify union cap retains BOTH high-bandwidth old flows AND low-byte brand-new recent flows
        let mut many = Vec::new();
        for i in 0..70_u64 {
            many.push(ActiveConnection {
                id: format!("old-bw-{i:03}"),
                client_mac: "00:00:5e:00:53:02".into(),
                client_ip: "192.168.10.42".into(),
                remote_ip: "198.51.100.20".into(),
                remote_port: 443,
                destination: "heavy.example".into(),
                protocol: "TCP/TLS".into(),
                egress: "WAN".into(),
                action: "direct".into(),
                state: "ESTABLISHED".into(),
                rate_bps: 10_000.0 + (i as f64) * 100.0,
                rx_bps: 10_000.0 + (i as f64) * 100.0,
                tx_bps: 0.0,
                total_bytes: 50_000_000 + i,
                age_secs: 600,
                last_active_unix_ms: t0 - 60_000,
            });
        }
        for i in 0..35_u64 {
            many.push(ActiveConnection {
                id: format!("new-recent-{i:03}"),
                client_mac: "00:00:5e:00:53:02".into(),
                client_ip: "192.168.10.42".into(),
                remote_ip: "198.51.100.21".into(),
                remote_port: 443,
                destination: "fresh.example".into(),
                protocol: "TCP/TLS".into(),
                egress: "WAN".into(),
                action: "direct".into(),
                state: "ESTABLISHED".into(),
                rate_bps: 0.0,
                rx_bps: 0.0,
                tx_bps: 0.0,
                total_bytes: 128 + i,
                age_secs: 1,
                last_active_unix_ms: t1 + (i as i64) * 10,
            });
        }
        let capped = cap_client_flows(many);
        assert_eq!(capped.len(), MAX_FLOWS_PER_CLIENT);
        assert!(capped.iter().any(|f| f.id == "old-bw-069"));
        assert!(capped.iter().any(|f| f.id == "new-recent-034"));
        assert_eq!(
            capped.iter().filter(|f| f.id.starts_with("new-recent-")).count(),
            35
        );
    }
}
