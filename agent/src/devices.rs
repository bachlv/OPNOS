use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::Path;

use opnsense_shared::{DeviceInfo, DeviceStatus};
use tokio::process::Command;
use tracing::warn;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LeaseEntry {
    pub expiry_unix: Option<i64>,
    pub mac: String,
    pub ip: String,
    pub hostname: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArpEntry {
    pub hostname: Option<String>,
    pub ip: String,
    pub mac: String,
    pub iface: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NdpEntry {
    pub ipv6: String,
    pub mac: String,
    pub iface: String,
    pub reachable: bool,
}

pub fn normalize_mac(raw: &str) -> Option<String> {
    let cleaned = raw.trim().to_ascii_lowercase().replace('-', ":");
    let parts: Vec<&str> = cleaned.split(':').collect();
    if parts.len() != 6 {
        return None;
    }
    let mut out = Vec::with_capacity(6);
    for p in parts {
        if p.is_empty() || p.len() > 2 || !p.chars().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        out.push(format!("{:0>2}", p));
    }
    Some(out.join(":"))
}

/// Parses `/var/db/dnsmasq.leases`:
/// `<expiry_epoch> <mac> <ip> <hostname_or_star> <client_id>`
pub fn parse_dnsmasq_leases(content: &str) -> Vec<LeaseEntry> {
    let mut out = Vec::new();
    for line in content.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 4 {
            continue;
        }
        let expiry_unix = parts[0].parse::<i64>().ok().filter(|&e| e > 0);
        let Some(mac) = normalize_mac(parts[1]) else {
            continue;
        };
        let ip = parts[2].to_string();
        let hostname = if parts[3] == "*" || parts[3].is_empty() {
            None
        } else {
            Some(parts[3].to_string())
        };
        out.push(LeaseEntry {
            expiry_unix,
            mac,
            ip,
            hostname,
        });
    }
    out
}

/// Parses FreeBSD `arp -an`:
/// `? (192.168.10.98) at 00:00:5e:00:53:01 on igc0 expires in 1199 seconds [ethernet]`
pub fn parse_arp_an(content: &str) -> Vec<ArpEntry> {
    let mut out = Vec::new();
    for line in content.lines() {
        let line = line.trim();
        if line.is_empty() || line.contains("(incomplete)") {
            continue;
        }
        let Some((host_part, rest)) = line.split_once(" (") else {
            continue;
        };
        let Some((ip_part, rest)) = rest.split_once(") at ") else {
            continue;
        };
        let tokens: Vec<&str> = rest.split_whitespace().collect();
        if tokens.len() < 3 || tokens[1] != "on" {
            continue;
        }
        let Some(mac) = normalize_mac(tokens[0]) else {
            continue;
        };
        let iface = tokens[2].to_string();
        let host = host_part.trim();
        let hostname = if host.is_empty() || host == "?" {
            None
        } else {
            Some(host.to_string())
        };
        out.push(ArpEntry {
            hostname,
            ip: ip_part.trim().to_string(),
            mac,
            iface,
        });
    }
    out
}

/// Parses FreeBSD `ndp -an`:
/// `fe80::1%igc0                         00:00:5e:00:53:01   igc0 23h59m55s S R`
pub fn parse_ndp_an(content: &str) -> Vec<NdpEntry> {
    let mut out = Vec::new();
    for line in content.lines() {
        let line = line.trim();
        if line.is_empty()
            || line.starts_with("Neighbor")
            || line.contains("(incomplete)")
        {
            continue;
        }
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 5 {
            continue;
        }
        let ipv6 = parts[0]
            .split('%')
            .next()
            .unwrap_or(parts[0])
            .to_string();
        if !ipv6.contains(':') {
            continue;
        }
        let Some(mac) = normalize_mac(parts[1]) else {
            continue;
        };
        let iface = parts[2].to_string();
        let state = parts[4];
        let reachable = matches!(state, "R" | "D" | "P");
        out.push(NdpEntry {
            ipv6,
            mac,
            iface,
            reachable,
        });
    }
    out
}

/// Merges dnsmasq leases, ARP table, and NDP table by normalized MAC address.
pub fn merge_devices(
    leases: &[LeaseEntry],
    arp: &[ArpEntry],
    ndp: &[NdpEntry],
    iface_map: &HashMap<String, String>,
    oui_map: &HashMap<String, String>,
) -> Vec<DeviceInfo> {
    #[derive(Default)]
    struct Acc {
        ipv4s: BTreeSet<String>,
        ipv6s: BTreeSet<String>,
        lease_hostname: Option<String>,
        arp_hostname: Option<String>,
        iface: Option<String>,
        lease_expiry_unix: Option<i64>,
        seen_live: bool,
    }

    let mut by_mac: BTreeMap<String, Acc> = BTreeMap::new();

    for l in leases {
        let entry = by_mac.entry(l.mac.clone()).or_default();
        if l.ip.contains(':') {
            entry.ipv6s.insert(l.ip.clone());
        } else {
            entry.ipv4s.insert(l.ip.clone());
        }
        if l.hostname.is_some() {
            entry.lease_hostname = l.hostname.clone();
        }
        if let Some(exp) = l.expiry_unix {
            entry.lease_expiry_unix = Some(
                entry
                    .lease_expiry_unix
                    .map_or(exp, |cur| cur.max(exp)),
            );
        }
    }

    for a in arp {
        let entry = by_mac.entry(a.mac.clone()).or_default();
        entry.ipv4s.insert(a.ip.clone());
        if a.hostname.is_some() && entry.arp_hostname.is_none() {
            entry.arp_hostname = a.hostname.clone();
        }
        entry.iface = Some(a.iface.clone());
        entry.seen_live = true;
    }

    for n in ndp {
        let entry = by_mac.entry(n.mac.clone()).or_default();
        entry.ipv6s.insert(n.ipv6.clone());
        if entry.iface.is_none() {
            entry.iface = Some(n.iface.clone());
        }
        if n.reachable {
            entry.seen_live = true;
        }
    }

    let mut devices: Vec<DeviceInfo> = by_mac
        .into_iter()
        .map(|(mac, acc)| {
            let (iface, iface_label) = resolve_iface_and_label(
                acc.iface.as_deref(),
                &acc.ipv4s,
                iface_map,
            );
            let hostname = acc.lease_hostname.or(acc.arp_hostname);
            let vendor = lookup_oui(&mac, oui_map);

            let mut ipv6s: Vec<String> = acc.ipv6s.into_iter().collect();
            // Sort global unicast before link-local fe80::
            ipv6s.sort_by_key(|ip| (ip.starts_with("fe80:"), ip.clone()));

            DeviceInfo {
                mac,
                ipv4s: acc.ipv4s.into_iter().collect(),
                ipv6s,
                hostname,
                vendor,
                iface,
                iface_label,
                lease_expiry_unix: acc.lease_expiry_unix,
                status: if acc.seen_live {
                    DeviceStatus::Online
                } else {
                    DeviceStatus::Stale
                },
                rx_bps: 0.0,
                tx_bps: 0.0,
                total_rx_bytes: 0,
                total_tx_bytes: 0,
                active_flows: 0,
                history_rx: Vec::new(),
                history_tx: Vec::new(),
                first_seen_unix_ms: None,
                last_seen_unix_ms: None,
            }
        })
        .collect();

    devices.sort_by(|a, b| {
        let a_online = matches!(a.status, DeviceStatus::Online);
        let b_online = matches!(b.status, DeviceStatus::Online);
        b_online
            .cmp(&a_online)
            .then_with(|| a.iface_label.cmp(&b.iface_label))
            .then_with(|| a.ipv4s.first().cmp(&b.ipv4s.first()))
            .then_with(|| a.mac.cmp(&b.mac))
    });

    devices
}

fn resolve_iface_and_label(
    raw_iface: Option<&str>,
    ipv4s: &BTreeSet<String>,
    iface_map: &HashMap<String, String>,
) -> (String, String) {
    if let Some(iface) = raw_iface.filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("unknown")) {
        let label = iface_map
            .get(iface)
            .cloned()
            .unwrap_or_else(|| iface.to_string());
        return (iface.to_string(), label);
    }

    if let Some((inferred_iface, inferred_label)) = infer_iface_from_ipv4(ipv4s, iface_map) {
        return (inferred_iface, inferred_label);
    }

    ("unassigned".to_string(), "Other".to_string())
}

fn infer_iface_from_ipv4(
    ipv4s: &BTreeSet<String>,
    iface_map: &HashMap<String, String>,
) -> Option<(String, String)> {
    let find_iface_for_label = |target_label: &str, fallback_iface: &str| -> (String, String) {
        for (iface, label) in iface_map {
            if label.eq_ignore_ascii_case(target_label) {
                return (iface.clone(), label.clone());
            }
        }
        (fallback_iface.to_string(), target_label.to_string())
    };

    for ip in ipv4s {
        if ip.starts_with("192.168.10.") {
            return Some(find_iface_for_label("LAN", "igc0"));
        }
        if ip.starts_with("192.168.20.") {
            return Some(find_iface_for_label("NAS", "igc1"));
        }
        if ip.starts_with("192.168.30.") {
            return Some(find_iface_for_label("IoT", "vlan0.2"));
        }
        if ip.starts_with("192.168.50.") || ip.starts_with("192.168.40.") {
            return Some(find_iface_for_label("PRXMX", "vtnet1"));
        }
        if ip.starts_with("192.168.1.") {
            return Some(find_iface_for_label("GPON", "vtnet0"));
        }
        if let Some(rest) = ip.strip_prefix("100.") {
            if let Some(second) = rest.split('.').next().and_then(|s| s.parse::<u8>().ok()) {
                if (64..=127).contains(&second) {
                    return Some(find_iface_for_label("TLSCL", "tailscale0"));
                }
            }
        }
    }
    None
}

fn lookup_oui(mac: &str, oui_map: &HashMap<String, String>) -> Option<String> {
    if oui_map.is_empty() {
        return None;
    }
    let hex_only: String = mac
        .chars()
        .filter(|c| c.is_ascii_hexdigit())
        .collect::<String>()
        .to_ascii_uppercase();
    if hex_only.len() < 6 {
        return None;
    }
    // Check MA-S (36-bit / 9 hex), MA-M (28-bit / 7 hex), then standard MA-L (24-bit / 6 hex)
    for prefix_len in [9usize, 7, 6] {
        if hex_only.len() >= prefix_len {
            if let Some(v) = oui_map.get(&hex_only[..prefix_len]) {
                return Some(v.clone());
            }
        }
    }
    if mac.len() >= 8 {
        let colon_prefix = mac[..8].to_ascii_uppercase();
        if let Some(v) = oui_map.get(&colon_prefix) {
            return Some(v.clone());
        }
    }
    None
}

/// Resolves an external CLI binary across common FreeBSD/Unix absolute paths so
/// `service(8)` / `rc.d` runs (which strip `/usr/local/bin` from `PATH`) still succeed.
pub fn resolve_command_path(
    env_override: Option<&str>,
    candidates: &[&str],
    fallback: &str,
) -> String {
    if let Some(var) = env_override {
        if let Ok(val) = std::env::var(var) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    for cand in candidates {
        if Path::new(cand).is_file() {
            return (*cand).to_string();
        }
    }
    fallback.to_string()
}

/// Parses tab-separated `<assignment>\t<organization_name>` lines returned by `sqlite3`.
pub fn parse_oui_tsv(text: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for line in text.lines() {
        if let Some((assignment, org)) = line.split_once('\t') {
            let key: String = assignment
                .trim()
                .chars()
                .filter(|c| c.is_ascii_hexdigit())
                .collect::<String>()
                .to_ascii_uppercase();
            let org = org.trim();
            if key.len() >= 6 && !org.is_empty() {
                map.insert(key, org.to_string());
            }
        }
    }
    map
}

/// Best-effort loader for OPNsense's hostwatch OUI database using the `sqlite3` CLI
/// (avoids linking libsqlite3 into the FreeBSD agent binary).
pub async fn load_oui_table(db_path: &str) -> HashMap<String, String> {
    if !Path::new(db_path).exists() {
        warn!(path = db_path, "OUI database file not found; device vendors will be empty");
        return HashMap::new();
    }

    let sqlite3_bin = resolve_command_path(
        Some("SQLITE3_BIN"),
        &[
            "/usr/local/bin/sqlite3",
            "/usr/bin/sqlite3",
            "/opt/homebrew/bin/sqlite3",
        ],
        "sqlite3",
    );

    let output = match Command::new(&sqlite3_bin)
        .args([
            "-readonly",
            "-batch",
            "-noheader",
            "-list",
            "-cmd",
            ".timeout 5000",
            "-separator",
            "\t",
            db_path,
            "SELECT assignment, organization_name FROM oui;",
        ])
        .output()
        .await
    {
        Ok(out) => out,
        Err(err) => {
            warn!(
                bin = %sqlite3_bin,
                path = db_path,
                error = %err,
                "failed to execute sqlite3 for OUI vendor table"
            );
            return HashMap::new();
        }
    };

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        warn!(
            bin = %sqlite3_bin,
            path = db_path,
            status = %output.status,
            stderr = %stderr.trim(),
            "sqlite3 OUI query failed"
        );
        return HashMap::new();
    }

    let text = String::from_utf8_lossy(&output.stdout);
    let map = parse_oui_tsv(&text);
    if map.is_empty() {
        warn!(
            bin = %sqlite3_bin,
            path = db_path,
            "OUI query succeeded but returned 0 entries"
        );
    }
    map
}

pub async fn collect_devices(
    leases_path: &str,
    iface_map: &HashMap<String, String>,
    oui_map: &HashMap<String, String>,
) -> (Vec<DeviceInfo>, bool) {
    let leases = tokio::fs::read_to_string(leases_path)
        .await
        .map(|s| parse_dnsmasq_leases(&s))
        .unwrap_or_default();

    let arp_bin = resolve_command_path(None, &["/usr/sbin/arp"], "arp");
    let arp = Command::new(&arp_bin)
        .arg("-an")
        .output()
        .await
        .ok()
        .filter(|o| o.status.success())
        .map(|o| parse_arp_an(&String::from_utf8_lossy(&o.stdout)));

    let ndp_bin = resolve_command_path(None, &["/usr/sbin/ndp"], "ndp");
    let ndp = Command::new(&ndp_bin)
        .arg("-an")
        .output()
        .await
        .ok()
        .filter(|o| o.status.success())
        .map(|o| parse_ndp_an(&String::from_utf8_lossy(&o.stdout)));

    (
        merge_devices(
            &leases,
            arp.as_deref().unwrap_or_default(),
            ndp.as_deref().unwrap_or_default(),
            iface_map,
            oui_map,
        ),
        arp.is_some() && ndp.is_some(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_dnsmasq_leases_sample() {
        let sample = "\
1798621200 00:00:5e:00:53:01 192.168.10.98 macbook-pro 01:00:00:5e:00:53:01
0 aa:bb:cc:dd:ee:ff 192.168.30.15 * *
1798625000 00:11:22:33:44:55 192.168.20.2 truenas 01:00:11:22:33:44:55
";
        let leases = parse_dnsmasq_leases(sample);
        assert_eq!(leases.len(), 3);
        assert_eq!(leases[0].mac, "00:00:5e:00:53:01");
        assert_eq!(leases[0].hostname.as_deref(), Some("macbook-pro"));
        assert_eq!(leases[0].expiry_unix, Some(1798621200));

        assert_eq!(leases[1].hostname, None);
        assert_eq!(leases[1].expiry_unix, None);
    }

    #[test]
    fn parses_arp_an_sample() {
        let sample = "\
? (192.168.10.98) at 00:00:5e:00:53:01 on igc0 expires in 1199 seconds [ethernet]
? (192.168.10.99) at (incomplete) on igc0 expired [ethernet]
truenas.lan (192.168.20.2) at 00:11:22:33:44:55 on igc1 permanent [ethernet]
";
        let entries = parse_arp_an(sample);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].ip, "192.168.10.98");
        assert_eq!(entries[0].mac, "00:00:5e:00:53:01");
        assert_eq!(entries[0].iface, "igc0");
        assert_eq!(entries[0].hostname, None);

        assert_eq!(entries[1].hostname.as_deref(), Some("truenas.lan"));
        assert_eq!(entries[1].iface, "igc1");
    }

    #[test]
    fn parses_ndp_an_sample() {
        let sample = "\
Neighbor                             Linklayer Address  Netif Expire    S Flags
fe80::1%igc0                         00:00:5e:00:53:01   igc0 23h59m55s R R
2001:db8::98                    00:00:5e:00:53:01   igc0 12m10s    S
fe80::99%vlan0.2                     (incomplete)       vlan0.2 expired I
";
        let entries = parse_ndp_an(sample);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].ipv6, "fe80::1");
        assert_eq!(entries[0].iface, "igc0");
        assert!(entries[0].reachable);
        assert_eq!(entries[1].ipv6, "2001:db8::98");
        assert!(!entries[1].reachable);
    }

    #[test]
    fn merges_leases_arp_ndp_and_oui() {
        let leases = parse_dnsmasq_leases(
            "1798621200 00:00:5e:00:53:01 192.168.10.98 macbook-pro *\n\
             1798621200 11:22:33:44:55:66 192.168.30.50 smart-plug *\n",
        );
        let arp = parse_arp_an(
            "? (192.168.10.98) at 00:00:5e:00:53:01 on igc0 expires in 900 seconds [ethernet]\n",
        );
        let ndp = parse_ndp_an(
            "fe80::1%igc0 00:00:5e:00:53:01 igc0 10m R\n\
             2001:db8::98 00:00:5e:00:53:01 igc0 10m S\n",
        );

        let mut iface_map = HashMap::new();
        iface_map.insert("igc0".into(), "LAN".into());
        let mut oui_map = HashMap::new();
        oui_map.insert("00005E".into(), "Apple, Inc.".into());

        let devices = merge_devices(&leases, &arp, &ndp, &iface_map, &oui_map);
        assert_eq!(devices.len(), 2);

        // Online device comes first
        assert_eq!(devices[0].mac, "00:00:5e:00:53:01");
        assert_eq!(devices[0].status, DeviceStatus::Online);
        assert_eq!(devices[0].iface_label, "LAN");
        assert_eq!(devices[0].hostname.as_deref(), Some("macbook-pro"));
        assert_eq!(devices[0].vendor.as_deref(), Some("Apple, Inc."));
        assert_eq!(devices[0].ipv4s, vec!["192.168.10.98"]);
        assert_eq!(devices[0].ipv6s, vec!["2001:db8::98", "fe80::1"]);

        // Lease-only device is Stale, and its interface is cleanly inferred from 192.168.30.x -> IoT
        assert_eq!(devices[1].mac, "11:22:33:44:55:66");
        assert_eq!(devices[1].status, DeviceStatus::Stale);
        assert_eq!(devices[1].iface, "vlan0.2");
        assert_eq!(devices[1].iface_label, "IoT");
    }

    #[test]
    fn infers_subnet_interfaces_when_missing_from_arp() {
        let leases = parse_dnsmasq_leases(
            "1798621200 aa:aa:aa:00:00:01 192.168.10.50 mac-mini *\n\
             1798621200 aa:aa:aa:00:00:02 192.168.20.5 truenas *\n\
             1798621200 aa:aa:aa:00:00:03 192.168.30.25 esp32-sensor *\n\
             1798621200 aa:aa:aa:00:00:04 192.168.50.10 pve-01 *\n\
             1798621200 aa:aa:aa:00:00:05 192.168.1.1 gpon-ont *\n",
        );
        let mut iface_map = HashMap::new();
        iface_map.insert("igc0".into(), "LAN".into());
        iface_map.insert("igc1".into(), "NAS".into());
        iface_map.insert("vlan0.2".into(), "IoT".into());
        iface_map.insert("vtnet1".into(), "PRXMX".into());
        iface_map.insert("vtnet0".into(), "GPON".into());

        let devices = merge_devices(&leases, &[], &[], &iface_map, &HashMap::new());
        let label_for = |mac: &str| {
            devices
                .iter()
                .find(|d| d.mac == mac)
                .map(|d| d.iface_label.as_str())
        };
        assert_eq!(label_for("aa:aa:aa:00:00:01"), Some("LAN"));
        assert_eq!(label_for("aa:aa:aa:00:00:02"), Some("NAS"));
        assert_eq!(label_for("aa:aa:aa:00:00:03"), Some("IoT"));
        assert_eq!(label_for("aa:aa:aa:00:00:04"), Some("PRXMX"));
        assert_eq!(label_for("aa:aa:aa:00:00:05"), Some("GPON"));
    }

    #[test]
    fn resolve_command_path_prefers_existing_absolute_candidate() {
        let tmp_bin = std::env::temp_dir().join(format!(
            "opnsense_fake_sqlite3_{}",
            std::process::id()
        ));
        std::fs::write(&tmp_bin, "#!/bin/sh\n").unwrap();
        let tmp_str = tmp_bin.to_string_lossy().into_owned();

        let resolved = resolve_command_path(
            None,
            &["/nonexistent/path/sqlite3", tmp_str.as_str()],
            "sqlite3",
        );
        assert_eq!(resolved, tmp_str);

        let fallback = resolve_command_path(None, &["/nonexistent/path/sqlite3"], "sqlite3");
        assert_eq!(fallback, "sqlite3");

        let _ = std::fs::remove_file(&tmp_bin);
    }

    #[tokio::test]
    async fn load_oui_table_reads_sqlite_db_and_populates_device_vendor() {
        let db_path = std::env::temp_dir().join(format!(
            "opnsense_oui_regression_{}.db",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&db_path);
        let db_str = db_path.to_string_lossy().into_owned();

        let sqlite3_bin = resolve_command_path(
            Some("SQLITE3_BIN"),
            &[
                "/usr/local/bin/sqlite3",
                "/usr/bin/sqlite3",
                "/opt/homebrew/bin/sqlite3",
            ],
            "sqlite3",
        );

        let status = Command::new(&sqlite3_bin)
            .args([
                db_str.as_str(),
                "CREATE TABLE oui (assignment TEXT, organization_name TEXT); \
                 INSERT INTO oui VALUES ('00005E', 'IANA Documentation'); \
                 INSERT INTO oui VALUES ('02:00:00', 'Local Example Labs'); \
                 INSERT INTO oui VALUES ('020000123', 'Local Specific Subunit');",
            ])
            .status()
            .await
            .expect("sqlite3 CLI must be available to run OUI regression test");
        assert!(status.success(), "failed to seed temporary OUI sqlite db");

        let oui_map = load_oui_table(&db_str).await;
        assert_eq!(oui_map.len(), 3);
        assert_eq!(
            oui_map.get("00005E").map(String::as_str),
            Some("IANA Documentation")
        );
        assert_eq!(
            oui_map.get("020000").map(String::as_str),
            Some("Local Example Labs")
        );
        assert_eq!(
            oui_map.get("020000123").map(String::as_str),
            Some("Local Specific Subunit")
        );

        let leases = parse_dnsmasq_leases(
            "1798621200 00:00:5e:00:53:01 192.168.10.20 studio-mac *\n\
             1798621200 02:00:00:12:34:56 192.168.10.21 sensor-01 *\n\
             1798621200 02:00:00:99:88:77 192.168.10.22 nas-01 *\n",
        );
        let mut iface_map = HashMap::new();
        iface_map.insert("igc0".into(), "LAN".into());

        let devices = merge_devices(&leases, &[], &[], &iface_map, &oui_map);
        let vendor_for = |mac: &str| {
            devices
                .iter()
                .find(|d| d.mac == mac)
                .and_then(|d| d.vendor.as_deref())
        };
        assert_eq!(vendor_for("00:00:5e:00:53:01"), Some("IANA Documentation"));
        assert_eq!(vendor_for("02:00:00:12:34:56"), Some("Local Specific Subunit"));
        assert_eq!(vendor_for("02:00:00:99:88:77"), Some("Local Example Labs"));

        let _ = std::fs::remove_file(&db_path);
    }
}
