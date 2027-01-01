mod common;

use axum::body::Body;
use axum::http::{header, Method, Request, StatusCode};
use axum::Router;
use http_body_util::BodyExt;
use opnos_server::db::{Database, OpenWrtApRow};
use opnos_server::{
    build_router, create_state, issue_bootstrap_token, setup_administrator, ServerConfig,
};
use opnos_shared::crypto::{decrypt_secret, encrypt_secret};
use opnos_shared::noise::StaticKeypair;
use tokio::net::TcpListener;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Error};
use tower::ServiceExt;

use common::{
    admin_cookie, browser_setup, browser_setup_with_password, log_in, log_out, operator_request,
    EMAIL, ORIGIN, PASSWORD,
};

fn bootstrap_config(base: &std::path::Path) -> ServerConfig {
    std::fs::create_dir_all(base).unwrap();
    ServerConfig {
        listen_addr: "127.0.0.1:0".into(),
        db_path: base.join("opnsense.db").to_str().unwrap().into(),
        agent_token: String::new(),
        server_key_path: None,
        allowed_agent_pubkeys: vec![],
        web_dir: "./web/dist".into(),
        web_origin: ORIGIN.into(),
        db_flush_interval_secs: 300,
    }
}

#[tokio::test]
async fn browser_setup_password_minimum_is_eight_characters() {
    let temp = tempfile::tempdir().unwrap();
    for password in ["test-pwd", "test-pass11", PASSWORD] {
        let config = bootstrap_config(&temp.path().join(password));
        let db = Database::open(&config.db_path).unwrap();
        let app = build_router(create_state(&config).unwrap(), &config).unwrap();
        let token = issue_bootstrap_token(&db).unwrap();

        for too_short in ["test-pw", "🟢🟢🟢🟢🟢🟢🟢"] {
            let response =
                browser_setup_with_password(&app, ORIGIN, &token, EMAIL, "generate", too_short)
                    .await;
            assert_eq!(response.status(), StatusCode::BAD_REQUEST);
            let body = response.into_body().collect().await.unwrap().to_bytes();
            let error: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(
                error["error"],
                "Use a password with at least 8 characters and at most 1024 bytes."
            );
        }
        assert_eq!(session_status(&app, None).await, "setup_required");
        assert!(!config.resolved_key_path().unwrap().exists());

        let response =
            browser_setup_with_password(&app, ORIGIN, &token, EMAIL, "generate", password).await;
        assert!(response.status().is_success());
        assert_eq!(
            log_in(&app, EMAIL, password, ORIGIN).await.status(),
            StatusCode::NO_CONTENT
        );
    }
}

#[tokio::test]
async fn password_change_requires_current_password_and_revokes_all_sessions() {
    let temp = tempfile::tempdir().unwrap();
    let config = bootstrap_config(temp.path());
    let state = create_state(&config).unwrap();
    setup_administrator(&state.db, "Owner@Example.com", PASSWORD).unwrap();
    let first = build_router(state, &config).unwrap();
    let second = build_router(create_state(&config).unwrap(), &config).unwrap();

    let account = Request::get("/api/auth/account")
        .body(Body::empty())
        .unwrap();
    assert_eq!(
        request_status(&first, account).await,
        StatusCode::UNAUTHORIZED
    );
    let session_for = |response: axum::response::Response| {
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        response.headers()[header::SET_COOKIE]
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_owned()
    };
    let session_one = session_for(log_in(&first, "owner@example.com", PASSWORD, ORIGIN).await);
    let session_two = session_for(log_in(&first, "owner@example.com", PASSWORD, ORIGIN).await);
    let response = first
        .clone()
        .oneshot(
            operator_request(&session_one)
                .method(Method::GET)
                .uri("/api/auth/account")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let account: serde_json::Value =
        serde_json::from_slice(&response.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(account, serde_json::json!({"login":"owner@example.com"}));

    let change = |session: &str, origin: &str, current: &str, new: &str| {
        Request::post("/api/auth/password")
            .header(header::COOKIE, session)
            .header(header::ORIGIN, origin)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                serde_json::json!({"current_password":current,"new_password":new}).to_string(),
            ))
            .unwrap()
    };
    assert_eq!(
        request_status(&first, change("", ORIGIN, PASSWORD, "test-pwd")).await,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        request_status(
            &first,
            change(&session_one, "https://example.com", PASSWORD, "test-pwd")
        )
        .await,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        request_status(&first, change(&session_one, ORIGIN, PASSWORD, "test-pw")).await,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        request_status(
            &first,
            change(&session_one, ORIGIN, "wrong-test-password", "test-pwd")
        )
        .await,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        session_status(&first, Some(&session_one)).await,
        "authenticated"
    );

    let (one, two) = tokio::join!(
        first
            .clone()
            .oneshot(change(&session_one, ORIGIN, PASSWORD, "test-pwd")),
        second
            .clone()
            .oneshot(change(&session_two, ORIGIN, PASSWORD, "test-pass11")),
    );
    let one = one.unwrap();
    let two = two.unwrap();
    let winner = match (one.status(), two.status()) {
        (StatusCode::NO_CONTENT, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) => {
            assert!(one.headers()[header::SET_COOKIE]
                .to_str()
                .unwrap()
                .contains("Max-Age=0"));
            "test-pwd"
        }
        (StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN, StatusCode::NO_CONTENT) => {
            assert!(two.headers()[header::SET_COOKIE]
                .to_str()
                .unwrap()
                .contains("Max-Age=0"));
            "test-pass11"
        }
        other => panic!("unexpected concurrent change result: {other:?}"),
    };
    assert_eq!(
        session_status(&first, Some(&session_one)).await,
        "signed_out"
    );
    assert_eq!(
        session_status(&second, Some(&session_two)).await,
        "signed_out"
    );
    assert_eq!(
        log_in(&first, "owner@example.com", PASSWORD, ORIGIN)
            .await
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        log_in(&second, "owner@example.com", winner, ORIGIN)
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
}

#[tokio::test]
async fn browser_bootstrap_is_single_use_across_server_instances() {
    let base = std::env::temp_dir().join(format!("opnsense_bootstrap_{}", std::process::id()));
    let config = bootstrap_config(&base);
    let path = config.resolved_key_path().unwrap();
    let first = build_router(create_state(&config).unwrap(), &config).unwrap();
    assert!(!path.exists());
    assert_setup_key_status(&first, false).await;
    assert!(!path.exists());

    let owner = Database::open(&config.db_path).unwrap();
    let expired = issue_bootstrap_token(&owner).unwrap();
    let db = rusqlite::Connection::open(&config.db_path).unwrap();
    db.execute("UPDATE admin_bootstrap SET expires_at_ms = 0", [])
        .unwrap();
    assert_eq!(
        browser_setup(&first, ORIGIN, &expired, "owner", "generate")
            .await
            .status(),
        StatusCode::UNAUTHORIZED
    );
    let stale = issue_bootstrap_token(&owner).unwrap();
    let token = issue_bootstrap_token(&owner).unwrap();
    let after_restart = build_router(create_state(&config).unwrap(), &config).unwrap();

    assert_eq!(
        browser_setup(&first, ORIGIN, &stale, "owner", "generate")
            .await
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        browser_setup(&first, "https://example.com", &token, "owner", "generate")
            .await
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        browser_setup(&first, ORIGIN, &token, "owner", "reuse")
            .await
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert!(!path.exists());

    let (left, right) = tokio::join!(
        browser_setup(&first, ORIGIN, &token, "first-owner", "generate"),
        browser_setup(&after_restart, ORIGIN, &token, "second-owner", "generate"),
    );
    let (created, login, rejected) = if left.status() == StatusCode::CREATED {
        (left, "first-owner", right)
    } else {
        (right, "second-owner", left)
    };
    assert_eq!(created.status(), StatusCode::CREATED);
    assert_eq!(created.headers()[header::CACHE_CONTROL], "no-store");
    assert_eq!(rejected.status(), StatusCode::CONFLICT);
    let identity: serde_json::Value =
        serde_json::from_slice(&created.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let keypair = StaticKeypair::load(&path).unwrap();
    assert_eq!(identity["server_pubkey"], keypair.pubkey_b64());
    assert_eq!(identity["server_fingerprint"], keypair.fingerprint());
    assert_eq!(identity.as_object().unwrap().len(), 2);
    assert_eq!(
        db.query_row("SELECT count(*) FROM admin_bootstrap", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0
    );

    let restarted = build_router(create_state(&config).unwrap(), &config).unwrap();
    let setup_status = Request::get("/api/auth/setup").body(Body::empty()).unwrap();
    assert_eq!(
        request_status(&restarted, setup_status).await,
        StatusCode::CONFLICT
    );
    assert_eq!(
        browser_setup(&restarted, ORIGIN, &token, "replacement", "generate")
            .await
            .status(),
        StatusCode::CONFLICT
    );
    assert!(issue_bootstrap_token(&owner).is_err());
    assert_eq!(
        log_in(&restarted, &login.to_uppercase(), PASSWORD, ORIGIN)
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        StaticKeypair::load(&path).unwrap().public_bytes(),
        keypair.public_bytes()
    );
    std::fs::remove_dir_all(base).unwrap();
}

#[tokio::test]
async fn browser_bootstrap_reuses_an_adopted_installations_identity() {
    let base =
        std::env::temp_dir().join(format!("opnsense_bootstrap_reuse_{}", std::process::id()));
    let config = bootstrap_config(&base);
    let path = config.resolved_key_path().unwrap();
    let (keypair, _) = StaticKeypair::load_or_generate(&path).unwrap();
    let original_key_file = std::fs::read(&path).unwrap();
    let state = create_state(&config).unwrap();
    let agent = StaticKeypair::generate().unwrap();
    state
        .adopt_agent(&agent.pubkey_b64(), Some("test-agent".into()))
        .await
        .unwrap();
    let token = issue_bootstrap_token(&state.db).unwrap();
    let app = build_router(state, &config).unwrap();
    assert_setup_key_status(&app, true).await;
    let response = browser_setup(&app, ORIGIN, &token, EMAIL, "reuse").await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let identity: serde_json::Value =
        serde_json::from_slice(&response.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(identity["server_pubkey"], keypair.pubkey_b64());
    assert_eq!(std::fs::read(&path).unwrap(), original_key_file);
    let restarted = create_state(&config).unwrap();
    assert!(restarted.is_agent_authorized(&agent.pubkey_b64()).await);
    let app = build_router(restarted, &config).unwrap();
    assert!(!admin_cookie(&app).await.is_empty());
    std::fs::remove_dir_all(base).unwrap();
}

async fn assert_setup_key_status(app: &Router, has_server_key: bool) {
    let request = Request::get("/api/auth/setup").body(Body::empty()).unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let body: serde_json::Value =
        serde_json::from_slice(&response.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(
        body,
        serde_json::json!({ "has_server_key": has_server_key })
    );
}

#[tokio::test]
async fn key_replacement_keeps_saved_ap_credentials_and_recovers_from_migration_failure() {
    let base =
        std::env::temp_dir().join(format!("opnsense_key_replacement_{}", std::process::id()));
    let config = bootstrap_config(&base);
    let path = config.resolved_key_path().unwrap();
    let (old, _) = StaticKeypair::load_or_generate(&path).unwrap();
    let db = Database::open(&config.db_path).unwrap();
    let password = "replace-with-test-ap-password";
    let mut row = OpenWrtApRow {
        id: "test-ap".into(),
        name: "Test AP".into(),
        location: String::new(),
        url: "https://ap.example.com".into(),
        username: "admin".into(),
        password_enc: "invalid-placeholder".into(),
        uplink_mode: "auto".into(),
        enabled: true,
        created_at: 0,
        updated_at: 0,
    };
    db.insert_openwrt_ap(&row).unwrap();
    let state = create_state(&config).unwrap();
    let app = build_router(state.clone(), &config).unwrap();
    let token = issue_bootstrap_token(&db).unwrap();

    let rejected = browser_setup(&app, ORIGIN, "invalid-placeholder", EMAIL, "replace").await;
    assert_eq!(rejected.status(), StatusCode::UNAUTHORIZED);
    assert!(!base.join("server.key.replacement").exists());
    let failed = browser_setup(&app, ORIGIN, &token, EMAIL, "replace").await;
    assert_eq!(failed.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(session_status(&app, None).await, "setup_required");
    assert_eq!(
        state.server_keypair().unwrap().public_bytes(),
        old.public_bytes()
    );
    assert_eq!(
        create_state(&config)
            .unwrap()
            .server_keypair()
            .unwrap()
            .public_bytes(),
        old.public_bytes()
    );
    assert_eq!(db.load_openwrt_aps().unwrap(), vec![row.clone()]);

    row.password_enc = encrypt_secret(old.private_bytes(), password).unwrap();
    db.update_openwrt_ap(&row).unwrap();
    let state = create_state(&config).unwrap();
    let app = build_router(state.clone(), &config).unwrap();
    let result = browser_setup(&app, ORIGIN, &token, EMAIL, "replace").await;
    assert_eq!(result.status(), StatusCode::CREATED);
    let public: serde_json::Value =
        serde_json::from_slice(&result.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let replacement = state.server_keypair().unwrap();
    assert_ne!(replacement.public_bytes(), old.public_bytes());
    assert_eq!(public["server_pubkey"], replacement.pubkey_b64());
    assert_eq!(
        state.active_ap_configs_for_agent().await[0].password,
        password
    );
    let saved = db.load_openwrt_aps().unwrap().remove(0);
    assert_ne!(saved.password_enc, row.password_enc);
    assert_eq!(
        decrypt_secret(replacement.private_bytes(), &saved.password_enc).unwrap(),
        password
    );
    assert_eq!(
        StaticKeypair::load(&path).unwrap().public_bytes(),
        old.public_bytes()
    );
    let restarted = create_state(&config).unwrap();
    assert_eq!(
        restarted.server_keypair().unwrap().public_bytes(),
        replacement.public_bytes()
    );
    assert_eq!(
        restarted.active_ap_configs_for_agent().await[0].password,
        password
    );
    std::fs::remove_dir_all(base).unwrap();
}

async fn request_status(app: &Router, request: Request<Body>) -> StatusCode {
    let response = app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    response.status()
}

async fn session_status(app: &Router, session: Option<&str>) -> String {
    let mut request = Request::get("/api/auth/session");
    if let Some(cookie) = session {
        request = request.header(header::COOKIE, cookie);
    }
    let response = app
        .clone()
        .oneshot(request.body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    serde_json::from_slice(&response.into_body().collect().await.unwrap().to_bytes()).unwrap()
}

#[tokio::test]
async fn first_setup_login_and_session_enforcement() {
    let base = std::env::temp_dir().join(format!("opnsense_e2e_admin_{}", std::process::id()));
    std::fs::create_dir_all(&base).unwrap();
    let config = ServerConfig {
        listen_addr: "127.0.0.1:0".into(),
        db_path: base.join("opnsense.db").to_str().unwrap().into(),
        agent_token: String::new(),
        server_key_path: None,
        allowed_agent_pubkeys: vec![],
        web_dir: "./web/dist".into(),
        web_origin: ORIGIN.into(),
        db_flush_interval_secs: 300,
    };
    let app = build_router(create_state(&config).unwrap(), &config).unwrap();
    let listener = TcpListener::bind(&config.listen_addr).await.unwrap();
    let live_url = format!("ws://{}/ws/live", listener.local_addr().unwrap());
    let server = tokio::spawn({
        let app = app.clone();
        async move { axum::serve(listener, app).await.unwrap() }
    });

    assert_eq!(session_status(&app, None).await, "setup_required");
    assert_eq!(
        log_in(&app, EMAIL, PASSWORD, ORIGIN).await.status(),
        StatusCode::CONFLICT
    );
    let ready = app
        .clone()
        .oneshot(Request::get("/healthz").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(ready.status(), StatusCode::OK);
    assert!(ready
        .into_body()
        .collect()
        .await
        .unwrap()
        .to_bytes()
        .is_empty());

    for (method, path) in [
        (Method::GET, "/api/healthz"),
        (Method::GET, "/api/status"),
        (Method::GET, "/api/transport"),
        (Method::GET, "/api/history"),
        (Method::GET, "/api/devices"),
        (Method::GET, "/api/devices/00:00:5e:00:53:01/history"),
        (Method::GET, "/api/devices/00:00:5e:00:53:01/flows"),
        (Method::GET, "/api/devices/00:00:5e:00:53:01/dns"),
        (Method::GET, "/api/timeline/presence"),
        (Method::GET, "/api/flows"),
        (Method::GET, "/api/topology"),
        (Method::POST, "/api/agents/adopt"),
        (Method::POST, "/api/agents/revoke"),
        (Method::POST, "/api/agents/dismiss-pending"),
        (Method::GET, "/api/aps"),
        (Method::POST, "/api/aps"),
        (Method::POST, "/api/aps/test"),
        (Method::PUT, "/api/aps/1"),
        (Method::DELETE, "/api/aps/1"),
    ] {
        let request = Request::builder()
            .method(method)
            .uri(path)
            .header(header::ORIGIN, ORIGIN)
            .header("x-forwarded-user", EMAIL)
            .body(Body::empty())
            .unwrap();
        assert_eq!(
            request_status(&app, request).await,
            StatusCode::UNAUTHORIZED,
            "{path}"
        );
    }
    assert!(
        matches!(connect_async(&live_url).await, Err(Error::Http(response)) if response.status() == StatusCode::UNAUTHORIZED)
    );

    let owner_db = Database::open(&config.db_path).unwrap();
    assert!(setup_administrator(&owner_db, EMAIL, "test-pw").is_err());
    setup_administrator(&owner_db, "Admin@Example.com", PASSWORD).unwrap();
    assert!(setup_administrator(&owner_db, "other@example.com", PASSWORD).is_err());
    let persisted = rusqlite::Connection::open(&config.db_path).unwrap();
    let (email, hash): (String, String) = persisted
        .query_row(
            "SELECT email, password_hash FROM administrator",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(email, EMAIL);
    assert!(hash.starts_with("$argon2id$v=19$"));
    assert_eq!(session_status(&app, None).await, "signed_out");
    assert_eq!(
        log_in(&app, EMAIL, PASSWORD, "https://example.com")
            .await
            .status(),
        StatusCode::FORBIDDEN
    );

    for _ in 0..5 {
        let denied = log_in(&app, EMAIL, "wrong-test-password", ORIGIN).await;
        assert_eq!(denied.status(), StatusCode::UNAUTHORIZED);
        assert!(!denied.headers().contains_key(header::SET_COOKIE));
    }
    assert_eq!(
        log_in(&app, EMAIL, PASSWORD, ORIGIN).await.status(),
        StatusCode::TOO_MANY_REQUESTS
    );

    let restarted = build_router(create_state(&config).unwrap(), &config).unwrap();
    let login = log_in(&restarted, EMAIL, PASSWORD, ORIGIN).await;
    assert_eq!(login.status(), StatusCode::NO_CONTENT);
    let cookie_header = login.headers()[header::SET_COOKIE].to_str().unwrap();
    let cookie = cookie::Cookie::parse(cookie_header).unwrap();
    assert_eq!(cookie.name(), "__Host-opnos_session");
    assert_eq!(cookie.secure(), Some(true));
    assert_eq!(cookie.http_only(), Some(true));
    assert_eq!(cookie.path(), Some("/"));
    assert_eq!(cookie.same_site(), Some(cookie::SameSite::Strict));
    assert_eq!(cookie.domain(), None);
    assert_eq!(cookie.max_age(), Some(cookie::time::Duration::hours(8)));
    let session = cookie_header.split(';').next().unwrap();
    assert_eq!(session_status(&app, Some(session)).await, "authenticated");

    let status = operator_request(session)
        .uri("/api/status")
        .body(Body::empty())
        .unwrap();
    assert_eq!(request_status(&app, status).await, StatusCode::OK);
    let untrusted_origin = Request::post("/api/aps/test")
        .header(header::COOKIE, session)
        .header(header::ORIGIN, "https://example.com")
        .body(Body::empty())
        .unwrap();
    assert_eq!(
        request_status(&app, untrusted_origin).await,
        StatusCode::FORBIDDEN
    );
    let mut foreign_upgrade = live_url.into_client_request().unwrap();
    foreign_upgrade
        .headers_mut()
        .insert(header::COOKIE, session.parse().unwrap());
    foreign_upgrade
        .headers_mut()
        .insert(header::ORIGIN, "https://example.com".parse().unwrap());
    assert!(
        matches!(connect_async(foreign_upgrade).await, Err(Error::Http(response)) if response.status() == StatusCode::FORBIDDEN)
    );

    let logout = log_out(&restarted, session).await;
    assert_eq!(logout.status(), StatusCode::NO_CONTENT);
    let expired_cookie =
        cookie::Cookie::parse(logout.headers()[header::SET_COOKIE].to_str().unwrap()).unwrap();
    assert_eq!(expired_cookie.max_age(), Some(cookie::time::Duration::ZERO));
    assert_eq!(session_status(&app, Some(session)).await, "signed_out");
    let replay = operator_request(session)
        .uri("/api/status")
        .body(Body::empty())
        .unwrap();
    assert_eq!(request_status(&app, replay).await, StatusCode::UNAUTHORIZED);

    let session = admin_cookie(&restarted).await;
    persisted
        .execute("UPDATE admin_sessions SET expires_at_ms = 0", [])
        .unwrap();
    assert_eq!(session_status(&app, Some(&session)).await, "signed_out");

    server.abort();
    std::fs::remove_dir_all(base).unwrap();
}
