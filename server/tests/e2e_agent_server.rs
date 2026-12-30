use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use futures_util::StreamExt;
use http_body_util::BodyExt;
use opnsense_agent::config::{parse_kv_list, AgentConfig, DEFAULT_INTERFACE_MAP};
use opnsense_agent::run_agent;
use opnsense_server::{build_router, create_state, ServerConfig};
use opnsense_shared::{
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
        probe_interval_ms: 5_000,
        mock_mode: true,
        dpinger_dir: "/nonexistent".into(),
        dnsmasq_leases_path: "/nonexistent".into(),
        oui_db_path: "/nonexistent".into(),
    };
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let agent_task = tokio::spawn(async move {
        run_agent(agent_cfg, shutdown_rx).await;
    });

    // Wait until browser receives at least one Tick frame over /ws/live
    let mut saw_tick = false;
    let mut saw_devices = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline && (!saw_tick || !saw_devices) {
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
                        _ => {}
                    }
                }
            }
        }
    }
    assert!(saw_tick, "did not receive live Tick frame");
    assert!(saw_devices, "did not receive live Devices frame");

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
        "opnsense.home.arpa"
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
        "/devices",
        "/devices?zone=IoT&mac=aa:bb:cc:dd:ee:ff",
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
