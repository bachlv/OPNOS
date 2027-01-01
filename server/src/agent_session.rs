use std::borrow::Cow;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message, WebSocket};
use futures_util::{SinkExt, StreamExt};
use opnsense_shared::noise::{
    NoiseResponderHandshake, NOISE_PATTERN, WS_CLOSE_PENDING_ADOPTION, WS_REASON_PENDING_ADOPTION,
};
use opnsense_shared::{AgentEnvelope, ServerEnvelope};
use tokio::sync::{mpsc, watch};
use tracing::{info, warn};

use crate::state::AppState;

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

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

pub(super) async fn handle_agent_socket(
    state: Arc<AppState>,
    socket: WebSocket,
    remote_addr: Option<String>,
) {
    let conn_id = state.next_conn_id();
    let (mut tx, mut rx) = socket.split();
    let Some(keypair) = state.server_keypair() else {
        close_with_reason(&mut tx, 1013, "server_setup_required").await;
        return;
    };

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

    let responder = match NoiseResponderHandshake::new(keypair) {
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
    if !state
        .mark_agent_connected_noise(
            conn_id,
            agent_pubkey_b64.clone(),
            keypair.public_bytes(),
            &meta,
            cancel_tx,
            cmd_tx,
        )
        .await
    {
        close_with_reason(&mut tx, 1012, "server_key_changed").await;
        return;
    }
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
                                        state.record_device_presence(conn_id, &agent_pubkey_b64, &devices).await;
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
