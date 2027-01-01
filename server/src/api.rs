use std::net::SocketAddr;
use std::sync::Arc;

use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::{get, post, put};
use axum::{Extension, Json, Router};
use futures_util::{SinkExt, StreamExt};
use opnsense_shared::noise::NOISE_PATTERN;
use opnsense_shared::{
    AccessPointsResponse, AdoptAgentRequest, AllFlowsResponse, ClientDnsResponse,
    ClientFlowsResponse, ClientHistoryResponse, CreateApRequest, DevicesResponse, HealthResponse,
    HistoryResponse, PresenceResponse, RevokeAgentRequest, StatusResponse, TestApHttpRequest,
    TopologyResponse, TransportStatus, UpdateApRequest,
};
use serde::Deserialize;
use tracing::{info, warn};

use crate::agent_session::handle_agent_socket;
use crate::auth::AdminSession;
use crate::state::{now_unix_ms, AppState};

pub(super) fn public_routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/ws/agent", get(ws_agent_handler))
        .route("/healthz", get(|| async { StatusCode::OK }))
}

pub(super) fn operator_routes() -> Router<Arc<AppState>> {
    Router::new()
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
        .route("/api/timeline/presence", get(presence_handler))
        .route("/api/flows", get(all_flows_handler))
        .route("/api/aps", get(list_aps_handler).post(create_ap_handler))
        .route("/api/aps/test", post(test_ap_handler))
        .route(
            "/api/aps/:id",
            put(update_ap_handler).delete(delete_ap_handler),
        )
        .route("/api/topology", get(topology_handler))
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

async fn ws_live_handler(
    State(state): State<Arc<AppState>>,
    Extension(session): Extension<AdminSession>,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_live_socket(state, session, socket))
}

async fn handle_live_socket(state: Arc<AppState>, session: AdminSession, socket: WebSocket) {
    let (mut tx, mut rx) = socket.split();
    let mut sub = state.live_tx.subscribe();
    let mut session_changes = session.changes();
    let expiry = tokio::time::sleep(session.remaining());
    tokio::pin!(expiry);
    let recheck_period = std::time::Duration::from_secs(30);
    let mut recheck =
        tokio::time::interval_at(tokio::time::Instant::now() + recheck_period, recheck_period);

    let snapshot = state.snapshot_frame().await;
    if session.is_valid() {
        if let Ok(json) = serde_json::to_string(&snapshot) {
            if tx.send(Message::Text(json)).await.is_err() {
                return;
            }
        }

        loop {
            tokio::select! {
                biased;
                _ = &mut expiry => break,
                _ = session_changes.changed() => {
                    if !session.is_valid() {
                        break;
                    }
                }
                _ = recheck.tick() => {
                    if !session.is_valid() {
                        break;
                    }
                }
                incoming = rx.next() => match incoming {
                    Some(Ok(Message::Ping(p))) => {
                        if tx.send(Message::Pong(p)).await.is_err() {
                            return;
                        }
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return,
                    _ => {}
                },
                frame = sub.recv() => match frame {
                    Ok(frame) => {
                        if let Ok(json) = serde_json::to_string(&frame) {
                            if tx.send(Message::Text(json)).await.is_err() {
                                return;
                            }
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
                },
            }
        }
    }
    let _ = tx
        .send(Message::Close(Some(CloseFrame {
            code: 1008,
            reason: "Administrator session ended".into(),
        })))
        .await;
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

#[derive(Deserialize)]
struct PresenceQuery {
    mac: Option<String>,
    since: Option<i64>,
    before: Option<i64>,
}

async fn presence_handler(
    State(state): State<Arc<AppState>>,
    Query(query): Query<PresenceQuery>,
) -> Result<Json<PresenceResponse>, StatusCode> {
    let db = state.db.clone();
    let now = crate::state::now_unix_ms();
    tokio::task::spawn_blocking(move || {
        db.query_presence(query.mac.as_deref(), query.since, query.before, now)
    })
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    .map(Json)
    .map_err(|err| {
        warn!(error = %err, "could not read device presence");
        StatusCode::INTERNAL_SERVER_ERROR
    })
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
