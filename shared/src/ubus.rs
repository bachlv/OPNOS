use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use reqwest::Client;
use serde_json::{json, Value};
use tokio::sync::Mutex;

use crate::{
    ApMeshPeerInfo, ApRadioInfo, ApStationInfo, ApTelemetrySnapshot, OpenWrtApConfig, TestApResult,
};

const ZERO_SESSION: &str = "00000000000000000000000000000000";
const SESSION_CACHE_MARGIN_SECS: u64 = 30;
const DEFAULT_SESSION_TTL_SECS: u64 = 240;

#[derive(Debug, Clone)]
struct CachedSession {
    token: String,
    expires_at: Instant,
}

#[derive(Debug)]
enum RpcCallError {
    SessionExpired,
    UbusStatus(i64),
    Transport(String),
}

impl std::fmt::Display for RpcCallError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::SessionExpired => write!(f, "ubus session expired or access denied"),
            Self::UbusStatus(code) => write!(f, "ubus status error {code}"),
            Self::Transport(msg) => write!(f, "{msg}"),
        }
    }
}

/// Pure-Rust OpenWrt `/ubus` HTTP(S) JSON-RPC 2.0 client.
///
/// Reuses HTTP keep-alive connections via `reqwest::Client`, caches `ubus_rpc_session`
/// tokens per `(url, username)`, accepts self-signed uhttpd certificates, and re-authenticates
/// automatically when a session expires. Uses native C ubus objects only (zero shell forks).
pub struct UbusClient {
    http: Client,
    sessions: Mutex<HashMap<(String, String), CachedSession>>,
    req_id: AtomicU64,
}

impl Default for UbusClient {
    fn default() -> Self {
        Self::new()
    }
}

impl UbusClient {
    pub fn new() -> Self {
        let http = Client::builder()
            .danger_accept_invalid_certs(true)
            .connect_timeout(Duration::from_secs(3))
            .timeout(Duration::from_secs(5))
            .pool_idle_timeout(Duration::from_secs(60))
            .pool_max_idle_per_host(4)
            .build()
            .expect("failed to build reqwest ubus client");
        Self {
            http,
            sessions: Mutex::new(HashMap::new()),
            req_id: AtomicU64::new(1),
        }
    }

    fn next_id(&self) -> u64 {
        self.req_id.fetch_add(1, Ordering::Relaxed)
    }

    /// Invalidates any cached session token for `(url, username)`.
    pub async fn clear_session(&self, raw_url: &str, username: &str) {
        if let Ok(ubus_url) = normalize_ubus_url(raw_url) {
            let mut guard = self.sessions.lock().await;
            guard.remove(&(ubus_url, username.to_string()));
        }
    }

    async fn get_or_login_session(
        &self,
        ubus_url: &str,
        username: &str,
        password: &str,
        force_refresh: bool,
    ) -> Result<String, String> {
        let key = (ubus_url.to_string(), username.to_string());
        if !force_refresh {
            let guard = self.sessions.lock().await;
            if let Some(cached) = guard.get(&key) {
                if Instant::now() < cached.expires_at {
                    return Ok(cached.token.clone());
                }
            }
        }

        let (token, ttl_secs) = self.rpc_login(ubus_url, username, password).await?;
        let effective_ttl = ttl_secs.saturating_sub(SESSION_CACHE_MARGIN_SECS).max(30);
        let mut guard = self.sessions.lock().await;
        guard.insert(
            key,
            CachedSession {
                token: token.clone(),
                expires_at: Instant::now() + Duration::from_secs(effective_ttl),
            },
        );
        Ok(token)
    }

    async fn rpc_login(
        &self,
        ubus_url: &str,
        username: &str,
        password: &str,
    ) -> Result<(String, u64), String> {
        let body = json!({
            "jsonrpc": "2.0",
            "id": self.next_id(),
            "method": "call",
            "params": [
                ZERO_SESSION,
                "session",
                "login",
                {
                    "username": username,
                    "password": password
                }
            ]
        });

        let resp = self
            .http
            .post(ubus_url)
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("ubus connect failed: {e}"))?;

        let status = resp.status();
        if !status.is_success() {
            return Err(format!("ubus HTTP status {status}"));
        }

        let val: Value = resp
            .json()
            .await
            .map_err(|e| format!("invalid ubus login JSON: {e}"))?;

        if let Some(err) = val.get("error") {
            let msg = err
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("login error");
            let code = err.get("code").and_then(|v| v.as_i64()).unwrap_or(0);
            return Err(format!("ubus login failed ({code}): {msg}"));
        }

        let result = val
            .get("result")
            .and_then(|v| v.as_array())
            .ok_or_else(|| "ubus login response missing result array".to_string())?;
        let ubus_code = result.first().and_then(|v| v.as_i64()).unwrap_or(-1);
        if ubus_code != 0 {
            return Err(if ubus_code == 6 {
                "ubus authentication failed (invalid username or password)".to_string()
            } else {
                format!("ubus login denied (code {ubus_code})")
            });
        }

        let data = result
            .get(1)
            .ok_or_else(|| "ubus login missing session object".to_string())?;
        let token = data
            .get("ubus_rpc_session")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "ubus login missing ubus_rpc_session".to_string())?
            .to_string();
        let timeout = data
            .get("timeout")
            .and_then(|v| v.as_u64())
            .unwrap_or(DEFAULT_SESSION_TTL_SECS);
        Ok((token, timeout))
    }

    async fn rpc_call_once(
        &self,
        ubus_url: &str,
        session: &str,
        object: &str,
        method: &str,
        params: Value,
    ) -> Result<Value, RpcCallError> {
        let body = json!({
            "jsonrpc": "2.0",
            "id": self.next_id(),
            "method": "call",
            "params": [session, object, method, params]
        });

        let resp = self
            .http
            .post(ubus_url)
            .json(&body)
            .send()
            .await
            .map_err(|e| RpcCallError::Transport(format!("HTTP error calling {object}.{method}: {e}")))?;

        let status = resp.status();
        if status.as_u16() == 401 || status.as_u16() == 403 {
            return Err(RpcCallError::SessionExpired);
        }
        if !status.is_success() {
            return Err(RpcCallError::Transport(format!(
                "HTTP {status} calling {object}.{method}"
            )));
        }

        let val: Value = resp
            .json()
            .await
            .map_err(|e| RpcCallError::Transport(format!("invalid JSON from {object}.{method}: {e}")))?;

        if let Some(err) = val.get("error") {
            let code = err.get("code").and_then(|v| v.as_i64()).unwrap_or(0);
            let msg = err
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("rpc error");
            if code == -32002 {
                return Err(RpcCallError::SessionExpired);
            }
            return Err(RpcCallError::Transport(format!(
                "ubus RPC error ({code}) on {object}.{method}: {msg}"
            )));
        }

        let arr = val
            .get("result")
            .and_then(|v| v.as_array())
            .ok_or_else(|| RpcCallError::Transport(format!("missing result array for {object}.{method}")))?;
        let code = arr.first().and_then(|v| v.as_i64()).unwrap_or(-1);
        if code == 0 {
            return Ok(arr.get(1).cloned().unwrap_or(Value::Null));
        }
        if code == 6 {
            // UBUS_STATUS_PERMISSION_DENIED (could be ACL or expired session)
            return Err(RpcCallError::SessionExpired);
        }
        Err(RpcCallError::UbusStatus(code))
    }

    async fn rpc_call_with_retry(
        &self,
        ubus_url: &str,
        username: &str,
        password: &str,
        session: &mut String,
        object: &str,
        method: &str,
        params: Value,
    ) -> Result<Value, RpcCallError> {
        match self
            .rpc_call_once(ubus_url, session, object, method, params.clone())
            .await
        {
            Ok(v) => Ok(v),
            Err(RpcCallError::SessionExpired) => {
                let fresh = self
                    .get_or_login_session(ubus_url, username, password, true)
                    .await
                    .map_err(RpcCallError::Transport)?;
                *session = fresh;
                self.rpc_call_once(ubus_url, session, object, method, params)
                    .await
            }
            Err(e) => Err(e),
        }
    }

    /// Polls a paired OpenWrt AP over `/ubus` and returns a complete live telemetry snapshot.
    pub async fn poll_ap(&self, ap: &OpenWrtApConfig) -> ApTelemetrySnapshot {
        let now_ms = now_unix_ms();
        match self
            .poll_raw(&ap.id, &ap.url, &ap.username, &ap.password, now_ms)
            .await
        {
            Ok(snap) => snap,
            Err(err) => ApTelemetrySnapshot {
                ap_id: ap.id.clone(),
                online: false,
                polled_at_ms: now_ms,
                hostname: None,
                model: None,
                firmware: None,
                uptime_secs: None,
                load_1m: None,
                mem_used_pct: None,
                has_wired_uplink: None,
                local_macs: Vec::new(),
                radios: Vec::new(),
                mesh_peers: Vec::new(),
                stations: Vec::new(),
                detected_uplink: None,
                last_error: Some(err),
            },
        }
    }

    /// Tests connectivity and read-only ubus permissions for an OpenWrt AP.
    pub async fn test_ap(&self, url: &str, username: &str, password: &str) -> TestApResult {
        let now_ms = now_unix_ms();
        // Force fresh login during explicit connection tests so bad passwords fail immediately.
        self.clear_session(url, username).await;
        match self.poll_raw("test", url, username, password, now_ms).await {
            Ok(snap) => TestApResult {
                ok: true,
                hostname: snap.hostname,
                model: snap.model,
                firmware: snap.firmware,
                uptime_secs: snap.uptime_secs,
                client_count: snap.stations.len() as u32,
                radios: snap.radios,
                error: None,
            },
            Err(err) => TestApResult {
                ok: false,
                hostname: None,
                model: None,
                firmware: None,
                uptime_secs: None,
                radios: Vec::new(),
                client_count: 0,
                error: Some(err),
            },
        }
    }

    async fn poll_raw(
        &self,
        ap_id: &str,
        raw_url: &str,
        username: &str,
        password: &str,
        now_ms: i64,
    ) -> Result<ApTelemetrySnapshot, String> {
        let ubus_url = normalize_ubus_url(raw_url)?;
        let mut session = self
            .get_or_login_session(&ubus_url, username, password, false)
            .await?;

        let board = self
            .rpc_call_with_retry(
                &ubus_url,
                username,
                password,
                &mut session,
                "system",
                "board",
                json!({}),
            )
            .await
            .map_err(|e| format!("system.board failed: {e}"))?;

        let (hostname, model, firmware) = parse_system_board(&board);

        let info = self
            .rpc_call_with_retry(
                &ubus_url,
                username,
                password,
                &mut session,
                "system",
                "info",
                json!({}),
            )
            .await
            .ok();
        let (uptime_secs, load_1m, mem_used_pct) = info
            .as_ref()
            .map(parse_system_info)
            .unwrap_or((None, None, None));

        // Best-effort read-only network.device.status for wired uplink detection, local MACs,
        // and bridge-to-VIF network mapping (e.g. br-iot -> "iot").
        let mut local_macs_set: HashSet<String> = HashSet::new();
        let mut has_wired_uplink = None;
        let mut iface_to_network: HashMap<String, String> = HashMap::new();
        if let Ok(dev_status) = self
            .rpc_call_once(&ubus_url, &session, "network.device", "status", json!({}))
            .await
        {
            let (wired, extra_macs, net_map) = parse_network_device_status_full(&dev_status);
            has_wired_uplink = wired;
            iface_to_network = net_map;
            for m in extra_macs {
                local_macs_set.insert(m);
            }
        }

        // Try network.wireless.status first; fall back to iwinfo.devices on OpenWrt 25.x where
        // uhttpd-mod-ubus injects ubus_rpc_session and netifd rejects unknown args (code 2).
        let mut radios = match self
            .rpc_call_with_retry(
                &ubus_url,
                username,
                password,
                &mut session,
                "network.wireless",
                "status",
                json!({}),
            )
            .await
        {
            Ok(wireless) => parse_wireless_status(&wireless),
            Err(_) => Vec::new(),
        };

        if radios.is_empty() {
            let devs_val = self
                .rpc_call_with_retry(
                    &ubus_url,
                    username,
                    password,
                    &mut session,
                    "iwinfo",
                    "devices",
                    json!({}),
                )
                .await
                .map_err(|e| format!("wireless discovery failed (iwinfo.devices): {e}"))?;
            radios = parse_iwinfo_devices(&devs_val);
        }

        let mut mesh_peers: Vec<ApMeshPeerInfo> = Vec::new();
        let mut stations_by_mac: BTreeMap<String, ApStationInfo> = BTreeMap::new();

        for radio in &mut radios {
            if !radio.up || radio.ifname.is_empty() {
                continue;
            }
            if radio.network.is_none() {
                if let Some(net) = iface_to_network.get(&radio.ifname) {
                    radio.network = Some(net.clone());
                }
            }

            // Enrich radio with iwinfo.info (BSSID, mode, exact channel/frequency, SSID)
            if let Ok(iw_info) = self
                .rpc_call_once(
                    &ubus_url,
                    &session,
                    "iwinfo",
                    "info",
                    json!({ "device": radio.ifname }),
                )
                .await
            {
                apply_iwinfo_info(radio, &iw_info);
                if let Some(ref bssid) = radio.bssid {
                    local_macs_set.insert(bssid.clone());
                }
            }

            // Collect stations or mesh peers via iwinfo.assoclist
            let assoc_res = self
                .rpc_call_once(
                    &ubus_url,
                    &session,
                    "iwinfo",
                    "assoclist",
                    json!({ "device": radio.ifname }),
                )
                .await;

            if radio.mode == "mesh" {
                if let Ok(assoc_val) = assoc_res {
                    let peers = parse_iwinfo_mesh_peers(&radio.ifname, &assoc_val);
                    radio.client_count = peers.len() as u32;
                    mesh_peers.extend(peers);
                }
            } else {
                let mut iface_stations = match assoc_res {
                    Ok(assoc_val) => parse_iwinfo_assoclist(radio, &assoc_val),
                    Err(_) => Vec::new(),
                };

                // Supplement with hostapd.<iface>.get_clients if iwinfo missed authorized stations
                let hostapd_obj = format!("hostapd.{}", radio.ifname);
                if let Ok(hostapd_val) = self
                    .rpc_call_once(&ubus_url, &session, &hostapd_obj, "get_clients", json!({}))
                    .await
                {
                    supplement_from_hostapd(radio, &hostapd_val, &mut iface_stations);
                }

                radio.client_count = iface_stations.len() as u32;
                for sta in iface_stations {
                    // If a client roamed across VIFs on the same AP, prefer the freshest (lowest inactive_ms)
                    match stations_by_mac.get(&sta.mac) {
                        Some(existing)
                            if existing.inactive_ms.unwrap_or(u64::MAX)
                                <= sta.inactive_ms.unwrap_or(u64::MAX) => {}
                        _ => {
                            stations_by_mac.insert(sta.mac.clone(), sta);
                        }
                    }
                }
            }
        }

        let mut local_macs: Vec<String> = local_macs_set.into_iter().collect();
        local_macs.sort();

        Ok(ApTelemetrySnapshot {
            ap_id: ap_id.to_string(),
            online: true,
            polled_at_ms: now_ms,
            hostname,
            model,
            firmware,
            uptime_secs,
            load_1m,
            mem_used_pct,
            has_wired_uplink,
            local_macs,
            radios,
            mesh_peers,
            stations: stations_by_mac.into_values().collect(),
            detected_uplink: None,
            last_error: None,
        })
    }
}

/// Normalizes an OpenWrt AP URL into its `/ubus` JSON-RPC endpoint.
pub fn normalize_ubus_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("AP URL is required".to_string());
    }
    let with_scheme = if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_string()
    } else if trimmed.contains("://") {
        return Err("AP URL must start with http:// or https://".to_string());
    } else {
        format!("http://{trimmed}")
    };
    if with_scheme.ends_with("/ubus") {
        Ok(with_scheme)
    } else {
        Ok(format!("{with_scheme}/ubus"))
    }
}

/// Extracts host (IPv4/IPv6/hostname) from an AP URL for matching against OPNsense device IPs.
pub fn extract_url_host(raw: &str) -> Option<String> {
    let url = normalize_ubus_url(raw).ok()?;
    let parsed = reqwest::Url::parse(&url).ok()?;
    parsed.host_str().map(|s| s.to_ascii_lowercase())
}

pub fn normalize_mac(raw: &str) -> Option<String> {
    let s = raw.trim().to_ascii_lowercase();
    if s.len() == 17 && s.as_bytes()[2] == b':' && s.as_bytes()[5] == b':' {
        Some(s)
    } else {
        None
    }
}

pub fn parse_system_board(val: &Value) -> (Option<String>, Option<String>, Option<String>) {
    let hostname = val
        .get("hostname")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let model = val
        .get("model")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let firmware = val.get("release").and_then(|rel| {
        let dist = rel.get("distribution").and_then(|v| v.as_str()).unwrap_or("OpenWrt");
        let ver = rel.get("version").and_then(|v| v.as_str()).unwrap_or("");
        if !ver.is_empty() {
            Some(format!("{dist} {ver}"))
        } else {
            rel.get("description")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        }
    });
    (hostname, model, firmware)
}

pub fn parse_system_info(val: &Value) -> (Option<u64>, Option<f64>, Option<f64>) {
    let uptime = val.get("uptime").and_then(|v| v.as_u64());
    let load_1m = val
        .get("load")
        .and_then(|v| v.as_array())
        .and_then(|a| a.first())
        .and_then(|v| v.as_f64())
        .map(|raw| (raw / 65536.0 * 100.0).round() / 100.0);
    let mem_used_pct = val.get("memory").and_then(|mem| {
        let total = mem.get("total").and_then(|v| v.as_f64())?;
        if total <= 0.0 {
            return None;
        }
        let avail = mem
            .get("available")
            .and_then(|v| v.as_f64())
            .or_else(|| {
                let free = mem.get("free").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let cached = mem.get("cached").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let buffered = mem.get("buffered").and_then(|v| v.as_f64()).unwrap_or(0.0);
                Some(free + cached + buffered)
            })?;
        let used = (total - avail).max(0.0);
        Some(((used / total) * 1000.0).round() / 10.0)
    });
    (uptime, load_1m, mem_used_pct)
}

pub fn normalize_band(raw_band: Option<&str>, channel: Option<u32>, freq_mhz: Option<u32>) -> String {
    if let Some(b) = raw_band {
        let low = b.trim().to_ascii_lowercase();
        if low == "2g" || low == "2.4g" || low.contains("2.4") {
            return "2.4g".to_string();
        }
        if low == "5g" || low.contains("5g") {
            return "5g".to_string();
        }
        if low == "6g" || low.contains("6g") {
            return "6g".to_string();
        }
    }
    if let Some(f) = freq_mhz {
        if f >= 5900 {
            return "6g".to_string();
        }
        if f >= 4900 {
            return "5g".to_string();
        }
        if f >= 2400 {
            return "2.4g".to_string();
        }
    }
    if let Some(ch) = channel {
        if ch <= 14 {
            return "2.4g".to_string();
        }
        return "5g".to_string();
    }
    "5g".to_string()
}

/// Parses OpenWrt `network.wireless.status` JSON into active radio/VIF descriptors.
pub fn parse_wireless_status(val: &Value) -> Vec<ApRadioInfo> {
    let Some(obj) = val.as_object() else {
        return Vec::new();
    };
    let mut radios = Vec::new();

    for (radio_name, radio_val) in obj {
        let radio_up = radio_val.get("up").and_then(|v| v.as_bool()).unwrap_or(false);
        let radio_disabled = radio_val
            .get("disabled")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        if radio_disabled {
            continue;
        }
        let rcfg = radio_val.get("config");
        let raw_band = rcfg.and_then(|c| c.get("band")).and_then(|v| v.as_str());
        let channel = rcfg.and_then(|c| c.get("channel")).and_then(|v| {
            v.as_u64()
                .map(|n| n as u32)
                .or_else(|| v.as_str().and_then(|s| s.parse::<u32>().ok()))
        });
        let base_band = normalize_band(raw_band, channel, None);

        let Some(ifaces) = radio_val.get("interfaces").and_then(|v| v.as_array()) else {
            continue;
        };
        for iface in ifaces {
            let icfg = iface.get("config");
            if icfg
                .and_then(|c| c.get("disabled"))
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
            {
                continue;
            }
            let Some(ifname) = iface
                .get("ifname")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let mode = icfg
                .and_then(|c| c.get("mode"))
                .and_then(|v| v.as_str())
                .unwrap_or("ap")
                .trim()
                .to_ascii_lowercase();
            let ssid = icfg
                .and_then(|c| c.get("ssid"))
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let mesh_id = icfg
                .and_then(|c| c.get("mesh_id"))
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let network = icfg
                .and_then(|c| c.get("network"))
                .and_then(|v| v.as_array())
                .and_then(|a| a.first())
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());

            let band = if mode == "mesh" {
                "mesh".to_string()
            } else {
                base_band.clone()
            };

            radios.push(ApRadioInfo {
                ifname,
                radio: radio_name.clone(),
                band,
                mode,
                ssid,
                mesh_id,
                bssid: None,
                network,
                channel,
                frequency_mhz: None,
                up: radio_up,
                client_count: 0,
            });
        }
    }

    radios.sort_by(|a, b| a.radio.cmp(&b.radio).then_with(|| a.ifname.cmp(&b.ifname)));
    radios
}

/// Builds initial [`ApRadioInfo`] entries from `iwinfo.devices` (`{"devices": ["phy0-ap0", ...]}`).
pub fn parse_iwinfo_devices(val: &Value) -> Vec<ApRadioInfo> {
    let Some(devs) = val.get("devices").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut radios = Vec::with_capacity(devs.len());
    for entry in devs {
        let Some(ifname) = entry
            .as_str()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let lower = ifname.to_ascii_lowercase();
        let is_mesh = lower.contains("mesh");
        let radio = if let Some(prefix) = ifname.split('-').next() {
            prefix.to_string()
        } else {
            "radio0".to_string()
        };
        let band = if is_mesh {
            "mesh".to_string()
        } else if lower.starts_with("phy0") {
            "2.4g".to_string()
        } else {
            "5g".to_string()
        };
        radios.push(ApRadioInfo {
            ifname,
            radio,
            band,
            mode: if is_mesh { "mesh" } else { "ap" }.to_string(),
            ssid: None,
            mesh_id: None,
            bssid: None,
            network: None,
            channel: None,
            frequency_mhz: None,
            up: true,
            client_count: 0,
        });
    }
    radios.sort_by(|a, b| a.ifname.cmp(&b.ifname));
    radios
}

pub fn apply_iwinfo_info(radio: &mut ApRadioInfo, iw: &Value) {
    if let Some(phy) = iw.get("phy").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
        if radio.radio.is_empty() || radio.radio == radio.ifname {
            radio.radio = phy.to_string();
        }
    }
    if let Some(mode_raw) = iw.get("mode").and_then(|v| v.as_str()) {
        let low = mode_raw.trim().to_ascii_lowercase();
        if low.contains("mesh") {
            radio.mode = "mesh".to_string();
            radio.band = "mesh".to_string();
        } else if low == "master" || low == "ap" {
            radio.mode = "ap".to_string();
        } else if low == "client" || low == "sta" {
            radio.mode = "sta".to_string();
        }
    }
    if let Some(bssid) = iw.get("bssid").and_then(|v| v.as_str()).and_then(normalize_mac) {
        radio.bssid = Some(bssid);
    }
    if let Some(ch) = iw.get("channel").and_then(|v| v.as_u64()) {
        radio.channel = Some(ch as u32);
    }
    if let Some(freq) = iw.get("frequency").and_then(|v| v.as_u64()) {
        radio.frequency_mhz = Some(freq as u32);
        if radio.mode != "mesh" {
            radio.band = normalize_band(None, radio.channel, Some(freq as u32));
        }
    }
    if radio.mode == "mesh" {
        if radio.mesh_id.is_none() {
            radio.mesh_id = iw
                .get("ssid")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
        }
    } else if radio.ssid.is_none() {
        radio.ssid = iw
            .get("ssid")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
    }
}

fn rate_kbps_to_mbps(val: Option<&Value>) -> Option<f64> {
    let kbps = val?.get("rate")?.as_f64()?;
    if !kbps.is_finite() || kbps <= 0.0 {
        return None;
    }
    Some((kbps / 1000.0 * 10.0).round() / 10.0)
}

/// Parses OpenWrt `iwinfo.assoclist` JSON for an AP-mode interface.
pub fn parse_iwinfo_assoclist(radio: &ApRadioInfo, val: &Value) -> Vec<ApStationInfo> {
    let Some(results) = val.get("results").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut stations = Vec::with_capacity(results.len());
    for entry in results {
        let Some(mac) = entry.get("mac").and_then(|v| v.as_str()).and_then(normalize_mac) else {
            continue;
        };
        // Skip entries that are clearly mesh peers (shouldn't happen on AP mode, but defensive)
        if entry
            .get("mesh plink")
            .and_then(|v| v.as_str())
            .is_some_and(|s| !s.is_empty())
        {
            continue;
        }
        let rssi_dbm = entry
            .get("signal")
            .and_then(|v| v.as_i64())
            .or_else(|| entry.get("signal_avg").and_then(|v| v.as_i64()))
            .map(|n| n as i32);
        let noise_dbm = entry.get("noise").and_then(|v| v.as_i64()).map(|n| n as i32);
        let rx_rate_mbps = rate_kbps_to_mbps(entry.get("rx"));
        let tx_rate_mbps = rate_kbps_to_mbps(entry.get("tx"));
        let inactive_ms = entry.get("inactive").and_then(|v| v.as_u64());

        stations.push(ApStationInfo {
            mac,
            ifname: radio.ifname.clone(),
            band: radio.band.clone(),
            ssid: radio.ssid.clone(),
            network: radio.network.clone(),
            rssi_dbm,
            noise_dbm,
            rx_rate_mbps,
            tx_rate_mbps,
            inactive_ms,
        });
    }
    stations
}

/// Parses OpenWrt `iwinfo.assoclist` JSON for an 802.11s mesh interface (`mode == "mesh"`).
pub fn parse_iwinfo_mesh_peers(ifname: &str, val: &Value) -> Vec<ApMeshPeerInfo> {
    let Some(results) = val.get("results").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut peers = Vec::with_capacity(results.len());
    for entry in results {
        let Some(mac) = entry.get("mac").and_then(|v| v.as_str()).and_then(normalize_mac) else {
            continue;
        };
        if let Some(plink) = entry.get("mesh plink").and_then(|v| v.as_str()) {
            if !plink.is_empty() && !plink.eq_ignore_ascii_case("ESTAB") {
                continue;
            }
        }
        peers.push(ApMeshPeerInfo {
            mac,
            ifname: ifname.to_string(),
            rssi_dbm: entry.get("signal").and_then(|v| v.as_i64()).map(|n| n as i32),
            rx_rate_mbps: rate_kbps_to_mbps(entry.get("rx")),
            tx_rate_mbps: rate_kbps_to_mbps(entry.get("tx")),
            inactive_ms: entry.get("inactive").and_then(|v| v.as_u64()),
        });
    }
    peers
}

/// Supplements an `iwinfo.assoclist` station list with authorized clients from
/// `hostapd.<iface>.get_clients` when missing.
pub fn supplement_from_hostapd(
    radio: &ApRadioInfo,
    val: &Value,
    stations: &mut Vec<ApStationInfo>,
) {
    let Some(clients) = val.get("clients").and_then(|v| v.as_object()) else {
        return;
    };
    let mut known: HashSet<String> = stations.iter().map(|s| s.mac.clone()).collect();
    for (raw_mac, info) in clients {
        let Some(mac) = normalize_mac(raw_mac) else {
            continue;
        };
        if known.contains(&mac) {
            continue;
        }
        let authorized = info
            .get("authorized")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        let assoc = info.get("assoc").and_then(|v| v.as_bool()).unwrap_or(true);
        if !authorized || !assoc {
            continue;
        }
        let rssi_dbm = info.get("signal").and_then(|v| v.as_i64()).map(|n| n as i32);
        known.insert(mac.clone());
        stations.push(ApStationInfo {
            mac,
            ifname: radio.ifname.clone(),
            band: radio.band.clone(),
            ssid: radio.ssid.clone(),
            network: radio.network.clone(),
            rssi_dbm,
            noise_dbm: None,
            rx_rate_mbps: None,
            tx_rate_mbps: None,
            inactive_ms: None,
        });
    }
}

/// Inspects OpenWrt `network.device.status` to collect local bridge/ethernet MAC addresses,
/// determine whether any physical wired Ethernet port has link carrier, and map wireless VIFs
/// to logical bridge networks (e.g., `br-iot` -> `"iot"`).
pub fn parse_network_device_status_full(
    val: &Value,
) -> (Option<bool>, Vec<String>, HashMap<String, String>) {
    let Some(obj) = val.as_object() else {
        return (None, Vec::new(), HashMap::new());
    };

    let mut macs = HashSet::new();
    let mut dsa_ports: Vec<bool> = Vec::new();
    let mut eth_ports: Vec<bool> = Vec::new();
    let mut iface_to_network: HashMap<String, String> = HashMap::new();

    for (name, dev) in obj {
        if let Some(mac) = dev
            .get("macaddr")
            .and_then(|v| v.as_str())
            .and_then(normalize_mac)
        {
            macs.insert(mac);
        }

        if let Some(members) = dev.get("bridge-members").and_then(|v| v.as_array()) {
            let br_low = name.to_ascii_lowercase();
            let net_label = if br_low.contains("iot") {
                Some("iot".to_string())
            } else if br_low.contains("guest") {
                Some("guest".to_string())
            } else if br_low.contains("lan") {
                Some("lan".to_string())
            } else {
                None
            };
            if let Some(label) = net_label {
                for m in members {
                    if let Some(m_name) = m.as_str() {
                        iface_to_network.insert(m_name.to_string(), label.clone());
                    }
                }
            }
        }

        let dev_type = dev.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if dev_type != "Network device" {
            continue;
        }
        let Some(carrier) = dev.get("carrier").and_then(|v| v.as_bool()) else {
            continue;
        };

        let lower = name.to_ascii_lowercase();
        if lower == "wan"
            || lower.starts_with("lan")
            || lower.starts_with("sfp")
            || lower.starts_with("enp")
        {
            dsa_ports.push(carrier);
        } else if lower.starts_with("eth") && !lower.contains('.') {
            eth_ports.push(carrier);
        }
    }

    let has_wired = if !dsa_ports.is_empty() {
        Some(dsa_ports.iter().any(|&c| c))
    } else if !eth_ports.is_empty() {
        Some(eth_ports.iter().any(|&c| c))
    } else {
        None
    };

    let mut out_macs: Vec<String> = macs.into_iter().collect();
    out_macs.sort();
    (has_wired, out_macs, iface_to_network)
}

/// Inspects OpenWrt `network.device.status` to collect local bridge/ethernet MAC addresses
/// and determine whether any physical wired Ethernet port has link carrier.
pub fn parse_network_device_status(val: &Value) -> (Option<bool>, Vec<String>) {
    let (wired, macs, _) = parse_network_device_status_full(val);
    (wired, macs)
}

/// Auto-detects mesh uplink parents across paired APs while respecting manual `uplink_mode`
/// overrides (`"gateway"` or `"ap:<id>"`).
///
/// Returns a map of `ap_id -> (effective_parent, detected_uplink, is_mesh_backhaul, mesh_rssi_dbm)`.
pub fn resolve_ap_uplinks(
    configs: &[OpenWrtApConfig],
    snapshots: &HashMap<String, ApTelemetrySnapshot>,
) -> HashMap<String, ResolvedApUplink> {
    let valid_ids: HashSet<&str> = configs.iter().map(|c| c.id.as_str()).collect();

    // Map every observed local MAC (mesh BSSID, AP BSSID, br-lan MAC) -> owning ap_id
    let mut mac_to_ap: HashMap<String, String> = HashMap::new();
    for cfg in configs {
        if let Some(snap) = snapshots.get(&cfg.id) {
            for mac in &snap.local_macs {
                mac_to_ap.insert(mac.to_ascii_lowercase(), cfg.id.clone());
            }
            for radio in &snap.radios {
                if let Some(ref bssid) = radio.bssid {
                    mac_to_ap.insert(bssid.to_ascii_lowercase(), cfg.id.clone());
                }
            }
        }
    }

    // Build undirected mesh adjacency: ap_id -> Vec<(peer_ap_id, rssi_dbm)>
    let mut mesh_adj: HashMap<String, Vec<(String, Option<i32>)>> = HashMap::new();
    for cfg in configs {
        if let Some(snap) = snapshots.get(&cfg.id) {
            for peer in &snap.mesh_peers {
                if let Some(peer_ap_id) = mac_to_ap.get(&peer.mac.to_ascii_lowercase()) {
                    if peer_ap_id != &cfg.id {
                        mesh_adj
                            .entry(cfg.id.clone())
                            .or_default()
                            .push((peer_ap_id.clone(), peer.rssi_dbm));
                        mesh_adj
                            .entry(peer_ap_id.clone())
                            .or_default()
                            .push((cfg.id.clone(), peer.rssi_dbm));
                    }
                }
            }
        }
    }
    // Deduplicate adjacency keeping strongest RSSI
    for peers in mesh_adj.values_mut() {
        let mut best: HashMap<String, Option<i32>> = HashMap::new();
        for (pid, rssi) in peers.drain(..) {
            best.entry(pid)
                .and_modify(|cur| {
                    if let (Some(a), Some(b)) = (*cur, rssi) {
                        if b > a {
                            *cur = Some(b);
                        }
                    } else if cur.is_none() {
                        *cur = rssi;
                    }
                })
                .or_insert(rssi);
        }
        *peers = best.into_iter().collect();
        peers.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    }

    // Determine wired/gateway roots for BFS mesh tree detection:
    // 1. Physical wired Ethernet carrier == Some(true)
    // 2. No mesh peers at all -> directly attached to gateway
    // 3. Explicit `uplink_mode == "gateway"` when physical carrier is unknown (`None`)
    let mut root_ids: HashSet<String> = HashSet::new();
    for cfg in configs {
        let has_peers = mesh_adj.get(&cfg.id).is_some_and(|v| !v.is_empty());
        let wired = snapshots.get(&cfg.id).and_then(|s| s.has_wired_uplink);
        if wired == Some(true) || !has_peers || (wired.is_none() && cfg.uplink_mode == "gateway") {
            root_ids.insert(cfg.id.clone());
        }
    }

    // If a connected mesh component has NO root (e.g. network.device.status was unavailable
    // so wired == None for every node in the component), pick the earliest configured AP in
    // that component as the deterministic root so we form a tree rather than a cycle.
    let mut visited_comp: HashSet<String> = HashSet::new();
    for cfg in configs {
        if visited_comp.contains(&cfg.id) {
            continue;
        }
        let mut comp = Vec::new();
        let mut q = VecDeque::new();
        q.push_back(cfg.id.clone());
        visited_comp.insert(cfg.id.clone());
        while let Some(u) = q.pop_front() {
            comp.push(u.clone());
            if let Some(neighbors) = mesh_adj.get(&u) {
                for (v, _) in neighbors {
                    if visited_comp.insert(v.clone()) {
                        q.push_back(v.clone());
                    }
                }
            }
        }
        if !comp.iter().any(|id| root_ids.contains(id)) {
            // Prefer first config in `configs` order inside this component
            if let Some(first) = configs.iter().find(|c| comp.contains(&c.id)) {
                root_ids.insert(first.id.clone());
            }
        }
    }

    // BFS from roots to compute `detected_uplink` (hop count + strongest RSSI parent)
    let mut hop: HashMap<String, usize> = HashMap::new();
    let mut detected_parent: HashMap<String, (String, Option<i32>)> = HashMap::new();
    let mut queue = VecDeque::new();

    for cfg in configs {
        if root_ids.contains(&cfg.id) {
            hop.insert(cfg.id.clone(), 0);
            detected_parent.insert(cfg.id.clone(), ("gateway".to_string(), None));
            queue.push_back(cfg.id.clone());
        }
    }

    while let Some(u) = queue.pop_front() {
        let u_hop = hop[&u];
        if let Some(neighbors) = mesh_adj.get(&u) {
            for (v, rssi) in neighbors {
                let candidate_hop = u_hop + 1;
                match hop.get(v).copied() {
                    None => {
                        hop.insert(v.clone(), candidate_hop);
                        detected_parent.insert(v.clone(), (format!("ap:{u}"), *rssi));
                        queue.push_back(v.clone());
                    }
                    Some(existing_hop) if existing_hop == candidate_hop => {
                        // Prefer stronger RSSI among equal-hop parents
                        if let Some((ref mut cur_p, ref mut cur_rssi)) = detected_parent.get_mut(v) {
                            if let (Some(a), Some(b)) = (*cur_rssi, *rssi) {
                                if b > a {
                                    *cur_p = format!("ap:{u}");
                                    *cur_rssi = Some(b);
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    // Apply manual overrides while preventing cycles
    let mut tentative_effective: HashMap<String, String> = HashMap::new();
    for cfg in configs {
        let detected = detected_parent
            .get(&cfg.id)
            .map(|(p, _)| p.clone())
            .unwrap_or_else(|| "gateway".to_string());
        let eff = if cfg.uplink_mode == "gateway" {
            "gateway".to_string()
        } else if let Some(target_id) = cfg.uplink_mode.strip_prefix("ap:") {
            if target_id != cfg.id && valid_ids.contains(target_id) {
                format!("ap:{target_id}")
            } else {
                detected
            }
        } else {
            detected
        };
        tentative_effective.insert(cfg.id.clone(), eff);
    }

    // Break any cycle created by manual `ap:<id>` overrides
    for cfg in configs {
        let mut seen = HashSet::new();
        seen.insert(cfg.id.clone());
        let mut cur = tentative_effective.get(&cfg.id).cloned();
        while let Some(parent) = cur {
            if let Some(pid) = parent.strip_prefix("ap:") {
                if !seen.insert(pid.to_string()) {
                    // Cycle detected -> fall back to gateway for this AP
                    tentative_effective.insert(cfg.id.clone(), "gateway".to_string());
                    break;
                }
                cur = tentative_effective.get(pid).cloned();
            } else {
                break;
            }
        }
    }

    let mut out = HashMap::new();
    for cfg in configs {
        let effective_uplink = tentative_effective
            .get(&cfg.id)
            .cloned()
            .unwrap_or_else(|| "gateway".to_string());
        let (detected_uplink, det_rssi) = detected_parent
            .get(&cfg.id)
            .cloned()
            .unwrap_or_else(|| ("gateway".to_string(), None));
        let is_mesh_backhaul = effective_uplink.starts_with("ap:");
        let mesh_rssi_dbm = if let Some(pid) = effective_uplink.strip_prefix("ap:") {
            mesh_adj
                .get(&cfg.id)
                .and_then(|peers| peers.iter().find(|(id, _)| id == pid).and_then(|(_, r)| *r))
                .or(det_rssi)
        } else {
            None
        };

        out.insert(
            cfg.id.clone(),
            ResolvedApUplink {
                effective_uplink,
                detected_uplink,
                is_mesh_backhaul,
                mesh_rssi_dbm,
            },
        );
    }

    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedApUplink {
    pub effective_uplink: String,
    pub detected_uplink: String,
    pub is_mesh_backhaul: bool,
    pub mesh_rssi_dbm: Option<i32>,
}

fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_ubus_urls() {
        assert_eq!(
            normalize_ubus_url("http://192.0.2.98").unwrap(),
            "http://192.0.2.98/ubus"
        );
        assert_eq!(
            normalize_ubus_url("https://192.0.2.98/").unwrap(),
            "https://192.0.2.98/ubus"
        );
        assert_eq!(
            normalize_ubus_url("http://192.0.2.98/ubus/").unwrap(),
            "http://192.0.2.98/ubus"
        );
        assert_eq!(
            normalize_ubus_url("192.0.2.99").unwrap(),
            "http://192.0.2.99/ubus"
        );
        assert!(normalize_ubus_url("ftp://192.0.2.98").is_err());
        assert_eq!(
            extract_url_host("https://192.0.2.98/ubus").as_deref(),
            Some("192.0.2.98")
        );
    }

    #[test]
    fn parses_openwrt_wireless_status_and_iwinfo_stations_and_mesh() {
        let wireless_json = json!({
            "radio0": {
                "up": true,
                "disabled": false,
                "config": { "band": "2g", "channel": "1" },
                "interfaces": [
                    {
                        "ifname": "phy0-ap0",
                        "config": { "mode": "ap", "ssid": "HomeLab", "network": ["lan"], "disabled": false }
                    },
                    {
                        "ifname": "phy0-ap1",
                        "config": { "mode": "ap", "ssid": "HomeLab-IoT", "network": ["iot"], "disabled": false }
                    }
                ]
            },
            "radio1": {
                "up": true,
                "disabled": false,
                "config": { "band": "5g", "channel": "149" },
                "interfaces": [
                    {
                        "ifname": "phy1-ap0",
                        "config": { "mode": "ap", "ssid": "HomeLab", "network": ["lan"], "disabled": false }
                    },
                    {
                        "ifname": "phy1-mesh0",
                        "config": { "mode": "mesh", "mesh_id": "homelab-mesh", "network": ["batmesh"], "disabled": false }
                    }
                ]
            }
        });

        let mut radios = parse_wireless_status(&wireless_json);
        assert_eq!(radios.len(), 4);
        assert_eq!(radios[0].ifname, "phy0-ap0");
        assert_eq!(radios[0].band, "2.4g");
        assert_eq!(radios[0].ssid.as_deref(), Some("HomeLab"));
        assert_eq!(radios[1].network.as_deref(), Some("iot"));
        assert_eq!(radios[2].ifname, "phy1-ap0");
        assert_eq!(radios[2].band, "5g");
        assert_eq!(radios[3].ifname, "phy1-mesh0");
        assert_eq!(radios[3].mode, "mesh");
        assert_eq!(radios[3].band, "mesh");

        // Enrich with iwinfo.info
        apply_iwinfo_info(
            &mut radios[2],
            &json!({
                "bssid": "02:00:00:00:00:10",
                "channel": 149,
                "frequency": 5745,
                "ssid": "HomeLab"
            }),
        );
        assert_eq!(radios[2].bssid.as_deref(), Some("02:00:00:00:00:10"));
        assert_eq!(radios[2].frequency_mhz, Some(5745));

        // Parse iwinfo.assoclist for AP
        let assoc_json = json!({
            "results": [
                {
                    "mac": "00:00:5E:00:53:01",
                    "signal": -54,
                    "noise": -92,
                    "inactive": 30,
                    "rx": { "rate": 1200900 },
                    "tx": { "rate": 864800 }
                }
            ]
        });
        let mut stations = parse_iwinfo_assoclist(&radios[2], &assoc_json);
        assert_eq!(stations.len(), 1);
        assert_eq!(stations[0].mac, "00:00:5e:00:53:01");
        assert_eq!(stations[0].band, "5g");
        assert_eq!(stations[0].rssi_dbm, Some(-54));
        assert_eq!(stations[0].noise_dbm, Some(-92));
        assert_eq!(stations[0].rx_rate_mbps, Some(1200.9));
        assert_eq!(stations[0].tx_rate_mbps, Some(864.8));

        // Supplement with hostapd.get_clients
        let hostapd_json = json!({
            "clients": {
                "00:00:5e:00:53:01": { "authorized": true, "assoc": true, "signal": -54 },
                "00:00:5e:00:53:02": { "authorized": true, "assoc": true, "signal": -62 },
                "00:00:5e:00:53:03": { "authorized": false, "assoc": true, "signal": -70 }
            }
        });
        supplement_from_hostapd(&radios[2], &hostapd_json, &mut stations);
        assert_eq!(stations.len(), 2);
        assert_eq!(stations[1].mac, "00:00:5e:00:53:02");
        assert_eq!(stations[1].rssi_dbm, Some(-62));

        // Parse mesh peers
        let mesh_assoc = json!({
            "results": [
                {
                    "mac": "02:00:00:00:00:22",
                    "signal": -58,
                    "inactive": 0,
                    "mesh plink": "ESTAB",
                    "rx": { "rate": 960700 },
                    "tx": { "rate": 864800 }
                }
            ]
        });
        let peers = parse_iwinfo_mesh_peers("phy1-mesh0", &mesh_assoc);
        assert_eq!(peers.len(), 1);
        assert_eq!(peers[0].mac, "02:00:00:00:00:22");
        assert_eq!(peers[0].rssi_dbm, Some(-58));
        assert_eq!(peers[0].rx_rate_mbps, Some(960.7));
    }

    #[test]
    fn detects_mesh_uplink_root_and_satellite_and_respects_manual_override() {
        let root_cfg = OpenWrtApConfig {
            id: "ap-root".into(),
            name: "Living Room AP".into(),
            location: "Living Room".into(),
            url: "http://192.0.2.98".into(),
            username: "opnos".into(),
            password: "test-password".into(),
            uplink_mode: "auto".into(),
            enabled: true,
        };
        let sat_cfg = OpenWrtApConfig {
            id: "ap-sat".into(),
            name: "Bedroom AP".into(),
            location: "Bedroom".into(),
            url: "http://192.0.2.99".into(),
            username: "opnos".into(),
            password: "test-password".into(),
            uplink_mode: "auto".into(),
            enabled: true,
        };

        let mut snaps = HashMap::new();
        snaps.insert(
            "ap-root".into(),
            ApTelemetrySnapshot {
                ap_id: "ap-root".into(),
                online: true,
                polled_at_ms: 1_700_000_000_000,
                hostname: Some("ap-root".into()),
                model: Some("Example AP Pro".into()),
                firmware: Some("OpenWrt 25.12.7".into()),
                uptime_secs: Some(3600),
                load_1m: Some(0.1),
                mem_used_pct: Some(35.0),
                has_wired_uplink: Some(true),
                local_macs: vec!["02:00:00:00:00:11".into()],
                radios: vec![],
                mesh_peers: vec![ApMeshPeerInfo {
                    mac: "02:00:00:00:00:22".into(),
                    ifname: "phy1-mesh0".into(),
                    rssi_dbm: Some(-59),
                    rx_rate_mbps: Some(960.7),
                    tx_rate_mbps: Some(864.8),
                    inactive_ms: Some(0),
                }],
                stations: vec![],
                detected_uplink: None,
                last_error: None,
            },
        );
        snaps.insert(
            "ap-sat".into(),
            ApTelemetrySnapshot {
                ap_id: "ap-sat".into(),
                online: true,
                polled_at_ms: 1_700_000_000_000,
                hostname: Some("ap-sat".into()),
                model: Some("Example AP".into()),
                firmware: Some("OpenWrt 25.12.7".into()),
                uptime_secs: Some(3600),
                load_1m: Some(0.1),
                mem_used_pct: Some(32.0),
                has_wired_uplink: Some(false),
                local_macs: vec!["02:00:00:00:00:22".into()],
                radios: vec![],
                mesh_peers: vec![ApMeshPeerInfo {
                    mac: "02:00:00:00:00:11".into(),
                    ifname: "phy1-mesh0".into(),
                    rssi_dbm: Some(-57),
                    rx_rate_mbps: Some(960.7),
                    tx_rate_mbps: Some(960.7),
                    inactive_ms: Some(0),
                }],
                stations: vec![],
                detected_uplink: None,
                last_error: None,
            },
        );

        let resolved = resolve_ap_uplinks(&[root_cfg.clone(), sat_cfg.clone()], &snaps);
        assert_eq!(resolved["ap-root"].effective_uplink, "gateway");
        assert!(!resolved["ap-root"].is_mesh_backhaul);
        assert_eq!(resolved["ap-sat"].detected_uplink, "ap:ap-root");
        assert_eq!(resolved["ap-sat"].effective_uplink, "ap:ap-root");
        assert!(resolved["ap-sat"].is_mesh_backhaul);
        assert_eq!(resolved["ap-sat"].mesh_rssi_dbm, Some(-57));

        // Manual override to gateway must take precedence while keeping detected_uplink visible
        let mut sat_override = sat_cfg.clone();
        sat_override.uplink_mode = "gateway".into();
        let resolved2 = resolve_ap_uplinks(&[root_cfg, sat_override], &snaps);
        assert_eq!(resolved2["ap-sat"].detected_uplink, "ap:ap-root");
        assert_eq!(resolved2["ap-sat"].effective_uplink, "gateway");
        assert!(!resolved2["ap-sat"].is_mesh_backhaul);
    }

    #[test]
    fn parses_network_device_wired_carrier_for_dsa_ports() {
        let root_devs = json!({
            "eth0": { "type": "Network device", "carrier": true, "macaddr": "02:00:00:00:00:01" },
            "wan": { "type": "Network device", "carrier": true, "macaddr": "02:00:00:00:00:02" },
            "lan1": { "type": "Network device", "carrier": false },
            "br-lan": { "type": "bridge", "carrier": true, "macaddr": "02:00:00:00:00:03" }
        });
        let (wired, macs) = parse_network_device_status(&root_devs);
        assert_eq!(wired, Some(true));
        assert!(macs.contains(&"02:00:00:00:00:03".to_string()));

        let sat_devs = json!({
            "eth0": { "type": "Network device", "carrier": true, "macaddr": "02:00:00:00:00:04" },
            "wan": { "type": "Network device", "carrier": false },
            "lan1": { "type": "Network device", "carrier": false },
            "lan2": { "type": "Network device", "carrier": false }
        });
        let (wired_sat, _) = parse_network_device_status(&sat_devs);
        assert_eq!(wired_sat, Some(false));
    }

    #[test]
    fn falls_back_to_iwinfo_devices_and_bridge_network_mapping() {
        let mut radios = parse_iwinfo_devices(&json!({
            "devices": ["phy0-ap0", "phy0-ap1", "phy1-ap0", "phy1-mesh0"]
        }));
        assert_eq!(radios.len(), 4);
        apply_iwinfo_info(
            &mut radios[3],
            &json!({
                "phy": "phy1",
                "mode": "Mesh Point",
                "ssid": "example-mesh",
                "bssid": "02:00:00:00:00:55",
                "channel": 149,
                "frequency": 5745
            }),
        );
        assert_eq!(radios[3].mode, "mesh");
        assert_eq!(radios[3].band, "mesh");
        assert_eq!(radios[3].mesh_id.as_deref(), Some("example-mesh"));

        let (_, _, net_map) = parse_network_device_status_full(&json!({
            "br-iot": { "type": "bridge", "bridge-members": ["phy0-ap1", "phy1-ap1"] },
            "br-lan1": { "type": "bridge", "bridge-members": ["phy0-ap0", "phy1-ap0"] }
        }));
        assert_eq!(net_map.get("phy0-ap1").map(|s| s.as_str()), Some("iot"));
        assert_eq!(net_map.get("phy1-ap0").map(|s| s.as_str()), Some("lan"));
    }
}
