mod common;

use std::time::Duration;

use axum::body::Body;
use axum::http::{header, Method, Request, StatusCode};
use futures_util::{SinkExt, StreamExt};
use http_body_util::BodyExt;
use opnsense_agent::config::{parse_kv_list, AgentConfig, DEFAULT_INTERFACE_MAP};
use opnsense_agent::run_agent;
use opnsense_server::{build_router, create_state, issue_bootstrap_token, setup_administrator, ServerConfig};
use opnsense_shared::noise::{
    HandshakeMeta, NoiseInitiatorHandshake, StaticKeypair, NOISE_PATTERN,
};
use opnsense_shared::{
    ActiveConnection, AdoptAgentRequest, AgentEnvelope, AllFlowsResponse, ClientDnsResponse,
    ClientFlowsResponse, ClientHistoryResponse, DevicesResponse, HealthResponse, HelloPayload,
    HistoryResponse, LiveFrame, RevokeAgentRequest, StatusResponse, TransportStatus,
};
use tokio::net::TcpListener;
use tokio::sync::watch;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tower::ServiceExt;

use common::{admin_cookie, browser_setup, log_out, operator_request, EMAIL, ORIGIN, PASSWORD};

#[tokio::test]
async fn end_to_end_noise_ik_adoption_and_encrypted_streaming() {
    let base = std::env::temp_dir().join(format!("opnsense_e2e_noise_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&base).unwrap();

    let db_path = base.join("opnsense.db");
    let server_key_path = base.join("server.key");
    let agent_key_path = base.join("agent.key");

    let server_cfg = ServerConfig {
        listen_addr: "127.0.0.1:0".to_string(),
        db_path: db_path.to_str().unwrap().to_string(),
        agent_token: String::new(),
        server_key_path: Some(server_key_path.to_str().unwrap().to_string()),
        allowed_agent_pubkeys: vec![],
        web_dir: "./web/dist".to_string(),
        web_origin: ORIGIN.to_string(),
        db_flush_interval_secs: 300,
    };

    let state = create_state(&server_cfg).unwrap();
    let app = build_router(state.clone(), &server_cfg).unwrap();
    let token = issue_bootstrap_token(&state.db).unwrap();
    let setup = browser_setup(&app, ORIGIN, &token, EMAIL, "generate").await;
    assert_eq!(setup.status(), StatusCode::CREATED);
    let public_identity: serde_json::Value = serde_json::from_slice(
        &setup.into_body().collect().await.unwrap().to_bytes(),
    ).unwrap();
    let session = admin_cookie(&app).await;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let server_app = app.clone();
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            server_app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
        )
        .await;
    });

    // 1. Fetch server public key from /api/transport
    let transport_resp = app
        .clone()
        .oneshot(
            operator_request(&session)
                .uri("/api/transport")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(transport_resp.status(), StatusCode::OK);
    let initial_transport: TransportStatus = serde_json::from_slice(
        &transport_resp
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes(),
    )
    .unwrap();
    assert_eq!(initial_transport.protocol, NOISE_PATTERN);
    assert!(initial_transport.encrypted);
    assert_eq!(initial_transport.server_pubkey, public_identity["server_pubkey"]);
    assert!(initial_transport.pending_agents.is_empty());

    // 2. Plaintext WebSocket Text frame must be rejected (strict Noise_IK default)
    let agent_url = format!("ws://{addr}/ws/agent");
    let (mut plain_ws, _) = connect_async(&agent_url).await.unwrap();
    plain_ws
        .send(WsMessage::Text(r#"{"type":"hello"}"#.into()))
        .await
        .unwrap();
    let plain_reply = tokio::time::timeout(Duration::from_secs(2), plain_ws.next())
        .await
        .unwrap();
    match plain_reply {
        Some(Ok(WsMessage::Close(_))) | None => {}
        other => panic!("expected server to close plaintext WS, got {other:?}"),
    }

    // 3. Connect a browser live WebSocket client before agent starts
    let live_url = format!("ws://{addr}/ws/live");
    let mut browser_request = live_url.into_client_request().unwrap();
    browser_request
        .headers_mut()
        .insert(header::COOKIE, session.parse().unwrap());
    browser_request
        .headers_mut()
        .insert(header::ORIGIN, ORIGIN.parse().unwrap());
    let (mut live_ws, _) = connect_async(browser_request).await.unwrap();
    let first_msg = tokio::time::timeout(Duration::from_secs(3), live_ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let first_frame: LiveFrame = serde_json::from_str(first_msg.to_text().unwrap()).unwrap();
    match first_frame {
        LiveFrame::Snapshot {
            agent_connected,
            transport,
            ..
        } => {
            assert!(!agent_connected);
            assert_eq!(
                transport.unwrap().server_pubkey,
                initial_transport.server_pubkey
            );
        }
        other => panic!("expected Snapshot, got {other:?}"),
    }

    // 4. Launch mock agent pinned to server_pubkey (not yet adopted -> must land in pending_agents)
    let interfaces = parse_kv_list(DEFAULT_INTERFACE_MAP);
    let interface_map = interfaces.iter().cloned().collect();
    let agent_cfg = AgentConfig {
        server_url: agent_url.clone(),
        token: String::new(),
        server_pubkey: initial_transport.server_pubkey.clone(),
        key_path: agent_key_path.to_str().unwrap().to_string(),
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

    // Wait for browser to receive TransportStatus with pending agent (UniFi Ready-to-Adopt flow)
    let mut pending_pubkey: Option<String> = None;
    let pending_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < pending_deadline && pending_pubkey.is_none() {
        if let Ok(Some(Ok(msg))) =
            tokio::time::timeout(Duration::from_secs(2), live_ws.next()).await
        {
            if let Ok(text) = msg.to_text() {
                if let Ok(LiveFrame::TransportStatus(ts)) = serde_json::from_str::<LiveFrame>(text)
                {
                    if let Some(p) = ts.pending_agents.first() {
                        assert_eq!(p.hostname.as_deref(), Some("opnsense.local"));
                        assert_eq!(p.remote_addr.as_deref(), Some("127.0.0.1"));
                        pending_pubkey = Some(p.pubkey.clone());
                    }
                }
            }
        }
    }
    let pending_pubkey = pending_pubkey.expect("expected unadopted agent to appear in pending_agents");

    // Verify telemetry was NOT accepted before adoption
    assert!(
        !state.inner.read().await.agent_connected,
        "unadopted agent must not be marked connected"
    );
    assert!(
        state.inner.read().await.latest_tick.is_none(),
        "unadopted agent must not be able to push ticks"
    );

    // 5. Adopt the pending agent via POST /api/agents/adopt
    let adopt_body = serde_json::to_vec(&AdoptAgentRequest {
        pubkey: pending_pubkey.clone(),
        hostname: None,
    })
    .unwrap();
    let adopt_resp = app
        .clone()
        .oneshot(
            operator_request(&session)
                .method(Method::POST)
                .uri("/api/agents/adopt")
                .header("content-type", "application/json")
                .body(Body::from(adopt_body))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(adopt_resp.status(), StatusCode::OK);
    let adopted_ts: TransportStatus = serde_json::from_slice(
        &adopt_resp.into_body().collect().await.unwrap().to_bytes(),
    )
    .unwrap();
    assert!(adopted_ts.pending_agents.is_empty());
    assert_eq!(adopted_ts.adopted_agents.len(), 1);
    assert_eq!(adopted_ts.adopted_agents[0].pubkey, pending_pubkey);

    // Verify persisted in SQLite
    assert_eq!(state.db.load_adopted_agents().unwrap().len(), 1);

    // 6. Wait until browser receives encrypted telemetry frames after agent reconnects
    let mut saw_tick = false;
    let mut saw_devices = false;
    let mut saw_client_traffic = false;
    let mut saw_client_flows = false;
    let mut saw_dns_events = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(8);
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

    // 7. Verify REST API endpoints reflect encrypted Noise_IK session
    let health_resp = app
        .clone()
        .oneshot(operator_request(&session).uri("/api/healthz").body(Body::empty()).unwrap())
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
    assert_eq!(health.transport_protocol.as_deref(), Some(NOISE_PATTERN));

    let status_resp = app
        .clone()
        .oneshot(operator_request(&session).uri("/api/status").body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status: StatusResponse = serde_json::from_slice(
        &status_resp.into_body().collect().await.unwrap().to_bytes(),
    )
    .unwrap();
    assert!(status.agent_connected);
    assert_eq!(status.hello.as_ref().unwrap().hostname, "opnsense.local");
    assert!(status.latest_tick.is_some());
    let st_transport = status.transport.expect("status must include transport");
    assert_eq!(
        st_transport.active_agent_pubkey.as_deref(),
        Some(pending_pubkey.as_str())
    );
    assert!(st_transport.active_agent_fingerprint.is_some());
    assert_eq!(st_transport.adopted_agents.len(), 1);
    assert!(st_transport.adopted_agents[0].connected);
    assert!(st_transport.adopted_agents[0].adopted_at_ms > 0);
    assert!(st_transport.adopted_agents[0].last_seen_ms.is_some());

    let hist_resp = app
        .clone()
        .oneshot(
            operator_request(&session)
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

    // Flush to DB and verify pending_rollups drained and devices persisted
    let flush_stats = state.flush_to_db().await;
    assert!(flush_stats.rollups_flushed >= 1);
    assert!(flush_stats.devices_synced);

    let dev_resp = app
        .clone()
        .oneshot(operator_request(&session).uri("/api/devices").body(Body::empty()).unwrap())
        .await
        .unwrap();
    let devices: DevicesResponse = serde_json::from_slice(
        &dev_resp.into_body().collect().await.unwrap().to_bytes(),
    )
    .unwrap();
    assert!(!devices.devices.is_empty());

    let client_hist_resp = app
        .clone()
        .oneshot(
            operator_request(&session)
                .uri("/api/devices/00:00:5e:00:53:06/history?range=15m")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(client_hist_resp.status(), StatusCode::OK);
    let client_hist: ClientHistoryResponse = serde_json::from_slice(
        &client_hist_resp
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes(),
    )
    .unwrap();
    assert!(!client_hist.points.is_empty());

    let flows_resp = app
        .clone()
        .oneshot(
            operator_request(&session)
                .uri("/api/devices/00:00:5e:00:53:01/flows")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let client_flows: ClientFlowsResponse = serde_json::from_slice(
        &flows_resp.into_body().collect().await.unwrap().to_bytes(),
    )
    .unwrap();
    assert!(!client_flows.flows.is_empty());

    let all_flows_resp = app
        .clone()
        .oneshot(operator_request(&session).uri("/api/flows").body(Body::empty()).unwrap())
        .await
        .unwrap();
    let all_flows: AllFlowsResponse = serde_json::from_slice(
        &all_flows_resp
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes(),
    )
    .unwrap();
    assert!(all_flows.flows.len() >= client_flows.flows.len());

    let dns_resp = app
        .clone()
        .oneshot(
            operator_request(&session)
                .uri("/api/devices/00:00:5e:00:53:01/dns?limit=50")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let client_dns: ClientDnsResponse = serde_json::from_slice(
        &dns_resp.into_body().collect().await.unwrap().to_bytes(),
    )
    .unwrap();
    assert!(!client_dns.events.is_empty());

    // Browser logout closes the live socket and leaves the Noise session connected.
    let logout_resp = log_out(&app, &session).await;
    assert_eq!(logout_resp.status(), StatusCode::NO_CONTENT);
    let close = tokio::time::timeout(Duration::from_secs(3), async {
        while let Some(Ok(message)) = live_ws.next().await {
            if let WsMessage::Close(frame) = message {
                return frame;
            }
        }
        None
    })
    .await
    .expect("browser socket did not close after logout")
    .expect("expected browser WebSocket close frame");
    assert_eq!(u16::from(close.code), 1008);
    assert!(state.inner.read().await.agent_connected);
    let session = admin_cookie(&app).await;

    // 8. Revoke the adopted agent and verify active session closes immediately
    let revoke_body = serde_json::to_vec(&RevokeAgentRequest {
        pubkey: pending_pubkey.clone(),
    })
    .unwrap();
    let revoke_resp = app
        .clone()
        .oneshot(
            operator_request(&session)
                .method(Method::POST)
                .uri("/api/agents/revoke")
                .header("content-type", "application/json")
                .body(Body::from(revoke_body))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(revoke_resp.status(), StatusCode::OK);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(
        !state.inner.read().await.agent_connected,
        "revoked agent must be disconnected immediately"
    );

    let _ = shutdown_tx.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(3), agent_task).await;
    server_task.abort();
    let _ = std::fs::remove_dir_all(&base);
}

#[tokio::test]
async fn noise_ik_chunked_large_payload_over_64kib_ws() {
    let agent_kp = StaticKeypair::generate().unwrap();

    let server_cfg = ServerConfig {
        listen_addr: "127.0.0.1:0".to_string(),
        db_path: ":memory:".to_string(),
        agent_token: String::new(),
        server_key_path: None,
        allowed_agent_pubkeys: vec![agent_kp.pubkey_b64()],
        web_dir: "./web/dist".to_string(),
        web_origin: ORIGIN.to_string(),
        db_flush_interval_secs: 300,
    };
    let state = create_state(&server_cfg).unwrap();
    let server_pubkey = *state.server_keypair().unwrap().public_bytes();
    let app = build_router(state.clone(), &server_cfg).unwrap();

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_app = app.clone();
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            server_app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
        )
        .await;
    });

    let (mut ws, _) = connect_async(format!("ws://{addr}/ws/agent")).await.unwrap();

    let mut init = NoiseInitiatorHandshake::new(&agent_kp, &server_pubkey).unwrap();
    let msg1 = init
        .write_msg1(Some(&HandshakeMeta {
            hostname: Some("chunk-test.example.com".into()),
            agent_version: Some("0.1.0".into()),
        }))
        .unwrap();
    ws.send(WsMessage::Binary(msg1)).await.unwrap();

    let msg2 = match ws.next().await.unwrap().unwrap() {
        WsMessage::Binary(b) => b,
        other => panic!("expected Binary msg2, got {other:?}"),
    };
    let mut transport = init.read_msg2_into_transport(&msg2).unwrap();

    // Build a >256 KiB ClientFlows envelope (far larger than Noise's 65,519B plaintext limit)
    let mut flows = Vec::new();
    for i in 0..900usize {
        let client_idx = (i % 10) + 1;
        flows.push(ActiveConnection {
            id: format!("flow-{i:06}-abcdef0123456789"),
            client_mac: format!("00:00:5e:00:53:{client_idx:02x}"),
            client_ip: format!("192.168.10.{client_idx}"),
            remote_ip: format!("198.51.100.{}", (i % 250) + 1),
            remote_port: 443,
            destination: format!("cdn-edge-{i:04}.media-service.example.com"),
            protocol: "TCP/TLS".into(),
            egress: "WAN".into(),
            action: "direct".into(),
            state: "ESTABLISHED".into(),
            rate_bps: 12_500.0,
            rx_bps: 10_000.0,
            tx_bps: 2_500.0,
            total_bytes: 250_000,
            age_secs: 120,
            last_active_unix_ms: 1_700_000_000_000,
        });
    }
    let env = AgentEnvelope::ClientFlows { flows };
    let plain_bytes = serde_json::to_vec(&env).unwrap();
    assert!(
        plain_bytes.len() > 256 * 1024,
        "expected >256 KiB payload, got {} bytes",
        plain_bytes.len()
    );

    let chunks = transport.encrypt_message(&plain_bytes).unwrap();
    assert!(
        chunks.len() >= 5,
        "expected >=5 Noise chunks for >256 KiB payload, got {}",
        chunks.len()
    );
    for chunk in chunks {
        ws.send(WsMessage::Binary(chunk)).await.unwrap();
    }

    // Wait briefly and verify all 900 flows arrived intact on server
    let mut received = 0usize;
    for _ in 0..20 {
        let all = state.get_all_flows().await;
        if all.len() == 900 {
            received = all.len();
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(received, 900, "all 900 flows must survive >256 KiB chunked Noise transport");

    server_task.abort();
}

#[tokio::test]
async fn noise_ik_rejects_wrong_server_pubkey_tampered_ciphertext_replay_and_plaintext() {
    let agent_kp = StaticKeypair::generate().unwrap();
    let wrong_server_kp = StaticKeypair::generate().unwrap();

    let server_cfg = ServerConfig {
        listen_addr: "127.0.0.1:0".to_string(),
        db_path: ":memory:".to_string(),
        agent_token: String::new(),
        server_key_path: None,
        allowed_agent_pubkeys: vec![agent_kp.pubkey_b64()],
        web_dir: "./web/dist".to_string(),
        web_origin: ORIGIN.to_string(),
        db_flush_interval_secs: 300,
    };
    let state = create_state(&server_cfg).unwrap();
    let real_server_pubkey = *state.server_keypair().unwrap().public_bytes();
    let app = build_router(state.clone(), &server_cfg).unwrap();

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_app = app.clone();
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            server_app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
        )
        .await;
    });

    let ws_url = format!("ws://{addr}/ws/agent");

    // 1. Wrong server_pubkey (MITM): server rejects msg1 and does not record pending or connect
    {
        let (mut ws, _) = connect_async(&ws_url).await.unwrap();
        let mut bad_init =
            NoiseInitiatorHandshake::new(&agent_kp, wrong_server_kp.public_bytes()).unwrap();
        let bad_msg1 = bad_init.write_msg1(None).unwrap();
        ws.send(WsMessage::Binary(bad_msg1)).await.unwrap();
        let reply = tokio::time::timeout(Duration::from_secs(2), ws.next())
            .await
            .unwrap();
        match reply {
            Some(Ok(WsMessage::Close(_))) | None => {}
            other => panic!("expected server close on wrong server_pubkey, got {other:?}"),
        }
        assert!(state.transport_status().await.pending_agents.is_empty());
        assert!(!state.inner.read().await.agent_connected);
    }

    // Helper to open an authenticated encrypted session
    let open_session = || async {
        let (mut ws, _) = connect_async(&ws_url).await.unwrap();
        let mut init = NoiseInitiatorHandshake::new(&agent_kp, &real_server_pubkey).unwrap();
        let msg1 = init.write_msg1(None).unwrap();
        ws.send(WsMessage::Binary(msg1)).await.unwrap();
        let msg2 = match ws.next().await.unwrap().unwrap() {
            WsMessage::Binary(b) => b,
            other => panic!("expected Binary msg2, got {other:?}"),
        };
        let transport = init.read_msg2_into_transport(&msg2).unwrap();
        (ws, transport)
    };

    // 2. Tampered transport ciphertext must close the session immediately
    {
        let (mut ws, mut transport) = open_session().await;
        let mut frame = transport.encrypt_message(br#"{"type":"hello"}"#).unwrap().pop().unwrap();
        frame[8] ^= 0xff;
        ws.send(WsMessage::Binary(frame)).await.unwrap();
        let reply = tokio::time::timeout(Duration::from_secs(2), ws.next())
            .await
            .unwrap();
        match reply {
            Some(Ok(WsMessage::Close(_))) | None => {}
            other => panic!("expected close on tampered ciphertext, got {other:?}"),
        }
    }

    // 3. Replayed transport packet must close the session immediately
    {
        let (mut ws, mut transport) = open_session().await;
        let hello = AgentEnvelope::Hello(HelloPayload {
            agent_version: "0.1.0".into(),
            hostname: "replay-check.example.com".into(),
            os_version: "FreeBSD".into(),
            cpu_model: "N150".into(),
            cpu_cores: 4,
            total_mem_bytes: 4_000_000_000,
            boot_time_unix: 1_700_000_000,
        });
        let first_frame = transport
            .encrypt_message(&serde_json::to_vec(&hello).unwrap())
            .unwrap()
            .pop()
            .unwrap();
        ws.send(WsMessage::Binary(first_frame.clone())).await.unwrap();
        // Replay exact same ciphertext frame
        ws.send(WsMessage::Binary(first_frame)).await.unwrap();
        let reply = tokio::time::timeout(Duration::from_secs(2), ws.next())
            .await
            .unwrap();
        match reply {
            Some(Ok(WsMessage::Close(_))) | None => {}
            other => panic!("expected close on replayed transport frame, got {other:?}"),
        }
    }

    // 4. Plaintext Text frame injected mid-session must close the session immediately
    {
        let (mut ws, _transport) = open_session().await;
        ws.send(WsMessage::Text(r#"{"type":"hello"}"#.into()))
            .await
            .unwrap();
        let reply = tokio::time::timeout(Duration::from_secs(2), ws.next())
            .await
            .unwrap();
        match reply {
            Some(Ok(WsMessage::Close(_))) | None => {}
            other => panic!("expected close on plaintext Text frame, got {other:?}"),
        }
    }

    server_task.abort();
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
        server_key_path: None,
        allowed_agent_pubkeys: vec![],
        web_dir: web_dir.to_str().unwrap().to_string(),
        web_origin: ORIGIN.to_string(),
        db_flush_interval_secs: 300,
    };
    let state = create_state(&server_cfg).unwrap();
    let app = build_router(state, &server_cfg).unwrap();

    for path in [
        "/",
        "/clients",
        "/clients?zone=IoT&mac=00:00:5e:00:53:08",
        "/devices",
        "/devices?zone=IoT&mac=00:00:5e:00:53:08",
        "/interfaces",
        "/interfaces?iface=WAN",
        "/gateways",
        "/topology",
        "/settings",
        "/settings?tab=paired-devices",
        "/settings?tab=access-points",
        "/unknown/path",
    ] {
        let resp = app
            .clone()
            .oneshot(Request::builder().uri(path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK, "expected 200 for {path}");
        let body = resp.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(
            body.as_ref(),
            index_body.as_bytes(),
            "expected index.html for {path}"
        );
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
        agent_token: String::new(),
        server_key_path: None,
        allowed_agent_pubkeys: vec![],
        web_dir: "./web/dist".to_string(),
        web_origin: ORIGIN.to_string(),
        db_flush_interval_secs: 300,
    };

    let now = now_unix_ms();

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

    let app = build_router(state.clone(), &server_cfg).unwrap();
    setup_administrator(&state.db, EMAIL, PASSWORD).unwrap();
    let session = admin_cookie(&app).await;

    for (range, expected_res, max_first_ts, max_points) in [
        ("2m", 1_u64, now - 100_000, 122_usize),
        ("15m", 5_u64, now - 870_000, 182_usize),
        ("1h", 20_u64, now - 3_450_000, 182_usize),
    ] {
        let resp = app
            .clone()
            .oneshot(
                operator_request(&session)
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
        assert!(body.points.len() <= max_points);
        assert!(body.points.first().unwrap().ts_unix_ms <= max_first_ts);
        assert!(body.points.last().unwrap().ts_unix_ms >= now - 25_000);
        assert!(body.points.windows(2).all(|w| w[0].ts_unix_ms < w[1].ts_unix_ms));
    }

    let _ = std::fs::remove_file(&db_path);
    let _ = std::fs::remove_file(format!("{}-wal", db_path.display()));
    let _ = std::fs::remove_file(format!("{}-shm", db_path.display()));
    let _ = std::fs::remove_file(db_path.with_file_name("server.key"));
}

#[tokio::test]
async fn openwrt_ap_crud_noise_push_test_rpc_and_topology_mac_merge() {
    use axum::routing::post;
    use axum::{Json, Router};
    use opnsense_shared::{
        AccessPointView, AccessPointsResponse, CreateApRequest, TestApHttpRequest, TestApResult,
        TopologyResponse, UpdateApRequest,
    };
    use serde_json::{json, Value};

    // Spawn a lightweight mock OpenWrt /ubus HTTP server simulating Root AP + Satellite Mesh AP
    async fn spawn_mock_ubus(
        hostname: &'static str,
        model: &'static str,
        mesh_bssid: &'static str,
        peer_mesh_mac: &'static str,
        ap_bssid_5g: &'static str,
        wired_carrier: bool,
        station_mac: &'static str,
        station_band_ifname: &'static str,
        expected_pass: &'static str,
    ) -> (std::net::SocketAddr, tokio::task::JoinHandle<()>) {
        let router = Router::new().route(
            "/ubus",
            post(move |Json(body): Json<Value>| async move {
                let id = body.get("id").cloned().unwrap_or(json!(1));
                let params = body.get("params").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                let obj = params.get(1).and_then(|v| v.as_str()).unwrap_or("");
                let method = params.get(2).and_then(|v| v.as_str()).unwrap_or("");
                let args = params.get(3).cloned().unwrap_or(json!({}));

                let result = match (obj, method) {
                    ("session", "login") => {
                        let user = args.get("username").and_then(|v| v.as_str()).unwrap_or("");
                        let pass = args.get("password").and_then(|v| v.as_str()).unwrap_or("");
                        if user == "opnos" && pass == expected_pass {
                            json!([0, { "ubus_rpc_session": "test-session-token-01", "timeout": 300 }])
                        } else {
                            json!([6])
                        }
                    }
                    ("system", "board") => json!([0, {
                        "hostname": hostname,
                        "model": model,
                        "release": { "distribution": "OpenWrt", "version": "25.12.7", "description": "OpenWrt 25.12.7" }
                    }]),
                    ("system", "info") => json!([0, {
                        "uptime": 7200,
                        "load": [6553, 3276, 1638],
                        "memory": { "total": 256000000, "available": 160000000 }
                    }]),
                    ("network.wireless", "status") => json!([0, {
                        "radio0": {
                            "up": true,
                            "disabled": false,
                            "config": { "band": "2g", "channel": "1" },
                            "interfaces": [
                                { "ifname": "phy0-ap0", "config": { "mode": "ap", "ssid": "HomeLab-IoT", "network": ["iot"], "disabled": false } }
                            ]
                        },
                        "radio1": {
                            "up": true,
                            "disabled": false,
                            "config": { "band": "5g", "channel": "149" },
                            "interfaces": [
                                { "ifname": "phy1-ap0", "config": { "mode": "ap", "ssid": "HomeLab", "network": ["lan"], "disabled": false } },
                                { "ifname": "phy1-mesh0", "config": { "mode": "mesh", "mesh_id": "homelab-mesh", "network": ["batmesh"], "disabled": false } }
                            ]
                        }
                    }]),
                    ("iwinfo", "info") => {
                        let dev = args.get("device").and_then(|v| v.as_str()).unwrap_or("");
                        if dev == "phy1-mesh0" {
                            json!([0, { "bssid": mesh_bssid, "channel": 149, "frequency": 5745, "ssid": "homelab-mesh" }])
                        } else if dev == "phy1-ap0" {
                            json!([0, { "bssid": ap_bssid_5g, "channel": 149, "frequency": 5745, "ssid": "HomeLab" }])
                        } else {
                            json!([0, { "bssid": "02:00:00:00:00:99", "channel": 1, "frequency": 2412, "ssid": "HomeLab-IoT" }])
                        }
                    }
                    ("iwinfo", "assoclist") => {
                        let dev = args.get("device").and_then(|v| v.as_str()).unwrap_or("");
                        if dev == "phy1-mesh0" {
                            json!([0, { "results": [{
                                "mac": peer_mesh_mac,
                                "signal": -58,
                                "noise": -92,
                                "inactive": 0,
                                "mesh plink": "ESTAB",
                                "rx": { "rate": 960700 },
                                "tx": { "rate": 864800 }
                            }] }])
                        } else if dev == station_band_ifname {
                            json!([0, { "results": [{
                                "mac": station_mac,
                                "signal": -52,
                                "noise": -92,
                                "inactive": 20,
                                "rx": { "rate": 1200900 },
                                "tx": { "rate": 864800 }
                            }] }])
                        } else {
                            json!([0, { "results": [] }])
                        }
                    }
                    ("network.device", "status") => json!([0, {
                        "eth0": { "type": "Network device", "carrier": true },
                        "wan": { "type": "Network device", "carrier": wired_carrier }
                    }]),
                    _ => json!([4]),
                };
                Json(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
            }),
        );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        (addr, handle)
    }

    let (root_ap_addr, root_ap_task) = spawn_mock_ubus(
        "ap-root",
        "Example AP Pro",
        "02:00:00:00:00:11",
        "02:00:00:00:00:22",
        "02:00:00:00:00:12",
        true,
        "00:00:5e:00:53:01", // studio-mac from mock agent on 5 GHz
        "phy1-ap0",
        "test-ap-secret-1",
    )
    .await;

    let (sat_ap_addr, sat_ap_task) = spawn_mock_ubus(
        "ap-sat",
        "Example AP Mesh",
        "02:00:00:00:00:22",
        "02:00:00:00:00:11",
        "02:00:00:00:00:23",
        false,
        "00:00:5e:00:53:08", // smart-hub from mock agent on 2.4 GHz IoT
        "phy0-ap0",
        "test-ap-secret-2",
    )
    .await;

    let base = std::env::temp_dir().join(format!("opnsense_e2e_aps_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&base).unwrap();
    let db_path = base.join("opnsense.db");
    let server_key_path = base.join("server.key");
    let agent_key_path = base.join("agent.key");

    // Pre-generate agent keypair and pre-authorize it via allowed_agent_pubkeys
    let (agent_kp, _) = StaticKeypair::load_or_generate(&agent_key_path).unwrap();

    let server_cfg = ServerConfig {
        listen_addr: "127.0.0.1:0".to_string(),
        db_path: db_path.to_str().unwrap().to_string(),
        agent_token: String::new(),
        server_key_path: Some(server_key_path.to_str().unwrap().to_string()),
        allowed_agent_pubkeys: vec![agent_kp.pubkey_b64()],
        web_dir: "./web/dist".to_string(),
        web_origin: ORIGIN.to_string(),
        db_flush_interval_secs: 300,
    };
    if let Some(path) = server_cfg.resolved_key_path() {
        StaticKeypair::load_or_generate(&path).unwrap();
    }
    let state = create_state(&server_cfg).unwrap();
    let app = build_router(state.clone(), &server_cfg).unwrap();
    setup_administrator(&state.db, EMAIL, PASSWORD).unwrap();
    let session = admin_cookie(&app).await;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_app = app.clone();
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            server_app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
        )
        .await;
    });

    // Launch mock agent connected over Noise_IK
    let interfaces = parse_kv_list(DEFAULT_INTERFACE_MAP);
    let interface_map = interfaces.iter().cloned().collect();
    let agent_cfg = AgentConfig {
        server_url: format!("ws://{addr}/ws/agent"),
        token: String::new(),
        server_pubkey: state.server_keypair().unwrap().pubkey_b64(),
        key_path: agent_key_path.to_str().unwrap().to_string(),
        interfaces,
        interface_map,
        wan_probes: vec![],
        tick_interval_ms: 500,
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

    // Wait until agent connects and pushes devices
    for _ in 0..40 {
        let st = state.inner.read().await;
        if st.agent_connected && !st.devices.is_empty() {
            break;
        }
        drop(st);
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(state.inner.read().await.agent_connected);

    // 1. Verify graceful degradation of GET /api/topology with zero paired APs
    let topo_empty_resp = app
        .clone()
        .oneshot(operator_request(&session).uri("/api/topology").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(topo_empty_resp.status(), StatusCode::OK);
    let topo_empty: TopologyResponse = serde_json::from_slice(
        &topo_empty_resp.into_body().collect().await.unwrap().to_bytes(),
    )
    .unwrap();
    assert!(topo_empty.aps.is_empty());
    assert!(!topo_empty.clients.is_empty());
    assert!(topo_empty.clients.iter().all(|c| c.band == "wired" && c.ap_id.is_none()));

    // 2. Test POST /api/aps/test proxied over Noise_IK to opnsense-agent
    let test_req = TestApHttpRequest {
        ap_id: None,
        url: format!("http://{root_ap_addr}"),
        username: "opnos".into(),
        password: Some("test-ap-secret-1".into()),
    };
    let test_resp = app
        .clone()
        .oneshot(
            operator_request(&session)
                .method(Method::POST)
                .uri("/api/aps/test")
                .header("content-type", "application/json")
                .body(Body::from(serde_json::to_vec(&test_req).unwrap()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(test_resp.status(), StatusCode::OK);
    let test_res: TestApResult = serde_json::from_slice(
        &test_resp.into_body().collect().await.unwrap().to_bytes(),
    )
    .unwrap();
    assert!(test_res.ok, "expected ok TestApResult, got {:?}", test_res.error);
    assert_eq!(test_res.model.as_deref(), Some("Example AP Pro"));
    assert_eq!(test_res.firmware.as_deref(), Some("OpenWrt 25.12.7"));
    assert_eq!(test_res.client_count, 1);

    // 3. Create both Root AP and Satellite Mesh AP via POST /api/aps
    let create_root = CreateApRequest {
        name: "Living Room AP".into(),
        location: "Living Room".into(),
        url: format!("http://{root_ap_addr}"),
        username: "opnos".into(),
        password: "test-ap-secret-1".into(),
        uplink_mode: "auto".into(),
        enabled: true,
    };
    let resp_root = app
        .clone()
        .oneshot(
            operator_request(&session)
                .method(Method::POST)
                .uri("/api/aps")
                .header("content-type", "application/json")
                .body(Body::from(serde_json::to_vec(&create_root).unwrap()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_root.status(), StatusCode::CREATED);
    let root_bytes = resp_root.into_body().collect().await.unwrap().to_bytes();
    assert!(
        !String::from_utf8_lossy(&root_bytes).contains("test-ap-secret-1"),
        "API response must never return AP password"
    );
    let root_view: AccessPointView = serde_json::from_slice(&root_bytes).unwrap();

    // Verify encrypted password at rest in SQLite
    let db_rows = state.db.load_openwrt_aps().unwrap();
    assert_eq!(db_rows.len(), 1);
    assert!(db_rows[0].password_enc.starts_with("v1:"));
    assert!(!db_rows[0].password_enc.contains("test-ap-secret-1"));

    let create_sat = CreateApRequest {
        name: "Bedroom AP".into(),
        location: "Bedroom".into(),
        url: format!("http://{sat_ap_addr}"),
        username: "opnos".into(),
        password: "test-ap-secret-2".into(),
        uplink_mode: "auto".into(),
        enabled: true,
    };
    let resp_sat = app
        .clone()
        .oneshot(
            operator_request(&session)
                .method(Method::POST)
                .uri("/api/aps")
                .header("content-type", "application/json")
                .body(Body::from(serde_json::to_vec(&create_sat).unwrap()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_sat.status(), StatusCode::CREATED);
    let sat_view: AccessPointView = serde_json::from_slice(
        &resp_sat.into_body().collect().await.unwrap().to_bytes(),
    )
    .unwrap();

    // 4. Wait for Noise_IK SyncApConfigs -> agent poll -> ApTelemetry push back to server
    let mut both_online = false;
    for _ in 0..50 {
        let aps = state.list_aps().await;
        if aps.len() == 2 && aps.iter().all(|a| a.online) {
            both_online = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(both_online, "expected both APs to come online via Noise_IK agent polling");

    // 5. Verify GET /api/aps (mesh detection + zero passwords leaked)
    let list_resp = app
        .clone()
        .oneshot(operator_request(&session).uri("/api/aps").body(Body::empty()).unwrap())
        .await
        .unwrap();
    let list_bytes = list_resp.into_body().collect().await.unwrap().to_bytes();
    let list_str = String::from_utf8_lossy(&list_bytes);
    assert!(!list_str.contains("test-ap-secret-1"));
    assert!(!list_str.contains("test-ap-secret-2"));
    let list: AccessPointsResponse = serde_json::from_slice(&list_bytes).unwrap();
    let root_live = list.aps.iter().find(|a| a.id == root_view.id).unwrap();
    let sat_live = list.aps.iter().find(|a| a.id == sat_view.id).unwrap();
    assert_eq!(root_live.effective_uplink, "gateway");
    assert_eq!(sat_live.detected_uplink.as_deref(), Some(format!("ap:{}", root_view.id).as_str()));
    assert_eq!(sat_live.effective_uplink, format!("ap:{}", root_view.id));

    // 6. Verify PUT /api/aps/:id with blank password keeps stored encrypted password intact
    let orig_enc = state
        .db
        .load_openwrt_aps()
        .unwrap()
        .into_iter()
        .find(|r| r.id == root_view.id)
        .unwrap()
        .password_enc;
    let update_req = UpdateApRequest {
        name: "Living Room AP Pro".into(),
        location: "Main Floor".into(),
        url: format!("http://{root_ap_addr}"),
        username: "opnos".into(),
        password: Some("".into()),
        uplink_mode: "auto".into(),
        enabled: true,
    };
    let put_resp = app
        .clone()
        .oneshot(
            operator_request(&session)
                .method(Method::PUT)
                .uri(format!("/api/aps/{}", root_view.id))
                .header("content-type", "application/json")
                .body(Body::from(serde_json::to_vec(&update_req).unwrap()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(put_resp.status(), StatusCode::OK);
    let after_enc = state
        .db
        .load_openwrt_aps()
        .unwrap()
        .into_iter()
        .find(|r| r.id == root_view.id)
        .unwrap()
        .password_enc;
    assert_eq!(orig_enc, after_enc, "blank password on PUT must preserve stored ciphertext");

    // 7. Verify GET /api/topology merges OPNsense rates + OpenWrt stations by MAC + mesh hierarchy
    let topo_resp = app
        .clone()
        .oneshot(operator_request(&session).uri("/api/topology").body(Body::empty()).unwrap())
        .await
        .unwrap();
    let topo: TopologyResponse = serde_json::from_slice(
        &topo_resp.into_body().collect().await.unwrap().to_bytes(),
    )
    .unwrap();
    assert_eq!(topo.aps.len(), 2);
    let topo_root = topo.aps.iter().find(|a| a.id == root_view.id).unwrap();
    let topo_sat = topo.aps.iter().find(|a| a.id == sat_view.id).unwrap();
    assert_eq!(topo_root.parent_id, "gateway");
    assert!(!topo_root.is_mesh_backhaul);
    assert_eq!(topo_sat.parent_id, format!("ap:{}", root_view.id));
    assert!(topo_sat.is_mesh_backhaul);
    assert_eq!(topo_sat.mesh_rssi_dbm, Some(-58));

    // Check MAC-merged clients
    let studio = topo
        .clients
        .iter()
        .find(|c| c.mac == "00:00:5e:00:53:01")
        .unwrap();
    assert_eq!(studio.ap_id.as_deref(), Some(root_view.id.as_str()));
    assert_eq!(studio.band, "5g");
    assert_eq!(studio.ssid.as_deref(), Some("HomeLab"));
    assert_eq!(studio.rssi_dbm, Some(-52));
    assert_eq!(studio.phy_rate_mbps, Some(1200.9));

    let hub = topo
        .clients
        .iter()
        .find(|c| c.mac == "00:00:5e:00:53:08")
        .unwrap();
    assert_eq!(hub.ap_id.as_deref(), Some(sat_view.id.as_str()));
    assert_eq!(hub.band, "2.4g");
    assert_eq!(hub.network, "IoT");
    assert_eq!(hub.ssid.as_deref(), Some("HomeLab-IoT"));

    let nas = topo
        .clients
        .iter()
        .find(|c| c.mac == "00:00:5e:00:53:06")
        .unwrap();
    assert!(nas.ap_id.is_none());
    assert_eq!(nas.band, "wired");
    assert_eq!(nas.network, "NAS");

    // 8. Delete AP via DELETE /api/aps/:id
    let del_resp = app
        .clone()
        .oneshot(
            operator_request(&session)
                .method(Method::DELETE)
                .uri(format!("/api/aps/{}", sat_view.id))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(del_resp.status(), StatusCode::OK);
    assert_eq!(state.list_aps().await.len(), 1);

    let _ = shutdown_tx.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(3), agent_task).await;
    server_task.abort();
    root_ap_task.abort();
    sat_ap_task.abort();
    let _ = std::fs::remove_dir_all(&base);
}
