use std::collections::HashMap;
use std::net::IpAddr;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use opnsense_shared::{DeviceInfo, DnsQueryEvent};
use serde::Deserialize;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, watch};
use tokio::time::{interval, sleep};
use tracing::{debug, info, warn};

use crate::devices::resolve_command_path;

const MAX_RECENT_OVERRIDES: usize = 4096;

#[derive(Debug, Default)]
struct DnsCacheInner {
    /// Local host overrides from `/var/unbound/host_entries.conf` (highest priority).
    host_ip_to_domain: HashMap<IpAddr, String>,
    host_domain_to_ip: HashMap<String, String>,
    /// Domains recently observed in the Live DNS stream whose resolved IP is known.
    /// Takes priority over generic `dump_cache` entries for shared CDN IPs.
    recent_ip_to_domain: HashMap<IpAddr, String>,
    /// Entries loaded from `unbound-control dump_cache`.
    cache_ip_to_domain: HashMap<IpAddr, String>,
    cache_domain_to_ip: HashMap<String, String>,
}

/// Thread-safe bidirectional IP <-> domain resolver fed by Unbound `host_entries.conf`,
/// `unbound-control dump_cache`, and live DNS query recency hints.
#[derive(Debug, Default)]
pub struct DnsResolverCache {
    inner: RwLock<DnsCacheInner>,
}

impl DnsResolverCache {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn update_host_entries(&self, ip_to_domain: HashMap<IpAddr, String>, domain_to_ip: HashMap<String, String>) {
        if let Ok(mut guard) = self.inner.write() {
            guard.host_ip_to_domain = ip_to_domain;
            guard.host_domain_to_ip = domain_to_ip;
        }
    }

    pub fn update_dump_cache(&self, ip_to_domain: HashMap<IpAddr, String>, domain_to_ip: HashMap<String, String>) {
        if let Ok(mut guard) = self.inner.write() {
            guard.cache_ip_to_domain = ip_to_domain;
            guard.cache_domain_to_ip = domain_to_ip;
        }
    }

    /// Resolves a remote IP to the best known hostname:
    /// 1. Local host override (`/var/unbound/host_entries.conf`)
    /// 2. Recently queried Live DNS domain matching that IP (for shared CDN IPs)
    /// 3. Unbound `dump_cache` entry
    pub fn lookup_domain(&self, ip: IpAddr) -> Option<String> {
        let guard = self.inner.read().ok()?;
        if let Some(host) = guard.host_ip_to_domain.get(&ip) {
            return Some(host.clone());
        }
        if let Some(recent) = guard.recent_ip_to_domain.get(&ip) {
            return Some(recent.clone());
        }
        guard.cache_ip_to_domain.get(&ip).cloned()
    }

    /// Resolves a domain name (trailing dot optional) to its cached IP address.
    pub fn lookup_ip(&self, domain: &str) -> Option<String> {
        let norm = normalize_domain(domain)?;
        let guard = self.inner.read().ok()?;
        if let Some(ip) = guard.host_domain_to_ip.get(&norm) {
            return Some(ip.clone());
        }
        guard.cache_domain_to_ip.get(&norm).cloned()
    }

    /// Looks up the cached IP answer for a live DNS query and bumps `ip -> domain`
    /// recency priority so active CDN connections display the exact domain the client
    /// just resolved.
    pub fn record_live_query(&self, domain: &str) -> Option<String> {
        let norm = normalize_domain(domain)?;
        let mut guard = self.inner.write().ok()?;
        let answer = guard
            .host_domain_to_ip
            .get(&norm)
            .or_else(|| guard.cache_domain_to_ip.get(&norm))
            .cloned();

        if let Some(ref ip_str) = answer {
            if let Ok(ip) = ip_str.parse::<IpAddr>() {
                if !guard.host_ip_to_domain.contains_key(&ip) {
                    if guard.recent_ip_to_domain.len() >= MAX_RECENT_OVERRIDES {
                        guard.recent_ip_to_domain.clear();
                    }
                    guard.recent_ip_to_domain.insert(ip, norm);
                }
            }
        }
        answer
    }
}

pub fn normalize_domain(raw: &str) -> Option<String> {
    let cleaned = raw.trim().trim_end_matches('.').to_ascii_lowercase();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

fn is_ignored_cache_domain(domain: &str) -> bool {
    domain.is_empty()
        || domain == "."
        || domain.ends_with(".in-addr.arpa")
        || domain == "in-addr.arpa"
        || domain.ends_with(".ip6.arpa")
        || domain == "ip6.arpa"
        || domain.ends_with(".root-servers.net")
        || domain == "root-servers.net"
}

fn is_infra_ns_name(domain: &str) -> bool {
    let first = domain.split('.').next().unwrap_or("");
    first.starts_with("ns") && first.len() <= 5 && first[2..].chars().all(|c| c.is_ascii_digit())
        || domain.contains("gtld-servers.net")
        || domain.contains(".akadns.net")
        || domain.contains(".edgekey.net")
        || domain.contains(".edgesuite.net")
        || domain.starts_with("dns.")
}

/// Returns true if `candidate` should replace `existing` as the preferred display domain
/// for an IP address in `dump_cache`.
fn is_better_domain_name(candidate: &str, existing: &str) -> bool {
    let cand_infra = is_infra_ns_name(candidate);
    let exist_infra = is_infra_ns_name(existing);
    if cand_infra != exist_infra {
        return !cand_infra;
    }
    let cand_labels = candidate.split('.').count();
    let exist_labels = existing.split('.').count();
    (candidate.len(), cand_labels, candidate) < (existing.len(), exist_labels, existing)
}

fn insert_preferred_domain_ip(map: &mut HashMap<String, String>, domain: String, ip: IpAddr) {
    let ip_str = ip.to_string();
    match map.get(&domain) {
        None => {
            map.insert(domain, ip_str);
        }
        Some(existing) => {
            // Prefer IPv4 over IPv6 when both exist for the same domain
            let existing_is_v4 = existing
                .parse::<IpAddr>()
                .map(|a| a.is_ipv4())
                .unwrap_or(false);
            if !existing_is_v4 && ip.is_ipv4() {
                map.insert(domain, ip_str);
            }
        }
    }
}

/// Parses OPNsense `/var/unbound/host_entries.conf`:
/// `local-data: "nas.home.example. IN A 192.168.20.10"`
/// `local-data: "nas.home.example. 3600 IN AAAA 2001:db8:20::10"`
pub fn parse_host_entries(content: &str) -> (HashMap<IpAddr, String>, HashMap<String, String>) {
    let mut ip_to_domain: HashMap<IpAddr, String> = HashMap::new();
    let mut domain_to_ip: HashMap<String, String> = HashMap::new();

    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        // Match `local-data:` but NOT `local-data-ptr:`
        let Some(rest) = line.strip_prefix("local-data:") else {
            continue;
        };
        let rest = rest.trim();
        let inner = if let Some(stripped) = rest.strip_prefix('"') {
            match stripped.split_once('"') {
                Some((inside, _)) => inside,
                None => continue,
            }
        } else if let Some(stripped) = rest.strip_prefix('\'') {
            match stripped.split_once('\'') {
                Some((inside, _)) => inside,
                None => continue,
            }
        } else {
            rest
        };

        let tokens: Vec<&str> = inner.split_whitespace().collect();
        if tokens.len() < 4 {
            continue;
        }
        let Some(domain) = normalize_domain(tokens[0]) else {
            continue;
        };
        if is_ignored_cache_domain(&domain) {
            continue;
        }

        // Format is either `<name> IN A <ip>` or `<name> <ttl> IN A <ip>`
        let (rrtype, rdata) = if tokens[1].eq_ignore_ascii_case("IN") && tokens.len() >= 4 {
            (tokens[2], tokens[3])
        } else if tokens.len() >= 5 && tokens[2].eq_ignore_ascii_case("IN") {
            (tokens[3], tokens[4])
        } else {
            continue;
        };

        if !rrtype.eq_ignore_ascii_case("A") && !rrtype.eq_ignore_ascii_case("AAAA") {
            continue;
        }
        let Ok(ip) = rdata.parse::<IpAddr>() else {
            continue;
        };

        ip_to_domain
            .entry(ip)
            .and_modify(|existing| {
                if is_better_domain_name(&domain, existing) {
                    *existing = domain.clone();
                }
            })
            .or_insert_with(|| domain.clone());

        insert_preferred_domain_ip(&mut domain_to_ip, domain, ip);
    }

    (ip_to_domain, domain_to_ip)
}

/// Parses `unbound-control dump_cache` output (`<name>.\t<ttl>\tIN\tA|AAAA\t<ip>`).
pub fn parse_unbound_dump_cache(
    content: &str,
) -> (HashMap<IpAddr, String>, HashMap<String, String>) {
    let mut ip_to_domain: HashMap<IpAddr, String> = HashMap::new();
    let mut domain_to_ip: HashMap<String, String> = HashMap::new();

    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty()
            || line.starts_with(';')
            || line.starts_with('#')
            || line.starts_with("START_")
            || line.starts_with("END_")
            || line == "EOF"
        {
            continue;
        }

        let tokens: Vec<&str> = line.split_whitespace().collect();
        if tokens.len() < 5 {
            continue;
        }
        if !tokens[2].eq_ignore_ascii_case("IN") {
            continue;
        }
        let rrtype = tokens[3];
        if !rrtype.eq_ignore_ascii_case("A") && !rrtype.eq_ignore_ascii_case("AAAA") {
            continue;
        }
        let Some(domain) = normalize_domain(tokens[0]) else {
            continue;
        };
        if is_ignored_cache_domain(&domain) {
            continue;
        }
        let Ok(ip) = tokens[4].parse::<IpAddr>() else {
            continue;
        };

        ip_to_domain
            .entry(ip)
            .and_modify(|existing| {
                if is_better_domain_name(&domain, existing) {
                    *existing = domain.clone();
                }
            })
            .or_insert_with(|| domain.clone());

        insert_preferred_domain_ip(&mut domain_to_ip, domain, ip);
    }

    (ip_to_domain, domain_to_ip)
}

/// Maps OPNsense Unbound DuckDB `(action, source)` columns to canonical UI result labels.
///
/// Verified OPNsense DuckDB schema:
/// - `action`: `0 = Pass`, `1 = Block`, `2 = Drop`
/// - `source`: `0 = Recursion/Forwarded`, `1 = Local`, `2 = Local-data`, `3 = Cache`
pub fn map_duckdb_result(action: i32, source: i32) -> &'static str {
    if action == 1 || action == 2 {
        "blocked"
    } else if source == 1 || source == 2 {
        "local"
    } else if source == 3 {
        "cached"
    } else {
        "forwarded"
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct RawDuckDbRow {
    pub time: i64,
    pub client: String,
    #[serde(rename = "type")]
    pub query_type: String,
    pub domain: String,
    pub action: i32,
    pub source: i32,
    #[serde(default)]
    pub blocklist: Option<String>,
    #[serde(default)]
    pub rcode: i32,
    #[serde(default)]
    pub resolve_ms: i32,
}

pub fn parse_duckdb_ndjson_line(line: &str) -> Option<RawDuckDbRow> {
    let trimmed = line.trim();
    if trimmed.is_empty() || !trimmed.starts_with('{') {
        return None;
    }
    serde_json::from_str::<RawDuckDbRow>(trimmed).ok()
}

/// Builds a `HashMap<IpAddr, String>` (IP -> lowercase MAC) from the live device table.
pub fn build_ip_mac_map(devices: &[DeviceInfo]) -> HashMap<IpAddr, String> {
    let mut map = HashMap::with_capacity(devices.len() * 2);
    for dev in devices {
        let mac = dev.mac.to_ascii_lowercase();
        for ip_str in dev.ipv4s.iter().chain(dev.ipv6s.iter()) {
            let clean = ip_str.split('%').next().unwrap_or(ip_str).trim();
            if let Ok(ip) = clean.parse::<IpAddr>() {
                map.insert(ip, mac.clone());
            }
        }
    }
    map
}

pub fn raw_row_to_dns_event(
    row: RawDuckDbRow,
    ip_to_mac: &HashMap<IpAddr, String>,
    dns_cache: &DnsResolverCache,
) -> Option<DnsQueryEvent> {
    let domain = normalize_domain(&row.domain)?;
    let client_ip = row.client.trim().to_string();
    let client_mac = client_ip
        .split('%')
        .next()
        .unwrap_or(&client_ip)
        .parse::<IpAddr>()
        .ok()
        .and_then(|ip| ip_to_mac.get(&ip).cloned());

    let result = map_duckdb_result(row.action, row.source).to_string();
    let answer = if result == "blocked" {
        None
    } else {
        dns_cache.record_live_query(&domain)
    };
    let blocklist = row
        .blocklist
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let query_type = {
        let qt = row.query_type.trim().to_ascii_uppercase();
        if qt.is_empty() {
            "A".to_string()
        } else {
            qt
        }
    };

    Some(DnsQueryEvent {
        seq: 0,
        ts_unix: row.time,
        client_mac,
        client_ip,
        query_type,
        domain,
        result,
        answer,
        blocklist,
        rcode: row.rcode,
        resolve_ms: row.resolve_ms,
    })
}

/// Refreshes the Unbound host entries and `dump_cache` lookup maps once.
pub async fn refresh_unbound_cache_once(
    unbound_conf_path: &str,
    host_entries_path: &str,
    cache: &DnsResolverCache,
) {
    if let Ok(content) = tokio::fs::read_to_string(host_entries_path).await {
        let (ip_to_dom, dom_to_ip) = parse_host_entries(&content);
        debug!(
            hosts_ip = ip_to_dom.len(),
            hosts_domain = dom_to_ip.len(),
            "refreshed Unbound host_entries.conf"
        );
        cache.update_host_entries(ip_to_dom, dom_to_ip);
    }

    let unbound_ctrl = resolve_command_path(
        Some("UNBOUND_CONTROL_BIN"),
        &[
            "/usr/local/sbin/unbound-control",
            "/usr/sbin/unbound-control",
            "/sbin/unbound-control",
        ],
        "unbound-control",
    );

    let cmd = Command::new(&unbound_ctrl)
        .args(["-c", unbound_conf_path, "dump_cache"])
        .output();

    match tokio::time::timeout(Duration::from_secs(10), cmd).await {
        Ok(Ok(out)) if out.status.success() => {
            let stdout = String::from_utf8_lossy(&out.stdout);
            let (ip_to_dom, dom_to_ip) = parse_unbound_dump_cache(&stdout);
            debug!(
                cache_ips = ip_to_dom.len(),
                cache_domains = dom_to_ip.len(),
                "refreshed Unbound dump_cache"
            );
            cache.update_dump_cache(ip_to_dom, dom_to_ip);
        }
        Ok(Ok(out)) => {
            let stderr = String::from_utf8_lossy(&out.stderr);
            debug!(
                bin = %unbound_ctrl,
                status = %out.status,
                stderr = %stderr.trim(),
                "unbound-control dump_cache failed"
            );
        }
        Ok(Err(err)) => {
            debug!(bin = %unbound_ctrl, error = %err, "failed to execute unbound-control");
        }
        Err(_) => {
            warn!(bin = %unbound_ctrl, "unbound-control dump_cache timed out");
        }
    }
}

/// Periodic background loop keeping `DnsResolverCache` synchronized with Unbound.
pub async fn run_unbound_cache_loop(
    unbound_conf_path: String,
    host_entries_path: String,
    interval_secs: u64,
    cache: Arc<DnsResolverCache>,
    mut shutdown: watch::Receiver<bool>,
) {
    let mut timer = interval(Duration::from_secs(interval_secs.max(5)));
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            _ = shutdown.changed() => {
                if *shutdown.borrow() {
                    break;
                }
            }
            _ = timer.tick() => {
                refresh_unbound_cache_once(&unbound_conf_path, &host_entries_path, &cache).await;
            }
        }
    }
}

/// Single persistent Python3 read-only reader for OPNsense Unbound's DuckDB query log.
/// Opens `read_only=True` per poll and closes immediately so it never locks `logger.py`.
const DUCKDB_STREAMER_SCRIPT: &str = r#"
import json, sys, time
try:
    import duckdb
except Exception as exc:
    sys.stderr.write(f"duckdb import failed: {exc}\n")
    sys.stderr.flush()
    sys.exit(2)

db_path = sys.argv[1]
poll_secs = max(1.0, float(sys.argv[2]))
last_ts = int(time.time()) - 60
seen_uuids = set()

while True:
    con = None
    try:
        con = duckdb.connect(db_path, read_only=True)
        rows = con.execute(
            "SELECT uuid, time, client, type, domain, action, source, blocklist, rcode, resolve_time_ms "
            "FROM query WHERE time >= ? ORDER BY time ASC LIMIT 500",
            [last_ts],
        ).fetchall()
    except Exception:
        rows = []
    finally:
        if con is not None:
            try:
                con.close()
            except Exception:
                pass

    emitted = False
    for row in rows:
        u, t, client, qtype, domain, action, source, blocklist, rcode, resolve_ms = row
        if t is None or domain is None:
            continue
        t = int(t)
        u_str = str(u) if u is not None else ""
        if t < last_ts:
            continue
        if t == last_ts and u_str in seen_uuids:
            continue
        if t > last_ts:
            last_ts = t
            seen_uuids.clear()
        if len(seen_uuids) > 5000:
            seen_uuids.clear()
        seen_uuids.add(u_str)

        payload = {
            "time": t,
            "client": "" if client is None else str(client),
            "type": "A" if qtype is None else str(qtype),
            "domain": str(domain),
            "action": 0 if action is None else int(action),
            "source": 0 if source is None else int(source),
            "blocklist": None if blocklist in (None, "") else str(blocklist),
            "rcode": 0 if rcode is None else int(rcode),
            "resolve_ms": 0 if resolve_ms is None else int(resolve_ms),
        }
        sys.stdout.write(json.dumps(payload, separators=(",", ":")) + "\n")
        emitted = True

    if emitted:
        sys.stdout.flush()
    time.sleep(poll_secs)
"#;

/// Spawns ONE persistent read-only Python3 helper streaming new DNS queries from
/// `/var/unbound/data/unbound.duckdb`. Gracefully disables itself if the database file
/// or Python `duckdb` module is unavailable.
pub async fn run_duckdb_dns_streamer(
    duckdb_path: String,
    poll_interval_secs: u64,
    ip_mac_table: Arc<tokio::sync::RwLock<HashMap<IpAddr, String>>>,
    dns_cache: Arc<DnsResolverCache>,
    dns_tx: mpsc::Sender<Vec<DnsQueryEvent>>,
    mut shutdown: watch::Receiver<bool>,
) {
    if !Path::new(&duckdb_path).exists() {
        info!(
            path = %duckdb_path,
            "Unbound DuckDB query log not found; live DNS streaming disabled"
        );
        return;
    }

    let python_bin = resolve_command_path(
        Some("PYTHON3_BIN"),
        &["/usr/local/bin/python3", "/usr/bin/python3", "/opt/homebrew/bin/python3"],
        "python3",
    );

    info!(
        python = %python_bin,
        path = %duckdb_path,
        poll_secs = poll_interval_secs,
        "starting persistent Unbound DuckDB live DNS streamer"
    );

    let mut backoff = Duration::from_secs(2);
    let max_backoff = Duration::from_secs(30);

    loop {
        if *shutdown.borrow() {
            break;
        }

        let mut child = match Command::new(&python_bin)
            .args([
                "-u",
                "-c",
                DUCKDB_STREAMER_SCRIPT,
                &duckdb_path,
                &poll_interval_secs.max(1).to_string(),
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
        {
            Ok(child) => child,
            Err(err) => {
                info!(
                    python = %python_bin,
                    error = %err,
                    "unable to spawn python3 for Unbound DuckDB streaming; disabling live DNS"
                );
                return;
            }
        };

        let Some(stdout) = child.stdout.take() else {
            return;
        };
        let mut lines = BufReader::new(stdout).lines();
        let mut batch: Vec<DnsQueryEvent> = Vec::new();
        let mut flush_tick = interval(Duration::from_millis(300));
        flush_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        let mut stream_ok = false;

        loop {
            tokio::select! {
                _ = shutdown.changed() => {
                    if *shutdown.borrow() {
                        let _ = child.kill().await;
                        return;
                    }
                }
                _ = flush_tick.tick() => {
                    if !batch.is_empty() {
                        let out = std::mem::take(&mut batch);
                        let _ = dns_tx.try_send(out);
                    }
                }
                line_res = lines.next_line() => {
                    match line_res {
                        Ok(Some(line)) => {
                            stream_ok = true;
                            if let Some(raw) = parse_duckdb_ndjson_line(&line) {
                                let ip_map = ip_mac_table.read().await;
                                if let Some(ev) = raw_row_to_dns_event(raw, &ip_map, &dns_cache) {
                                    batch.push(ev);
                                    if batch.len() >= 100 {
                                        let out = std::mem::take(&mut batch);
                                        let _ = dns_tx.try_send(out);
                                    }
                                }
                            }
                        }
                        Ok(None) => {
                            if !batch.is_empty() {
                                let out = std::mem::take(&mut batch);
                                let _ = dns_tx.try_send(out);
                            }
                            break;
                        }
                        Err(err) => {
                            warn!(error = %err, "error reading Unbound DuckDB streamer stdout");
                            break;
                        }
                    }
                }
            }
        }

        let status = child.wait().await.ok();
        if let Some(code) = status.and_then(|s| s.code()) {
            if code == 2 {
                info!(
                    python = %python_bin,
                    "python3 duckdb module is not installed; live DNS streaming disabled"
                );
                return;
            }
            warn!(exit_code = code, "Unbound DuckDB streamer exited; restarting");
        } else {
            warn!("Unbound DuckDB streamer terminated; restarting");
        }

        if stream_ok {
            backoff = Duration::from_secs(2);
        }

        tokio::select! {
            _ = shutdown.changed() => {
                if *shutdown.borrow() {
                    break;
                }
            }
            _ = sleep(backoff) => {}
        }
        backoff = (backoff * 2).min(max_backoff);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_host_entries_conf_ipv4_and_ipv6() {
        let sample = r#"
# Unbound host overrides
local-data: "nas.home.example. IN A 192.168.20.10"
local-data: "nas.home.example. 3600 IN AAAA 2001:db8:20::10"
local-data: "router.home.example. IN A 192.168.10.1"
local-data-ptr: "10.20.168.192.in-addr.arpa. IN PTR nas.home.example."
local-data: "ha.home.example IN A 192.168.40.15"
"#;
        let (ip_to_dom, dom_to_ip) = parse_host_entries(sample);
        assert_eq!(
            ip_to_dom.get(&"192.168.20.10".parse::<IpAddr>().unwrap()).map(String::as_str),
            Some("nas.home.example")
        );
        assert_eq!(
            ip_to_dom.get(&"2001:db8:20::10".parse::<IpAddr>().unwrap()).map(String::as_str),
            Some("nas.home.example")
        );
        assert_eq!(
            ip_to_dom.get(&"192.168.10.1".parse::<IpAddr>().unwrap()).map(String::as_str),
            Some("router.home.example")
        );
        assert_eq!(
            ip_to_dom.get(&"192.168.40.15".parse::<IpAddr>().unwrap()).map(String::as_str),
            Some("ha.home.example")
        );
        // IPv4 preferred over IPv6 for domain -> IP answer
        assert_eq!(dom_to_ip.get("nas.home.example").map(String::as_str), Some("192.168.20.10"));
    }

    #[test]
    fn parses_unbound_dump_cache_prefers_clean_shorter_names_and_skips_arpa() {
        let sample = "\
START_RRSET_CACHE
; rrset 120 1 0 5 0
ns1.cdn-provider.example.\t300\tIN\tA\t198.51.100.25
www.figma.com.\t120\tIN\tA\t198.51.100.25
very-long-cdn-alias.edgekey.net.\t120\tIN\tA\t198.51.100.25
25.100.51.198.in-addr.arpa.\t300\tIN\tA\t198.51.100.25
a.root-servers.net.\t3600\tIN\tA\t192.0.2.1
www.wikipedia.org.\t240\tIN\tAAAA\t2001:db8:1::14
www.wikipedia.org.\t240\tIN\tA\t198.51.100.14
api.github.com.\t60\tIN\tCNAME\tgithub.com.
END_RRSET_CACHE
EOF
";
        let (ip_to_dom, dom_to_ip) = parse_unbound_dump_cache(sample);
        assert_eq!(
            ip_to_dom.get(&"198.51.100.25".parse::<IpAddr>().unwrap()).map(String::as_str),
            Some("www.figma.com")
        );
        assert!(
            !ip_to_dom.contains_key(&"192.0.2.1".parse::<IpAddr>().unwrap()),
            "root-servers.net must be skipped"
        );
        assert_eq!(
            ip_to_dom.get(&"2001:db8:1::14".parse::<IpAddr>().unwrap()).map(String::as_str),
            Some("www.wikipedia.org")
        );
        // IPv4 preferred for domain -> IP answer even when AAAA appeared first
        assert_eq!(
            dom_to_ip.get("www.wikipedia.org").map(String::as_str),
            Some("198.51.100.14")
        );
    }

    #[test]
    fn resolver_cache_priority_host_overrides_then_live_recency_then_dump_cache() {
        let cache = DnsResolverCache::new();
        let (h_ip, h_dom) = parse_host_entries(r#"local-data: "nas.home.example. IN A 192.168.20.10""#);
        cache.update_host_entries(h_ip, h_dom);

        let (c_ip, c_dom) = parse_unbound_dump_cache(
            "generic.cdn.example.\t120\tIN\tA\t198.51.100.50\n\
             objects.githubusercontent.com.\t120\tIN\tA\t198.51.100.50\n\
             override-attempt.example.\t120\tIN\tA\t192.168.20.10\n",
        );
        cache.update_dump_cache(c_ip, c_dom);

        let cdn_ip: IpAddr = "198.51.100.50".parse().unwrap();
        let nas_ip: IpAddr = "192.168.20.10".parse().unwrap();

        // Initially shorter generic name wins in dump_cache
        assert_eq!(cache.lookup_domain(cdn_ip).as_deref(), Some("generic.cdn.example"));
        // Host override always beats dump_cache
        assert_eq!(cache.lookup_domain(nas_ip).as_deref(), Some("nas.home.example"));

        // Live DNS query for objects.githubusercontent.com bumps CDN IP recency!
        let ans = cache.record_live_query("objects.githubusercontent.com.");
        assert_eq!(ans.as_deref(), Some("198.51.100.50"));
        assert_eq!(
            cache.lookup_domain(cdn_ip).as_deref(),
            Some("objects.githubusercontent.com")
        );

        // Live DNS query cannot override explicit local host_entries.conf mapping
        let _ = cache.record_live_query("override-attempt.example.");
        assert_eq!(cache.lookup_domain(nas_ip).as_deref(), Some("nas.home.example"));
    }

    #[test]
    fn maps_duckdb_action_and_source_to_results_and_enriches_events() {
        assert_eq!(map_duckdb_result(0, 0), "forwarded");
        assert_eq!(map_duckdb_result(0, 1), "local");
        assert_eq!(map_duckdb_result(0, 2), "local");
        assert_eq!(map_duckdb_result(0, 3), "cached");
        assert_eq!(map_duckdb_result(1, 0), "blocked");
        assert_eq!(map_duckdb_result(2, 3), "blocked");

        let cache = DnsResolverCache::new();
        let (c_ip, c_dom) =
            parse_unbound_dump_cache("www.wikipedia.org.\t240\tIN\tA\t198.51.100.14\n");
        cache.update_dump_cache(c_ip, c_dom);

        let mut ip_map = HashMap::new();
        ip_map.insert(
            "192.168.10.20".parse::<IpAddr>().unwrap(),
            "00:00:5e:00:53:01".to_string(),
        );

        let line = r#"{"time":1700000010,"client":"192.168.10.20","type":"A","domain":"www.wikipedia.org.","action":0,"source":0,"blocklist":null,"rcode":0,"resolve_ms":14}"#;
        let raw = parse_duckdb_ndjson_line(line).unwrap();
        let ev = raw_row_to_dns_event(raw, &ip_map, &cache).unwrap();
        assert_eq!(ev.domain, "www.wikipedia.org");
        assert_eq!(ev.client_mac.as_deref(), Some("00:00:5e:00:53:01"));
        assert_eq!(ev.result, "forwarded");
        assert_eq!(ev.answer.as_deref(), Some("198.51.100.14"));
        assert_eq!(ev.blocklist, None);
        assert_eq!(ev.resolve_ms, 14);

        let blocked_line = r#"{"time":1700000012,"client":"192.168.10.20","type":"HTTPS","domain":"ads.tracker.example.","action":1,"source":1,"blocklist":"hagezi-pro","rcode":0,"resolve_ms":1}"#;
        let raw_b = parse_duckdb_ndjson_line(blocked_line).unwrap();
        let ev_b = raw_row_to_dns_event(raw_b, &ip_map, &cache).unwrap();
        assert_eq!(ev_b.result, "blocked");
        assert_eq!(ev_b.answer, None);
        assert_eq!(ev_b.blocklist.as_deref(), Some("hagezi-pro"));
        assert_eq!(ev_b.query_type, "HTTPS");
    }
}
