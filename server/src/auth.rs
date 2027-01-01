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
use axum::{Extension, Json, Router};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use cookie::{Cookie, SameSite};
use email_address::EmailAddress;
use opnos_shared::noise::NoiseError;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::{watch, Semaphore};
use url::{Host, Url};

use crate::db::{record_server_key_replacement, BootstrapOutcome, Database};
use crate::state::{now_unix_ms, AppState};

const SESSION_TTL: cookie::time::Duration = cookie::time::Duration::hours(8);
const LOGIN_WINDOW: Duration = Duration::from_secs(60);
const LOGIN_ATTEMPTS: usize = 5;
const MAX_PASSWORD_BYTES: usize = 1024;
const BOOTSTRAP_TTL_MS: i64 = 30 * 60 * 1000;

pub fn setup_administrator(db: &Database, login: &str, password: &str) -> Result<(), String> {
    let login = validate_setup_credentials(login, password)?;
    if db.administrator_exists().map_err(|err| err.to_string())? {
        return Err("An administrator already exists for this database.".into());
    }
    let hash = hash_password(password)?;
    if !db
        .create_administrator(&login, &hash)
        .map_err(|err| err.to_string())?
    {
        return Err("An administrator already exists for this database.".into());
    }
    Ok(())
}

pub fn issue_bootstrap_token(db: &Database) -> Result<String, String> {
    let token = random_bytes::<32>()?;
    if !db
        .issue_bootstrap_token(&Sha256::digest(token), now_unix_ms() + BOOTSTRAP_TTL_MS)
        .map_err(|err| err.to_string())?
    {
        return Err("An administrator already exists for this database.".into());
    }
    Ok(URL_SAFE_NO_PAD.encode(token))
}

fn validate_setup_credentials(login: &str, password: &str) -> Result<String, &'static str> {
    let login = normalize_login(login)
        .ok_or("Enter an email address or a username with 3–64 letters, digits, dots, hyphens or underscores.")?;
    validate_new_password(password)?;
    Ok(login)
}

fn validate_new_password(password: &str) -> Result<(), &'static str> {
    if password.len() > MAX_PASSWORD_BYTES || password.chars().count() < 8 {
        return Err("Use a password with at least 8 characters and at most 1024 bytes.");
    }
    Ok(())
}

fn hash_password(password: &str) -> Result<String, String> {
    let salt = SaltString::encode_b64(&random_bytes::<16>()?).map_err(|err| err.to_string())?;
    Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|hash| hash.to_string())
        .map_err(|err| err.to_string())
}

fn verify_password(password: &str, hash: &str) -> Result<bool, String> {
    let hash = PasswordHash::new(hash).map_err(|err| err.to_string())?;
    Ok(Argon2::default()
        .verify_password(password.as_bytes(), &hash)
        .is_ok())
}

fn normalize_login(login: &str) -> Option<String> {
    let login = login.trim();
    let valid = if login.contains('@') {
        login.len() <= 254 && EmailAddress::is_valid(login)
    } else {
        (3..=64).contains(&login.len())
            && login
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b'_'))
    };
    valid.then(|| login.to_ascii_lowercase())
}

fn opaque_token_hash(value: &str) -> Option<[u8; 32]> {
    let mut token = [0; 32];
    if value.len() != 43 || URL_SAFE_NO_PAD.decode_slice(value, &mut token).ok()? != token.len() {
        return None;
    }
    Some(Sha256::digest(token).into())
}

fn random_bytes<const N: usize>() -> Result<[u8; N], String> {
    let mut bytes = [0; N];
    getrandom::getrandom(&mut bytes).map_err(|err| err.to_string())?;
    Ok(bytes)
}

pub(crate) struct WebAuth {
    app: Arc<AppState>,
    db: Database,
    origin: String,
    secure_cookie: bool,
    session_changes: watch::Sender<()>,
    login_attempts: Mutex<VecDeque<Instant>>,
    password_change_attempts: Mutex<VecDeque<Instant>>,
    password_check: Arc<Semaphore>,
}

impl WebAuth {
    pub(crate) fn new(app: Arc<AppState>, origin: &str) -> Result<Arc<Self>, String> {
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
            db: app.db.clone(),
            app,
            origin: url.origin().ascii_serialization(),
            secure_cookie,
            session_changes,
            login_attempts: Mutex::new(VecDeque::with_capacity(LOGIN_ATTEMPTS)),
            password_change_attempts: Mutex::new(VecDeque::with_capacity(LOGIN_ATTEMPTS)),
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
        if cookies.next().is_some() {
            return None;
        }
        opaque_token_hash(cookie.value())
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
}

fn record_attempt(attempts: &Mutex<VecDeque<Instant>>) -> bool {
    let mut attempts = attempts.lock().unwrap();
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
        .route("/api/auth/setup", get(setup_status).post(browser_setup))
        .route("/api/auth/login", post(login))
        .route("/api/auth/logout", post(logout))
        .layer(DefaultBodyLimit::max(8 * 1024))
        .with_state(auth)
}

pub(crate) fn account_routes(auth: Arc<WebAuth>) -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/auth/account", get(account))
        .route("/api/auth/password", post(change_password))
        .layer(DefaultBodyLimit::max(16 * 1024))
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
    #[serde(alias = "email")]
    login: String,
    password: String,
}

#[derive(Serialize)]
struct Account {
    login: String,
}

async fn account(State(auth): State<Arc<WebAuth>>) -> Result<Json<Account>, Response> {
    let login = auth
        .db
        .administrator_login()
        .map_err(auth_unavailable)?
        .ok_or_else(setup_complete)?;
    Ok(Json(Account { login }))
}

#[derive(Deserialize)]
struct PasswordChange {
    current_password: String,
    new_password: String,
}

async fn change_password(
    State(auth): State<Arc<WebAuth>>,
    Extension(session): Extension<AdminSession>,
    Json(request): Json<PasswordChange>,
) -> Result<Response, Response> {
    validate_new_password(&request.new_password)
        .map_err(|message| error_response(StatusCode::BAD_REQUEST, message))?;
    let wrong_password =
        || error_response(StatusCode::FORBIDDEN, "The current password is incorrect.");
    if request.current_password.is_empty() || request.current_password.len() > MAX_PASSWORD_BYTES {
        return Err(wrong_password());
    }
    let permit = auth
        .password_check
        .clone()
        .try_acquire_owned()
        .map_err(|_| password_change_limited())?;
    if !record_attempt(&auth.password_change_attempts) {
        return Err(password_change_limited());
    }
    let (_, hash) = auth
        .db
        .administrator_credentials()
        .map_err(auth_unavailable)?
        .ok_or_else(setup_complete)?;
    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        if !verify_password(&request.current_password, &hash)? {
            return Ok::<_, String>(None);
        }
        let replacement = hash_password(&request.new_password)?;
        Ok(Some((hash, replacement)))
    })
    .await
    .map_err(auth_unavailable)?
    .map_err(auth_unavailable)?;
    let Some((hash, replacement)) = result else {
        return Err(wrong_password());
    };
    let updated = auth
        .db
        .change_administrator_password(&session.token_hash, &hash, &replacement, now_unix_ms())
        .map_err(auth_unavailable)?;
    if !updated {
        return Err(error_response(
            StatusCode::UNAUTHORIZED,
            "Sign in again to change your password.",
        ));
    }
    auth.password_change_attempts.lock().unwrap().clear();
    auth.session_changes.send_replace(());
    Ok(auth.cookie(String::new(), cookie::time::Duration::ZERO))
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum IdentitySetup {
    Generate,
    Reuse,
    Replace,
}

#[derive(Deserialize)]
struct SetupRequest {
    token: String,
    login: String,
    password: String,
    identity: IdentitySetup,
}

#[derive(Serialize)]
struct PublicIdentity {
    server_pubkey: String,
    server_fingerprint: String,
}

async fn setup_status(State(auth): State<Arc<WebAuth>>) -> Result<Json<SetupStatus>, Response> {
    if auth.db.administrator_exists().map_err(auth_unavailable)? {
        return Err(setup_complete());
    }
    Ok(Json(SetupStatus {
        has_server_key: auth.app.server_keypair().is_some(),
    }))
}

#[derive(Serialize)]
struct SetupStatus {
    has_server_key: bool,
}

async fn browser_setup(
    State(auth): State<Arc<WebAuth>>,
    headers: HeaderMap,
    Json(request): Json<SetupRequest>,
) -> Result<(StatusCode, Json<PublicIdentity>), Response> {
    auth.check_origin(&headers)?;
    if auth.db.administrator_exists().map_err(auth_unavailable)? {
        return Err(setup_complete());
    }
    let token_hash = opaque_token_hash(&request.token).ok_or_else(invalid_bootstrap_token)?;
    if !auth
        .db
        .bootstrap_matches(&token_hash, now_unix_ms())
        .map_err(auth_unavailable)?
    {
        return Err(invalid_bootstrap_token());
    }
    let login = validate_setup_credentials(&request.login, &request.password)
        .map_err(|error| error_response(StatusCode::BAD_REQUEST, error))?;
    let permit = auth
        .password_check
        .clone()
        .try_acquire_owned()
        .map_err(|_| {
            error_response(
                StatusCode::TOO_MANY_REQUESTS,
                "Setup is in progress. Try again shortly.",
            )
        })?;

    let outcome = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let password_hash = hash_password(&request.password)?;
        let mut state = auth.app.inner.blocking_write();
        let mut replacement = None;
        let outcome = auth
            .db
            .bootstrap_administrator(&token_hash, &login, &password_hash, |tx| {
                if matches!(request.identity, IdentitySetup::Replace) {
                    if let Some(old) = auth.app.server_keypair() {
                        let new = auth.app.identity.prepare_replacement(old)?;
                        let secrets = record_server_key_replacement(tx, old, &new)?;
                        let identity = PublicIdentity {
                            server_pubkey: new.pubkey_b64(),
                            server_fingerprint: new.fingerprint(),
                        };
                        replacement = Some((new, secrets));
                        return Ok(identity);
                    }
                }
                let keypair = auth
                    .app
                    .identity
                    .initialize(!matches!(request.identity, IdentitySetup::Reuse))?;
                Ok(PublicIdentity {
                    server_pubkey: keypair.pubkey_b64(),
                    server_fingerprint: keypair.fingerprint(),
                })
            })
            .map_err(|err| err.to_string())?;
        if let (BootstrapOutcome::Created(_), Some((keypair, secrets))) = (&outcome, replacement) {
            let mut secrets: std::collections::HashMap<_, _> = secrets.into_iter().collect();
            for ap in &mut state.openwrt_aps {
                if let Some(ciphertext) = secrets.remove(&ap.id) {
                    ap.password_enc = ciphertext;
                }
            }
            auth.app.identity.activate_replacement(keypair);
            if let Some(cancel) = &state.active_agent_cancel {
                cancel.send_replace(true);
            }
        }
        Ok::<_, String>(outcome)
    })
    .await
    .map_err(auth_unavailable)?
    .map_err(auth_unavailable)?;

    match outcome {
        BootstrapOutcome::Created(identity) => Ok((StatusCode::CREATED, Json(identity))),
        BootstrapOutcome::AlreadyConfigured => Err(setup_complete()),
        BootstrapOutcome::InvalidToken => Err(invalid_bootstrap_token()),
        BootstrapOutcome::IdentityError(NoiseError::Io(err))
            if err.kind() == std::io::ErrorKind::NotFound =>
        {
            Err(error_response(
                StatusCode::BAD_REQUEST,
                "The existing server key is unavailable. Check that it’s in place, then try again.",
            ))
        }
        BootstrapOutcome::IdentityError(err) => Err(auth_unavailable(err)),
    }
}

fn setup_complete() -> Response {
    error_response(
        StatusCode::CONFLICT,
        "Administrator setup is already complete.",
    )
}

fn invalid_bootstrap_token() -> Response {
    error_response(
        StatusCode::UNAUTHORIZED,
        "The bootstrap token is invalid or expired.",
    )
}

async fn login(
    State(auth): State<Arc<WebAuth>>,
    headers: HeaderMap,
    Json(credentials): Json<Login>,
) -> Result<Response, Response> {
    auth.check_origin(&headers)?;

    let Some((login, hash)) = auth
        .db
        .administrator_credentials()
        .map_err(auth_unavailable)?
    else {
        return Err(error_response(
            StatusCode::CONFLICT,
            "Administrator setup is required.",
        ));
    };
    let submitted_login = normalize_login(&credentials.login);
    if credentials.password.is_empty() || credentials.password.len() > MAX_PASSWORD_BYTES {
        return Err(invalid_credentials());
    }

    let permit = auth
        .password_check
        .clone()
        .try_acquire_owned()
        .map_err(|_| login_limited())?;
    if !record_attempt(&auth.login_attempts) {
        return Err(login_limited());
    }
    let (hash, password_matches) = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let matches = verify_password(&credentials.password, &hash)?;
        Ok::<_, String>((hash, matches))
    })
    .await
    .map_err(auth_unavailable)?
    .map_err(auth_unavailable)?;
    if !password_matches || submitted_login.as_deref() != Some(login.as_str()) {
        return Err(invalid_credentials());
    }

    let token = random_bytes::<32>().map_err(auth_unavailable)?;
    let now_ms = now_unix_ms();
    let previous = auth.token_hash(&headers);
    let created = auth
        .db
        .create_admin_session(
            &hash,
            &Sha256::digest(token),
            now_ms + SESSION_TTL.whole_milliseconds() as i64,
            now_ms,
            previous.as_ref().map(|digest| digest.as_slice()),
        )
        .map_err(auth_unavailable)?;
    if !created {
        return Err(invalid_credentials());
    }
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
    rate_limited("Too many sign-in attempts. Try again in a minute.")
}

fn password_change_limited() -> Response {
    rate_limited("Too many password-change attempts. Try again in a minute.")
}

fn rate_limited(message: &str) -> Response {
    let mut response = error_response(StatusCode::TOO_MANY_REQUESTS, message);
    response
        .headers_mut()
        .insert(header::RETRY_AFTER, HeaderValue::from_static("60"));
    response
}

fn invalid_credentials() -> Response {
    error_response(
        StatusCode::UNAUTHORIZED,
        "Invalid username, email or password.",
    )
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
