//! HTTP routes for the panel, public images and API.

use crate::auth::{self, Principal};
use crate::backup;
use crate::config::Config;
use crate::db::Db;
use crate::error::{ApiError, ApiResult};
use crate::files;
use crate::public;
use crate::response;
use crate::tokens;
use crate::turnstile;
use crate::upload;
use serde::{Deserialize, Serialize};
use worker::{Env, Request, Response};

/// Entry point for every HTTP request the Worker handles.
pub async fn route(req: Request, env: Env, ctx: worker::Context) -> Result<Response, ApiError> {
    let cfg = Config::from_env(&env)?;
    let method = req.method();

    // path without the leading slash, e.g. "api/files/abc"
    let path = req.path();
    let path = path.trim_start_matches('/');
    let segments: Vec<&str> = if path.is_empty() {
        Vec::new()
    } else {
        path.split('/').collect()
    };

    match (method, segments.as_slice()) {
        // -- public files --------------------------------------------------
        // `/i/<id>.<ext>` — served without any authentication: image hosts exist
        // to be embedded in Markdown and HTML. See `crate::public` for how
        // active content is kept from executing on this origin.
        (worker::Method::Get | worker::Method::Head, [prefix @ ("i" | "t"), name]) => {
            let db = Db::from_env(&env)?;
            public::handle_get(&req, &crate::r2::R2::new(&cfg.r2), &db, &ctx, prefix, name).await
        }

        // -- pages ---------------------------------------------------------
        (worker::Method::Get, ["login"]) => render_page(&env, &cfg, "/login.html", true).await,
        (worker::Method::Get, ["login.html"]) => Ok(redirect_to("/login")),

        // The panel is the root page, but only for a signed-in admin. Anyone
        // else is bounced to the login form before a single byte of the panel
        // markup is sent.
        (worker::Method::Get, []) | (worker::Method::Get, ["index.html"]) => {
            let db = Db::from_env(&env)?;
            if auth::has_valid_session(&req, &env, &db).await {
                render_page(&env, &cfg, "/index.html", false).await
            } else {
                Ok(redirect_to("/login"))
            }
        }

        // -- auth ----------------------------------------------------------
        (worker::Method::Post, ["api", "login"]) => handle_login(req, &env).await,
        (worker::Method::Post, ["api", "logout"]) => handle_logout(req, &env).await,

        // -- upload --------------------------------------------------------
        (worker::Method::Post, ["api", "upload", "check"]) => handle_upload_check(req, &env).await,
        (worker::Method::Post, ["api", "upload"]) => handle_upload(req, &env, &cfg).await,

        // -- files ---------------------------------------------------------
        (worker::Method::Get, ["api", "files"]) => handle_list_files(req, &env).await,
        (worker::Method::Get, ["api", "files", id]) => handle_get_file(req, &env, id).await,
        (worker::Method::Delete, ["api", "files", id]) => {
            handle_delete_file(req, &env, &cfg, id).await
        }

        (worker::Method::Post, ["api", "files", id, "thumbnail"]) => {
            let db = Db::from_env(&env)?;
            auth::require_admin(&req, &env, &db).await?;
            auth::check_origin(&req)?;
            if !upload::is_multipart(&req) {
                return Err(ApiError::UnsupportedMediaType("expected_multipart"));
            }
            let file = upload::handle_thumbnail(
                &req,
                &db,
                &crate::r2::R2::new(&cfg.r2),
                &current_origin(&req)?,
                id,
            )
            .await?;
            Ok(response::ok(file))
        }

        // -- tokens --------------------------------------------------------
        (worker::Method::Get, ["api", "tokens"]) => handle_list_tokens(req, &env).await,
        (worker::Method::Post, ["api", "tokens"]) => handle_create_token(req, &env).await,
        (worker::Method::Delete, ["api", "tokens", id]) => handle_delete_token(req, &env, id).await,

        // -- backup --------------------------------------------------------
        (worker::Method::Get, ["api", "backup", "latest"]) => {
            handle_download_backup(req, &env, &cfg).await
        }
        (worker::Method::Get, ["api", "backup", "status"]) => {
            handle_backup_status(req, &env, &cfg).await
        }
        // Manual trigger, handy for testing without waiting for cron.
        (worker::Method::Post, ["api", "backup", "run"]) => {
            handle_run_backup(req, &env, &cfg).await
        }

        // -- misc ----------------------------------------------------------
        (worker::Method::Get, ["api", "me"]) => handle_me(req, &env).await,

        // Path traversal / anything unrecognised: never fall through to assets
        // for an /api/ path, so a typo is a clear 404 rather than an HTML page.
        (_, ["api", ..]) => Err(ApiError::NotFound("unknown_endpoint")),
        _ => Err(ApiError::NotFound("not_found")),
    }
}

// Pages

fn current_origin(req: &Request) -> ApiResult<String> {
    auth::request_origin(req).ok_or(ApiError::Forbidden("bad_origin"))
}

/// A `302` to a path on this origin.
///
/// `Location` is deliberately relative: the same response is then correct on
/// `*.workers.dev` and on a custom domain, with no configuration.
fn redirect_to(path: &str) -> Response {
    let headers = worker::Headers::new();
    // `Headers::set` only fails on malformed names/values; both are literals
    // plus a known-safe path here. A failure would leave us without a Location,
    // so fall back to a plain 500 rather than an empty redirect loop.
    if headers.set("Location", path).is_err() || headers.set("Cache-Control", "no-store").is_err() {
        return Response::error("internal_error", 500)
            .unwrap_or_else(|_| Response::empty().unwrap());
    }
    response::with_headers(302, headers, Vec::new())
}

/// Serve an HTML page from the static assets binding, with the admin security
/// headers applied.
///
/// The checked-in HTML carries a placeholder for the Turnstile site key, which
/// only exists at runtime. The upload cap is a code constant.
async fn render_page(env: &Env, cfg: &Config, asset: &str, is_login: bool) -> ApiResult<Response> {
    let mut response = serve_asset(env, asset).await?;

    let mut html = response
        .text()
        .await
        .map_err(|e| ApiError::Internal(format!("reading {asset} failed: {e}")))?;

    if is_login {
        html = html.replace("YOUR_TURNSTILE_SITE_KEY", &cfg.turnstile_site_key);
    } else {
        html = html.replace(
            "YOUR_MAX_UPLOAD_SIZE",
            &crate::config::MAX_UPLOAD_SIZE.to_string(),
        );
    }

    let headers = worker::Headers::new();
    for (name, value) in [
        ("Content-Type", "text/html; charset=utf-8"),
        ("Content-Security-Policy", response::admin_csp()),
        ("X-Content-Type-Options", "nosniff"),
        ("Referrer-Policy", "same-origin"),
        // The panel is per-user and must never be cached by an intermediary.
        ("Cache-Control", "no-store"),
    ] {
        headers.set(name, value)?;
    }

    Ok(response::with_headers(200, headers, html.into_bytes()))
}

/// Fetch a file straight out of the Static Assets binding.
async fn serve_asset(env: &Env, path: &str) -> ApiResult<Response> {
    let assets = env
        .get_binding::<worker::Fetcher>("ASSETS")
        .map_err(|e| ApiError::Internal(format!("ASSETS binding unavailable: {e}")))?;

    let url = format!("https://assets.internal{path}");
    let req = Request::new(&url, worker::Method::Get)
        .map_err(|e| ApiError::Internal(format!("asset request failed: {e}")))?;

    assets
        .fetch_request(req)
        .await
        .map_err(|e| ApiError::Internal(format!("asset fetch failed: {e}")))
}

// Auth handlers

#[derive(Deserialize)]
struct LoginRequest {
    username: String,
    password: String,
    #[serde(rename = "cf-turnstile-response")]
    turnstile_token: String,
}

async fn handle_login(mut req: Request, env: &Env) -> ApiResult<Response> {
    // Login is same-origin from the panel, so enforce Origin here too.
    auth::check_origin(&req)?;

    let ip = client_ip(&req);
    let db = Db::from_env(env)?;

    // Turnstile is the first gate, but it is not a rate limiter: a bot can solve
    // it repeatedly. Throttle by client IP before spending a siteverify call.
    auth::check_login_allowed(&db, ip.as_deref()).await?;

    let body: LoginRequest = req
        .json()
        .await
        .map_err(|_| ApiError::BadRequest("invalid_json"))?;

    turnstile::verify(env, &body.turnstile_token, ip.as_deref()).await?;

    if !auth::verify_credentials(env, &body.username, &body.password)? {
        // Same shape as a Turnstile failure, so the response does not reveal
        // which factor was wrong.
        return Err(ApiError::Unauthorized);
    }

    auth::clear_login_failures(&db, ip.as_deref()).await?;

    let cookie = auth::create_session(env, &db).await?;

    let mut resp = response::ok(serde_json::json!({ "authenticated": true }));
    resp.headers_mut()
        .set("Set-Cookie", &auth::session_set_cookie(&cookie))?;

    Ok(resp)
}

#[derive(Deserialize, Default)]
struct LogoutRequest {
    #[serde(default)]
    all: bool,
}

async fn handle_logout(mut req: Request, env: &Env) -> ApiResult<Response> {
    auth::check_origin(&req)?;

    let text = req.text().await.unwrap_or_default();
    let body: LogoutRequest = if text.trim().is_empty() {
        LogoutRequest::default()
    } else {
        serde_json::from_str(&text).map_err(|_| ApiError::BadRequest("invalid_json"))?
    };

    if body.all {
        let db = Db::from_env(env)?;
        auth::require_admin(&req, env, &db).await?;
        auth::revoke_all_sessions(&db).await?;
    }

    let mut resp = response::ok(serde_json::json!({ "authenticated": false }));
    resp.headers_mut()
        .set("Set-Cookie", &auth::session_clear_cookie())?;

    Ok(resp)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeResponse {
    pub authenticated: bool,
    pub admin: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub principal: Option<&'static str>,
}

/// Who am I? Used by the front-end to decide between the panel and the login
/// page, and to learn whether the caller may delete files.
async fn handle_me(req: Request, env: &Env) -> ApiResult<Response> {
    let db = Db::from_env(env)?;
    match auth::authenticate(&req, env, &db).await {
        Ok(principal) => Ok(response::ok(MeResponse {
            authenticated: true,
            admin: principal.is_admin(),
            username: Some(if principal.is_admin() {
                crate::config::admin_username(env).unwrap_or_default()
            } else {
                String::new()
            }),
            principal: Some(match principal {
                Principal::Admin => "admin",
                Principal::Token { .. } => "token",
            }),
        })),
        Err(_) => Ok(response::ok(MeResponse {
            authenticated: false,
            admin: false,
            username: None,
            principal: None,
        })),
    }
}

// Upload handlers

async fn handle_upload_check(mut req: Request, env: &Env) -> ApiResult<Response> {
    let db = Db::from_env(env)?;

    // Both a session and a token may call check — the userscript uses a token.
    let principal = auth::authenticate(&req, env, &db).await?;

    // CSRF applies only to cookie-authenticated callers.
    if principal.is_admin() {
        auth::check_origin(&req)?;
    }

    let body: upload::CheckRequest = req
        .json()
        .await
        .map_err(|_| ApiError::BadRequest("invalid_json"))?;

    let result = upload::handle_check(&db, &current_origin(&req)?, body).await?;

    if let Principal::Token { id } = principal {
        let _ = db.touch_token(&id).await;
    }

    Ok(response::ok_raw(serde_json::json!({
        "success": result.success,
        "exists": result.exists,
        "file": result.file,
    })))
}

async fn handle_upload(mut req: Request, env: &Env, cfg: &Config) -> ApiResult<Response> {
    let db = Db::from_env(env)?;
    let principal = auth::authenticate(&req, env, &db).await?;

    if principal.is_admin() {
        auth::check_origin(&req)?;
    }

    if !upload::is_multipart(&req) {
        return Err(ApiError::UnsupportedMediaType("expected_multipart"));
    }

    let declared = req.headers().get("X-File-SHA256").ok().flatten();

    let origin = current_origin(&req)?;
    let outcome = upload::handle_upload(&mut req, &db, cfg, &origin, declared).await?;

    if let Principal::Token { id } = principal {
        let _ = db.touch_token(&id).await;
    }

    Ok(response::ok_raw(serde_json::json!({
        "success": true,
        "deduplicated": outcome.deduplicated,
        "file": outcome.file,
    })))
}

// File handlers

async fn handle_list_files(req: Request, env: &Env) -> ApiResult<Response> {
    let db = Db::from_env(env)?;
    auth::require_admin(&req, env, &db).await?;

    let query: files::ListQuery = req
        .query()
        .map_err(|_| ApiError::BadRequest("invalid_query"))?;
    let result = files::handle_list(&db, &current_origin(&req)?, query).await?;
    Ok(response::ok(result))
}

async fn handle_get_file(req: Request, env: &Env, id: &str) -> ApiResult<Response> {
    let db = Db::from_env(env)?;
    auth::require_admin(&req, env, &db).await?;

    let file = files::handle_get(&db, &current_origin(&req)?, id).await?;
    Ok(response::ok(file))
}

async fn handle_delete_file(
    req: Request,
    env: &Env,
    cfg: &Config,
    id: &str,
) -> ApiResult<Response> {
    let db = Db::from_env(env)?;

    // Deletion is admin-only: an API token cannot destroy data.
    auth::require_admin(&req, env, &db).await?;
    auth::check_origin(&req)?;

    files::handle_delete(&crate::r2::R2::new(&cfg.r2), &db, id).await?;
    Ok(response::no_content())
}

// Token handlers

async fn handle_list_tokens(req: Request, env: &Env) -> ApiResult<Response> {
    let db = Db::from_env(env)?;
    auth::require_admin(&req, env, &db).await?;

    let list = tokens::handle_list(&db).await?;
    Ok(response::ok(list))
}

async fn handle_create_token(mut req: Request, env: &Env) -> ApiResult<Response> {
    let db = Db::from_env(env)?;
    auth::require_admin(&req, env, &db).await?;

    auth::check_origin(&req)?;

    let body: tokens::CreateTokenRequest = req
        .json()
        .await
        .map_err(|_| ApiError::BadRequest("invalid_json"))?;

    let created = tokens::handle_create(&db, body).await?;
    Ok(response::ok(created))
}

async fn handle_delete_token(req: Request, env: &Env, id: &str) -> ApiResult<Response> {
    let db = Db::from_env(env)?;
    auth::require_admin(&req, env, &db).await?;

    auth::check_origin(&req)?;

    tokens::handle_revoke(&db, id).await?;
    Ok(response::no_content())
}

// Backup handlers

async fn handle_download_backup(req: Request, env: &Env, cfg: &Config) -> ApiResult<Response> {
    let db = Db::from_env(env)?;
    auth::require_admin(&req, env, &db).await?;

    let bytes = backup::download_latest(&crate::r2::R2::new(&cfg.r2)).await?;

    // `Headers` is a reference type; `set` mutates through the shared handle.
    let headers = worker::Headers::new();
    headers.set("Content-Type", "application/sql")?;
    headers.set("Content-Disposition", "attachment; filename=\"latest.sql\"")?;
    headers.set("Cache-Control", "no-store")?;

    Ok(response::with_headers(200, headers, bytes))
}

async fn handle_backup_status(req: Request, env: &Env, cfg: &Config) -> ApiResult<Response> {
    let db = Db::from_env(env)?;
    auth::require_admin(&req, env, &db).await?;

    let status = backup::read_status(&crate::r2::R2::new(&cfg.r2)).await?;
    Ok(response::ok(status))
}

async fn handle_run_backup(req: Request, env: &Env, cfg: &Config) -> ApiResult<Response> {
    let db = Db::from_env(env)?;
    auth::require_admin(&req, env, &db).await?;
    auth::check_origin(&req)?;

    let report = backup::run_backup_with_retries(env, cfg).await?;
    Ok(response::ok(serde_json::json!({
        "bytes": report.bytes,
        "sha256": report.sha256,
        "finishedAt": report.finished_at,
    })))
}

// Helpers

/// Best-effort client IP from Cloudflare's connecting-IP header.
fn client_ip(req: &Request) -> Option<String> {
    req.headers()
        .get("CF-Connecting-IP")
        .ok()
        .flatten()
        .filter(|s| !s.is_empty())
}
