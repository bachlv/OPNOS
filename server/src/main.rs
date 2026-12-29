use opnsense_server::{build_router, create_state, ServerConfig};
use tokio::net::TcpListener;
use tracing::info;
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let config = ServerConfig::from_env();
    if config.agent_token.is_empty() {
        tracing::warn!("AGENT_TOKEN is unset; /ws/agent is running without authentication");
    }

    let state = create_state(&config).expect("failed to initialize SQLite database");
    let app = build_router(state, &config.web_dir);

    let listener = TcpListener::bind(&config.listen_addr)
        .await
        .expect("failed to bind LISTEN_ADDR");
    info!(
        listen = %config.listen_addr,
        db = %config.db_path,
        web_dir = %config.web_dir,
        "opnsense-server listening"
    );

    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .expect("server exited with error");
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sigterm) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sigterm.recv().await;
        } else {
            std::future::pending::<()>().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
    }
    info!("opnsense-server shutting down");
}
