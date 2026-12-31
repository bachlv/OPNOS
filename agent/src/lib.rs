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
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use futures_util::{SinkExt, StreamExt};
use opnsense_shared::noise::{
    decode_key_b64, pubkey_fingerprint, HandshakeMeta, NoiseInitiatorHandshake, NoiseTransport,
    StaticKeypair, NOISE_PATTERN, WS_CLOSE_PENDING_ADOPTION, WS_REASON_PENDING_ADOPTION,
};
use opnsense_shared::ubus::{resolve_ap_uplinks, UbusClient};
use opnsense_shared::{
    AgentEnvelope, ApTelemetryPayload, ClientTrafficPayload, DevicesPayload,
    DnsQueryEvent, GatewayStatus, OpenWrtApConfig, ServerEnvelope, TestApResponsePayload,
    TickPayload,
};
use tokio::sync::{mpsc, watch, Notify, RwLock};
use tokio::time::{interval, sleep};
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;
#[cfg(target_os = "freebsd")]
use tracing::debug;
use tracing::{error, info, warn};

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

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

enum StreamError {
    PendingAdoption,
    Transport(String),
}

pub async fn run_agent(config: AgentConfig, mut shutdown: watch::Receiver<bool>) {
    if !config.token.is_empty() {
        warn!(
            "AGENT_TOKEN is deprecated and never sent under Noise_IK mode; remove it from env and use AGENT_SERVER_PUBKEY"
        );
    }

    let server_pubkey_bytes = match decode_key_b64(&config.server_pubkey) {
        Ok(pk) => pk,
        Err(err) => {
            error!(
                error = %err,
                "AGENT_SERVER_PUBKEY is missing or invalid; refusing plaintext WebSocket fallback (set AGENT_SERVER_PUBKEY to the server Base64 X25519 public key)"
            );
            return;
        }
    };
    let server_fingerprint = pubkey_fingerprint(&server_pubkey_bytes);

    let (agent_keypair, generated) = match StaticKeypair::load_or_generate(Path::new(&config.key_path))
    {
        Ok(res) => res,
        Err(err) => {
            error!(
                key_path = %config.key_path,
                error = %err,
                "failed to load or generate agent static X25519 keypair"
            );
            return;
        }
    };

    info!(
        server_url = %config.server_url,
        protocol = NOISE_PATTERN,
        key_path = %config.key_path,
        key_generated = generated,
        agent_pubkey = %agent_keypair.pubkey_b64(),
        agent_fingerprint = %agent_keypair.fingerprint(),
        server_fingerprint = %server_fingerprint,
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

    // OpenWrt ubus AP polling state (synced dynamically from opnsense-server over Noise_IK)
    let ubus_client = Arc::new(UbusClient::new());
    let ap_configs: Arc<RwLock<Vec<OpenWrtApConfig>>> = Arc::new(RwLock::new(Vec::new()));
    let ap_sync_notify = Arc::new(Notify::new());
    let (ap_telemetry_tx, mut ap_telemetry_rx) = mpsc::channel::<ApTelemetryPayload>(16);
    let (test_ap_tx, mut test_ap_rx) = mpsc::channel::<TestApResponsePayload>(16);

    let ap_poll_handle = {
        let client = Arc::clone(&ubus_client);
        let configs = Arc::clone(&ap_configs);
        let notify = Arc::clone(&ap_sync_notify);
        let tx = ap_telemetry_tx.clone();
        let poll_shutdown = shutdown.clone();
        tokio::spawn(async move {
            run_ap_poll_loop(client, configs, notify, tx, poll_shutdown).await;
        })
    };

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
            &agent_keypair,
            &server_pubkey_bytes,
            &server_fingerprint,
            &mut backend,
            &probe_results,
            &oui_map,
            &dns_cache,
            &ip_mac_table,
            &mut dns_rx,
            &ubus_client,
            &ap_configs,
            &ap_sync_notify,
            &mut ap_telemetry_rx,
            &test_ap_tx,
            &mut test_ap_rx,
            &mut shutdown,
            &mut backoff,
        )
        .await
        {
            Ok(()) => {
                // Clean shutdown requested
                break;
            }
            Err(StreamError::PendingAdoption) => {
                let wait = backoff.min(Duration::from_secs(5));
                warn!(
                    agent_fingerprint = %agent_keypair.fingerprint(),
                    agent_pubkey = %agent_keypair.pubkey_b64(),
                    retry_secs = wait.as_secs(),
                    "agent key is pending adoption on opnsense-server; adopt in UI or POST /api/agents/adopt"
                );
                tokio::select! {
                    _ = shutdown.changed() => {
                        if *shutdown.borrow() {
                            break;
                        }
                    }
                    _ = sleep(wait) => {}
                }
                backoff = (backoff * 2).min(Duration::from_secs(5));
            }
            Err(StreamError::Transport(err)) => {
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
    let _ = ap_poll_handle.await;
    info!("opnsense-agent stopped cleanly");
}

#[allow(unused_variables, clippy::too_many_arguments)]
async fn connect_and_stream(
    config: &AgentConfig,
    agent_keypair: &StaticKeypair,
    server_pubkey: &[u8; 32],
    server_fingerprint: &str,
    backend: &mut CollectorBackend,
    probe_results: &Arc<RwLock<Vec<GatewayStatus>>>,
    oui_map: &std::collections::HashMap<String, String>,
    dns_cache: &Arc<DnsResolverCache>,
    ip_mac_table: &Arc<RwLock<HashMap<IpAddr, String>>>,
    dns_rx: &mut mpsc::Receiver<Vec<DnsQueryEvent>>,
    ubus_client: &Arc<UbusClient>,
    ap_configs: &Arc<RwLock<Vec<OpenWrtApConfig>>>,
    ap_sync_notify: &Arc<Notify>,
    ap_telemetry_rx: &mut mpsc::Receiver<ApTelemetryPayload>,
    test_ap_tx: &mpsc::Sender<TestApResponsePayload>,
    test_ap_rx: &mut mpsc::Receiver<TestApResponsePayload>,
    shutdown: &mut watch::Receiver<bool>,
    backoff: &mut Duration,
) -> Result<(), StreamError> {
    // Strictly no Authorization header or token query string under Noise_IK mode.
    let request = config
        .server_url
        .as_str()
        .into_client_request()
        .map_err(|e| StreamError::Transport(format!("invalid server URL: {e}")))?;

    let (ws_stream, _) = tokio::time::timeout(HANDSHAKE_TIMEOUT, connect_async(request))
        .await
        .map_err(|_| StreamError::Transport("WebSocket connect timed out".to_string()))?
        .map_err(|e| StreamError::Transport(format!("WebSocket connect failed: {e}")))?;

    let (mut ws_tx, mut ws_rx) = ws_stream.split();

    // Collect Hello upfront so we can send minimal non-sensitive metadata (hostname/version) in msg 1.
    let hello = match backend {
        #[cfg(target_os = "freebsd")]
        CollectorBackend::FreeBsd(c) => c.collect_hello(),
        CollectorBackend::Mock(c) => c.collect_hello(),
    };
    let meta = HandshakeMeta {
        hostname: Some(hello.hostname.clone()),
        agent_version: Some(hello.agent_version.clone()),
    };

    // --- Noise_IK 1-RTT Handshake over WebSocket Binary frames ---
    let mut handshake = NoiseInitiatorHandshake::new(agent_keypair, server_pubkey)
        .map_err(|e| StreamError::Transport(format!("Noise_IK init failed: {e}")))?;
    let msg1 = handshake
        .write_msg1(Some(&meta))
        .map_err(|e| StreamError::Transport(format!("Noise_IK msg1 failed: {e}")))?;

    ws_tx
        .send(Message::Binary(msg1))
        .await
        .map_err(|e| StreamError::Transport(format!("failed to send Noise_IK msg1: {e}")))?;

    let msg2 = loop {
        match tokio::time::timeout(HANDSHAKE_TIMEOUT, ws_rx.next()).await {
            Ok(Some(Ok(Message::Binary(bytes)))) => break bytes,
            Ok(Some(Ok(Message::Ping(p)))) => {
                ws_tx
                    .send(Message::Pong(p))
                    .await
                    .map_err(|e| StreamError::Transport(format!("pong send failed: {e}")))?;
            }
            Ok(Some(Ok(Message::Text(_)))) => {
                let _ = ws_tx.send(Message::Close(None)).await;
                return Err(StreamError::Transport(
                    "server sent unencrypted Text frame during Noise_IK handshake".to_string(),
                ));
            }
            Ok(Some(Ok(Message::Close(frame)))) => {
                if let Some(cf) = frame {
                    if u16::from(cf.code) == WS_CLOSE_PENDING_ADOPTION
                        || cf.reason.as_ref() == WS_REASON_PENDING_ADOPTION
                    {
                        return Err(StreamError::PendingAdoption);
                    }
                    return Err(StreamError::Transport(format!(
                        "server rejected Noise_IK handshake (code={}, reason={})",
                        u16::from(cf.code),
                        cf.reason
                    )));
                }
                return Err(StreamError::Transport(
                    "server closed WebSocket during Noise_IK handshake".to_string(),
                ));
            }
            Ok(None) => {
                return Err(StreamError::Transport(
                    "server closed WebSocket before Noise_IK msg2".to_string(),
                ));
            }
            Ok(Some(Err(e))) => {
                return Err(StreamError::Transport(format!(
                    "WebSocket error during Noise_IK handshake: {e}"
                )));
            }
            Ok(Some(Ok(_))) => {}
            Err(_) => {
                return Err(StreamError::Transport(
                    "timed out waiting for Noise_IK handshake msg2".to_string(),
                ));
            }
        }
    };

    let mut transport = handshake.read_msg2_into_transport(&msg2).map_err(|e| {
        StreamError::Transport(format!(
            "Noise_IK msg2 verification failed (possible MITM or wrong server key): {e}"
        ))
    })?;

    *backoff = Duration::from_secs(1);
    info!(
        url = %config.server_url,
        protocol = NOISE_PATTERN,
        agent_fingerprint = %agent_keypair.fingerprint(),
        server_fingerprint = %server_fingerprint,
        "connected to opnsense-server over encrypted Noise_IK transport"
    );

    // 1. Send Hello immediately over encrypted transport
    send_encrypted_envelope(&mut ws_tx, &mut transport, &AgentEnvelope::Hello(hello)).await?;

    // 2. Send an immediate initial devices snapshot
    let (mut latest_devices, presence_complete) =
        collect_devices_for_backend(backend, config, oui_map).await;
    *ip_mac_table.write().await = build_ip_mac_map(&latest_devices);
    send_encrypted_envelope(
        &mut ws_tx,
        &mut transport,
        &AgentEnvelope::Devices(DevicesPayload {
            ts_unix_ms: now_unix_ms(),
            devices: latest_devices.clone(),
            presence_complete: Some(presence_complete),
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
                send_encrypted_envelope(&mut ws_tx, &mut transport, &envelope).await?;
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
                send_encrypted_envelope(
                    &mut ws_tx,
                    &mut transport,
                    &AgentEnvelope::ClientTraffic(payload),
                )
                .await?;
            }

            let seed_flows = mock.collect_client_flows(pf_step_secs as f64);
            send_encrypted_envelope(
                &mut ws_tx,
                &mut transport,
                &AgentEnvelope::ClientFlows { flows: seed_flows },
            )
            .await?;

            let seed_dns = mock.collect_dns_events(true);
            if !seed_dns.is_empty() {
                send_encrypted_envelope(
                    &mut ws_tx,
                    &mut transport,
                    &AgentEnvelope::DnsEvents { events: seed_dns },
                )
                .await?;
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
                            .map_err(|e| StreamError::Transport(format!("pong send failed: {e}")))?;
                    }
                    Some(Ok(Message::Text(_))) => {
                        let _ = ws_tx.send(Message::Close(None)).await;
                        return Err(StreamError::Transport(
                            "server sent unencrypted Text frame on encrypted Noise_IK session"
                                .to_string(),
                        ));
                    }
                    Some(Ok(Message::Binary(ciphertext))) => {
                        match transport.decrypt_frame(&ciphertext) {
                            Ok(Some(plaintext)) => {
                                match serde_json::from_slice::<ServerEnvelope>(&plaintext) {
                                    Ok(ServerEnvelope::SyncApConfigs { aps }) => {
                                        info!(ap_count = aps.len(), "received encrypted OpenWrt AP config sync from server");
                                        *ap_configs.write().await = aps;
                                        ap_sync_notify.notify_one();
                                    }
                                    Ok(ServerEnvelope::TestApRequest(req)) => {
                                        let client = Arc::clone(ubus_client);
                                        let resp_tx = test_ap_tx.clone();
                                        tokio::spawn(async move {
                                            let result = client
                                                .test_ap(&req.url, &req.username, &req.password)
                                                .await;
                                            let _ = resp_tx
                                                .send(TestApResponsePayload {
                                                    request_id: req.request_id,
                                                    result,
                                                })
                                                .await;
                                        });
                                    }
                                    Err(err) => {
                                        warn!(error = %err, "failed to parse decrypted ServerEnvelope");
                                    }
                                }
                            }
                            Ok(None) => {}
                            Err(err) => {
                                let _ = ws_tx.send(Message::Close(None)).await;
                                return Err(StreamError::Transport(format!(
                                    "Noise_IK decrypt error from server: {err}"
                                )));
                            }
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => {
                        return Err(StreamError::Transport("server closed WebSocket".to_string()));
                    }
                    Some(Err(e)) => {
                        return Err(StreamError::Transport(format!("WebSocket read error: {e}")));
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
                send_encrypted_envelope(&mut ws_tx, &mut transport, &envelope).await?;
            }
            _ = devices_timer.tick() => {
                let (devices, presence_complete) = collect_devices_for_backend(backend, config, oui_map).await;
                *ip_mac_table.write().await = build_ip_mac_map(&devices);
                latest_devices = devices.clone();
                let envelope = AgentEnvelope::Devices(DevicesPayload {
                    ts_unix_ms: now_unix_ms(),
                    presence_complete: Some(presence_complete),
                    devices,
                });
                send_encrypted_envelope(&mut ws_tx, &mut transport, &envelope).await?;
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
                    send_encrypted_envelope(&mut ws_tx, &mut transport, &envelope).await?;
                    send_encrypted_envelope(
                        &mut ws_tx,
                        &mut transport,
                        &AgentEnvelope::ClientFlows { flows },
                    )
                    .await?;
                }
            }
            Some(events) = dns_rx.recv() => {
                if !events.is_empty() {
                    send_encrypted_envelope(
                        &mut ws_tx,
                        &mut transport,
                        &AgentEnvelope::DnsEvents { events },
                    )
                    .await?;
                }
            }
            Some(ap_payload) = ap_telemetry_rx.recv() => {
                send_encrypted_envelope(
                    &mut ws_tx,
                    &mut transport,
                    &AgentEnvelope::ApTelemetry(ap_payload),
                )
                .await?;
            }
            Some(test_resp) = test_ap_rx.recv() => {
                send_encrypted_envelope(
                    &mut ws_tx,
                    &mut transport,
                    &AgentEnvelope::TestApResponse(test_resp),
                )
                .await?;
            }
            _ = mock_dns_timer.tick(), if matches!(backend, CollectorBackend::Mock(_)) => {
                #[allow(irrefutable_let_patterns)]
                if let CollectorBackend::Mock(c) = backend {
                    let events = c.collect_dns_events(false);
                    if !events.is_empty() {
                        send_encrypted_envelope(
                            &mut ws_tx,
                            &mut transport,
                            &AgentEnvelope::DnsEvents { events },
                        )
                        .await?;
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
) -> (Vec<opnsense_shared::DeviceInfo>, bool) {
    match backend {
        #[cfg(target_os = "freebsd")]
        CollectorBackend::FreeBsd(_) => {
            devices::collect_devices(&config.dnsmasq_leases_path, &config.interface_map, oui_map)
                .await
        }
        CollectorBackend::Mock(c) => (c.collect_devices(), true),
    }
}

async fn send_encrypted_envelope<S>(
    ws_tx: &mut S,
    transport: &mut NoiseTransport,
    envelope: &AgentEnvelope,
) -> Result<(), StreamError>
where
    S: SinkExt<Message, Error = tokio_tungstenite::tungstenite::Error> + Unpin,
{
    let plaintext = serde_json::to_vec(envelope)
        .map_err(|e| StreamError::Transport(format!("json serialize error: {e}")))?;
    let frames = transport
        .encrypt_message(&plaintext)
        .map_err(|e| StreamError::Transport(format!("Noise_IK encrypt error: {e}")))?;
    for frame in frames {
        ws_tx
            .send(Message::Binary(frame))
            .await
            .map_err(|e| StreamError::Transport(format!("WebSocket write error: {e}")))?;
    }
    Ok(())
}

fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

async fn run_ap_poll_loop(
    client: Arc<UbusClient>,
    configs: Arc<RwLock<Vec<OpenWrtApConfig>>>,
    notify: Arc<Notify>,
    tx: mpsc::Sender<ApTelemetryPayload>,
    mut shutdown: watch::Receiver<bool>,
) {
    let mut ticker = interval(Duration::from_secs(5));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            _ = shutdown.changed() => {
                if *shutdown.borrow() {
                    break;
                }
            }
            _ = notify.notified() => {}
            _ = ticker.tick() => {}
        }

        if *shutdown.borrow() {
            break;
        }

        let active_aps: Vec<OpenWrtApConfig> = configs
            .read()
            .await
            .iter()
            .filter(|a| a.enabled)
            .cloned()
            .collect();
        if active_aps.is_empty() {
            continue;
        }

        // Poll all paired APs concurrently over LAN using keep-alive ubus sessions
        let mut tasks = Vec::with_capacity(active_aps.len());
        for ap in &active_aps {
            let c = Arc::clone(&client);
            let ap_clone = ap.clone();
            tasks.push(tokio::spawn(async move { c.poll_ap(&ap_clone).await }));
        }

        let mut snapshots = Vec::with_capacity(tasks.len());
        for task in tasks {
            if let Ok(snap) = task.await {
                snapshots.push(snap);
            }
        }

        // Enrich each snapshot with auto-detected mesh uplink parent
        let snap_map: HashMap<String, _> = snapshots
            .iter()
            .map(|s| (s.ap_id.clone(), s.clone()))
            .collect();
        let uplinks = resolve_ap_uplinks(&active_aps, &snap_map);
        for snap in &mut snapshots {
            if let Some(u) = uplinks.get(&snap.ap_id) {
                snap.detected_uplink = Some(u.detected_uplink.clone());
            }
        }

        let payload = ApTelemetryPayload {
            ts_unix_ms: now_unix_ms(),
            aps: snapshots,
        };
        if tx.try_send(payload).is_err() {
            // Drop stale poll if channel is temporarily full during reconnect
        }
    }
}
