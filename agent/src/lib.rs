pub mod config;
pub mod devices;
pub mod dns;
pub mod dpinger;
#[cfg(target_os = "freebsd")]
pub mod freebsd;
pub mod math;
pub mod mock;
pub mod probes;
pub mod traffic;

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use futures_util::{SinkExt, StreamExt};
use opnsense_shared::{
    AgentEnvelope, ClientTrafficPayload, DeviceInfo, DevicesPayload, DnsQueryEvent, GatewayStatus,
    TickPayload,
};
use tokio::sync::{mpsc, watch, RwLock};
use tokio::time::{interval, sleep};
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message;
#[cfg(target_os = "freebsd")]
use tracing::debug;
use tracing::{info, warn};

use crate::config::AgentConfig;
use crate::dns::{build_ip_mac_map, DnsResolverCache};
use crate::mock::MockCollector;
use crate::traffic::PfTrafficTracker;

#[cfg(target_os = "freebsd")]
use crate::freebsd::FreeBsdCollector;

enum CollectorBackend {
    #[cfg(target_os = "freebsd")]
    FreeBsd(FreeBsdCollector),
    Mock(MockCollector),
}

pub async fn run_agent(config: AgentConfig, mut shutdown: watch::Receiver<bool>) {
    info!(
        server_url = %config.server_url,
        mock = config.mock_mode,
        ifaces = config.interfaces.len(),
        tick_ms = config.tick_interval_ms,
        devices_ms = config.devices_interval_ms,
        pf_poll_secs = config.pf_poll_interval_secs,
        "starting opnsense-agent"
    );

    let probe_results: Arc<RwLock<Vec<GatewayStatus>>> = Arc::new(RwLock::new(Vec::new()));
    let probe_handle = if !config.mock_mode {
        let targets = config.wan_probes.clone();
        let probe_interval = config.probe_interval_ms;
        let probe_out = Arc::clone(&probe_results);
        let probe_shutdown = shutdown.clone();
        Some(tokio::spawn(async move {
            probes::run_probe_loop(targets, probe_interval, probe_out, probe_shutdown).await;
        }))
    } else {
        None
    };

    let dns_cache = Arc::new(DnsResolverCache::new());
    let ip_mac_table: Arc<RwLock<HashMap<IpAddr, String>>> =
        Arc::new(RwLock::new(HashMap::new()));
    let (dns_tx, mut dns_rx) = mpsc::channel::<Vec<DnsQueryEvent>>(64);

    let unbound_cache_handle = if !config.mock_mode {
        let conf_path = config.unbound_conf_path.clone();
        let hosts_path = config.unbound_host_entries_path.clone();
        let interval_secs = config.unbound_cache_interval_secs;
        let cache = Arc::clone(&dns_cache);
        let cache_shutdown = shutdown.clone();
        Some(tokio::spawn(async move {
            dns::run_unbound_cache_loop(conf_path, hosts_path, interval_secs, cache, cache_shutdown)
                .await;
        }))
    } else {
        None
    };

    let duckdb_handle = if !config.mock_mode {
        let db_path = config.unbound_duckdb_path.clone();
        let poll_secs = config.dns_poll_interval_secs;
        let ip_table = Arc::clone(&ip_mac_table);
        let cache = Arc::clone(&dns_cache);
        let tx = dns_tx.clone();
        let db_shutdown = shutdown.clone();
        Some(tokio::spawn(async move {
            dns::run_duckdb_dns_streamer(db_path, poll_secs, ip_table, cache, tx, db_shutdown)
                .await;
        }))
    } else {
        None
    };

    let oui_map = if !config.mock_mode {
        let map = devices::load_oui_table(&config.oui_db_path).await;
        if !map.is_empty() {
            info!(entries = map.len(), "loaded OUI vendor table");
        }
        map
    } else {
        Default::default()
    };

    let mut backend = if config.mock_mode {
        CollectorBackend::Mock(MockCollector::new())
    } else {
        #[cfg(target_os = "freebsd")]
        {
            CollectorBackend::FreeBsd(FreeBsdCollector::new())
        }
        #[cfg(not(target_os = "freebsd"))]
        {
            CollectorBackend::Mock(MockCollector::new())
        }
    };

    let mut backoff = Duration::from_secs(1);
    let max_backoff = Duration::from_secs(30);

    loop {
        if *shutdown.borrow() {
            break;
        }

        match connect_and_stream(
            &config,
            &mut backend,
            &probe_results,
            &oui_map,
            &dns_cache,
            &ip_mac_table,
            &mut dns_rx,
            &mut shutdown,
        )
        .await
        {
            Ok(()) => {
                // Clean shutdown requested
                break;
            }
            Err(err) => {
                warn!(error = %err, retry_secs = backoff.as_secs(), "agent connection lost; reconnecting");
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
    }

    if let Some(handle) = probe_handle {
        let _ = handle.await;
    }
    if let Some(handle) = unbound_cache_handle {
        let _ = handle.await;
    }
    if let Some(handle) = duckdb_handle {
        let _ = handle.await;
    }
    info!("opnsense-agent stopped cleanly");
}

#[allow(unused_variables, clippy::too_many_arguments)]
async fn connect_and_stream(
    config: &AgentConfig,
    backend: &mut CollectorBackend,
    probe_results: &Arc<RwLock<Vec<GatewayStatus>>>,
    oui_map: &std::collections::HashMap<String, String>,
    dns_cache: &Arc<DnsResolverCache>,
    ip_mac_table: &Arc<RwLock<HashMap<IpAddr, String>>>,
    dns_rx: &mut mpsc::Receiver<Vec<DnsQueryEvent>>,
    shutdown: &mut watch::Receiver<bool>,
) -> Result<(), String> {
    let mut request = config
        .server_url
        .as_str()
        .into_client_request()
        .map_err(|e| format!("invalid server URL: {e}"))?;

    if !config.token.is_empty() {
        let header_val = HeaderValue::from_str(&format!("Bearer {}", config.token))
            .map_err(|e| format!("invalid AGENT_TOKEN header value: {e}"))?;
        request.headers_mut().insert("Authorization", header_val);
    }

    let (ws_stream, _) = tokio::time::timeout(Duration::from_secs(10), connect_async(request))
        .await
        .map_err(|_| "WebSocket connect timed out".to_string())?
        .map_err(|e| format!("WebSocket connect failed: {e}"))?;

    info!(url = %config.server_url, "connected to opnsense-server");

    let (mut ws_tx, mut ws_rx) = ws_stream.split();

    // 1. Send Hello immediately
    let hello = match backend {
        #[cfg(target_os = "freebsd")]
        CollectorBackend::FreeBsd(c) => c.collect_hello(),
        CollectorBackend::Mock(c) => c.collect_hello(),
    };
    send_envelope(&mut ws_tx, &AgentEnvelope::Hello(hello)).await?;

    // 2. Send an immediate initial devices snapshot
    let mut latest_devices: Vec<DeviceInfo> =
        collect_devices_for_backend(backend, config, oui_map).await;
    *ip_mac_table.write().await = build_ip_mac_map(&latest_devices);
    send_envelope(
        &mut ws_tx,
        &AgentEnvelope::Devices(DevicesPayload {
            ts_unix_ms: now_unix_ms(),
            devices: latest_devices.clone(),
        }),
    )
    .await?;

    // 2b. In mock mode, pre-seed the last ~2 minutes of synthetic ticks (inside the 2m
    // window) and ~30 recent per-client traffic samples + 24h cumulative totals + initial
    // Active Connections and recent DNS queries so all views render immediately on startup.
    #[allow(irrefutable_let_patterns)]
    if let CollectorBackend::Mock(mock) = backend {
        if mock.take_seed_needed() {
            let now_ms = now_unix_ms();
            let seed_count: i64 = 115;
            for i in (1..=seed_count).rev() {
                let (system, interfaces, gateways) = mock.collect_tick(&config.interfaces);
                let envelope = AgentEnvelope::Tick(TickPayload {
                    ts_unix_ms: now_ms - i * 1_000,
                    system,
                    interfaces,
                    gateways,
                });
                send_envelope(&mut ws_tx, &envelope).await?;
            }

            let pf_step_secs = config.pf_poll_interval_secs.max(1);
            let pf_step_ms = (pf_step_secs as i64) * 1_000;
            let client_seed_count: i64 = 30;
            let seed_totals = mock.mock_client_seed_totals();
            for i in (1..=client_seed_count).rev() {
                let samples = mock.collect_client_traffic(pf_step_secs as f64);
                let payload = ClientTrafficPayload {
                    ts_unix_ms: now_ms - i * pf_step_ms,
                    seed_totals: if i == client_seed_count {
                        seed_totals.clone()
                    } else {
                        Vec::new()
                    },
                    clients: samples,
                };
                send_envelope(&mut ws_tx, &AgentEnvelope::ClientTraffic(payload)).await?;
            }

            let seed_flows = mock.collect_client_flows(pf_step_secs as f64);
            send_envelope(&mut ws_tx, &AgentEnvelope::ClientFlows { flows: seed_flows }).await?;

            let seed_dns = mock.collect_dns_events(true);
            if !seed_dns.is_empty() {
                send_envelope(&mut ws_tx, &AgentEnvelope::DnsEvents { events: seed_dns }).await?;
            }
        }
    }

    let mut pf_tracker = PfTrafficTracker::new();
    let mut last_pf_poll = Instant::now();

    let mut tick_timer = interval(Duration::from_millis(config.tick_interval_ms));
    tick_timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    let mut devices_timer = interval(Duration::from_millis(config.devices_interval_ms));
    devices_timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    // Consume the immediate first tick so devices fire after one full interval
    devices_timer.tick().await;

    let mut pf_timer = interval(Duration::from_secs(config.pf_poll_interval_secs.max(1)));
    pf_timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    // Let FreeBSD baseline immediately on connect; in mock mode consume first tick since we just seeded
    if matches!(backend, CollectorBackend::Mock(_)) {
        pf_timer.tick().await;
    }

    let mut mock_dns_timer = interval(Duration::from_secs(config.dns_poll_interval_secs.max(1)));
    mock_dns_timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    mock_dns_timer.tick().await;

    loop {
        tokio::select! {
            _ = shutdown.changed() => {
                if *shutdown.borrow() {
                    let _ = ws_tx.send(Message::Close(None)).await;
                    return Ok(());
                }
            }
            incoming = ws_rx.next() => {
                match incoming {
                    Some(Ok(Message::Ping(payload))) => {
                        ws_tx.send(Message::Pong(payload))
                            .await
                            .map_err(|e| format!("pong send failed: {e}"))?;
                    }
                    Some(Ok(Message::Close(_))) | None => {
                        return Err("server closed WebSocket".to_string());
                    }
                    Some(Err(e)) => {
                        return Err(format!("WebSocket read error: {e}"));
                    }
                    _ => {}
                }
            }
            _ = tick_timer.tick() => {
                let ts_unix_ms = now_unix_ms();
                let (system, interfaces, gateways) = match backend {
                    #[cfg(target_os = "freebsd")]
                    CollectorBackend::FreeBsd(c) => {
                        let (sys, ifaces) = c.collect_system_and_interfaces(&config.interfaces);
                        let mut gws = dpinger::collect_dpinger(&config.dpinger_dir).await;
                        let probes = probe_results.read().await.clone();
                        gws.extend(probes);
                        (sys, ifaces, gws)
                    }
                    CollectorBackend::Mock(c) => c.collect_tick(&config.interfaces),
                };

                let envelope = AgentEnvelope::Tick(TickPayload {
                    ts_unix_ms,
                    system,
                    interfaces,
                    gateways,
                });
                send_envelope(&mut ws_tx, &envelope).await?;
            }
            _ = devices_timer.tick() => {
                let devices = collect_devices_for_backend(backend, config, oui_map).await;
                *ip_mac_table.write().await = build_ip_mac_map(&devices);
                latest_devices = devices.clone();
                let envelope = AgentEnvelope::Devices(DevicesPayload {
                    ts_unix_ms: now_unix_ms(),
                    devices,
                });
                send_envelope(&mut ws_tx, &envelope).await?;
            }
            _ = pf_timer.tick() => {
                let now = Instant::now();
                let dt_secs = now.duration_since(last_pf_poll).as_secs_f64();
                last_pf_poll = now;

                let pf_result = match backend {
                    #[cfg(target_os = "freebsd")]
                    CollectorBackend::FreeBsd(_) => {
                        match tokio::time::timeout(
                            Duration::from_secs(config.pf_poll_interval_secs.max(2)),
                            traffic::collect_pf_states(),
                        )
                        .await
                        {
                            Ok(Ok(states)) => Some(pf_tracker.process_snapshot_with_flows(
                                &states,
                                &latest_devices,
                                &config.interface_map,
                                Some(dns_cache.as_ref()),
                                dt_secs,
                                config.pf_poll_interval_secs,
                            )),
                            Ok(Err(err)) => {
                                debug!(error = %err, "pfctl state poll failed");
                                None
                            }
                            Err(_) => {
                                warn!("pfctl -ss -vv timed out");
                                None
                            }
                        }
                    }
                    CollectorBackend::Mock(c) => {
                        let _ = (&mut pf_tracker, &latest_devices, dns_cache);
                        let step = dt_secs.max(config.pf_poll_interval_secs as f64);
                        let samples = c.collect_client_traffic(step);
                        let flows = c.collect_client_flows(step);
                        Some((samples, flows))
                    }
                };

                if let Some((clients, flows)) = pf_result {
                    let envelope = AgentEnvelope::ClientTraffic(ClientTrafficPayload {
                        ts_unix_ms: now_unix_ms(),
                        seed_totals: Vec::new(),
                        clients,
                    });
                    send_envelope(&mut ws_tx, &envelope).await?;
                    send_envelope(&mut ws_tx, &AgentEnvelope::ClientFlows { flows }).await?;
                }
            }
            Some(events) = dns_rx.recv() => {
                if !events.is_empty() {
                    send_envelope(&mut ws_tx, &AgentEnvelope::DnsEvents { events }).await?;
                }
            }
            _ = mock_dns_timer.tick(), if matches!(backend, CollectorBackend::Mock(_)) => {
                #[allow(irrefutable_let_patterns)]
                if let CollectorBackend::Mock(c) = backend {
                    let events = c.collect_dns_events(false);
                    if !events.is_empty() {
                        send_envelope(&mut ws_tx, &AgentEnvelope::DnsEvents { events }).await?;
                    }
                }
            }
        }
    }
}

#[allow(unused_variables)]
async fn collect_devices_for_backend(
    backend: &CollectorBackend,
    config: &AgentConfig,
    oui_map: &std::collections::HashMap<String, String>,
) -> Vec<opnsense_shared::DeviceInfo> {
    match backend {
        #[cfg(target_os = "freebsd")]
        CollectorBackend::FreeBsd(_) => {
            devices::collect_devices(&config.dnsmasq_leases_path, &config.interface_map, oui_map)
                .await
        }
        CollectorBackend::Mock(c) => c.collect_devices(),
    }
}

async fn send_envelope<S>(ws_tx: &mut S, envelope: &AgentEnvelope) -> Result<(), String>
where
    S: SinkExt<Message, Error = tokio_tungstenite::tungstenite::Error> + Unpin,
{
    let text = serde_json::to_string(envelope).map_err(|e| format!("json serialize error: {e}"))?;
    ws_tx
        .send(Message::Text(text))
        .await
        .map_err(|e| format!("WebSocket write error: {e}"))
}

fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
