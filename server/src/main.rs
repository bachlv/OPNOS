use std::net::SocketAddr;
use std::time::Duration;

use opnsense_server::db::Database;
use opnsense_server::{build_router, create_state, setup_administrator, ServerConfig};
use tokio::net::TcpListener;
use tokio::sync::watch;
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
    let args: Vec<_> = std::env::args().skip(1).collect();
    match args.as_slice() {
        [] => {}
        [admin, setup, email] if admin == "admin" && setup == "setup" => {
            if let Err(error) = configure_administrator(&config, email) {
                eprintln!("{error}");
                std::process::exit(1);
            }
            println!("Administrator account created.");
            return;
        }
        _ => {
            eprintln!("Usage: opnsense-server [admin setup EMAIL]");
            std::process::exit(2);
        }
    }
    if !config.agent_token.is_empty() {
        tracing::warn!(
            "AGENT_TOKEN is deprecated and ignored under Noise_IK mode; authorize agents via UI/API adoption or ALLOWED_AGENT_PUBKEYS"
        );
    }

    let state = create_state(&config).expect("failed to initialize opnsense-server state");
    let app = build_router(state.clone(), &config).expect("failed to configure console origin");

    let (flush_stop_tx, mut flush_stop_rx) = watch::channel(false);
    let flush_interval = Duration::from_secs(config.db_flush_interval_secs.max(1));
    let flush_state = state.clone();
    let flush_task = tokio::spawn(async move {
        let mut ticker = tokio::time::interval(flush_interval);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        ticker.tick().await;
        loop {
            tokio::select! {
                _ = ticker.tick() => {
                    flush_state.flush_to_db().await;
                }
                res = flush_stop_rx.changed() => {
                    if res.is_err() || *flush_stop_rx.borrow() {
                        break;
                    }
                }
            }
        }
    });

    let listener = TcpListener::bind(&config.listen_addr)
        .await
        .expect("failed to bind LISTEN_ADDR");
    info!(
        listen = %config.listen_addr,
        db = %config.db_path,
        web_dir = %config.web_dir,
        db_flush_interval_secs = config.db_flush_interval_secs,
        "opnsense-server listening"
    );

    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await
    .expect("server exited with error");

    let _ = flush_stop_tx.send(true);
    let _ = flush_task.await;

    state.finalize_rollup_bucket().await;
    let stats = state.flush_to_db().await;
    info!(
        rollups_flushed = stats.rollups_flushed,
        client_rollups_flushed = stats.client_rollups_flushed,
        devices_synced = stats.devices_synced,
        "final SQLite flush complete; exiting"
    );
}

fn configure_administrator(config: &ServerConfig, email: &str) -> Result<(), String> {
    if config.db_path == ":memory:" {
        return Err("Set DB_PATH to the server's persistent SQLite database.".into());
    }
    let password = rpassword::prompt_password("Administrator password: ")
        .map_err(|error| format!("Could not read password from the terminal: {error}"))?;
    let confirmation = rpassword::prompt_password("Confirm administrator password: ")
        .map_err(|error| format!("Could not read password confirmation: {error}"))?;
    if password != confirmation {
        return Err("Passwords do not match.".into());
    }
    let db = Database::open(&config.db_path)
        .map_err(|error| format!("Could not open the administrator database: {error}"))?;
    setup_administrator(&db, email, &password)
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
