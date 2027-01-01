use std::collections::VecDeque;
use std::fmt::Display;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::Argon2;
use axum::extract::{DefaultBodyLimit, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use cookie::{Cookie, SameSite};
use email_address::EmailAddress;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::{watch, Semaphore};
use url::{Host, Url};

use crate::db::Database;
use crate::state::{now_unix_ms, AppState};

const SESSION_TTL: cookie::time::Duration = cookie::time::Duration::hours(8);
const LOGIN_WINDOW: Duration = Duration::from_secs(60);
const LOGIN_ATTEMPTS: usize = 5;
const MAX_PASSWORD_BYTES: usize = 1024;

pub fn setup_administrator(db: &Database, email: &str, password: &str) -> Result<(), String> {
    let email = normalize_email(email).ok_or("Enter a valid administrator email address.")?;
    if !(15..=MAX_PASSWORD_BYTES).contains(&password.chars().count())
        || password.len() > MAX_PASSWORD_BYTES
    {
        return Err("Use a password with at least 15 characters and at most 1024 bytes.".into());
    }

    if db.administrator_exists().map_err(|err| err.to_string())? {
        return Err("An administrator already exists for this database.".into());
    }
    let salt = SaltString::encode_b64(&random_bytes::<16>()?).map_err(|err| err.to_string())?;
    let hash = Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map_err(|err| err.to_string())?;
    if !db
        .create_administrator(&email, &hash.to_string())
        .map_err(|err| err.to_string())?
    {
        return Err("An administrator already exists for this database.".into());
    }
    Ok(())
}

fn normalize_email(email: &str) -> Option<String> {
    let email = email.trim();
    (email.len() <= 254 && EmailAddress::is_valid(email)).then(|| email.to_ascii_lowercase())
}

fn random_bytes<const N: usize>() -> Result<[u8; N], String> {
    let mut bytes = [0; N];
    getrandom::getrandom(&mut bytes).map_err(|err| err.to_string())?;
    Ok(bytes)
}

pub(crate) struct WebAuth {
    db: Database,
    origin: String,
    secure_cookie: bool,
    session_changes: watch::Sender<()>,
    login_attempts: Mutex<VecDeque<Instant>>,
    password_check: Arc<Semaphore>,
}

impl WebAuth {
    pub(crate) fn new(db: Database, origin: &str) -> Result<Arc<Self>, String> {
        let url = Url::parse(origin).map_err(|_| "WEB_ORIGIN must be an HTTP(S) origin")?;
        if !url.username().is_empty()
            || url.password().is_some()
            || url.path() != "/"
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err("WEB_ORIGIN must contain only the scheme, host and optional port".into());
        }
        let loopback = match url.host() {
            Some(Host::Domain(host)) => host == "localhost",
            Some(Host::Ipv4(ip)) => ip.is_loopback(),
            Some(Host::Ipv6(ip)) => ip.is_loopback(),
            None => false,
        };
        let secure_cookie = match url.scheme() {
            "https" if url.has_host() => true,
            "http" if loopback => false,
            _ => return Err("WEB_ORIGIN must use HTTPS outside loopback development".into()),
        };
        let (session_changes, _) = watch::channel(());
        Ok(Arc::new(Self {
            db,
            origin: url.origin().ascii_serialization(),
            secure_cookie,
            session_changes,
            login_attempts: Mutex::new(VecDeque::with_capacity(LOGIN_ATTEMPTS)),
            password_check: Arc::new(Semaphore::new(1)),
        }))
    }

    fn check_origin(&self, headers: &HeaderMap) -> Result<(), Response> {
        let mut origins = headers.get_all(header::ORIGIN).iter();
        if origins
            .next()
            .is_some_and(|value| value == self.origin.as_str())
            && origins.next().is_none()
        {
            Ok(())
        } else {
            Err(error_response(
                StatusCode::FORBIDDEN,
                "Request origin is not allowed.",
            ))
        }
    }

    fn cookie_name(&self) -> &'static str {
        if self.secure_cookie {
            "__Host-opnos_session"
        } else {
            "opnos_session"
        }
    }

    fn cookie(&self, value: String, max_age: cookie::time::Duration) -> Response {
        let cookie = Cookie::build((self.cookie_name(), value))
            .path("/")
            .http_only(true)
            .secure(self.secure_cookie)
            .same_site(SameSite::Strict)
            .max_age(max_age)
            .build();
        (
            StatusCode::NO_CONTENT,
            [(header::SET_COOKIE, cookie.to_string())],
        )
            .into_response()
    }

    fn token_hash(&self, headers: &HeaderMap) -> Option<[u8; 32]> {
        let mut cookies = headers
            .get_all(header::COOKIE)
            .iter()
            .filter_map(|value| value.to_str().ok())
            .flat_map(Cookie::split_parse)
            .filter_map(Result::ok)
            .filter(|cookie| cookie.name() == self.cookie_name());
        let cookie = cookies.next()?;
        if cookies.next().is_some() || cookie.value().len() != 43 {
            return None;
        }
        let mut token = [0; 32];
        if URL_SAFE_NO_PAD
            .decode_slice(cookie.value(), &mut token)
            .ok()?
            != token.len()
        {
            return None;
        }
        Some(Sha256::digest(token).into())
    }

    fn session(self: &Arc<Self>, headers: &HeaderMap) -> rusqlite::Result<Option<AdminSession>> {
        let Some(token_hash) = self.token_hash(headers) else {
            return Ok(None);
        };
        Ok(self
            .db
            .admin_session_expiry(&token_hash, now_unix_ms())?
            .map(|expires_at_ms| AdminSession {
                auth: self.clone(),
                token_hash,
                expires_at_ms,
            }))
    }

    fn record_login_attempt(&self) -> bool {
        let mut attempts = self.login_attempts.lock().unwrap();
        let now = Instant::now();
        while attempts
            .front()
            .is_some_and(|at| now.duration_since(*at) >= LOGIN_WINDOW)
        {
            attempts.pop_front();
        }
        if attempts.len() >= LOGIN_ATTEMPTS {
            return false;
        }
        attempts.push_back(now);
        true
    }
}

#[derive(Clone)]
pub(crate) struct AdminSession {
    auth: Arc<WebAuth>,
    token_hash: [u8; 32],
    expires_at_ms: i64,
}

impl AdminSession {
    pub(crate) fn changes(&self) -> watch::Receiver<()> {
        self.auth.session_changes.subscribe()
    }

    pub(crate) fn remaining(&self) -> Duration {
        Duration::from_millis(self.expires_at_ms.saturating_sub(now_unix_ms()).max(0) as u64)
    }

    pub(crate) fn is_valid(&self) -> bool {
        match self
            .auth
            .db
            .admin_session_expiry(&self.token_hash, now_unix_ms())
        {
            Ok(expiry) => expiry.is_some(),
            Err(err) => {
                tracing::error!(error = %err, "could not validate browser WebSocket session");
                false
            }
        }
    }
}

pub(crate) fn routes(auth: Arc<WebAuth>) -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/auth/session", get(session_status))
        .route("/api/auth/login", post(login))
        .route("/api/auth/logout", post(logout))
        .layer(DefaultBodyLimit::max(8 * 1024))
        .with_state(auth)
}

pub(crate) async fn no_store(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

pub(crate) async fn require_session(
    State(auth): State<Arc<WebAuth>>,
    mut request: Request,
    next: Next,
) -> Response {
    let session = match auth.session(request.headers()) {
        Ok(Some(session)) => session,
        Ok(None) => {
            return error_response(StatusCode::UNAUTHORIZED, "Administrator sign-in required.")
        }
        Err(err) => return auth_unavailable(err),
    };
    if request.headers().contains_key(header::SEC_WEBSOCKET_KEY) || !request.method().is_safe() {
        if let Err(response) = auth.check_origin(request.headers()) {
            return response;
        }
    }

    request.extensions_mut().insert(session);
    next.run(request).await
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum SessionStatus {
    SetupRequired,
    SignedOut,
    Authenticated,
}

async fn session_status(
    State(auth): State<Arc<WebAuth>>,
    headers: HeaderMap,
) -> Result<Json<SessionStatus>, Response> {
    let status = if auth.session(&headers).map_err(auth_unavailable)?.is_some() {
        SessionStatus::Authenticated
    } else if auth.db.administrator_exists().map_err(auth_unavailable)? {
        SessionStatus::SignedOut
    } else {
        SessionStatus::SetupRequired
    };
    Ok(Json(status))
}

#[derive(Deserialize)]
struct Login {
    email: String,
    password: String,
}

async fn login(
    State(auth): State<Arc<WebAuth>>,
    headers: HeaderMap,
    Json(credentials): Json<Login>,
) -> Result<Response, Response> {
    auth.check_origin(&headers)?;

    let Some((email, hash)) = auth
        .db
        .administrator_credentials()
        .map_err(auth_unavailable)?
    else {
        return Err(error_response(
            StatusCode::CONFLICT,
            "Administrator setup is required.",
        ));
    };
    let submitted_email = normalize_email(&credentials.email);
    if credentials.password.is_empty() || credentials.password.len() > MAX_PASSWORD_BYTES {
        return Err(invalid_credentials());
    }

    let permit = auth
        .password_check
        .clone()
        .try_acquire_owned()
        .map_err(|_| login_limited())?;
    if !auth.record_login_attempt() {
        return Err(login_limited());
    }
    let password_matches = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let parsed = PasswordHash::new(&hash).map_err(|err| err.to_string())?;
        Ok::<_, String>(
            Argon2::default()
                .verify_password(credentials.password.as_bytes(), &parsed)
                .is_ok(),
        )
    })
    .await
    .map_err(auth_unavailable)?
    .map_err(auth_unavailable)?;
    if !password_matches || submitted_email.as_deref() != Some(email.as_str()) {
        return Err(invalid_credentials());
    }

    let token = random_bytes::<32>().map_err(auth_unavailable)?;
    let now_ms = now_unix_ms();
    let previous = auth.token_hash(&headers);
    auth.db
        .create_admin_session(
            &Sha256::digest(token),
            now_ms + SESSION_TTL.whole_milliseconds() as i64,
            now_ms,
            previous.as_ref().map(|digest| digest.as_slice()),
        )
        .map_err(auth_unavailable)?;
    auth.login_attempts.lock().unwrap().clear();
    if previous.is_some() {
        auth.session_changes.send_replace(());
    }
    Ok(auth.cookie(URL_SAFE_NO_PAD.encode(token), SESSION_TTL))
}

async fn logout(
    State(auth): State<Arc<WebAuth>>,
    headers: HeaderMap,
) -> Result<Response, Response> {
    auth.check_origin(&headers)?;
    if let Some(digest) = auth.token_hash(&headers) {
        auth.db
            .delete_admin_session(&digest)
            .map_err(auth_unavailable)?;
        auth.session_changes.send_replace(());
    }
    Ok(auth.cookie(String::new(), cookie::time::Duration::ZERO))
}

fn login_limited() -> Response {
    let mut response = error_response(
        StatusCode::TOO_MANY_REQUESTS,
        "Too many sign-in attempts. Try again in a minute.",
    );
    response
        .headers_mut()
        .insert(header::RETRY_AFTER, HeaderValue::from_static("60"));
    response
}

fn invalid_credentials() -> Response {
    error_response(StatusCode::UNAUTHORIZED, "Invalid email or password.")
}

fn auth_unavailable(error: impl Display) -> Response {
    tracing::error!(%error, "administrator authentication failed");
    error_response(
        StatusCode::SERVICE_UNAVAILABLE,
        "Administrator sign-in is unavailable.",
    )
}

fn error_response(status: StatusCode, message: &str) -> Response {
    (status, Json(serde_json::json!({ "error": message }))).into_response()
}
