//! Authentication: admin password, signed session cookies, CSRF and API tokens.
//!
//! There is exactly one administrator. No users table, no registration, no
//! password recovery — the password lives in the `ADMIN_PASSWORD` secret and
//! sessions are stateless signed cookies, so nothing auth-related is persisted.

use crate::config::{admin_password, admin_username};
use crate::db::Db;
use crate::error::{ApiError, ApiResult};
use crate::utils::{
    base64url_decode, base64url_encode, constant_time_eq_secret, hmac_sha256, hmac_verify,
    normalize_rate_limit_ip, now_ms, sha256_hex,
};
use worker::{Env, Request};

const SESSION_COOKIE: &str = "pih_session";

/// How the caller proved who they are.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Principal {
    /// A browser with a valid signed session cookie. Full access.
    Admin,
    /// A userscript presenting `X-API-Key`. Upload/check only.
    Token { id: String },
}

impl Principal {
    /// May this principal delete files or manage tokens?
    pub fn is_admin(&self) -> bool {
        matches!(self, Principal::Admin)
    }
}

// Credentials

/// Verify the submitted username and password against `ADMIN_USERNAME` and
/// `ADMIN_PASSWORD`.
///
/// Both comparisons always run, and the results are combined at the end, so the
/// response time does not reveal which of the two was wrong.
pub fn verify_credentials(env: &Env, username: &str, password: &str) -> ApiResult<bool> {
    let expected_user = admin_username(env)?;
    let expected_pass = admin_password(env)?;

    let user_ok = constant_time_eq_secret(username.trim().as_bytes(), expected_user.as_bytes());
    let pass_ok = constant_time_eq_secret(password.as_bytes(), expected_pass.as_bytes());

    Ok(user_ok & pass_ok)
}

// Session cookie

/// The signed session payload.
///
/// ```text
/// cookie value = base64url(payload_json) "." base64url(HMAC-SHA256(payload_json))
/// ```
#[derive(serde::Serialize, serde::Deserialize)]
struct SessionPayload {
    /// issued at, ms since epoch
    iat: i64,
    /// expires at, ms since epoch
    exp: i64,
    /// random nonce, so two sessions issued in the same millisecond differ
    nonce: String,
}

/// Issue a fresh session cookie value, advancing `iat` past any prior revocation timestamp.
pub async fn create_session(env: &Env, db: &Db) -> ApiResult<String> {
    let secret = crate::config::session_secret(env)?;
    let revoked_before = db.session_revoked_before().await?;
    let now = now_ms();
    let iat = match revoked_before {
        Some(revoked) if now <= revoked => revoked + 1,
        _ => now,
    };

    let payload = SessionPayload {
        iat,
        exp: iat + crate::config::SESSION_TTL_SECONDS * 1000,
        nonce: crate::utils::random_token(24),
    };

    let payload_json =
        serde_json::to_vec(&payload).map_err(|e| ApiError::Internal(e.to_string()))?;
    let sig = hmac_sha256(secret.as_bytes(), &payload_json);

    Ok(format!(
        "{}.{}",
        base64url_encode(&payload_json),
        base64url_encode(&sig)
    ))
}

/// Verify a cookie value. Returns the verified payload when the signature is
/// valid and the session has not expired.
fn verify_session_payload(cookie_value: &str, env: &Env) -> ApiResult<SessionPayload> {
    let secret = crate::config::session_secret(env)?;

    let (payload_b64, sig_b64) = cookie_value.split_once('.').ok_or(ApiError::Unauthorized)?;

    let payload_json = base64url_decode(payload_b64).ok_or(ApiError::Unauthorized)?;
    let provided_sig = base64url_decode(sig_b64).ok_or(ApiError::Unauthorized)?;

    // Signature first — never parse untrusted payload before authenticity.
    if !hmac_verify(secret.as_bytes(), &payload_json, &provided_sig) {
        return Err(ApiError::Unauthorized);
    }

    let payload: SessionPayload =
        serde_json::from_slice(&payload_json).map_err(|_| ApiError::Unauthorized)?;

    let now = now_ms();
    if payload.exp <= now
        || payload.iat > now + 60_000
        || payload.exp <= payload.iat
        || payload.exp.saturating_sub(payload.iat) > crate::config::SESSION_TTL_SECONDS * 1000
    {
        return Err(ApiError::Unauthorized);
    }

    Ok(payload)
}

/// Revoke all sessions issued at or before the current instant.
pub async fn revoke_all_sessions(db: &Db) -> ApiResult<()> {
    let now = now_ms();
    let cutoff = match db.session_revoked_before().await? {
        Some(prev) if prev >= now => prev + 1,
        _ => now,
    };
    db.set_session_revoked_before(cutoff).await
}

/// The `Set-Cookie` header for a new session.
pub fn session_set_cookie(value: &str) -> String {
    format!(
        "{SESSION_COOKIE}={value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age={}",
        crate::config::SESSION_TTL_SECONDS
    )
}

/// The `Set-Cookie` header that clears the session.
pub fn session_clear_cookie() -> String {
    format!("{SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0")
}

/// Read the session cookie out of a request's `Cookie` header.
fn session_cookie_from_request(req: &Request) -> Option<String> {
    let raw = req.headers().get("Cookie").ok()??;
    for part in raw.split(';') {
        let part = part.trim();
        if let Some(v) = part.strip_prefix(&format!("{SESSION_COOKIE}=")) {
            return Some(v.to_string());
        }
    }
    None
}

/// Does this request carry a valid, unrevoked session cookie?
pub async fn has_valid_session(req: &Request, env: &Env, db: &Db) -> bool {
    let Some(v) = session_cookie_from_request(req) else {
        return false;
    };
    let Ok(payload) = verify_session_payload(&v, env) else {
        return false;
    };
    match db.session_revoked_before().await {
        Ok(Some(revoked)) => payload.iat > revoked,
        Ok(None) => true,
        // Fail closed if D1 cannot confirm revocation state.
        Err(_) => false,
    }
}

// Principal resolution

/// Resolve who is calling.
///
/// An explicitly presented API token wins over the session cookie.
///
/// The order matters for non-browser clients. A userscript's request can carry
/// the panel's cookies *and* an `X-API-Key` header, because the extension sends
/// the target domain's cookies by default. If the cookie were resolved first,
/// the request would count as an admin session and be subjected to the CSRF
/// `Origin` check — which such clients do not satisfy — so a perfectly valid
/// token would be rejected with `missing_origin`.
///
/// Preferring the token is safe: the CSRF check exists to stop a hostile page
/// from riding the user's session, and a hostile page cannot set `X-API-Key`
/// (that needs a CORS preflight this Worker never approves) nor obtain a token.
pub async fn authenticate(req: &Request, env: &Env, db: &Db) -> ApiResult<Principal> {
    if let Some(token) = req.headers().get("X-API-Key")? {
        return verify_api_token(db, &token).await;
    }

    if has_valid_session(req, env, db).await {
        return Ok(Principal::Admin);
    }

    Err(ApiError::Unauthorized)
}

/// Authenticate for admin-only operations.
pub async fn require_admin(req: &Request, env: &Env, db: &Db) -> ApiResult<Principal> {
    let principal = authenticate(req, env, db).await?;
    if !principal.is_admin() {
        return Err(ApiError::Forbidden("admin_only"));
    }
    Ok(principal)
}

/// Look up an API token by hashing what the client sent.
///
/// Only `SHA-256(token)` is stored, so a database leak does not reveal tokens.
pub async fn verify_api_token(db: &Db, presented: &str) -> ApiResult<Principal> {
    // Cheap shape check before touching D1.
    if !is_plausible_token(presented) {
        return Err(ApiError::Unauthorized);
    }

    let hash = sha256_hex(presented.as_bytes());
    let record = db
        .find_token_by_hash(&hash)
        .await?
        .ok_or(ApiError::Unauthorized)?;

    Ok(Principal::Token { id: record.id })
}

// Login throttling

/// Attempts allowed per IP (or IPv6 /64) in a fixed window; success clears the counter.
const LOGIN_MAX_ATTEMPTS: i64 = 8;
/// Global cap across all IPs in the same window so distributed attacks cannot
/// brute-force the single admin account or flood `kv_meta` with per-IP rows.
const LOGIN_GLOBAL_MAX_ATTEMPTS: i64 = 32;
const LOGIN_GLOBAL_KEY: &str = "login_fail_global";
pub const LOGIN_WINDOW_MS: i64 = 15 * 60 * 1000;

fn login_key(ip: Option<&str>) -> String {
    format!("login_fail:{}", normalize_rate_limit_ip(ip))
}

/// Reserve global and per-IP attempts atomically before checking Turnstile or credentials.
pub async fn check_login_allowed(db: &Db, ip: Option<&str>) -> ApiResult<()> {
    if !db
        .reserve_login_attempt(LOGIN_GLOBAL_KEY, LOGIN_WINDOW_MS, LOGIN_GLOBAL_MAX_ATTEMPTS)
        .await?
    {
        return Err(ApiError::TooManyRequests("too_many_attempts"));
    }
    if !db
        .reserve_login_attempt(&login_key(ip), LOGIN_WINDOW_MS, LOGIN_MAX_ATTEMPTS)
        .await?
    {
        return Err(ApiError::TooManyRequests("too_many_attempts"));
    }
    Ok(())
}

pub async fn clear_login_failures(db: &Db, ip: Option<&str>) -> ApiResult<()> {
    db.meta_delete(&login_key(ip)).await?;
    db.meta_delete(LOGIN_GLOBAL_KEY).await
}

// CSRF

/// For cookie-authenticated `POST`/`DELETE`, the `Origin` header must match the
/// panel origin.
///
/// Requests authenticated with an API token are exempt: they do not rely on
/// cookies, so a malicious page cannot ride the user's session.
pub fn check_origin(req: &Request) -> ApiResult<()> {
    let presented = match req.headers().get("Origin").ok().flatten() {
        Some(origin) => origin,
        // Same-origin `fetch()` from older browsers may omit Origin on GET, but
        // a state-changing request without Origin is rejected rather than
        // assumed safe.
        None => return Err(ApiError::Forbidden("missing_origin")),
    };

    // Compare against the origin the request actually arrived on rather than a
    // configured value: the same build then works on `*.workers.dev` and on a
    // custom domain without reconfiguration, and a stale variable cannot
    // silently weaken the check.
    let expected = request_origin(req).ok_or(ApiError::Forbidden("bad_origin"))?;

    if presented
        .trim_end_matches('/')
        .eq_ignore_ascii_case(&expected)
    {
        Ok(())
    } else {
        Err(ApiError::Forbidden("bad_origin"))
    }
}

/// Rebuild `scheme://host[:port]` from the request URL, lowercased.
pub(crate) fn request_origin(req: &Request) -> Option<String> {
    let url = req.url().ok()?;
    let host = url.host_str()?;

    let mut origin = format!(
        "{}://{}",
        url.scheme().to_ascii_lowercase(),
        host.to_ascii_lowercase()
    );
    // `Url::port()` is `None` for the scheme's default port, which is exactly
    // when the browser also omits it from `Origin`.
    if let Some(port) = url.port() {
        origin.push_str(&format!(":{port}"));
    }
    Some(origin)
}

// API token generation

/// A freshly minted API token: the plaintext (shown exactly once) and its hash.
pub struct NewToken {
    pub plaintext: String,
    pub hash: String,
}

/// Generate a new `cph_…` token. 32 random bytes, base64url encoded.
pub fn generate_api_token() -> NewToken {
    let raw = crate::utils::random_bytes(32);
    let plaintext = format!("cph_{}", base64url_encode(&raw));
    let hash = sha256_hex(plaintext.as_bytes());
    NewToken { plaintext, hash }
}

/// Is this a syntactically plausible API token? Used to reject junk early.
pub fn is_plausible_token(token: &str) -> bool {
    token.starts_with("cph_") && token.len() >= 20 && token.len() <= 128
}
