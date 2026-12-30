use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use futures_util::StreamExt;
use http_body_util::BodyExt;
use opnsense_agent::config::{parse_kv_list, AgentConfig, DEFAULT_INTERFACE_MAP};
use opnsense_agent::run_agent;
use opnsense_server::{build_router, create_state, ServerConfig};
use opnsense_shared::{
    AllFlowsResponse, ClientDnsResponse, ClientFlowsResponse, ClientHistoryResponse,
    DevicesResponse, HealthResponse, HistoryResponse, LiveFrame, StatusResponse,
};
use tokio::net::TcpListener;
use tokio::sync::watch;
use tokio_tungstenite::connect_async;
use tower::ServiceExt;

#[tokio::test]
async fn end_to_end_mock_agent_and_server_ws_and_rest() {
    let db_path = std::env::temp_dir().join(format!(
        "opnsense_e2e_{}.db",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&db_path);

    let token = "phase1-test-token".to_string();
    let server_cfg = ServerConfig {
        listen_addr: "127.0.0.1:0".to_string(),
        db_path: db_path.to_str().unwrap().to_string(),
        agent_token: token.clone(),
        web_dir: "./web/dist".to_string(),
        db_flush_interval_secs: 300,
    };

    let state = create_state(&server_cfg).unwrap();
    let app = build_router(state.clone(), &server_cfg.web_dir);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let server_app = app.clone();
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, server_app).await;
    });

    // 1. Unauthorized agent WS must be rejected
    let unauth_url = format!("ws://{addr}/ws/agent");
    let unauth_res = connect_async(&unauth_url).await;
    assert!(unauth_res.is_err(), "expected 401 for missing bearer token");

    // 2. Connect a browser live WebSocket client before agent starts
    let live_url = format!("ws://{addr}/ws/live");
    let (mut live_ws, _) = connect_async(&live_url).await.unwrap();
    let first_msg = tokio::time::timeout(Duration::from_secs(3), live_ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let first_frame: LiveFrame = serde_json::from_str(first_msg.to_text().unwrap()).unwrap();
    match first_frame {
        LiveFrame::Snapshot {
            agent_connected, ..
        } => assert!(!agent_connected),
        other => panic!("expected Snapshot, got {other:?}"),
    }

    // 3. Launch mock agent against the server
    let interfaces = parse_kv_list(DEFAULT_INTERFACE_MAP);
    let interface_map = interfaces.iter().cloned().collect();
    let agent_cfg = AgentConfig {
        server_url: format!("ws://{addr}/ws/agent"),
        token,
        interfaces,
        interface_map,
        wan_probes: vec![],
        tick_interval_ms: 250,
        devices_interval_ms: 5_000,
        pf_poll_interval_secs: 1,
        probe_interval_ms: 5_000,
        mock_mode: true,
        dpinger_dir: "/nonexistent".into(),
        dnsmasq_leases_path: "/nonexistent".into(),
        oui_db_path: "/nonexistent".into(),
        unbound_conf_path: "/nonexistent".into(),
        unbound_host_entries_path: "/nonexistent".into(),
        unbound_duckdb_path: "/nonexistent".into(),
        unbound_cache_interval_secs: 30,
        dns_poll_interval_secs: 1,
    };
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let agent_task = tokio::spawn(async move {
        run_agent(agent_cfg, shutdown_rx).await;
    });

    // Wait until browser receives Tick, Devices, ClientTraffic, ClientFlows, and DnsEvents frames over /ws/live
    let mut saw_tick = false;
    let mut saw_devices = false;
    let mut saw_client_traffic = false;
    let mut saw_client_flows = false;
    let mut saw_dns_events = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(6);
    while tokio::time::Instant::now() < deadline
        && (!saw_tick
            || !saw_devices
            || !saw_client_traffic
            || !saw_client_flows
            || !saw_dns_events)
    {
        if let Ok(Some(Ok(msg))) =
            tokio::time::timeout(Duration::from_secs(2), live_ws.next()).await
        {
            if let Ok(text) = msg.to_text() {
                if let Ok(frame) = serde_json::from_str::<LiveFrame>(text) {
                    match frame {
                        LiveFrame::Tick(t) => {
                            assert_eq!(t.interfaces.len(), 9);
                            assert!(!t.gateways.is_empty());
                            saw_tick = true;
                        }
                        LiveFrame::Devices(d) => {
                            assert!(!d.devices.is_empty());
                            saw_devices = true;
                        }
                        LiveFrame::ClientTraffic(ct) => {
                            assert!(!ct.clients.is_empty());
                            saw_client_traffic = true;
                        }
                        LiveFrame::ClientFlows { flows } => {
                            assert!(!flows.is_empty());
                            saw_client_flows = true;
                        }
                        LiveFrame::DnsEvents { events } => {
                            assert!(!events.is_empty());
                            assert!(events[0].seq > 0);
                            saw_dns_events = true;
                        }
                        _ => {}
                    }
                }
            }
        }
    }
    assert!(saw_tick, "did not receive live Tick frame");
    assert!(saw_devices, "did not receive live Devices frame");
    assert!(saw_client_traffic, "did not receive live ClientTraffic frame");
    assert!(saw_client_flows, "did not receive live ClientFlows frame");
    assert!(saw_dns_events, "did not receive live DnsEvents frame");

    // 4. Verify REST API endpoints
    let health_resp = app
        .clone()
        .oneshot(Request::builder().uri("/api/healthz").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(health_resp.status(), StatusCode::OK);
    let health: HealthResponse = serde_json::from_slice(
        &health_resp.into_body().collect().await.unwrap().to_bytes(),
    )
    .unwrap();
    assert!(health.ok);
    assert!(health.agent_connected);
    assert!(health.last_tick_age_ms.is_some());

    let status_resp = app
        .clone()
        .oneshot(Request::builder().uri("/api/status").body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status: StatusResponse = serde_json::from_slice(
        &status_resp.into_body().collect().await.unwrap().to_bytes(),
    )
    .unwrap();
    assert!(status.agent_connected);
    assert_eq!(
        status.hello.as_ref().unwrap().hostname,
        "opnsense.local"
    );
    assert!(status.latest_tick.is_some());

    let hist_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/history?range=2m")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let history: HistoryResponse = serde_json::from_slice(
        &hist_resp.into_body().collect().await.unwrap().to_bytes(),
    )
    .unwrap();
    assert_eq!(history.range, "2m");
    assert!(!history.points.is_empty());

    // Verify /api/history?range=6h and 24h return buffered pending rollups BEFORE flush
    let hist6_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/history?range=6h")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let history_6h: HistoryResponse = serde_json::from_slice(
        &hist6_resp.into_body().collect().await.unwrap().to_bytes(),
    )
    .unwrap();
    assert_eq!(history_6h.range, "6h");
    assert!(
        !history_6h.points.is_empty(),
        "6h history must include unflushed pending rollups"
    );
    assert!(
        state.db.query_rollups(0).unwrap().is_empty(),
        "rollups should still be buffered in RAM prior to flush"
    );

    // Flush to DB and verify pending_rollups drained and devices persisted
    let flush_stats = state.flush_to_db().await;
    assert!(flush_stats.rollups_flushed >= 1);
    assert!(flush_stats.devices_synced);
    assert!(state.inner.read().await.pending_rollups.is_empty());
    assert!(!state.db.query_rollups(0).unwrap().is_empty());
    assert!(!state.db.load_devices().unwrap().1.is_empty());

    let dev_resp = app
        .clone()
        .oneshot(Request::builder().uri("/api/devices").body(Body::empty()).unwrap())
        .await
        .unwrap();
    let devices: DevicesResponse = serde_json::from_slice(
        &dev_resp.into_body().collect().await.unwrap().to_bytes(),
    )
    .unwrap();
    assert!(!devices.devices.is_empty());
    let active_dev = devices
        .devices
        .iter()
        .find(|d| d.mac == "00:00:5e:00:53:06")
        .expect("expected mock backup-nas device");
    assert!(active_dev.rx_bps > 0.0, "expected non-zero live rx_bps");
    assert!(active_dev.tx_bps > 0.0, "expected non-zero live tx_bps");
    assert!(active_dev.total_rx_bytes > 0, "expected non-zero 24h total_rx_bytes");
    assert!(active_dev.total_tx_bytes > 0, "expected non-zero 24h total_tx_bytes");
    assert!(active_dev.active_flows > 0, "expected non-zero active_flows");
    assert!(!active_dev.history_rx.is_empty(), "expected sparkline history_rx");

    // Verify per-client history endpoint
    let client_hist_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/devices/00:00:5e:00:53:06/history?range=15m")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(client_hist_resp.status(), StatusCode::OK);
    let client_hist: ClientHistoryResponse = serde_json::from_slice(
        &client_hist_resp.into_body().collect().await.unwrap().to_bytes(),
    )
    .unwrap();
    assert_eq!(client_hist.mac, "00:00:5e:00:53:06");
    assert_eq!(client_hist.range, "15m");
    assert!(!client_hist.points.is_empty());
    assert!(client_hist.total_rx_bytes > 0);

    let client_hist_24h_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/devices/00:00:5e:00:53:06/history?range=24h")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(client_hist_24h_resp.status(), StatusCode::OK);
    let client_hist_24h: ClientHistoryResponse = serde_json::from_slice(
        &client_hist_24h_resp
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes(),
    )
    .unwrap();
    assert_eq!(client_hist_24h.range, "24h");
    assert!(client_hist_24h.total_rx_bytes > 100_000_000_000);

    // Verify per-client flows, global flows, and per-client DNS REST endpoints
    let flows_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/devices/00:00:5e:00:53:01/flows")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(flows_resp.status(), StatusCode::OK);
    let client_flows: ClientFlowsResponse = serde_json::from_slice(
        &flows_resp.into_body().collect().await.unwrap().to_bytes(),
    )
    .unwrap();
    assert_eq!(client_flows.mac, "00:00:5e:00:53:01");
    assert!(!client_flows.flows.is_empty());
    assert!(client_flows.flows.iter().any(|f| f.action == "vpn"));

    let all_flows_resp = app
        .clone()
        .oneshot(Request::builder().uri("/api/flows").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(all_flows_resp.status(), StatusCode::OK);
    let all_flows: AllFlowsResponse = serde_json::from_slice(
        &all_flows_resp.into_body().collect().await.unwrap().to_bytes(),
    )
    .unwrap();
    assert!(all_flows.flows.len() >= client_flows.flows.len());

    let dns_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/devices/00:00:5e:00:53:01/dns?limit=50")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(dns_resp.status(), StatusCode::OK);
    let client_dns: ClientDnsResponse = serde_json::from_slice(
        &dns_resp.into_body().collect().await.unwrap().to_bytes(),
    )
    .unwrap();
    assert_eq!(client_dns.mac, "00:00:5e:00:53:01");
    assert!(!client_dns.events.is_empty());
    assert!(client_dns.events[0].seq > 0);

    // 5. Shut down agent and verify server marks it disconnected
    let _ = shutdown_tx.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(3), agent_task).await;
    tokio::time::sleep(Duration::from_millis(150)).await;

    let health_after = app
        .oneshot(Request::builder().uri("/api/healthz").body(Body::empty()).unwrap())
        .await
        .unwrap();
    let health_after: HealthResponse = serde_json::from_slice(
        &health_after.into_body().collect().await.unwrap().to_bytes(),
    )
    .unwrap();
    assert!(!health_after.agent_connected);

    server_task.abort();
    let _ = std::fs::remove_file(&db_path);
    let _ = std::fs::remove_file(format!("{}-wal", db_path.display()));
    let _ = std::fs::remove_file(format!("{}-shm", db_path.display()));
}

#[tokio::test]
async fn spa_fallback_serves_index_html_and_assets() {
    let base = std::env::temp_dir().join(format!("opnsense_spa_{}", std::process::id()));
    let web_dir = base.join("web");
    let assets_dir = web_dir.join("assets");
    let db_path = base.join("spa.db");
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&assets_dir).unwrap();

    let index_body = "<!doctype html><html><script src=\"/assets/app.js\"></script></html>";
    let asset_body = "console.log('opnsense-os');";
    std::fs::write(web_dir.join("index.html"), index_body).unwrap();
    std::fs::write(assets_dir.join("app.js"), asset_body).unwrap();

    let server_cfg = ServerConfig {
        listen_addr: "127.0.0.1:0".to_string(),
        db_path: db_path.to_str().unwrap().to_string(),
        agent_token: String::new(),
        web_dir: web_dir.to_str().unwrap().to_string(),
        db_flush_interval_secs: 300,
    };
    let state = create_state(&server_cfg).unwrap();
    let app = build_router(state, &server_cfg.web_dir);

    for path in [
        "/",
        "/clients",
        "/clients?zone=IoT&mac=00:00:5e:00:53:08",
        "/devices",
        "/devices?zone=IoT&mac=00:00:5e:00:53:08",
        "/interfaces",
        "/interfaces?iface=WAN",
        "/gateways",
        "/unknown/path",
    ] {
        let resp = app
            .clone()
            .oneshot(Request::builder().uri(path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK, "expected 200 for {path}");
        let body = resp.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(body.as_ref(), index_body.as_bytes(), "expected index.html for {path}");
    }

    let asset_resp = app
        .oneshot(
            Request::builder()
                .uri("/assets/app.js")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(asset_resp.status(), StatusCode::OK);
    let asset_bytes = asset_resp.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(asset_bytes.as_ref(), asset_body.as_bytes());

    let _ = std::fs::remove_dir_all(&base);
}

#[tokio::test]
async fn history_endpoints_merge_pre_restart_sqlite_with_post_restart_ram() {
    use opnsense_server::state::now_unix_ms;
    use opnsense_shared::{
        GatewayHistoryPoint, HistoryPoint, InterfaceHistoryPoint, InterfaceRate, SystemSnapshot,
        TickPayload,
    };

    let db_path = std::env::temp_dir().join(format!(
        "opnsense_restart_hist_{}.db",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&db_path);

    let server_cfg = ServerConfig {
        listen_addr: "127.0.0.1:0".to_string(),
        db_path: db_path.to_str().unwrap().to_string(),
        agent_token: "test-token".to_string(),
        web_dir: "./web/dist".to_string(),
        db_flush_interval_secs: 300,
    };

    let now = now_unix_ms();

    // Pre-restart process writes 10s rollups from [now - 58m .. now - 35s] into SQLite
    {
        let pre_state = create_state(&server_cfg).unwrap();
        let mut rollups = Vec::new();
        let mut ts = now - 58 * 60_000;
        while ts <= now - 35_000 {
            rollups.push(HistoryPoint {
                ts_unix_ms: ts,
                cpu_total_pct: 14.5,
                cpu_user_pct: 9.0,
                cpu_sys_pct: 4.5,
                cpu_intr_pct: 1.0,
                mem_used_bytes: 1_800_000_000,
                load_1m: 0.35,
                interfaces: vec![InterfaceHistoryPoint {
                    iface: "pppoe0".into(),
                    label: "WAN".into(),
                    rx_bps: 35_000_000,
                    tx_bps: 6_500_000,
                }],
                gateways: vec![GatewayHistoryPoint {
                    name: "Cloudflare_DNS".into(),
                    rtt_ms: 8.2,
                    loss_pct: 0.0,
                }],
            });
            ts += 10_000;
        }
        pre_state.db.insert_rollups_batch(&rollups).unwrap();
    }

    // Post-restart process opens the same SQLite DB with an empty RAM ring, receives 25s of live ticks
    let state = create_state(&server_cfg).unwrap();
    for sec in (0..25_i64).rev() {
        let tick_ts = now - sec * 1_000;
        state
            .handle_tick(TickPayload {
                ts_unix_ms: tick_ts,
                system: SystemSnapshot {
                    cpu_total_pct: 22.0,
                    cpu_user_pct: 14.0,
                    cpu_nice_pct: 0.0,
                    cpu_sys_pct: 6.0,
                    cpu_intr_pct: 2.0,
                    cpu_idle_pct: 78.0,
                    load_1m: 0.52,
                    load_5m: 0.44,
                    load_15m: 0.39,
                    mem_total_bytes: 8_000_000_000,
                    mem_used_bytes: 2_100_000_000,
                    mem_active_bytes: 1_200_000_000,
                    mem_wired_bytes: 700_000_000,
                    mem_inactive_bytes: 200_000_000,
                    mem_free_bytes: 5_900_000_000,
                    uptime_secs: 7200,
                    wan_ipv4: Some("198.51.100.10".into()),
                    wan_ipv6_prefix: Some("2001:db8:1::/56".into()),
                },
                interfaces: vec![InterfaceRate {
                    iface: "pppoe0".into(),
                    label: "WAN".into(),
                    rx_bps: 72_000_000,
                    tx_bps: 11_000_000,
                    rx_pps: 8_200,
                    tx_pps: 1_600,
                    rx_bytes_total: 4_000_000_000,
                    tx_bytes_total: 900_000_000,
                    rx_packets_total: 4_500_000,
                    tx_packets_total: 1_100_000,
                    rx_errors: 0,
                    tx_errors: 0,
                    rx_drops: 0,
                    tx_drops: 0,
                    link_up: true,
                }],
                gateways: vec![],
            })
            .await;
    }

    let app = build_router(state, &server_cfg.web_dir);

    for (range, expected_res, max_first_ts, max_points) in [
        ("2m", 1_u64, now - 100_000, 122_usize),
        ("15m", 5_u64, now - 870_000, 182_usize),
        ("1h", 20_u64, now - 3_450_000, 182_usize),
    ] {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/history?range={range}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK, "expected 200 for range={range}");
        let body: HistoryResponse = serde_json::from_slice(
            &resp.into_body().collect().await.unwrap().to_bytes(),
        )
        .unwrap();
        assert_eq!(body.range, range);
        assert_eq!(body.resolution_secs, expected_res);
        assert!(
            body.points.len() <= max_points,
            "range={range} had too many points: {}",
            body.points.len()
        );
        assert!(
            body.points.first().unwrap().ts_unix_ms <= max_first_ts,
            "range={range} missing pre-restart SQLite history (first={})",
            body.points.first().unwrap().ts_unix_ms
        );
        assert!(
            body.points.last().unwrap().ts_unix_ms >= now - 25_000,
            "range={range} missing post-restart live ticks"
        );
        assert!(
            body.points.windows(2).all(|w| w[0].ts_unix_ms < w[1].ts_unix_ms),
            "range={range} timestamps must be strictly increasing and deduplicated"
        );
    }

    let _ = std::fs::remove_file(&db_path);
    let _ = std::fs::remove_file(format!("{}-wal", db_path.display()));
    let _ = std::fs::remove_file(format!("{}-shm", db_path.display()));
}
