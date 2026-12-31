pub mod db;
pub mod state;

use std::borrow::Cow;
use std::net::SocketAddr;
use std::path::{Path as FsPath, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::{get, post, put};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use opnsense_shared::noise::{
    NoiseResponderHandshake, StaticKeypair, NOISE_PATTERN, WS_CLOSE_PENDING_ADOPTION,
    WS_REASON_PENDING_ADOPTION,
};
use opnsense_shared::{
    AccessPointsResponse, AdoptAgentRequest, AgentEnvelope, AllFlowsResponse, ClientDnsResponse,
    ClientFlowsResponse, ClientHistoryResponse, CreateApRequest, DevicesResponse, HealthResponse,
    HistoryResponse, RevokeAgentRequest, ServerEnvelope, StatusResponse, TestApHttpRequest,
    TopologyResponse, TransportStatus, UpdateApRequest,
};
use serde::Deserialize;
use tokio::sync::{mpsc, watch};
use tower_http::cors::CorsLayer;
use tower_http::services::{ServeDir, ServeFile};
use tracing::{info, warn};

use crate::db::Database;
use crate::state::{now_unix_ms, AppState};

pub const DEFAULT_DB_FLUSH_INTERVAL_SECS: u64 = 300;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub listen_addr: String,
    pub db_path: String,
    /// Deprecated legacy plaintext bearer token; ignored under Noise_IK mode.
    pub agent_token: String,
    /// Path to persistent server static X25519 key (mode 0600).
    /// Defaults to `<dir_of_DB_PATH>/server.key`.
    pub server_key_path: Option<String>,
    /// Optional comma-separated list of pre-authorized agent X25519 pubkeys (Base64).
    pub allowed_agent_pubkeys: Vec<String>,
    pub web_dir: String,
    pub db_flush_interval_secs: u64,
}

impl ServerConfig {
    pub fn from_env() -> Self {
        let db_flush_interval_secs = std::env::var("DB_FLUSH_INTERVAL_SECS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|&v| v > 0)
            .unwrap_or(DEFAULT_DB_FLUSH_INTERVAL_SECS);
        let server_key_path = std::env::var("SERVER_KEY_PATH")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let allowed_agent_pubkeys = std::env::var("ALLOWED_AGENT_PUBKEYS")
            .ok()
            .map(|raw| parse_csv_keys(&raw))
            .unwrap_or_default();

        Self {
            listen_addr: std::env::var("LISTEN_ADDR")
                .unwrap_or_else(|_| "0.0.0.0:8090".to_string()),
            db_path: std::env::var("DB_PATH")
                .unwrap_or_else(|_| "/data/opnsense-os.db".to_string()),
            agent_token: std::env::var("AGENT_TOKEN").unwrap_or_default(),
            server_key_path,
            allowed_agent_pubkeys,
            web_dir: std::env::var("WEB_DIR").unwrap_or_else(|_| "./web/dist".to_string()),
            db_flush_interval_secs,
        }
    }

    pub fn resolved_key_path(&self) -> Option<PathBuf> {
        if let Some(ref custom) = self.server_key_path {
            return Some(PathBuf::from(custom));
        }
        if self.db_path == ":memory:" {
            return None;
        }
        let parent = FsPath::new(&self.db_path)
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| FsPath::new("."));
        Some(parent.join("server.key"))
    }
}

pub fn parse_csv_keys(raw: &str) -> Vec<String> {
    raw.split(',')
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .collect()
}

pub fn build_router(state: Arc<AppState>, web_dir: &str) -> Router {
    let api = Router::new()
        .route("/ws/agent", get(ws_agent_handler))
        .route("/ws/live", get(ws_live_handler))
        .route("/api/healthz", get(healthz_handler))
        .route("/api/status", get(status_handler))
        .route("/api/transport", get(transport_handler))
        .route("/api/agents/adopt", post(adopt_agent_handler))
        .route("/api/agents/revoke", post(revoke_agent_handler))
        .route("/api/agents/dismiss-pending", post(dismiss_pending_handler))
        .route("/api/history", get(history_handler))
        .route("/api/devices", get(devices_handler))
        .route("/api/devices/:mac/history", get(device_history_handler))
        .route("/api/devices/:mac/flows", get(device_flows_handler))
        .route("/api/devices/:mac/dns", get(device_dns_handler))
        .route("/api/flows", get(all_flows_handler))
        .route("/api/aps", get(list_aps_handler).post(create_ap_handler))
        .route("/api/aps/test", post(test_ap_handler))
        .route(
            "/api/aps/:id",
            put(update_ap_handler).delete(delete_ap_handler),
        )
        .route("/api/topology", get(topology_handler))
        .with_state(state)
        .layer(CorsLayer::permissive());

    let index_html = PathBuf::from(web_dir).join("index.html");
    let static_service = ServeDir::new(web_dir).fallback(ServeFile::new(index_html));

    api.fallback_service(static_service)
}

pub fn create_state(config: &ServerConfig) -> Result<Arc<AppState>, String> {
    let db = Database::open(&config.db_path)
        .map_err(|e| format!("failed to open SQLite database {}: {e}", config.db_path))?;

    let (server_keypair, generated, key_desc) = match config.resolved_key_path() {
        Some(path) => {
            let (kp, created) = StaticKeypair::load_or_generate(&path)
                .map_err(|e| format!("failed to load/generate server key {}: {e}", path.display()))?;
            (kp, created, path.display().to_string())
        }
        None => {
            let kp = StaticKeypair::generate()
                .map_err(|e| format!("failed to generate ephemeral server key: {e}"))?;
            (kp, true, ":memory:".to_string())
        }
    };

    info!(
        protocol = NOISE_PATTERN,
        key_path = %key_desc,
        generated,
        server_pubkey = %server_keypair.pubkey_b64(),
        server_fingerprint = %server_keypair.fingerprint(),
        "initialized Noise_IK server static identity"
    );

    Ok(AppState::new_with_noise(
        config.agent_token.clone(),
        db,
        server_keypair,
        config.allowed_agent_pubkeys.clone(),
    ))
}

async fn ws_agent_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    peer: Option<ConnectInfo<SocketAddr>>,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    if headers.contains_key(header::AUTHORIZATION) {
        warn!("received legacy Authorization header on /ws/agent; ignoring under Noise_IK mode");
    }

    let remote_addr = headers
        .get("x-forwarded-for")
        .or_else(|| headers.get("x-real-ip"))
        .and_then(|v| v.to_str().ok())
        .map(|s| s.split(',').next().unwrap_or(s).trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| peer.map(|ConnectInfo(addr)| addr.ip().to_string()));

    ws.on_upgrade(move |socket| handle_agent_socket(state, socket, remote_addr))
        .into_response()
}

async fn close_with_reason(
    tx: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    code: u16,
    reason: &'static str,
) {
    let _ = tx
        .send(Message::Close(Some(CloseFrame {
            code,
            reason: Cow::Borrowed(reason),
        })))
        .await;
    let _ = tx.close().await;
}

async fn handle_agent_socket(
    state: Arc<AppState>,
    socket: WebSocket,
    remote_addr: Option<String>,
) {
    let conn_id = state.next_conn_id();
    let (mut tx, mut rx) = socket.split();

    // --- Phase 1: Noise_IK msg 1 (`-> e, es, s, ss`) over WebSocket Binary frame ---
    let msg1 = match tokio::time::timeout(HANDSHAKE_TIMEOUT, rx.next()).await {
        Ok(Some(Ok(Message::Binary(bytes)))) => bytes,
        Ok(Some(Ok(Message::Text(_)))) => {
            warn!(
                conn_id,
                "rejected plaintext Text frame on /ws/agent (Noise_IK Binary handshake required)"
            );
            close_with_reason(&mut tx, 1008, "noise_required").await;
            return;
        }
        Ok(Some(Ok(Message::Close(_)))) | Ok(None) => return,
        Ok(Some(Err(err))) => {
            warn!(conn_id, error = %err, "agent WebSocket error during handshake");
            return;
        }
        Ok(Some(Ok(_))) => {
            warn!(conn_id, "unexpected WebSocket frame before Noise_IK msg1");
            close_with_reason(&mut tx, 1008, "noise_required").await;
            return;
        }
        Err(_) => {
            warn!(conn_id, "timed out waiting for Noise_IK handshake msg1");
            close_with_reason(&mut tx, 1008, "handshake_timeout").await;
            return;
        }
    };

    let responder = match NoiseResponderHandshake::new(&state.server_keypair) {
        Ok(r) => r,
        Err(err) => {
            warn!(conn_id, error = %err, "failed to initialize Noise_IK responder");
            close_with_reason(&mut tx, 1011, "server_error").await;
            return;
        }
    };

    let pending = match responder.read_msg1(&msg1) {
        Ok(p) => p,
        Err(err) => {
            warn!(
                conn_id,
                error = %err,
                "rejected Noise_IK msg1 (wrong server_pubkey or tampered handshake)"
            );
            close_with_reason(&mut tx, 1008, "handshake_failed").await;
            return;
        }
    };

    let agent_pubkey_b64 = pending.remote_pubkey_b64();
    let agent_fp = pending.remote_fingerprint();
    let meta = pending.meta().clone();

    // --- Phase 2: UniFi-style Agent Adoption / Allowlist Enforcement ---
    if !state.is_agent_authorized(&agent_pubkey_b64).await {
        warn!(
            conn_id,
            agent_fingerprint = %agent_fp,
            agent_pubkey = %agent_pubkey_b64,
            hostname = ?meta.hostname,
            "unadopted agent completed Noise_IK msg1; recorded as pending adoption"
        );
        state
            .record_pending_agent(agent_pubkey_b64, agent_fp, &meta, remote_addr)
            .await;
        close_with_reason(
            &mut tx,
            WS_CLOSE_PENDING_ADOPTION,
            WS_REASON_PENDING_ADOPTION,
        )
        .await;
        return;
    }

    // --- Phase 3: Complete Noise_IK msg 2 (`<- e, ee, se`) and enter encrypted transport ---
    let (msg2, mut transport) = match pending.accept_and_write_msg2() {
        Ok(pair) => pair,
        Err(err) => {
            warn!(conn_id, error = %err, "failed to build Noise_IK msg2");
            close_with_reason(&mut tx, 1011, "handshake_failed").await;
            return;
        }
    };

    if tx.send(Message::Binary(msg2)).await.is_err() {
        warn!(conn_id, "failed to send Noise_IK msg2 to agent");
        return;
    }

    let (cancel_tx, mut cancel_rx) = watch::channel(false);
    let (cmd_tx, mut cmd_rx) = mpsc::channel::<ServerEnvelope>(64);
    state
        .mark_agent_connected_noise(conn_id, agent_pubkey_b64.clone(), &meta, cancel_tx, cmd_tx)
        .await;
    info!(
        conn_id,
        protocol = NOISE_PATTERN,
        agent_fingerprint = %agent_fp,
        hostname = ?meta.hostname,
        "agent Noise_IK handshake complete; encrypted transport active"
    );

    // Push active OpenWrt AP configs immediately over encrypted Noise_IK channel when configured
    {
        let active_aps = state.active_ap_configs_for_agent().await;
        if !active_aps.is_empty() {
            if let Ok(plain) =
                serde_json::to_vec(&ServerEnvelope::SyncApConfigs { aps: active_aps })
            {
                if let Ok(frames) = transport.encrypt_message(&plain) {
                    for frame in frames {
                        if tx.send(Message::Binary(frame)).await.is_err() {
                            state.mark_agent_disconnected(conn_id).await;
                            return;
                        }
                    }
                }
            }
        }
    }

    // --- Phase 4: Encrypted Bidirectional Chunked Binary Transport Loop ---
    loop {
        tokio::select! {
            changed = cancel_rx.changed() => {
                if changed.is_err() || *cancel_rx.borrow() {
                    info!(conn_id, agent_fingerprint = %agent_fp, "closing agent session (revoked or superseded)");
                    close_with_reason(&mut tx, 4401, "session_closed").await;
                    break;
                }
            }
            Some(cmd) = cmd_rx.recv() => {
                match serde_json::to_vec(&cmd) {
                    Ok(plaintext) => match transport.encrypt_message(&plaintext) {
                        Ok(frames) => {
                            let mut failed = false;
                            for frame in frames {
                                if tx.send(Message::Binary(frame)).await.is_err() {
                                    failed = true;
                                    break;
                                }
                            }
                            if failed {
                                break;
                            }
                        }
                        Err(err) => {
                            warn!(conn_id, error = %err, "failed to encrypt ServerEnvelope");
                            break;
                        }
                    },
                    Err(err) => {
                        warn!(conn_id, error = %err, "failed to serialize ServerEnvelope");
                    }
                }
            }
            incoming = rx.next() => {
                match incoming {
                    Some(Ok(Message::Binary(ciphertext))) => {
                        match transport.decrypt_frame(&ciphertext) {
                            Ok(Some(plaintext)) => {
                                match serde_json::from_slice::<AgentEnvelope>(&plaintext) {
                                    Ok(AgentEnvelope::Hello(hello)) => {
                                        info!(
                                            conn_id,
                                            agent_fingerprint = %agent_fp,
                                            hostname = %hello.hostname,
                                            os = %hello.os_version,
                                            cpu = %hello.cpu_model,
                                            "received encrypted agent Hello"
                                        );
                                        state.handle_hello(hello).await;
                                    }
                                    Ok(AgentEnvelope::Tick(tick)) => {
                                        state.handle_tick(tick).await;
                                    }
                                    Ok(AgentEnvelope::Devices(devices)) => {
                                        state.handle_devices(devices).await;
                                    }
                                    Ok(AgentEnvelope::ClientTraffic(traffic)) => {
                                        state.handle_client_traffic(traffic).await;
                                    }
                                    Ok(AgentEnvelope::ClientFlows { flows }) => {
                                        state.handle_client_flows(flows).await;
                                    }
                                    Ok(AgentEnvelope::DnsEvents { events }) => {
                                        state.handle_dns_events(events).await;
                                    }
                                    Ok(AgentEnvelope::ApTelemetry(ap_telemetry)) => {
                                        state.handle_ap_telemetry(ap_telemetry).await;
                                    }
                                    Ok(AgentEnvelope::TestApResponse(resp)) => {
                                        state.handle_test_ap_response(resp).await;
                                    }
                                    Err(err) => {
                                        warn!(conn_id, error = %err, "failed to parse decrypted AgentEnvelope");
                                    }
                                }
                            }
                            Ok(None) => {
                                // Valid non-final chunk buffered cleanly
                            }
                            Err(err) => {
                                warn!(
                                    conn_id,
                                    agent_fingerprint = %agent_fp,
                                    error = %err,
                                    "Noise transport decrypt/framing error; closing connection"
                                );
                                close_with_reason(&mut tx, 1008, "decrypt_failed").await;
                                break;
                            }
                        }
                    }
                    Some(Ok(Message::Text(_))) => {
                        warn!(
                            conn_id,
                            agent_fingerprint = %agent_fp,
                            "rejected unencrypted Text frame during Noise_IK session; closing connection"
                        );
                        close_with_reason(&mut tx, 1008, "plaintext_rejected").await;
                        break;
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        if tx.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Pong(_))) => {}
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Err(err)) => {
                        warn!(conn_id, error = %err, "agent WebSocket error");
                        break;
                    }
                }
            }
        }
    }

    state.mark_agent_disconnected(conn_id).await;
    info!(conn_id, agent_fingerprint = %agent_fp, "agent WebSocket disconnected");
}

async fn ws_live_handler(
    State(state): State<Arc<AppState>>,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_live_socket(state, socket))
}

async fn handle_live_socket(state: Arc<AppState>, socket: WebSocket) {
    let (mut tx, mut rx) = socket.split();
    let mut sub = state.live_tx.subscribe();

    let snapshot = state.snapshot_frame().await;
    if let Ok(json) = serde_json::to_string(&snapshot) {
        if tx.send(Message::Text(json)).await.is_err() {
            return;
        }
    }

    loop {
        tokio::select! {
            frame = sub.recv() => {
                match frame {
                    Ok(frame) => {
                        if let Ok(json) = serde_json::to_string(&frame) {
                            if tx.send(Message::Text(json)).await.is_err() {
                                break;
                            }
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        continue;
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                        break;
                    }
                }
            }
            incoming = rx.next() => {
                match incoming {
                    Some(Ok(Message::Ping(p))) => {
                        if tx.send(Message::Pong(p)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Err(_)) => break,
                    _ => {}
                }
            }
        }
    }
}

async fn healthz_handler(State(state): State<Arc<AppState>>) -> Json<HealthResponse> {
    let st = state.inner.read().await;
    let last_tick_age_ms = st
        .last_tick_received_ms
        .map(|ts| now_unix_ms().saturating_sub(ts).max(0));
    Json(HealthResponse {
        ok: true,
        agent_connected: st.agent_connected,
        last_tick_age_ms,
        transport_protocol: Some(NOISE_PATTERN.to_string()),
    })
}

async fn status_handler(State(state): State<Arc<AppState>>) -> Json<StatusResponse> {
    let transport = state.transport_status().await;
    let st = state.inner.read().await;
    let last_tick_age_ms = st
        .last_tick_received_ms
        .map(|ts| now_unix_ms().saturating_sub(ts).max(0));
    Json(StatusResponse {
        agent_connected: st.agent_connected,
        last_tick_age_ms,
        hello: st.hello.clone(),
        latest_tick: st.latest_tick.clone(),
        transport: Some(transport),
    })
}

async fn transport_handler(State(state): State<Arc<AppState>>) -> Json<TransportStatus> {
    Json(state.transport_status().await)
}

async fn adopt_agent_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<AdoptAgentRequest>,
) -> impl IntoResponse {
    match state.adopt_agent(&req.pubkey, req.hostname).await {
        Ok(status) => {
            info!(
                pubkey = %req.pubkey.trim(),
                "adopted agent public key for Noise_IK transport"
            );
            (StatusCode::OK, Json(status)).into_response()
        }
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err })),
        )
            .into_response(),
    }
}

async fn revoke_agent_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<RevokeAgentRequest>,
) -> impl IntoResponse {
    match state.revoke_agent(&req.pubkey).await {
        Ok(status) => {
            info!(
                pubkey = %req.pubkey.trim(),
                "revoked adopted agent public key"
            );
            (StatusCode::OK, Json(status)).into_response()
        }
        Err(err) if err.starts_with("env_managed:") => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": err })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err })),
        )
            .into_response(),
    }
}

async fn dismiss_pending_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<RevokeAgentRequest>,
) -> Json<TransportStatus> {
    Json(state.dismiss_pending_agent(&req.pubkey).await)
}

#[derive(Deserialize)]
struct HistoryQuery {
    range: Option<String>,
}

async fn history_handler(
    State(state): State<Arc<AppState>>,
    Query(query): Query<HistoryQuery>,
) -> Json<HistoryResponse> {
    let requested = query.range.as_deref().unwrap_or("2m");
    let (range, resolution_secs, points) = state.query_history(requested).await;
    Json(HistoryResponse {
        range,
        resolution_secs,
        points,
    })
}

async fn devices_handler(State(state): State<Arc<AppState>>) -> Json<DevicesResponse> {
    let (ts_unix_ms, devices) = state.enriched_devices().await;
    Json(DevicesResponse {
        ts_unix_ms,
        devices,
    })
}

async fn device_history_handler(
    State(state): State<Arc<AppState>>,
    Path(mac): Path<String>,
    Query(query): Query<HistoryQuery>,
) -> Json<ClientHistoryResponse> {
    let requested = query.range.as_deref().unwrap_or("1h");
    Json(state.query_client_history(&mac, requested).await)
}

async fn device_flows_handler(
    State(state): State<Arc<AppState>>,
    Path(mac): Path<String>,
) -> Json<ClientFlowsResponse> {
    let (mac, flows) = state.get_client_flows(&mac).await;
    Json(ClientFlowsResponse { mac, flows })
}

#[derive(Deserialize)]
struct DnsQueryParams {
    limit: Option<usize>,
}

async fn device_dns_handler(
    State(state): State<Arc<AppState>>,
    Path(mac): Path<String>,
    Query(query): Query<DnsQueryParams>,
) -> Json<ClientDnsResponse> {
    let limit = query.limit.unwrap_or(200);
    let (mac, events) = state.get_client_dns(&mac, limit).await;
    Json(ClientDnsResponse { mac, events })
}

async fn all_flows_handler(State(state): State<Arc<AppState>>) -> Json<AllFlowsResponse> {
    let flows = state.get_all_flows().await;
    Json(AllFlowsResponse { flows })
}

async fn list_aps_handler(State(state): State<Arc<AppState>>) -> Json<AccessPointsResponse> {
    let aps = state.list_aps().await;
    Json(AccessPointsResponse { aps })
}

async fn create_ap_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CreateApRequest>,
) -> impl IntoResponse {
    match state.create_ap(req).await {
        Ok(ap) => (StatusCode::CREATED, Json(ap)).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err })),
        )
            .into_response(),
    }
}

async fn update_ap_handler(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(req): Json<UpdateApRequest>,
) -> impl IntoResponse {
    match state.update_ap(&id, req).await {
        Ok(Some(ap)) => (StatusCode::OK, Json(ap)).into_response(),
        Ok(None) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "access point not found" })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err })),
        )
            .into_response(),
    }
}

async fn delete_ap_handler(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    match state.delete_ap(&id).await {
        Ok(true) => (StatusCode::OK, Json(serde_json::json!({ "deleted": true }))).into_response(),
        Ok(false) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "access point not found" })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err })),
        )
            .into_response(),
    }
}

async fn test_ap_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<TestApHttpRequest>,
) -> impl IntoResponse {
    match state.test_ap(req).await {
        Ok(result) => (StatusCode::OK, Json(result)).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err })),
        )
            .into_response(),
    }
}

async fn topology_handler(State(state): State<Arc<AppState>>) -> Json<TopologyResponse> {
    Json(state.build_topology().await)
}
