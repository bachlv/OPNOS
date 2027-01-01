use axum::body::Body;
use axum::http::{header, request, Method, Request, StatusCode};
use axum::response::Response;
use axum::Router;
use tower::ServiceExt;

pub const ORIGIN: &str = "https://opnos.example.com";
pub const EMAIL: &str = "admin@example.com";
pub const PASSWORD: &str = "test-password-replace-me";

pub fn operator_request(session: &str) -> request::Builder {
    Request::builder()
        .header(header::COOKIE, session)
        .header(header::ORIGIN, ORIGIN)
}

pub async fn log_in(app: &Router, email: &str, password: &str, origin: &str) -> Response {
    app.clone()
        .oneshot(
            Request::post("/api/auth/login")
                .header(header::ORIGIN, origin)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    serde_json::json!({ "email": email, "password": password }).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap()
}

pub async fn admin_cookie(app: &Router) -> String {
    let response = log_in(app, EMAIL, PASSWORD, ORIGIN).await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    response.headers()[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string()
}

pub async fn log_out(app: &Router, session: &str) -> Response {
    app.clone()
        .oneshot(
            operator_request(session)
                .method(Method::POST)
                .uri("/api/auth/logout")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap()
}

pub async fn browser_setup(
    app: &Router,
    origin: &str,
    token: &str,
    login: &str,
    identity: &str,
) -> axum::response::Response {
    browser_setup_with_password(app, origin, token, login, identity, PASSWORD).await
}

pub async fn browser_setup_with_password(
    app: &Router,
    origin: &str,
    token: &str,
    login: &str,
    identity: &str,
    password: &str,
) -> axum::response::Response {
    let body = serde_json::json!({
        "token": token, "login": login, "password": password, "identity": identity,
    });
    app.clone()
        .oneshot(
            Request::post("/api/auth/setup")
                .header(header::ORIGIN, origin)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap()
}
