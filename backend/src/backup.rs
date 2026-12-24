//! Daily logical backup of the D1 application tables to R2.
//! One read query takes a consistent snapshot; data is encoded as restorable SQL.
//! R2 validates SHA-256 and atomically replaces latest.sql after the PUT completes.

use crate::config::Config;
use crate::db::Db;
use crate::error::{ApiError, ApiResult};
use crate::r2::{PutOptions, R2};
use crate::utils::{now_ms, sha256_hex};
use serde::Serialize;
use worker::{Delay, Env};

/// Latest backup alias, always pointing at the most recent complete dump.
const LATEST_KEY: &str = "back/latest.sql";

/// Daily backup schedule exposed to the settings UI.
const BACKUP_CRON: &str = "0 4 * * *";

/// A dated snapshot is kept for this many days, then deleted.
const RETENTION_DAYS: i64 = 3;

/// How many times the whole job is attempted by the cron handler.
const MAX_ATTEMPTS: u32 = 3;

/// Storage key for the snapshot taken at `now_ms`.
///
/// One dump per day, so the date alone names it: re-running a manual backup on
/// the same day overwrites that day's snapshot instead of accumulating copies.
fn snapshot_key_for(now_ms: i64) -> String {
    let date = crate::s3sign::aws_timestamps(now_ms).0;
    format!("back/{}-{}-{}.sql", &date[0..4], &date[4..6], &date[6..8])
}

/// Snapshot timestamps at or before this instant are past the retention window.
fn retention_cutoff_ms(now_ms: i64) -> i64 {
    now_ms - RETENTION_DAYS * 86_400_000
}

/// Summary of a completed backup, logged and surfaced to the admin.
#[derive(Debug)]
pub struct BackupReport {
    pub bytes: u64,
    pub sha256: String,
    pub finished_at: i64,
}

/// Run one complete backup attempt.
///
/// Returns `Ok(report)` only when a verified SQL dump is sitting at
/// `back/latest.sql` in the image bucket.
async fn run_backup(db: &Db, cfg: &Config, owner: &str) -> ApiResult<BackupReport> {
    // --- 1. Produce the dump ----------------------------------------------
    db.renew_backup_lock(owner).await?;
    let _ = db.prune_login_failures().await;
    let sql = db.export_sql().await?;

    if sql.is_empty() {
        return Err(ApiError::Internal(
            "D1 SQL export produced an empty file".into(),
        ));
    }

    let sha256 = sha256_hex(&sql);
    let size = sql.len() as u64;

    let r2 = R2::new(&cfg.r2);
    let metadata = vec![
        ("backup-type".to_string(), "d1".to_string()),
        ("format".to_string(), "sql".to_string()),
        ("backup-sha256".to_string(), sha256.clone()),
        ("backup-at".to_string(), now_ms().to_string()),
    ];
    let opts = PutOptions {
        content_type: "application/sql".to_string(),
        cache_control: None,
        metadata,
    };

    let snapshot_key = snapshot_key_for(now_ms());
    db.renew_backup_lock(owner).await?;
    db.stage_object(&snapshot_key).await?;
    r2.put(&snapshot_key, &sql, opts.clone()).await?;
    db.renew_backup_lock(owner).await?;
    db.record_backup(&snapshot_key, &sha256, size).await?;
    // Only replace latest once a checksum-verified dated copy exists.
    r2.put(LATEST_KEY, &sql, opts).await?;
    db.renew_backup_lock(owner).await?;
    db.prune_backups(retention_cutoff_ms(now_ms())).await?;

    let finished_at = now_ms();

    Ok(BackupReport {
        bytes: size,
        sha256,
        finished_at,
    })
}

/// Run the backup with up to [`MAX_ATTEMPTS`] attempts.
///
/// A failed attempt is retried after a short pause. The previous latest dump is
/// only replaced after R2 has accepted a complete, checksum-verified upload.
pub async fn run_backup_with_retries(env: &Env, cfg: &Config) -> ApiResult<BackupReport> {
    let db = Db::from_env(env)?;
    let owner = db
        .acquire_backup_lock()
        .await?
        .ok_or(ApiError::TooManyRequests("backup_busy"))?;
    let result = retry_backup(&db, cfg, &owner).await;
    // Release on success and failure, without ever releasing a successor's lease.
    let released = db.release_backup_lock(&owner).await;
    let report = result?;
    released?;
    crate::cleanup::run(&db, &R2::new(&cfg.r2)).await?;
    let _ = db.prune_login_failures().await;
    Ok(report)
}

async fn retry_backup(db: &Db, cfg: &Config, owner: &str) -> ApiResult<BackupReport> {
    let mut last_err: Option<ApiError> = None;
    for attempt in 1..=MAX_ATTEMPTS {
        match run_backup(db, cfg, owner).await {
            Ok(report) => return Ok(report),
            Err(err @ (ApiError::TooManyRequests(_) | ApiError::Unprocessable(_))) => {
                return Err(err);
            }
            Err(err) => {
                last_err = Some(err);
                if attempt < MAX_ATTEMPTS {
                    // Back off between attempts.
                    Delay::from(std::time::Duration::from_millis(2_000 * attempt as u64)).await;
                }
            }
        }
    }

    Err(last_err.unwrap_or_else(|| ApiError::Internal("backup failed".into())))
}

/// Metadata describing the current backup, for the admin settings card.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupStatus {
    pub exists: bool,
    pub size: u64,
    pub sha256: Option<String>,
    pub uploaded_at: Option<i64>,
    pub cron: &'static str,
}

/// Read the status of `back/latest.sql` without downloading its body.
pub async fn read_status(r2: &R2) -> ApiResult<BackupStatus> {
    match r2.head(LATEST_KEY).await? {
        Some(obj) => Ok(BackupStatus {
            exists: true,
            size: obj.size,
            sha256: obj.metadata.get("backup-sha256").cloned(),
            uploaded_at: obj
                .metadata
                .get("backup-at")
                .and_then(|v| v.parse::<i64>().ok()),
            cron: BACKUP_CRON,
        }),
        None => Ok(BackupStatus {
            exists: false,
            size: 0,
            sha256: None,
            uploaded_at: None,
            cron: BACKUP_CRON,
        }),
    }
}

/// Download `back/latest.sql` for the admin.
pub async fn download_latest(r2: &R2) -> ApiResult<Vec<u8>> {
    let mut object = match r2.get(LATEST_KEY).await {
        Err(ApiError::NotFound(_)) => {
            return Err(ApiError::NotFound("no_backup_available"));
        }
        other => other?,
    };
    object
        .bytes()
        .await
        .map_err(|e| ApiError::Internal(format!("reading backup failed: {e}")))
}

#[cfg(test)]
mod tests {
    use super::{RETENTION_DAYS, retention_cutoff_ms, snapshot_key_for};

    #[test]
    fn snapshot_key_is_a_dated_path_under_back() {
        // 2025-01-01T00:00:00Z
        assert_eq!(snapshot_key_for(1_735_689_600_000), "back/2025-01-01.sql");
        // A later instant on the same day maps to the same key, so a rerun overwrites.
        assert_eq!(
            snapshot_key_for(1_735_689_600_000 + 3_600_000),
            "back/2025-01-01.sql"
        );
    }

    #[test]
    fn cutoff_is_exactly_the_retention_window() {
        let now = 1_735_689_600_000;
        assert_eq!(retention_cutoff_ms(now), now - RETENTION_DAYS * 86_400_000);
    }
}
