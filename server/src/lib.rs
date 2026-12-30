pub mod db;
pub mod state;

use std::path::PathBuf;
use std::sync::Arc;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::get;
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use opnsense_shared::{
    AgentEnvelope, AllFlowsResponse, ClientDnsResponse, ClientFlowsResponse, ClientHistoryResponse,
    DevicesResponse, HealthResponse, HistoryResponse, StatusResponse,
};
use serde::Deserialize;
use tower_http::cors::CorsLayer;
use tower_http::services::{ServeDir, ServeFile};
use tracing::{info, warn};

use crate::db::Database;
use crate::state::{now_unix_ms, AppState};

pub const DEFAULT_DB_FLUSH_INTERVAL_SECS: u64 = 300;

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub listen_addr: String,
    pub db_path: String,
    pub agent_token: String,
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
        Self {
            listen_addr: std::env::var("LISTEN_ADDR")
                .unwrap_or_else(|_| "0.0.0.0:8090".to_string()),
            db_path: std::env::var("DB_PATH")
                .unwrap_or_else(|_| "/data/opnsense-os.db".to_string()),
            agent_token: std::env::var("AGENT_TOKEN").unwrap_or_default(),
            web_dir: std::env::var("WEB_DIR").unwrap_or_else(|_| "./web/dist".to_string()),
            db_flush_interval_secs,
        }
    }
}

pub fn build_router(state: Arc<AppState>, web_dir: &str) -> Router {
    let api = Router::new()
        .route("/ws/agent", get(ws_agent_handler))
        .route("/ws/live", get(ws_live_handler))
        .route("/api/healthz", get(healthz_handler))
        .route("/api/status", get(status_handler))
        .route("/api/history", get(history_handler))
        .route("/api/devices", get(devices_handler))
        .route("/api/devices/:mac/history", get(device_history_handler))
        .route("/api/devices/:mac/flows", get(device_flows_handler))
        .route("/api/devices/:mac/dns", get(device_dns_handler))
        .route("/api/flows", get(all_flows_handler))
        .with_state(state)
        .layer(CorsLayer::permissive());

    let index_html = PathBuf::from(web_dir).join("index.html");
    let static_service = ServeDir::new(web_dir).fallback(ServeFile::new(index_html));

    api.fallback_service(static_service)
}

pub fn create_state(config: &ServerConfig) -> Result<Arc<AppState>, rusqlite::Error> {
    let db = Database::open(&config.db_path)?;
    Ok(AppState::new(config.agent_token.clone(), db))
}

async fn ws_agent_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    if !state.token.is_empty() {
        let expected = format!("Bearer {}", state.token);
        let provided = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if provided != expected {
            warn!("rejected unauthorized /ws/agent connection");
            return (StatusCode::UNAUTHORIZED, "unauthorized").into_response();
        }
    }

    ws.on_upgrade(move |socket| handle_agent_socket(state, socket))
        .into_response()
}

async fn handle_agent_socket(state: Arc<AppState>, socket: WebSocket) {
    let conn_id = state.next_conn_id();
    info!(conn_id, "agent WebSocket connected");
    state.mark_agent_connected(conn_id).await;

    let (mut tx, mut rx) = socket.split();

    while let Some(msg) = rx.next().await {
        match msg {
            Ok(Message::Text(text)) => match serde_json::from_str::<AgentEnvelope>(&text) {
                Ok(AgentEnvelope::Hello(hello)) => {
                    info!(
                        hostname = %hello.hostname,
                        os = %hello.os_version,
                        cpu = %hello.cpu_model,
                        "received agent Hello"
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
                Err(err) => {
                    warn!(error = %err, "failed to parse AgentEnvelope");
                }
            },
            Ok(Message::Ping(payload)) => {
                if tx.send(Message::Pong(payload)).await.is_err() {
                    break;
                }
            }
            Ok(Message::Close(_)) => break,
            Err(err) => {
                warn!(conn_id, error = %err, "agent WebSocket error");
                break;
            }
            _ => {}
        }
    }

    state.mark_agent_disconnected(conn_id).await;
    info!(conn_id, "agent WebSocket disconnected");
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
    })
}

async fn status_handler(State(state): State<Arc<AppState>>) -> Json<StatusResponse> {
    let st = state.inner.read().await;
    let last_tick_age_ms = st
        .last_tick_received_ms
        .map(|ts| now_unix_ms().saturating_sub(ts).max(0));
    Json(StatusResponse {
        agent_connected: st.agent_connected,
        last_tick_age_ms,
        hello: st.hello.clone(),
        latest_tick: st.latest_tick.clone(),
    })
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
