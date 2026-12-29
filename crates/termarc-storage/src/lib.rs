//! 桌面端与 MCP 进程共用的 SQLite 存储访问

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    time::Duration,
};

use serde::{Deserialize, Serialize};
use sqlx::{
    Row, SqliteConnection, SqlitePool,
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions},
};

// 长度用于分隔旧库中可能带分隔符的连接标识
fn file_resume_prefix(connection_id: &str) -> String {
    format!("sftp.resume.v1:{}:{connection_id}:", connection_id.len())
}

const BUSY_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_PENDING_MCP_APPROVALS: i64 = 32;
const CURRENT_SCHEMA_VERSION: i64 = 11;
const EXPECTED_MIGRATION_VERSIONS: [i64; 11] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];

const REQUIRED_SCHEMA_COLUMNS: &[(&str, &[&str])] = &[
    ("host_groups", &["id", "name", "sort_order"]),
    (
        "hosts",
        &[
            "id",
            "group_id",
            "name",
            "hostname",
            "port",
            "username",
            "auth_kind",
            "credential_ref",
            "created_at",
            "updated_at",
            "connect_timeout_secs",
            "auto_reconnect",
            "jump_host_id",
        ],
    ),
    (
        "host_activity",
        &["host_id", "last_connected_at", "favorite", "connect_count"],
    ),
    (
        "host_key_pins",
        &[
            "host_id",
            "algorithm",
            "fingerprint_sha256",
            "first_seen_at",
            "confirmed_at",
        ],
    ),
    (
        "mcp_host_policy",
        &[
            "host_id",
            "enabled",
            "access_level",
            "policy_revision",
            "delete_enabled",
            "shell_command_enabled",
            "updated_at",
        ],
    ),
    (
        "mcp_approval_requests",
        &[
            "id",
            "host_id",
            "host_name",
            "hostname",
            "port",
            "username",
            "client_id",
            "target_path",
            "approval_kind",
            "operation_detail",
            "request_digest",
            "created_at_unix_ms",
            "expires_at_unix_ms",
            "decision",
        ],
    ),
    (
        "mcp_path_grants",
        &[
            "id",
            "host_id",
            "operation",
            "remote_root",
            "recursive",
            "approval_mode",
        ],
    ),
    (
        "mcp_action_grants",
        &[
            "id",
            "host_id",
            "action_id",
            "argument_schema_json",
            "approval_mode",
        ],
    ),
    ("app_settings", &["key", "value_json", "updated_at"]),
    (
        "monitor_history",
        &[
            "host_id",
            "minute_started_at_unix_ms",
            "sampled_at_unix_ms",
            "cpu_usage_percent",
            "memory_usage_percent",
            "network_receive_bytes_per_second",
            "network_transmit_bytes_per_second",
        ],
    ),
    (
        "audit_events",
        &[
            "id",
            "recorded_at",
            "client_id",
            "host_id",
            "tool_name",
            "operation_summary",
            "authorization_decision",
            "execution_result",
            "duration_ms",
            "error_kind",
        ],
    ),
    ("schema_migrations", &["version", "applied_at"]),
];

/// 解析桌面端与 MCP 进程共用的当前用户数据库路径
pub fn default_database_path() -> std::io::Result<PathBuf> {
    let root = std::env::var_os("APPDATA")
        .or_else(|| std::env::var_os("LOCALAPPDATA"))
        .ok_or_else(|| std::io::Error::other("Windows user data directory is unavailable"))?;
    Ok(PathBuf::from(root)
        .join("dev.termarc.desktop")
        .join("termarc.db"))
}

/// 提供给列表工具和界面的非敏感主机字段
#[derive(Debug, Clone, Serialize)]
pub struct HostSummary {
    pub id: String,
    pub name: String,
    pub hostname: String,
    pub port: u16,
    pub username: String,
}

/// 从本机数据库读取的一条服务器监控趋势采样
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredMonitorHistorySample {
    pub sampled_at_unix_ms: i64,
    pub cpu_usage_percent: Option<f64>,
    pub memory_usage_percent: Option<f64>,
    pub network_receive_bytes_per_second: Option<i64>,
    pub network_transmit_bytes_per_second: Option<i64>,
}

/// 供存储层写入的监控历史采样
#[derive(Debug, Clone)]
pub struct MonitorHistorySampleInput {
    pub host_id: String,
    pub sampled_at_unix_ms: i64,
    pub cpu_usage_percent: Option<f64>,
    pub memory_usage_percent: Option<f64>,
    pub network_receive_bytes_per_second: Option<u64>,
    pub network_transmit_bytes_per_second: Option<u64>,
    /// 保留设置暂不可读时为 None，只写入采样
    pub retention_days: Option<u8>,
}

/// 保存给桌面端查看的 MCP 调用审计字段
#[derive(Debug, Clone)]
pub struct StoredMcpAuditEvent {
    pub id: String,
    pub recorded_at: String,
    pub client_id: Option<String>,
    pub host_id: Option<String>,
    pub host_name: Option<String>,
    pub tool_name: String,
    pub operation_summary: String,
    pub authorization_decision: String,
    pub execution_result: String,
    pub duration_ms: u64,
    pub error_kind: Option<String>,
}

/// 供桌面 MCP 设置页展示的主机授权状态
#[derive(Debug, Clone)]
pub struct StoredMcpHostPolicy {
    pub id: String,
    pub name: String,
    pub hostname: String,
    pub port: u16,
    pub username: String,
    pub enabled: bool,
    pub access_level: u8,
    pub write_roots: Vec<String>,
    pub directory_create_enabled: bool,
    pub file_write_enabled: bool,
    pub command_action_ids: Vec<String>,
    pub delete_enabled: bool,
    pub shell_command_enabled: bool,
}

/// 桌面端确认前暂存的一次 MCP 高风险操作
#[derive(Debug, Clone)]
pub struct StoredMcpApprovalRequest {
    pub id: String,
    pub host_id: String,
    pub host_name: String,
    pub hostname: String,
    pub port: u16,
    pub username: String,
    pub client_id: Option<String>,
    pub target_path: String,
    pub approval_kind: String,
    pub operation_detail: String,
    pub request_digest: String,
    pub expires_at_unix_ms: i64,
}

/// 写入共享数据库的一次性 MCP 桌面审批请求
pub struct McpApprovalRequestDraft<'a> {
    pub id: &'a str,
    pub host_id: &'a str,
    pub host_name: &'a str,
    pub hostname: &'a str,
    pub port: u16,
    pub username: &'a str,
    pub client_id: Option<&'a str>,
    pub target_path: &'a str,
    pub approval_kind: &'a str,
    pub operation_detail: &'a str,
    pub request_digest: &'a str,
    pub created_at_unix_ms: i64,
    pub expires_at_unix_ms: i64,
}

/// MCP 桌面审批请求已被用户处理后的决定
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum McpApprovalDecision {
    Pending,
    Approved,
    Denied,
    Expired,
    Cancelled,
    Missing,
}

/// 要保存的 MCP 固定命令动作授权
pub struct McpActionGrantDraft {
    pub action_id: String,
    pub argument_schema_json: String,
}

/// 要保存的单台主机 MCP 权限和路径授权
pub struct McpHostPolicyDraft {
    pub host_id: String,
    pub access_level: u8,
    pub write_roots: Vec<String>,
    pub directory_create_enabled: bool,
    pub file_write_enabled: bool,
    pub command_action_grants: Vec<McpActionGrantDraft>,
    pub delete_enabled: bool,
    pub shell_command_enabled: bool,
}

/// 连接管理页面需要的非敏感连接配置
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredConnection {
    pub id: String,
    pub group_id: Option<String>,
    pub group_name: Option<String>,
    pub name: String,
    pub hostname: String,
    pub port: u16,
    pub username: String,
    pub auth_kind: String,
    pub connect_timeout_secs: u16,
    pub auto_reconnect: bool,
    pub jump_host_id: Option<String>,
    pub favorite: bool,
    pub last_connected_at: Option<String>,
    #[serde(skip_serializing)]
    pub credential_ref: Option<String>,
}

/// 已保存的连接分组及其连接数量
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredGroup {
    pub id: String,
    pub name: String,
    pub sort_order: i64,
    pub connection_count: i64,
}

/// 已由用户确认的 SSH 主机密钥指纹
#[derive(Debug, Clone)]
pub struct StoredHostKeyPin {
    pub algorithm: String,
    pub fingerprint_sha256: String,
}

/// SQLite 保存连接配置时使用的非敏感字段与凭据引用
#[derive(Clone, Copy)]
pub struct ConnectionStorageInput<'a> {
    pub id: &'a str,
    pub group_id: Option<&'a str>,
    pub name: &'a str,
    pub hostname: &'a str,
    pub port: u16,
    pub username: &'a str,
    pub auth_kind: &'a str,
    pub connect_timeout_secs: u16,
    pub auto_reconnect: bool,
    pub jump_host_id: Option<&'a str>,
    pub credential_ref: &'a str,
    pub host_key_pin: Option<(&'a str, &'a str)>,
}

/// 支持显式读写模式的共享 SQLite 连接池
#[derive(Clone)]
pub struct Store {
    pool: SqlitePool,
}

impl Store {
    /// 等待数据库连接池关闭全部连接
    pub async fn close(&self) {
        self.pool.close().await;
    }

    /// 为桌面进程打开用户数据库并应用本地配置
    pub async fn open_writable(path: impl AsRef<Path>) -> sqlx::Result<Self> {
        let options = SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(true)
            .foreign_keys(true)
            .journal_mode(SqliteJournalMode::Wal)
            .busy_timeout(BUSY_TIMEOUT);
        let pool = SqlitePoolOptions::new()
            .max_connections(5)
            .connect_with(options)
            .await?;
        Ok(Self { pool })
    }

    /// 打开已有配置供 MCP 读写授权审计，不创建数据库或执行迁移
    pub async fn open_mcp(path: impl AsRef<Path>) -> sqlx::Result<Self> {
        let options = SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(false)
            .foreign_keys(true)
            .busy_timeout(BUSY_TIMEOUT);
        let pool = SqlitePoolOptions::new()
            .max_connections(3)
            .connect_with(options)
            .await?;
        let store = Self { pool };
        {
            let mut connection = store.pool.acquire().await?;
            check_sqlite_integrity(&mut connection).await?;
        }
        store.verify_current_schema().await?;
        Ok(store)
    }

    /// 以只读模式打开现有数据库
    pub async fn open_read_only(path: impl AsRef<Path>) -> sqlx::Result<Self> {
        let options = SqliteConnectOptions::new()
            .filename(path)
            .read_only(true)
            .foreign_keys(true)
            .busy_timeout(BUSY_TIMEOUT);
        let pool = SqlitePoolOptions::new()
            .max_connections(3)
            .connect_with(options)
            .await?;
        Ok(Self { pool })
    }

    /// 在独占写事务中升级数据库并核对结构，校验失败时回滚全部迁移
    pub async fn migrate(&self) -> sqlx::Result<()> {
        let mut connection = self.pool.acquire().await?;
        sqlx::query("BEGIN EXCLUSIVE")
            .execute(&mut *connection)
            .await?;
        let migration = async {
            check_sqlite_integrity(&mut connection).await?;
            let version: i64 = sqlx::query_scalar("PRAGMA user_version")
                .fetch_one(&mut *connection)
                .await?;
            if version > CURRENT_SCHEMA_VERSION {
                return Err(sqlx::Error::Protocol(format!(
                    "Database schema version {version} is newer than this application"
                )));
            }
            if version < 1 {
                sqlx::raw_sql(include_str!("../migrations/0001_initial.sql"))
                    .execute(&mut *connection)
                    .await?;
            }
            if version < 2 {
                sqlx::raw_sql(include_str!("../migrations/0002_connection_settings.sql"))
                    .execute(&mut *connection)
                    .await?;
            }
            if version < 3 {
                sqlx::raw_sql(include_str!(
                    "../migrations/0003_mcp_local_file_transfer.sql"
                ))
                .execute(&mut *connection)
                .await?;
            }
            if version < 4 {
                sqlx::raw_sql(include_str!("../migrations/0004_mcp_delete_approval.sql"))
                    .execute(&mut *connection)
                    .await?;
            }
            if version < 5 {
                sqlx::raw_sql(include_str!("../migrations/0005_mcp_level_three.sql"))
                    .execute(&mut *connection)
                    .await?;
            }
            if version < 6 {
                sqlx::raw_sql(include_str!(
                    "../migrations/0006_remove_mcp_directory_and_transfer.sql"
                ))
                .execute(&mut *connection)
                .await?;
            }
            if version < 7 {
                sqlx::raw_sql(include_str!(
                    "../migrations/0007_remove_mcp_local_path_grants.sql"
                ))
                .execute(&mut *connection)
                .await?;
            }
            if version < 8 {
                sqlx::raw_sql(include_str!("../migrations/0008_mcp_access_levels.sql"))
                    .execute(&mut *connection)
                    .await?;
            }
            if version < 9 {
                sqlx::raw_sql(include_str!("../migrations/0009_mcp_delete_scope.sql"))
                    .execute(&mut *connection)
                    .await?;
            }
            if version < 10 {
                sqlx::raw_sql(include_str!("../migrations/0010_connection_jump_host.sql"))
                    .execute(&mut *connection)
                    .await?;
            }
            if version < 11 {
                sqlx::raw_sql(include_str!("../migrations/0011_monitor_history.sql"))
                    .execute(&mut *connection)
                    .await?;
            }
            // 在同一个连接上校验，确保未提交的新表和迁移记录都可见
            Self::verify_schema_on(&mut connection).await
        }
        .await;

        match migration {
            Ok(()) => {
                sqlx::query("COMMIT").execute(&mut *connection).await?;
                Ok(())
            }
            Err(error) => {
                let _ = sqlx::query("ROLLBACK").execute(&mut *connection).await;
                Err(error)
            }
        }
    }

    /// 确认数据库完整匹配当前应用 schema
    pub async fn verify_current_schema(&self) -> sqlx::Result<()> {
        let mut connection = self.pool.acquire().await?;
        Self::verify_schema_on(&mut connection).await
    }

    async fn verify_schema_on(connection: &mut SqliteConnection) -> sqlx::Result<()> {
        let version: i64 = sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&mut *connection)
            .await?;
        if version != CURRENT_SCHEMA_VERSION {
            return Err(sqlx::Error::Protocol(format!(
                "Database schema version {version} does not match required version {CURRENT_SCHEMA_VERSION}"
            )));
        }

        let migrations: Vec<i64> =
            sqlx::query_scalar("SELECT version FROM schema_migrations ORDER BY version")
                .fetch_all(&mut *connection)
                .await?;
        if migrations != EXPECTED_MIGRATION_VERSIONS {
            return Err(sqlx::Error::Protocol(
                "Database migration history is incomplete or unsupported".to_owned(),
            ));
        }

        for (table, required_columns) in REQUIRED_SCHEMA_COLUMNS {
            let columns: HashSet<String> =
                sqlx::query_scalar("SELECT name FROM pragma_table_info(?)")
                    .bind(*table)
                    .fetch_all(&mut *connection)
                    .await?
                    .into_iter()
                    .collect();
            let missing = required_columns
                .iter()
                .filter(|column| !columns.contains(**column))
                .copied()
                .collect::<Vec<_>>();
            if !missing.is_empty() {
                return Err(sqlx::Error::Protocol(format!(
                    "Database table {table} is missing required columns: {}",
                    missing.join(", ")
                )));
            }
        }
        Ok(())
    }

    /// 读取一项非敏感应用设置的 JSON 值
    pub async fn get_app_setting(&self, key: &str) -> sqlx::Result<Option<String>> {
        sqlx::query_scalar("SELECT value_json FROM app_settings WHERE key = ?")
            .bind(key)
            .fetch_optional(&self.pool)
            .await
    }

    /// 原子保存一项非敏感应用设置
    pub async fn set_app_setting(&self, key: &str, value_json: &str) -> sqlx::Result<()> {
        sqlx::query(
            "INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, datetime('now')) \
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
        )
        .bind(key)
        .bind(value_json)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// 断点元数据已在 Core 用当前 Windows 用户身份保护，独立存储以便原子认领
    pub async fn insert_file_resume(
        &self,
        connection_id: &str,
        id: &str,
        protected_json: &str,
    ) -> sqlx::Result<()> {
        let key = format!("{}{id}", file_resume_prefix(connection_id));
        // 连接已删除时不能重新写入失去归属的记录
        let result = sqlx::query(
            "INSERT INTO app_settings(key, value_json, updated_at) \
             SELECT ?, ?, datetime('now') WHERE EXISTS (SELECT 1 FROM hosts WHERE id = ?)",
        )
        .bind(key)
        .bind(protected_json)
        .bind(connection_id)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 0 {
            return Err(sqlx::Error::RowNotFound);
        }
        Ok(())
    }

    /// 原子地接手或推进断点。旧版本已被其他窗口更新或放弃时禁止重新创建
    pub async fn replace_file_resume(
        &self,
        connection_id: &str,
        previous_id: &str,
        previous_payload: &str,
        next_id: &str,
        next_payload: &str,
    ) -> sqlx::Result<bool> {
        let prefix = file_resume_prefix(connection_id);
        let result = sqlx::query(
            "UPDATE app_settings SET key = ?, value_json = ?, updated_at = datetime('now') \
             WHERE key = ? AND value_json = ? AND EXISTS (SELECT 1 FROM hosts WHERE id = ?)",
        )
        .bind(format!("{prefix}{next_id}"))
        .bind(next_payload)
        .bind(format!("{prefix}{previous_id}"))
        .bind(previous_payload)
        .bind(connection_id)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() == 1)
    }

    /// 仅读取指定连接的断点，可按编号选取一项
    pub async fn file_resumes(
        &self,
        connection_id: &str,
        id: Option<&str>,
    ) -> sqlx::Result<Vec<(String, String)>> {
        let prefix = file_resume_prefix(connection_id);
        if let Some(id) = id {
            let value = self.get_app_setting(&format!("{prefix}{id}")).await?;
            return Ok(value
                .map(|data| (id.to_owned(), data))
                .into_iter()
                .collect());
        }
        sqlx::query_as(
            "SELECT substr(key,length(?1)+1), value_json FROM app_settings \
             WHERE substr(key,1,length(?1)) = ?1 ORDER BY updated_at, key",
        )
        .bind(prefix)
        .fetch_all(&self.pool)
        .await
    }

    /// 只有读取后未被其他窗口取走或更新的版本才允许继续使用
    pub async fn consume_file_resume(
        &self,
        connection_id: &str,
        id: &str,
        protected_json: &str,
    ) -> sqlx::Result<bool> {
        let result = sqlx::query("DELETE FROM app_settings WHERE key = ? AND value_json = ?")
            .bind(format!("{}{id}", file_resume_prefix(connection_id)))
            .bind(protected_json)
            .execute(&self.pool)
            .await?;
        Ok(result.rows_affected() == 1)
    }

    /// 保存当前分钟最新的指标，已知保留期限时清理该主机的过期采样
    pub async fn record_monitor_history_sample(
        &self,
        sample: &MonitorHistorySampleInput,
    ) -> sqlx::Result<()> {
        if sample.sampled_at_unix_ms < 0
            || sample
                .retention_days
                .is_some_and(|days| ![1, 7, 30].contains(&days))
        {
            return Err(sqlx::Error::Protocol(
                "Monitor history retention or timestamp is invalid".to_owned(),
            ));
        }
        let minute_started_at_unix_ms = sample.sampled_at_unix_ms.div_euclid(60_000) * 60_000;
        let network_receive_bytes_per_second = sample
            .network_receive_bytes_per_second
            .map(i64::try_from)
            .transpose()
            .map_err(|_| {
                sqlx::Error::Protocol("Monitor receive rate exceeds SQLite range".to_owned())
            })?;
        let network_transmit_bytes_per_second = sample
            .network_transmit_bytes_per_second
            .map(i64::try_from)
            .transpose()
            .map_err(|_| {
                sqlx::Error::Protocol("Monitor transmit rate exceeds SQLite range".to_owned())
            })?;
        let mut transaction = self.pool.begin().await?;
        sqlx::query(
            "INSERT INTO monitor_history (host_id, minute_started_at_unix_ms, sampled_at_unix_ms, \
             cpu_usage_percent, memory_usage_percent, network_receive_bytes_per_second, \
             network_transmit_bytes_per_second) VALUES (?, ?, ?, ?, ?, ?, ?) \
             ON CONFLICT(host_id, minute_started_at_unix_ms) DO UPDATE SET \
             sampled_at_unix_ms = excluded.sampled_at_unix_ms, \
             cpu_usage_percent = excluded.cpu_usage_percent, \
             memory_usage_percent = excluded.memory_usage_percent, \
             network_receive_bytes_per_second = excluded.network_receive_bytes_per_second, \
             network_transmit_bytes_per_second = excluded.network_transmit_bytes_per_second \
             WHERE excluded.sampled_at_unix_ms >= monitor_history.sampled_at_unix_ms",
        )
        .bind(&sample.host_id)
        .bind(minute_started_at_unix_ms)
        .bind(sample.sampled_at_unix_ms)
        .bind(sample.cpu_usage_percent)
        .bind(sample.memory_usage_percent)
        .bind(network_receive_bytes_per_second)
        .bind(network_transmit_bytes_per_second)
        .execute(&mut *transaction)
        .await?;
        if let Some(retention_days) = sample.retention_days {
            let cutoff_unix_ms = sample
                .sampled_at_unix_ms
                .saturating_sub(i64::from(retention_days) * 24 * 60 * 60 * 1000);
            sqlx::query(
                "DELETE FROM monitor_history WHERE host_id = ? AND minute_started_at_unix_ms < ?",
            )
            .bind(&sample.host_id)
            .bind(cutoff_unix_ms)
            .execute(&mut *transaction)
            .await?;
        }
        transaction.commit().await
    }

    /// 删除所有服务器超出保留期限的监控采样
    pub async fn prune_monitor_history_before(&self, cutoff_unix_ms: i64) -> sqlx::Result<u64> {
        let result = sqlx::query("DELETE FROM monitor_history WHERE minute_started_at_unix_ms < ?")
            .bind(cutoff_unix_ms)
            .execute(&self.pool)
            .await?;
        Ok(result.rows_affected())
    }

    /// 按指定时间范围读取并降采样监控趋势
    pub async fn list_monitor_history(
        &self,
        host_id: &str,
        range_start_unix_ms: i64,
        range_end_unix_ms: i64,
        step_ms: i64,
        limit: i64,
    ) -> sqlx::Result<Vec<StoredMonitorHistorySample>> {
        if range_start_unix_ms < 0
            || range_end_unix_ms < range_start_unix_ms
            || step_ms < 60_000
            || limit <= 0
            || limit > 600
        {
            return Err(sqlx::Error::Protocol(
                "Monitor history query range is invalid".to_owned(),
            ));
        }
        let range_start_unix_ms = range_start_unix_ms.div_euclid(60_000) * 60_000;
        let rows = sqlx::query(
            "WITH ranked AS ( \
             SELECT sampled_at_unix_ms, cpu_usage_percent, memory_usage_percent, \
             network_receive_bytes_per_second, network_transmit_bytes_per_second, \
             ROW_NUMBER() OVER (PARTITION BY minute_started_at_unix_ms / ? \
             ORDER BY sampled_at_unix_ms DESC) AS sample_rank \
             FROM monitor_history WHERE host_id = ? AND minute_started_at_unix_ms >= ? \
             AND minute_started_at_unix_ms <= ? \
             ) SELECT sampled_at_unix_ms, cpu_usage_percent, memory_usage_percent, \
             network_receive_bytes_per_second, network_transmit_bytes_per_second \
             FROM ranked WHERE sample_rank = 1 ORDER BY sampled_at_unix_ms ASC LIMIT ?",
        )
        .bind(step_ms)
        .bind(host_id)
        .bind(range_start_unix_ms)
        .bind(range_end_unix_ms)
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter()
            .map(|row| {
                Ok(StoredMonitorHistorySample {
                    sampled_at_unix_ms: row.try_get("sampled_at_unix_ms")?,
                    cpu_usage_percent: row.try_get("cpu_usage_percent")?,
                    memory_usage_percent: row.try_get("memory_usage_percent")?,
                    network_receive_bytes_per_second: row
                        .try_get("network_receive_bytes_per_second")?,
                    network_transmit_bytes_per_second: row
                        .try_get("network_transmit_bytes_per_second")?,
                })
            })
            .collect()
    }

    /// 按名称、主机、用户名或分组筛选连接
    pub async fn list_connections(
        &self,
        query: Option<&str>,
    ) -> sqlx::Result<Vec<StoredConnection>> {
        let rows = if let Some(query) = query.filter(|value| !value.trim().is_empty()) {
            let pattern = format!("%{}%", query.trim());
            sqlx::query(
                "SELECT h.id, h.group_id, g.name AS group_name, h.name, h.hostname, h.port, \
                 h.username, h.auth_kind, h.connect_timeout_secs, h.auto_reconnect, h.jump_host_id, \
                 h.credential_ref, COALESCE(a.favorite, 0) AS favorite, a.last_connected_at \
                 FROM hosts h LEFT JOIN host_groups g ON g.id = h.group_id \
                 LEFT JOIN host_activity a ON a.host_id = h.id \
                 WHERE h.name LIKE ? COLLATE NOCASE OR h.hostname LIKE ? COLLATE NOCASE \
                 OR h.username LIKE ? COLLATE NOCASE OR COALESCE(g.name, '') LIKE ? COLLATE NOCASE \
                 ORDER BY favorite DESC, COALESCE(g.sort_order, 2147483647), g.name COLLATE NOCASE, h.name COLLATE NOCASE",
            )
            .bind(&pattern)
            .bind(&pattern)
            .bind(&pattern)
            .bind(&pattern)
            .fetch_all(&self.pool)
            .await?
        } else {
            sqlx::query(
                "SELECT h.id, h.group_id, g.name AS group_name, h.name, h.hostname, h.port, \
                 h.username, h.auth_kind, h.connect_timeout_secs, h.auto_reconnect, h.jump_host_id, \
                 h.credential_ref, COALESCE(a.favorite, 0) AS favorite, a.last_connected_at \
                 FROM hosts h LEFT JOIN host_groups g ON g.id = h.group_id \
                 LEFT JOIN host_activity a ON a.host_id = h.id \
                 ORDER BY favorite DESC, COALESCE(g.sort_order, 2147483647), g.name COLLATE NOCASE, h.name COLLATE NOCASE",
            )
            .fetch_all(&self.pool)
            .await?
        };

        rows.into_iter().map(connection_from_row).collect()
    }

    /// 按 ID 查询单个连接
    pub async fn get_connection(&self, id: &str) -> sqlx::Result<Option<StoredConnection>> {
        let row = sqlx::query(
            "SELECT h.id, h.group_id, g.name AS group_name, h.name, h.hostname, h.port, \
             h.username, h.auth_kind, h.connect_timeout_secs, h.auto_reconnect, h.jump_host_id, \
             h.credential_ref, COALESCE(a.favorite, 0) AS favorite, a.last_connected_at \
             FROM hosts h LEFT JOIN host_groups g ON g.id = h.group_id \
             LEFT JOIN host_activity a ON a.host_id = h.id WHERE h.id = ?",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;
        row.map(connection_from_row).transpose()
    }

    /// 在单条数据库读取中验证 MCP 总开关与主机授权并读取连接配置
    pub async fn get_mcp_authorized_connection(
        &self,
        id: &str,
    ) -> sqlx::Result<Option<StoredConnection>> {
        self.get_mcp_authorized_connection_at_least(id, 1).await
    }

    /// 按最低权限等级验证 MCP 主机访问并读取连接配置
    pub async fn get_mcp_authorized_connection_at_least(
        &self,
        id: &str,
        minimum_access_level: u8,
    ) -> sqlx::Result<Option<StoredConnection>> {
        let row = sqlx::query(
            "SELECT h.id, h.group_id, g.name AS group_name, h.name, h.hostname, h.port, \
             h.username, h.auth_kind, h.connect_timeout_secs, h.auto_reconnect, h.jump_host_id, \
             h.credential_ref, COALESCE(a.favorite, 0) AS favorite, a.last_connected_at \
             FROM hosts h LEFT JOIN host_groups g ON g.id = h.group_id \
             LEFT JOIN host_activity a ON a.host_id = h.id \
             WHERE h.id = ? \
             AND EXISTS (SELECT 1 FROM app_settings WHERE key = 'mcp_enabled' AND value_json = 'true') \
             AND EXISTS (SELECT 1 FROM mcp_host_policy p WHERE p.host_id = h.id \
                        AND p.enabled = 1 AND p.access_level BETWEEN ? AND 4)",
        )
        .bind(id)
        .bind(i64::from(minimum_access_level))
        .fetch_optional(&self.pool)
        .await?;
        row.map(connection_from_row).transpose()
    }

    /// 在单条数据库读取中验证状态查询权限并读取连接配置
    pub async fn get_mcp_authorized_command(
        &self,
        id: &str,
    ) -> sqlx::Result<Option<StoredConnection>> {
        let row = sqlx::query(
            "SELECT h.id, h.group_id, g.name AS group_name, h.name, h.hostname, h.port, \
             h.username, h.auth_kind, h.connect_timeout_secs, h.auto_reconnect, h.jump_host_id, \
             h.credential_ref, COALESCE(a.favorite, 0) AS favorite, a.last_connected_at \
             FROM hosts h LEFT JOIN host_groups g ON g.id = h.group_id \
             LEFT JOIN host_activity a ON a.host_id = h.id \
             WHERE h.id = ? \
             AND EXISTS (SELECT 1 FROM app_settings WHERE key = 'mcp_enabled' AND value_json = 'true') \
             AND EXISTS (SELECT 1 FROM mcp_host_policy p WHERE p.host_id = h.id \
                        AND p.enabled = 1 AND p.access_level BETWEEN 1 AND 4)",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;
        row.map(connection_from_row).transpose()
    }

    /// 在同一 SQLite 快照中验证桌面审批删除授权并读取远程范围
    pub async fn get_mcp_authorized_delete_path(
        &self,
        id: &str,
    ) -> sqlx::Result<Option<(StoredConnection, Vec<String>)>> {
        let mut transaction = self.pool.begin().await?;
        let Some(row) = sqlx::query(
            "SELECT h.id, h.group_id, g.name AS group_name, h.name, h.hostname, h.port, \
             h.username, h.auth_kind, h.connect_timeout_secs, h.auto_reconnect, h.jump_host_id, \
             h.credential_ref, COALESCE(a.favorite, 0) AS favorite, a.last_connected_at \
             FROM hosts h LEFT JOIN host_groups g ON g.id = h.group_id \
             LEFT JOIN host_activity a ON a.host_id = h.id \
             INNER JOIN mcp_host_policy p ON p.host_id = h.id AND p.enabled = 1 \
                  AND p.access_level = 4 AND p.delete_enabled = 1 \
             WHERE h.id = ? \
             AND EXISTS (SELECT 1 FROM app_settings WHERE key = 'mcp_enabled' AND value_json = 'true')",
        )
        .bind(id)
        .fetch_optional(&mut *transaction)
        .await?
        else {
            return Ok(None);
        };
        let connection = connection_from_row(row)?;
        let roots = sqlx::query_scalar::<_, String>(
            "SELECT remote_root FROM mcp_path_grants \
             WHERE host_id = ? AND operation = 'delete_path' AND recursive = 1 \
             AND approval_mode = 'desktop' ORDER BY remote_root",
        )
        .bind(id)
        .fetch_all(&mut *transaction)
        .await?;
        transaction.commit().await?;
        Ok(Some((connection, roots)))
    }

    /// 在同一数据库读取中验证 Level 3 Shell 授权并读取连接配置
    pub async fn get_mcp_authorized_shell_command(
        &self,
        id: &str,
    ) -> sqlx::Result<Option<StoredConnection>> {
        let row = sqlx::query(
            "SELECT h.id, h.group_id, g.name AS group_name, h.name, h.hostname, h.port, \
             h.username, h.auth_kind, h.connect_timeout_secs, h.auto_reconnect, h.jump_host_id, \
             h.credential_ref, COALESCE(a.favorite, 0) AS favorite, a.last_connected_at \
             FROM hosts h LEFT JOIN host_groups g ON g.id = h.group_id \
             LEFT JOIN host_activity a ON a.host_id = h.id \
             INNER JOIN mcp_host_policy p ON p.host_id = h.id \
                  AND p.enabled = 1 AND p.access_level BETWEEN 3 AND 4 AND p.shell_command_enabled = 1 \
             WHERE h.id = ? \
             AND EXISTS (SELECT 1 FROM app_settings WHERE key = 'mcp_enabled' AND value_json = 'true')",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;
        row.map(connection_from_row).transpose()
    }

    /// 暂存一次限时的桌面审批请求并限制同时等待的请求数量
    pub async fn create_mcp_approval_request(
        &self,
        request: McpApprovalRequestDraft<'_>,
    ) -> sqlx::Result<bool> {
        let mut transaction = self.pool.begin().await?;
        sqlx::query("DELETE FROM mcp_approval_requests WHERE expires_at_unix_ms <= ?")
            .bind(request.created_at_unix_ms)
            .execute(&mut *transaction)
            .await?;
        let pending_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM mcp_approval_requests \
             WHERE decision = 'pending' AND expires_at_unix_ms > ?",
        )
        .bind(request.created_at_unix_ms)
        .fetch_one(&mut *transaction)
        .await?;
        if pending_count >= MAX_PENDING_MCP_APPROVALS {
            transaction.commit().await?;
            return Ok(false);
        }
        sqlx::query(
            "INSERT INTO mcp_approval_requests \
             (id, host_id, host_name, hostname, port, username, client_id, target_path, \
              approval_kind, operation_detail, request_digest, created_at_unix_ms, \
              expires_at_unix_ms, decision) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')",
        )
        .bind(request.id)
        .bind(request.host_id)
        .bind(request.host_name)
        .bind(request.hostname)
        .bind(i64::from(request.port))
        .bind(request.username)
        .bind(request.client_id)
        .bind(request.target_path)
        .bind(request.approval_kind)
        .bind(request.operation_detail)
        .bind(request.request_digest)
        .bind(request.created_at_unix_ms)
        .bind(request.expires_at_unix_ms)
        .execute(&mut *transaction)
        .await?;
        transaction.commit().await?;
        Ok(true)
    }

    /// 列出尚未过期且等待桌面处理的 MCP 审批请求
    pub async fn list_pending_mcp_approval_requests(
        &self,
        now_unix_ms: i64,
    ) -> sqlx::Result<Vec<StoredMcpApprovalRequest>> {
        let mut transaction = self.pool.begin().await?;
        sqlx::query(
            "UPDATE mcp_approval_requests SET decision = 'expired' \
             WHERE decision = 'pending' AND expires_at_unix_ms <= ?",
        )
        .bind(now_unix_ms)
        .execute(&mut *transaction)
        .await?;
        sqlx::query("DELETE FROM mcp_approval_requests WHERE expires_at_unix_ms <= ?")
            .bind(now_unix_ms)
            .execute(&mut *transaction)
            .await?;
        let rows = sqlx::query(
            "SELECT id, host_id, host_name, hostname, port, username, client_id, target_path, \
             approval_kind, operation_detail, request_digest, expires_at_unix_ms \
             FROM mcp_approval_requests \
             WHERE decision = 'pending' AND expires_at_unix_ms > ? \
             ORDER BY created_at_unix_ms, id LIMIT ?",
        )
        .bind(now_unix_ms)
        .bind(MAX_PENDING_MCP_APPROVALS)
        .fetch_all(&mut *transaction)
        .await?;
        transaction.commit().await?;
        rows.into_iter()
            .map(|row| {
                let port: i64 = row.try_get("port")?;
                let port = u16::try_from(port).map_err(|error| sqlx::Error::ColumnDecode {
                    index: "port".to_owned(),
                    source: Box::new(error),
                })?;
                Ok(StoredMcpApprovalRequest {
                    id: row.try_get("id")?,
                    host_id: row.try_get("host_id")?,
                    host_name: row.try_get("host_name")?,
                    hostname: row.try_get("hostname")?,
                    port,
                    username: row.try_get("username")?,
                    client_id: row.try_get("client_id")?,
                    target_path: row.try_get("target_path")?,
                    approval_kind: row.try_get("approval_kind")?,
                    operation_detail: row.try_get("operation_detail")?,
                    request_digest: row.try_get("request_digest")?,
                    expires_at_unix_ms: row.try_get("expires_at_unix_ms")?,
                })
            })
            .collect()
    }

    /// 将一次仍有效且参数摘要匹配的审批请求设为批准或拒绝
    pub async fn resolve_mcp_approval_request(
        &self,
        id: &str,
        request_digest: &str,
        approve: bool,
        now_unix_ms: i64,
    ) -> sqlx::Result<bool> {
        let decision = if approve { "approved" } else { "denied" };
        let result = sqlx::query(
            "UPDATE mcp_approval_requests SET decision = ? \
             WHERE id = ? AND request_digest = ? AND decision = 'pending' \
               AND expires_at_unix_ms > ?",
        )
        .bind(decision)
        .bind(id)
        .bind(request_digest)
        .bind(now_unix_ms)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() == 1)
    }

    /// 读取并消费桌面已处理的审批决定
    pub async fn take_mcp_approval_decision(
        &self,
        id: &str,
        request_digest: &str,
        now_unix_ms: i64,
    ) -> sqlx::Result<McpApprovalDecision> {
        let mut transaction = self.pool.begin().await?;
        sqlx::query(
            "UPDATE mcp_approval_requests SET decision = 'expired' \
             WHERE id = ? AND request_digest = ? AND decision = 'pending' \
               AND expires_at_unix_ms <= ?",
        )
        .bind(id)
        .bind(request_digest)
        .bind(now_unix_ms)
        .execute(&mut *transaction)
        .await?;
        let decision = sqlx::query_scalar::<_, String>(
            "SELECT decision FROM mcp_approval_requests WHERE id = ? AND request_digest = ?",
        )
        .bind(id)
        .bind(request_digest)
        .fetch_optional(&mut *transaction)
        .await?;
        let decision = match decision.as_deref() {
            Some("pending") => McpApprovalDecision::Pending,
            Some("approved") => McpApprovalDecision::Approved,
            Some("denied") => McpApprovalDecision::Denied,
            Some("expired") => McpApprovalDecision::Expired,
            Some("cancelled") => McpApprovalDecision::Cancelled,
            _ => McpApprovalDecision::Missing,
        };
        if decision != McpApprovalDecision::Pending {
            sqlx::query("DELETE FROM mcp_approval_requests WHERE id = ? AND request_digest = ?")
                .bind(id)
                .bind(request_digest)
                .execute(&mut *transaction)
                .await?;
        }
        transaction.commit().await?;
        Ok(decision)
    }

    /// 取消仍在等待桌面确认的 MCP 请求
    pub async fn cancel_mcp_approval_request(
        &self,
        id: &str,
        request_digest: &str,
        now_unix_ms: i64,
    ) -> sqlx::Result<()> {
        sqlx::query(
            "UPDATE mcp_approval_requests SET decision = 'cancelled' \
             WHERE id = ? AND request_digest = ? AND decision = 'pending' \
               AND expires_at_unix_ms > ?",
        )
        .bind(id)
        .bind(request_digest)
        .bind(now_unix_ms)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// 按指定 MCP 操作读取主机授权和允许访问的目录根路径
    pub async fn get_mcp_authorized_connection_and_path_roots(
        &self,
        id: &str,
        operation: &str,
        minimum_access_level: u8,
    ) -> sqlx::Result<Option<(StoredConnection, Vec<String>)>> {
        if !matches!(operation, "create_directory" | "write_file") {
            return Ok(None);
        }
        let rows = sqlx::query(
            "SELECT h.id, h.group_id, g.name AS group_name, h.name, h.hostname, h.port, \
             h.username, h.auth_kind, h.connect_timeout_secs, h.auto_reconnect, h.jump_host_id, \
             h.credential_ref, COALESCE(a.favorite, 0) AS favorite, a.last_connected_at, \
             path_grant.remote_root \
             FROM hosts h LEFT JOIN host_groups g ON g.id = h.group_id \
             LEFT JOIN host_activity a ON a.host_id = h.id \
             INNER JOIN mcp_host_policy p ON p.host_id = h.id \
             AND p.enabled = 1 AND p.access_level BETWEEN ? AND 4 \
             LEFT JOIN mcp_path_grants path_grant ON path_grant.host_id = h.id \
                 AND path_grant.operation = ? AND path_grant.recursive = 1 \
                 AND path_grant.approval_mode = 'unattended' \
             WHERE h.id = ? \
             AND EXISTS (SELECT 1 FROM app_settings WHERE key = 'mcp_enabled' AND value_json = 'true') \
             ORDER BY path_grant.remote_root",
        )
        .bind(i64::from(minimum_access_level))
        .bind(operation)
        .bind(id)
        .fetch_all(&self.pool)
        .await?;
        if rows.is_empty() {
            return Ok(None);
        }

        let mut connection = None;
        let mut allowed_roots = Vec::new();
        for row in rows {
            let remote_root: Option<String> = row.try_get("remote_root")?;
            let stored = connection_from_row(row)?;
            if connection.is_none() {
                connection = Some(stored);
            }
            if let Some(remote_root) = remote_root {
                allowed_roots.push(remote_root);
            }
        }
        Ok(connection.map(|connection| (connection, allowed_roots)))
    }

    /// 列出指定连接已确认的主机密钥
    pub async fn list_host_key_pins(&self, host_id: &str) -> sqlx::Result<Vec<StoredHostKeyPin>> {
        let rows = sqlx::query(
            "SELECT algorithm, fingerprint_sha256 FROM host_key_pins WHERE host_id = ?",
        )
        .bind(host_id)
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter()
            .map(|row| {
                Ok(StoredHostKeyPin {
                    algorithm: row.try_get("algorithm")?,
                    fingerprint_sha256: row.try_get("fingerprint_sha256")?,
                })
            })
            .collect()
    }

    /// 保存用户明确确认的主机密钥或轮换后的指纹
    pub async fn confirm_host_key(
        &self,
        host_id: &str,
        algorithm: &str,
        fingerprint_sha256: &str,
    ) -> sqlx::Result<()> {
        sqlx::query(
            "INSERT INTO host_key_pins (host_id, algorithm, fingerprint_sha256, first_seen_at, confirmed_at) \
             VALUES (?, ?, ?, datetime('now'), datetime('now')) \
             ON CONFLICT(host_id, algorithm) DO UPDATE SET \
             fingerprint_sha256 = excluded.fingerprint_sha256, confirmed_at = datetime('now')",
        )
        .bind(host_id)
        .bind(algorithm)
        .bind(fingerprint_sha256)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// 新建连接并创建对应的收藏与历史记录行
    pub async fn create_connection(
        &self,
        input: &ConnectionStorageInput<'_>,
    ) -> sqlx::Result<StoredConnection> {
        let mut transaction = self.pool.begin().await?;
        sqlx::query(
            "INSERT INTO hosts (id, group_id, name, hostname, port, username, auth_kind, \
             credential_ref, created_at, updated_at, connect_timeout_secs, auto_reconnect, jump_host_id) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'), ?, ?, ?)",
        )
        .bind(input.id)
        .bind(input.group_id)
        .bind(input.name)
        .bind(input.hostname)
        .bind(i64::from(input.port))
        .bind(input.username)
        .bind(input.auth_kind)
        .bind(input.credential_ref)
        .bind(i64::from(input.connect_timeout_secs))
        .bind(if input.auto_reconnect { 1_i64 } else { 0_i64 })
        .bind(input.jump_host_id)
        .execute(&mut *transaction)
        .await?;
        sqlx::query("INSERT INTO host_activity (host_id) VALUES (?)")
            .bind(input.id)
            .execute(&mut *transaction)
            .await?;
        if let Some((algorithm, fingerprint_sha256)) = input.host_key_pin {
            sqlx::query(
                "INSERT INTO host_key_pins (host_id, algorithm, fingerprint_sha256, first_seen_at, confirmed_at) \
                 VALUES (?, ?, ?, datetime('now'), datetime('now'))",
            )
            .bind(input.id)
            .bind(algorithm)
            .bind(fingerprint_sha256)
            .execute(&mut *transaction)
            .await?;
        }
        transaction.commit().await?;
        self.get_connection(input.id)
            .await?
            .ok_or_else(|| sqlx::Error::RowNotFound)
    }

    /// 更新非敏感连接配置和凭据引用
    pub async fn update_connection(
        &self,
        input: &ConnectionStorageInput<'_>,
    ) -> sqlx::Result<Option<StoredConnection>> {
        let result = sqlx::query(
            "UPDATE hosts SET group_id = ?, name = ?, hostname = ?, port = ?, username = ?, \
             auth_kind = ?, credential_ref = ?, connect_timeout_secs = ?, auto_reconnect = ?, jump_host_id = ?, \
             updated_at = datetime('now') WHERE id = ?",
        )
        .bind(input.group_id)
        .bind(input.name)
        .bind(input.hostname)
        .bind(i64::from(input.port))
        .bind(input.username)
        .bind(input.auth_kind)
        .bind(input.credential_ref)
        .bind(i64::from(input.connect_timeout_secs))
        .bind(if input.auto_reconnect { 1_i64 } else { 0_i64 })
        .bind(input.jump_host_id)
        .bind(input.id)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 0 {
            return Ok(None);
        }
        self.get_connection(input.id).await
    }

    /// 统计被其他连接引用为跳板机的次数
    pub async fn count_jump_host_references(&self, id: &str) -> sqlx::Result<i64> {
        sqlx::query_scalar("SELECT COUNT(*) FROM hosts WHERE jump_host_id = ?")
            .bind(id)
            .fetch_one(&self.pool)
            .await
    }

    /// 删除连接并返回其凭据引用供安全存储层清理
    pub async fn delete_connection(&self, id: &str) -> sqlx::Result<Option<String>> {
        self.delete_connection_with_resumes(id, &[]).await
    }

    /// 只清除 Core 先前确认不可读的断点。如另一窗口刚保存了新断点，整笔删除回滚
    pub async fn delete_connection_with_resumes(
        &self,
        id: &str,
        unreadable: &[(String, String)],
    ) -> sqlx::Result<Option<String>> {
        // 先按 busy_timeout 等待写锁，避免读出凭据后因并发写入而无法升级事务
        let mut transaction = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let row = sqlx::query("SELECT credential_ref FROM hosts WHERE id = ?")
            .bind(id)
            .fetch_optional(&mut *transaction)
            .await?;
        let credential_ref = if let Some(row) = row {
            let credential_ref: Option<String> = row.try_get("credential_ref")?;
            sqlx::query("DELETE FROM hosts WHERE id = ?")
                .bind(id)
                .execute(&mut *transaction)
                .await?;
            let prefix = file_resume_prefix(id);
            for (key, payload) in unreadable {
                sqlx::query("DELETE FROM app_settings WHERE key = ? AND value_json = ?")
                    .bind(format!("{prefix}{key}"))
                    .bind(payload)
                    .execute(&mut *transaction)
                    .await?;
            }
            let pending: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM app_settings WHERE substr(key,1,length(?1)) = ?1)",
            )
            .bind(prefix)
            .fetch_one(&mut *transaction)
            .await?;
            if pending {
                transaction.rollback().await?;
                return Err(sqlx::Error::Protocol(
                    "文件断点已更新，请检查传输队列后再删除连接。".into(),
                ));
            }
            credential_ref
        } else {
            None
        };
        transaction.commit().await?;
        Ok(credential_ref)
    }

    /// 更新连接收藏状态
    pub async fn set_connection_favorite(&self, id: &str, favorite: bool) -> sqlx::Result<bool> {
        let result = sqlx::query("UPDATE host_activity SET favorite = ? WHERE host_id = ?")
            .bind(if favorite { 1_i64 } else { 0_i64 })
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(result.rows_affected() > 0)
    }

    /// 检查连接的活动记录是否存在
    pub async fn has_connection_activity(&self, id: &str) -> sqlx::Result<bool> {
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM host_activity WHERE host_id = ?)")
            .bind(id)
            .fetch_one(&self.pool)
            .await
    }

    /// 记录一次成功建立的 SSH 会话
    pub async fn record_connection_success(&self, id: &str) -> sqlx::Result<bool> {
        let result = sqlx::query(
            "UPDATE host_activity SET last_connected_at = datetime('now'), \
             connect_count = connect_count + 1 WHERE host_id = ?",
        )
        .bind(id)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() > 0)
    }

    /// 按分组顺序列出连接分组
    pub async fn list_groups(&self) -> sqlx::Result<Vec<StoredGroup>> {
        let rows = sqlx::query(
            "SELECT g.id, g.name, g.sort_order, COUNT(h.id) AS connection_count \
             FROM host_groups g LEFT JOIN hosts h ON h.group_id = g.id \
             GROUP BY g.id, g.name, g.sort_order ORDER BY g.sort_order, g.name COLLATE NOCASE",
        )
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter()
            .map(|row| {
                Ok(StoredGroup {
                    id: row.try_get("id")?,
                    name: row.try_get("name")?,
                    sort_order: row.try_get("sort_order")?,
                    connection_count: row.try_get("connection_count")?,
                })
            })
            .collect()
    }

    /// 新建连接分组
    pub async fn create_group(&self, id: &str, name: &str) -> sqlx::Result<StoredGroup> {
        let sort_order: i64 =
            sqlx::query_scalar("SELECT COALESCE(MAX(sort_order), -1) + 1 FROM host_groups")
                .fetch_one(&self.pool)
                .await?;
        sqlx::query("INSERT INTO host_groups (id, name, sort_order) VALUES (?, ?, ?)")
            .bind(id)
            .bind(name)
            .bind(sort_order)
            .execute(&self.pool)
            .await?;
        self.list_groups()
            .await?
            .into_iter()
            .find(|group| group.id == id)
            .ok_or(sqlx::Error::RowNotFound)
    }

    /// 修改连接分组名称
    pub async fn rename_group(&self, id: &str, name: &str) -> sqlx::Result<bool> {
        let result = sqlx::query("UPDATE host_groups SET name = ? WHERE id = ?")
            .bind(name)
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(result.rows_affected() > 0)
    }

    /// 删除连接分组并将其连接移到未分组
    pub async fn delete_group(&self, id: &str) -> sqlx::Result<bool> {
        let result = sqlx::query("DELETE FROM host_groups WHERE id = ?")
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(result.rows_affected() > 0)
    }

    /// 读取不含凭据和 MCP 策略细节的主机元数据
    pub async fn list_hosts(&self) -> sqlx::Result<Vec<HostSummary>> {
        let rows =
            sqlx::query("SELECT id, name, hostname, port, username FROM hosts ORDER BY name, id")
                .fetch_all(&self.pool)
                .await?;

        rows.into_iter().map(host_summary_from_row).collect()
    }

    /// 读取 MCP 总开关；未配置、格式错误或非 true 时一律关闭
    pub async fn mcp_access_enabled(&self) -> sqlx::Result<bool> {
        Ok(self.get_app_setting("mcp_enabled").await?.as_deref() == Some("true"))
    }

    /// 读取所有主机的 MCP 权限和路径授权
    pub async fn list_mcp_host_policies(&self) -> sqlx::Result<Vec<StoredMcpHostPolicy>> {
        let mut transaction = self.pool.begin().await?;
        let rows = sqlx::query(
            "SELECT h.id, h.name, h.hostname, h.port, h.username, \
             COALESCE(p.enabled, 0) AS enabled, COALESCE(p.access_level, 0) AS access_level, \
             COALESCE(p.shell_command_enabled, 0) AS shell_command_enabled, \
             CASE WHEN COALESCE(p.delete_enabled, 0) = 1 AND EXISTS ( \
                  SELECT 1 FROM mcp_path_grants delete_grant \
                  WHERE delete_grant.host_id = h.id AND delete_grant.operation = 'delete_path' \
                    AND delete_grant.recursive = 1 AND delete_grant.approval_mode = 'desktop') \
                  THEN 1 ELSE 0 END AS delete_enabled, \
             EXISTS (SELECT 1 FROM mcp_path_grants create_grant \
                     WHERE create_grant.host_id = h.id AND create_grant.operation = 'create_directory' \
                     AND create_grant.recursive = 1 AND create_grant.approval_mode = 'unattended') \
                     AS directory_create_enabled, \
             EXISTS (SELECT 1 FROM mcp_path_grants write_grant \
                     WHERE write_grant.host_id = h.id AND write_grant.operation = 'write_file' \
                     AND write_grant.recursive = 1 AND write_grant.approval_mode = 'unattended') \
                     AS file_write_enabled \
             FROM hosts h LEFT JOIN mcp_host_policy p ON p.host_id = h.id \
             ORDER BY h.name COLLATE NOCASE, h.id",
        )
        .fetch_all(&mut *transaction)
        .await?;
        let write_roots = sqlx::query(
            "SELECT DISTINCT directory_grant.host_id, directory_grant.remote_root \
             FROM mcp_path_grants directory_grant \
             INNER JOIN mcp_path_grants file_grant \
                 ON file_grant.host_id = directory_grant.host_id \
                AND file_grant.remote_root = directory_grant.remote_root \
             INNER JOIN mcp_host_policy policy \
                 ON policy.host_id = directory_grant.host_id \
             LEFT JOIN mcp_path_grants delete_grant \
                 ON delete_grant.host_id = directory_grant.host_id \
                AND delete_grant.remote_root = directory_grant.remote_root \
                AND delete_grant.operation = 'delete_path' \
                AND delete_grant.recursive = 1 \
                AND delete_grant.approval_mode = 'desktop' \
             WHERE directory_grant.operation = 'create_directory' \
               AND directory_grant.recursive = 1 \
               AND directory_grant.approval_mode = 'unattended' \
               AND file_grant.operation = 'write_file' \
               AND file_grant.recursive = 1 \
               AND file_grant.approval_mode = 'unattended' \
               AND (policy.access_level < 4 OR policy.delete_enabled = 0 OR delete_grant.id IS NOT NULL) \
             ORDER BY directory_grant.host_id, directory_grant.remote_root",
        )
        .fetch_all(&mut *transaction)
        .await?;
        let command_actions = sqlx::query(
            "SELECT host_id, action_id FROM mcp_action_grants \
             WHERE approval_mode = 'unattended' ORDER BY host_id, action_id",
        )
        .fetch_all(&mut *transaction)
        .await?;
        transaction.commit().await?;

        let mut policies = Vec::with_capacity(rows.len());
        let mut policy_indexes = HashMap::with_capacity(rows.len());
        for row in rows {
            let id: String = row.try_get("id")?;
            let port: i64 = row.try_get("port")?;
            let port = u16::try_from(port).map_err(|error| sqlx::Error::ColumnDecode {
                index: "port".to_owned(),
                source: Box::new(error),
            })?;
            let access_level: i64 = row.try_get("access_level")?;
            let access_level =
                u8::try_from(access_level).map_err(|error| sqlx::Error::ColumnDecode {
                    index: "access_level".to_owned(),
                    source: Box::new(error),
                })?;
            let index = policies.len();
            policies.push(StoredMcpHostPolicy {
                id: id.clone(),
                name: row.try_get("name")?,
                hostname: row.try_get("hostname")?,
                port,
                username: row.try_get("username")?,
                enabled: row.try_get::<i64, _>("enabled")? != 0,
                access_level,
                write_roots: Vec::new(),
                directory_create_enabled: row.try_get::<i64, _>("directory_create_enabled")? != 0,
                file_write_enabled: row.try_get::<i64, _>("file_write_enabled")? != 0,
                command_action_ids: Vec::new(),
                delete_enabled: row.try_get::<i64, _>("delete_enabled")? != 0,
                shell_command_enabled: row.try_get::<i64, _>("shell_command_enabled")? != 0,
            });
            policy_indexes.insert(id, index);
        }
        for row in write_roots {
            let host_id: String = row.try_get("host_id")?;
            let root: String = row.try_get("remote_root")?;
            if let Some(index) = policy_indexes.get(&host_id) {
                policies[*index].write_roots.push(root);
            }
        }
        for row in command_actions {
            let host_id: String = row.try_get("host_id")?;
            let action_id: String = row.try_get("action_id")?;
            if let Some(index) = policy_indexes.get(&host_id) {
                policies[*index].command_action_ids.push(action_id);
            }
        }
        Ok(policies)
    }

    /// 原子保存 MCP 总开关和逐主机权限等级
    pub async fn save_mcp_settings(
        &self,
        enabled: bool,
        host_policies: &[McpHostPolicyDraft],
    ) -> sqlx::Result<()> {
        let mut transaction = self.pool.begin().await?;
        sqlx::query("DELETE FROM mcp_approval_requests")
            .execute(&mut *transaction)
            .await?;
        let enabled_json = if enabled { "true" } else { "false" };
        sqlx::query(
            "INSERT INTO app_settings (key, value_json, updated_at) \
             VALUES ('mcp_enabled', ?, datetime('now')) \
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, \
             updated_at = excluded.updated_at",
        )
        .bind(enabled_json)
        .execute(&mut *transaction)
        .await?;

        sqlx::query(
            "UPDATE mcp_host_policy SET enabled = 0, access_level = 0, \
             policy_revision = policy_revision + 1, updated_at = datetime('now')",
        )
        .execute(&mut *transaction)
        .await?;

        sqlx::query(
            "DELETE FROM mcp_path_grants \
             WHERE operation IN ('list_directory', 'read_file', 'create_directory', 'write_file', \
                                 'download_file', 'upload_file', 'delete_path')",
        )
        .execute(&mut *transaction)
        .await?;
        sqlx::query("DELETE FROM mcp_action_grants")
            .execute(&mut *transaction)
            .await?;

        for policy in host_policies {
            let host_enabled = if policy.access_level > 0 {
                1_i64
            } else {
                0_i64
            };
            sqlx::query(
                "INSERT INTO mcp_host_policy \
                   (host_id, enabled, access_level, policy_revision, \
                    delete_enabled, shell_command_enabled, updated_at) \
                   VALUES (?, ?, ?, 0, ?, ?, datetime('now')) \
                 ON CONFLICT(host_id) DO UPDATE SET enabled = excluded.enabled, \
                 access_level = excluded.access_level, \
                   delete_enabled = excluded.delete_enabled, \
                   shell_command_enabled = excluded.shell_command_enabled, \
                 updated_at = excluded.updated_at",
            )
            .bind(&policy.host_id)
            .bind(host_enabled)
            .bind(i64::from(policy.access_level))
            .bind(i64::from(policy.delete_enabled))
            .bind(i64::from(policy.shell_command_enabled))
            .execute(&mut *transaction)
            .await?;

            if policy.access_level >= 3 {
                for (index, root) in policy.write_roots.iter().enumerate() {
                    for (operation, enabled) in [
                        ("create_directory", policy.directory_create_enabled),
                        ("write_file", policy.file_write_enabled),
                        (
                            "delete_path",
                            policy.access_level >= 4 && policy.delete_enabled,
                        ),
                    ] {
                        let grant_id = format!("{}:{operation}:{index}", policy.host_id);
                        let approval_mode = match (operation, enabled) {
                            ("delete_path", true) => "desktop",
                            (_, true) => "unattended",
                            (_, false) => "disabled",
                        };
                        sqlx::query(
                            "INSERT INTO mcp_path_grants \
                             (id, host_id, operation, remote_root, recursive, approval_mode) \
                             VALUES (?, ?, ?, ?, 1, ?)",
                        )
                        .bind(grant_id)
                        .bind(&policy.host_id)
                        .bind(operation)
                        .bind(root)
                        .bind(approval_mode)
                        .execute(&mut *transaction)
                        .await?;
                    }
                }
            }

            for grant in &policy.command_action_grants {
                let grant_id = format!("{}:{}", policy.host_id, grant.action_id);
                sqlx::query(
                    "INSERT INTO mcp_action_grants \
                     (id, host_id, action_id, argument_schema_json, approval_mode) \
                     VALUES (?, ?, ?, ?, 'unattended')",
                )
                .bind(grant_id)
                .bind(&policy.host_id)
                .bind(&grant.action_id)
                .bind(&grant.argument_schema_json)
                .execute(&mut *transaction)
                .await?;
            }
        }

        transaction.commit().await
    }

    /// 在同一 SQLite 快照中读取 MCP 总开关和逐主机只读授权
    pub async fn list_mcp_host_access_snapshot(&self) -> sqlx::Result<(bool, Vec<HostSummary>)> {
        let mut transaction = self.pool.begin().await?;
        let enabled = sqlx::query_scalar::<_, String>(
            "SELECT value_json FROM app_settings WHERE key = 'mcp_enabled'",
        )
        .fetch_optional(&mut *transaction)
        .await?
        .as_deref()
            == Some("true");
        let hosts = if enabled {
            let rows = sqlx::query(
                "SELECT h.id, h.name, h.hostname, h.port, h.username \
                 FROM hosts h INNER JOIN mcp_host_policy p ON p.host_id = h.id \
                 WHERE p.enabled = 1 AND p.access_level BETWEEN 1 AND 4 \
                 ORDER BY h.name COLLATE NOCASE, h.id",
            )
            .fetch_all(&mut *transaction)
            .await?;
            rows.into_iter()
                .map(host_summary_from_row)
                .collect::<sqlx::Result<Vec<_>>>()?
        } else {
            Vec::new()
        };
        transaction.commit().await?;
        Ok((enabled, hosts))
    }

    /// 写入不包含秘密内容的 MCP 调用审计记录
    #[allow(clippy::too_many_arguments)]
    pub async fn record_mcp_audit_event(
        &self,
        id: &str,
        client_id: Option<&str>,
        host_id: Option<&str>,
        tool_name: &str,
        operation_summary: &str,
        authorization_decision: &str,
        execution_result: &str,
        duration_ms: u64,
        error_kind: Option<&str>,
    ) -> sqlx::Result<()> {
        sqlx::query(
            "INSERT INTO audit_events \
             (id, recorded_at, client_id, host_id, tool_name, operation_summary, \
              authorization_decision, execution_result, duration_ms, error_kind) \
             VALUES (?, datetime('now'), ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(id)
        .bind(client_id)
        .bind(host_id)
        .bind(tool_name)
        .bind(operation_summary)
        .bind(authorization_decision)
        .bind(execution_result)
        .bind(duration_ms.min(i64::MAX as u64) as i64)
        .bind(error_kind)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// 更新已持久化的 MCP 调用结果
    #[allow(clippy::too_many_arguments)]
    pub async fn complete_mcp_audit_event(
        &self,
        id: &str,
        authorization_decision: &str,
        execution_result: &str,
        duration_ms: u64,
        error_kind: Option<&str>,
    ) -> sqlx::Result<()> {
        let result = sqlx::query(
            "UPDATE audit_events \
             SET authorization_decision = ?, execution_result = ?, duration_ms = ?, error_kind = ? \
             WHERE id = ? AND tool_name GLOB 'termarc_*'",
        )
        .bind(authorization_decision)
        .bind(execution_result)
        .bind(duration_ms.min(i64::MAX as u64) as i64)
        .bind(error_kind)
        .bind(id)
        .execute(&self.pool)
        .await?;
        if result.rows_affected() != 1 {
            return Err(sqlx::Error::RowNotFound);
        }
        Ok(())
    }

    /// 按时间倒序读取最近的 MCP 调用记录
    pub async fn list_recent_mcp_audit_events(
        &self,
        limit: u16,
    ) -> sqlx::Result<Vec<StoredMcpAuditEvent>> {
        let rows = sqlx::query(
            "SELECT e.id, e.recorded_at, e.client_id, e.host_id, h.name AS host_name, \
             e.tool_name, e.operation_summary, e.authorization_decision, \
             e.execution_result, e.duration_ms, e.error_kind \
             FROM audit_events e LEFT JOIN hosts h ON h.id = e.host_id \
             WHERE e.tool_name GLOB 'termarc_*' \
             ORDER BY e.recorded_at DESC, e.rowid DESC LIMIT ?",
        )
        .bind(i64::from(limit.clamp(1, 100)))
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter()
            .map(|row| {
                let duration_ms: i64 = row.try_get("duration_ms")?;
                let duration_ms =
                    u64::try_from(duration_ms).map_err(|error| sqlx::Error::ColumnDecode {
                        index: "duration_ms".to_owned(),
                        source: Box::new(error),
                    })?;
                Ok(StoredMcpAuditEvent {
                    id: row.try_get("id")?,
                    recorded_at: row.try_get("recorded_at")?,
                    client_id: row.try_get("client_id")?,
                    host_id: row.try_get("host_id")?,
                    host_name: row.try_get("host_name")?,
                    tool_name: row.try_get("tool_name")?,
                    operation_summary: row.try_get("operation_summary")?,
                    authorization_decision: row.try_get("authorization_decision")?,
                    execution_result: row.try_get("execution_result")?,
                    duration_ms,
                    error_kind: row.try_get("error_kind")?,
                })
            })
            .collect()
    }

    /// 写入 Phase 0 并发探针使用的非敏感审计样例
    pub async fn write_probe_event(&self, id: &str, writer: &str) -> sqlx::Result<()> {
        sqlx::query(
            "INSERT INTO audit_events \
             (id, recorded_at, tool_name, operation_summary, authorization_decision, \
              execution_result, duration_ms) \
             VALUES (?, datetime('now'), 'phase0_probe', ?, 'allowed', 'success', 0)",
        )
        .bind(id)
        .bind(writer)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// 统计 Phase 0 并发探针写入的审计记录
    pub async fn count_probe_events(&self) -> sqlx::Result<i64> {
        sqlx::query_scalar("SELECT COUNT(*) FROM audit_events WHERE tool_name = 'phase0_probe'")
            .fetch_one(&self.pool)
            .await
    }
}

async fn check_sqlite_integrity(connection: &mut SqliteConnection) -> sqlx::Result<()> {
    let result = sqlx::query_scalar::<_, String>("PRAGMA quick_check(1)")
        .fetch_all(&mut *connection)
        .await?;
    if result.as_slice() == ["ok"] {
        Ok(())
    } else {
        Err(sqlx::Error::Protocol(
            "SQLite database integrity check failed".to_owned(),
        ))
    }
}

fn host_summary_from_row(row: sqlx::sqlite::SqliteRow) -> sqlx::Result<HostSummary> {
    let port: i64 = row.try_get("port")?;
    let port = u16::try_from(port).map_err(|error| sqlx::Error::ColumnDecode {
        index: "port".to_owned(),
        source: Box::new(error),
    })?;
    Ok(HostSummary {
        id: row.try_get("id")?,
        name: row.try_get("name")?,
        hostname: row.try_get("hostname")?,
        port,
        username: row.try_get("username")?,
    })
}

fn connection_from_row(row: sqlx::sqlite::SqliteRow) -> sqlx::Result<StoredConnection> {
    let port: i64 = row.try_get("port")?;
    let port = u16::try_from(port).map_err(|error| sqlx::Error::ColumnDecode {
        index: "port".to_owned(),
        source: Box::new(error),
    })?;
    let timeout: i64 = row.try_get("connect_timeout_secs")?;
    let connect_timeout_secs =
        u16::try_from(timeout).map_err(|error| sqlx::Error::ColumnDecode {
            index: "connect_timeout_secs".to_owned(),
            source: Box::new(error),
        })?;
    let favorite: i64 = row.try_get("favorite")?;
    let auto_reconnect: i64 = row.try_get("auto_reconnect")?;
    Ok(StoredConnection {
        id: row.try_get("id")?,
        group_id: row.try_get("group_id")?,
        group_name: row.try_get("group_name")?,
        name: row.try_get("name")?,
        hostname: row.try_get("hostname")?,
        port,
        username: row.try_get("username")?,
        auth_kind: row.try_get("auth_kind")?,
        connect_timeout_secs,
        auto_reconnect: auto_reconnect != 0,
        jump_host_id: row.try_get("jump_host_id")?,
        favorite: favorite != 0,
        last_connected_at: row.try_get("last_connected_at")?,
        credential_ref: row.try_get("credential_ref")?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        sync::atomic::{AtomicU64, Ordering},
        time::{SystemTime, UNIX_EPOCH},
    };

    static NEXT_DATABASE_ID: AtomicU64 = AtomicU64::new(0);

    struct TestDatabase(PathBuf);

    impl TestDatabase {
        fn new() -> Self {
            let timestamp = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            let sequence = NEXT_DATABASE_ID.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "termarc-storage-{}-{timestamp}-{sequence}.sqlite",
                std::process::id()
            ));
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TestDatabase {
        fn drop(&mut self) {
            for suffix in ["", "-wal", "-shm"] {
                let path = PathBuf::from(format!("{}{}", self.0.to_string_lossy(), suffix));
                let _ = std::fs::remove_file(path);
            }
        }
    }

    async fn create_current_database(path: &Path) -> Store {
        let store = Store::open_writable(path)
            .await
            .expect("open test database");
        store.migrate().await.expect("migrate test database");
        store
    }

    #[tokio::test]
    async fn startup_rejects_database_with_a_corrupt_non_schema_page() {
        let database = TestDatabase::new();
        let store = create_current_database(database.path()).await;
        let root_page: i64 =
            sqlx::query_scalar("SELECT rootpage FROM sqlite_master WHERE name = 'monitor_history'")
                .fetch_one(&store.pool)
                .await
                .expect("read the monitor history root page");
        assert!(root_page > 1);
        sqlx::query("PRAGMA wal_checkpoint(TRUNCATE)")
            .fetch_one(&store.pool)
            .await
            .expect("checkpoint the test database");
        store.close().await;

        let mut file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(database.path())
            .expect("open the test database file");
        let mut header = [0_u8; 18];
        std::io::Read::read_exact(&mut file, &mut header).expect("read the SQLite header");
        let page_size = u16::from_be_bytes([header[16], header[17]]) as u64;
        assert!(page_size > 0);
        std::io::Seek::seek(
            &mut file,
            std::io::SeekFrom::Start((root_page as u64 - 1) * page_size),
        )
        .expect("seek to the monitor history root page");
        std::io::Write::write_all(&mut file, &[0]).expect("corrupt the isolated page");
        file.sync_all().expect("flush the corrupted test page");
        drop(file);

        let desktop_store = Store::open_writable(database.path())
            .await
            .expect("open the structurally corrupt desktop database");
        let migration_result = desktop_store.migrate().await;
        desktop_store.close().await;
        let migration_error = migration_result
            .expect_err("desktop startup must reject a database with a corrupt data page");
        assert!(
            migration_error
                .to_string()
                .contains("integrity check failed")
        );

        let schema_store = Store::open_read_only(database.path())
            .await
            .expect("open the structurally corrupt test database");
        schema_store
            .verify_current_schema()
            .await
            .expect("schema-only verification should not read the damaged page");
        schema_store.close().await;

        let mcp_error = match Store::open_mcp(database.path()).await {
            Ok(store) => {
                store.close().await;
                panic!("MCP must reject a database with a corrupt data page");
            }
            Err(error) => error,
        };
        assert!(mcp_error.to_string().contains("integrity check failed"));
    }

    #[tokio::test]
    async fn only_one_window_can_advance_a_saved_transfer() -> sqlx::Result<()> {
        let database = TestDatabase::new();
        let first = create_current_database(database.path()).await;
        insert_test_host(&first).await;
        first.insert_file_resume("host-1", "initial", "[1]").await?;
        let peer = Store::open_writable(database.path()).await?;
        let (a, b) = tokio::join!(
            first.replace_file_resume("host-1", "initial", "[1]", "a", "[2]"),
            peer.replace_file_resume("host-1", "initial", "[1]", "b", "[2]")
        );
        assert_ne!(a?, b?);
        let rows = peer.file_resumes("host-1", None).await?;
        assert_eq!(rows.len(), 1);
        let (id, payload) = &rows[0];
        assert_eq!(payload, "[2]");
        assert!(
            first
                .replace_file_resume("host-1", id, payload, id, "[3]")
                .await?
        );
        assert!(
            !peer
                .replace_file_resume("host-1", id, payload, "late", "[4]")
                .await?
        );
        assert!(!peer.consume_file_resume("host-1", id, payload).await?);
        assert!(peer.consume_file_resume("host-1", id, "[3]").await?);
        assert!(
            !first
                .replace_file_resume("host-1", id, "[3]", id, "[5]")
                .await?
        );
        assert!(first.file_resumes("host-1", None).await?.is_empty());
        first.close().await;
        peer.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn deleting_connection_waits_for_concurrent_workspace_write() -> sqlx::Result<()> {
        let database = TestDatabase::new();
        let store = create_current_database(database.path()).await;
        insert_test_host(&store).await;
        let peer = Store::open_writable(database.path()).await?;
        let mut writer = peer.pool.begin().await?;
        sqlx::query(
            "INSERT INTO app_settings (key, value_json, updated_at) VALUES ('layout-test', '42', datetime('now'))",
        )
        .execute(&mut *writer)
        .await?;

        // 模拟关闭最后一个标签后，布局保存还未提交就删除连接
        let (deleted, saved) = tokio::join!(store.delete_connection("host-1"), async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            writer.commit().await
        });
        saved?;
        assert_eq!(deleted?.as_deref(), Some("credential-ref"));
        assert!(store.get_connection("host-1").await?.is_none());
        assert_eq!(
            store.get_app_setting("layout-test").await?.as_deref(),
            Some("42")
        );
        peer.close().await;
        store.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn resume_records_survive_restart_and_are_claimed_once() -> sqlx::Result<()> {
        let database = TestDatabase::new();
        let first = create_current_database(database.path()).await;
        insert_test_host(&first).await;
        first.insert_file_resume("host-1", "one", "[22,44]").await?;
        first.set_app_setting("theme", r#""dark""#).await?;
        first.close().await;
        let store = Store::open_writable(database.path()).await?;
        store.migrate().await?;
        assert!(store.file_resumes("host", None).await?.is_empty());
        assert_eq!(
            store.file_resumes("host-1", None).await?,
            vec![("one".to_owned(), "[22,44]".to_owned())]
        );
        assert!(!store.consume_file_resume("host-1", "one", "[22]").await?);
        let peer = Store::open_writable(database.path()).await?;
        let (a, b) = tokio::join!(
            store.consume_file_resume("host-1", "one", "[22,44]"),
            peer.consume_file_resume("host-1", "one", "[22,44]")
        );
        assert_ne!(a?, b?);
        assert!(store.file_resumes("host-1", None).await?.is_empty());
        store.insert_file_resume("host-1", "one", "[33]").await?;
        assert!(!peer.consume_file_resume("host-1", "one", "[22,44]").await?);
        let stale = vec![("one".to_owned(), "[22,44]".to_owned())];
        assert!(
            store
                .delete_connection_with_resumes("host-1", &stale)
                .await
                .is_err()
        );
        let checked = store.file_resumes("host-1", None).await?;
        assert_eq!(checked.len(), 1);
        peer.insert_file_resume("host-1", "two", "[55]").await?;
        assert!(
            store
                .delete_connection_with_resumes("host-1", &checked)
                .await
                .is_err()
        );
        let rows = store.file_resumes("host-1", None).await?;
        assert_eq!(rows.len(), 2);
        assert!(store.get_connection("host-1").await?.is_some());
        store
            .delete_connection_with_resumes("host-1", &rows)
            .await?;
        assert!(store.file_resumes("host-1", None).await?.is_empty());
        assert!(
            store
                .insert_file_resume("host-1", "one", "[11]")
                .await
                .is_err()
        );
        assert_eq!(
            store.get_app_setting("theme").await?.as_deref(),
            Some(r#""dark""#)
        );
        peer.close().await;
        store.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn desktop_upgrade_preserves_legacy_connections_and_pins_on_restart() -> sqlx::Result<()>
    {
        let database = TestDatabase::new();
        let store = Store::open_writable(database.path()).await?;
        sqlx::raw_sql(include_str!("../migrations/0001_initial.sql"))
            .execute(&store.pool)
            .await?;
        insert_test_host(&store).await;
        sqlx::raw_sql(
            "INSERT INTO host_groups VALUES ('group-1', '测试分组', 2); \
             UPDATE hosts SET group_id = 'group-1' WHERE id = 'host-1'; \
             INSERT INTO host_activity VALUES ('host-1', '2026-01-02', 1, 7); \
             INSERT INTO host_key_pins VALUES ('host-1', 'ssh-ed25519', 'fixture-pin', \
             '2026-01-01', '2026-01-02');",
        )
        .execute(&store.pool)
        .await?;
        store.set_app_setting("theme", r#""dark""#).await?;
        store.close().await;

        for _ in 0..2 {
            let store = Store::open_writable(database.path()).await?;
            store.migrate().await?;
            let host = store
                .get_connection("host-1")
                .await?
                .expect("retained host");
            assert_eq!(host.group_name.as_deref(), Some("测试分组"));
            assert_eq!(host.credential_ref.as_deref(), Some("credential-ref"));
            assert_eq!(host.last_connected_at.as_deref(), Some("2026-01-02"));
            assert!(host.favorite);
            assert_eq!(host.connect_timeout_secs, 15);
            assert!(!host.auto_reconnect);
            assert!(host.jump_host_id.is_none());
            let pins = store.list_host_key_pins("host-1").await?;
            assert_eq!(pins.len(), 1);
            assert_eq!(pins[0].fingerprint_sha256, "fixture-pin");
            assert_eq!(
                store.get_app_setting("theme").await?.as_deref(),
                Some(r#""dark""#)
            );
            assert!(!store.mcp_access_enabled().await?);
            store.close().await;
        }
        Store::open_mcp(database.path()).await?.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn desktop_upgrade_rolls_back_when_a_legacy_table_is_missing() -> sqlx::Result<()> {
        let database = TestDatabase::new();
        let store = Store::open_writable(database.path()).await?;
        sqlx::raw_sql(include_str!("../migrations/0001_initial.sql"))
            .execute(&store.pool)
            .await?;
        insert_test_host(&store).await;
        // SQLite 页结构仍然完整，但已无法读取本机保存的主机指纹
        sqlx::query("DROP TABLE host_key_pins")
            .execute(&store.pool)
            .await?;

        let error = store.migrate().await.expect_err("reject incomplete schema");
        assert!(error.to_string().contains("host_key_pins"));
        let version: i64 = sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&store.pool)
            .await?;
        let history: Vec<i64> = sqlx::query_scalar("SELECT version FROM schema_migrations")
            .fetch_all(&store.pool)
            .await?;
        let new_column: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM pragma_table_info('hosts') WHERE name = 'connect_timeout_secs'",
        )
        .fetch_one(&store.pool)
        .await?;
        assert_eq!(version, 1);
        assert_eq!(history, [1]);
        assert_eq!(new_column, 0);
        assert_eq!(store.list_hosts().await?[0].id, "host-1");
        store.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn desktop_startup_rejects_incomplete_migration_history() -> sqlx::Result<()> {
        let database = TestDatabase::new();
        let store = create_current_database(database.path()).await;
        sqlx::query("DELETE FROM schema_migrations WHERE version = 2")
            .execute(&store.pool)
            .await?;
        let error = store.migrate().await.expect_err("reject missing history");
        assert!(error.to_string().contains("migration history"));
        store.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn monitor_history_migration_keeps_latest_minute_sample_and_prunes_expired_rows() {
        let database = TestDatabase::new();
        let store = create_current_database(database.path()).await;
        sqlx::raw_sql(
            "DROP TABLE monitor_history; \
             DELETE FROM schema_migrations WHERE version = 11; \
             PRAGMA user_version = 10;",
        )
        .execute(&store.pool)
        .await
        .expect("simulate a schema v10 database");
        drop(store);

        let store = Store::open_writable(database.path())
            .await
            .expect("reopen schema v10 database");
        store.migrate().await.expect("migrate schema v10 database");
        let schema_version: i64 = sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&store.pool)
            .await
            .expect("read the migrated schema version");
        assert_eq!(schema_version, 11);
        let migration_count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM schema_migrations WHERE version = 11")
                .fetch_one(&store.pool)
                .await
                .expect("read the monitor history migration record");
        assert_eq!(migration_count, 1);

        insert_test_host(&store).await;
        let sample =
            |sampled_at_unix_ms: i64, cpu_usage_percent: f64, network_receive_rate: u64| {
                MonitorHistorySampleInput {
                    host_id: "host-1".to_owned(),
                    sampled_at_unix_ms,
                    cpu_usage_percent: Some(cpu_usage_percent),
                    memory_usage_percent: Some(cpu_usage_percent / 2.0),
                    network_receive_bytes_per_second: Some(network_receive_rate),
                    network_transmit_bytes_per_second: Some(network_receive_rate * 2),
                    retention_days: Some(1),
                }
            };

        store
            .record_monitor_history_sample(&sample(1, 5.0, 50))
            .await
            .expect("insert an old sample");
        store
            .record_monitor_history_sample(&sample(60_001, 10.0, 100))
            .await
            .expect("insert the first sample in a minute");
        store
            .record_monitor_history_sample(&sample(119_999, 40.0, 400))
            .await
            .expect("replace it with the latest sample in that minute");
        store
            .record_monitor_history_sample(&sample(90_000, 90.0, 900))
            .await
            .expect("ignore an out-of-order sample");

        let latest_in_minute = store
            .list_monitor_history("host-1", 60_000, 119_999, 60_000, 600)
            .await
            .expect("read the sample for that minute");
        assert_eq!(latest_in_minute.len(), 1);
        assert_eq!(latest_in_minute[0].sampled_at_unix_ms, 119_999);
        assert_eq!(latest_in_minute[0].cpu_usage_percent, Some(40.0));
        assert_eq!(latest_in_minute[0].memory_usage_percent, Some(20.0));
        assert_eq!(
            latest_in_minute[0].network_receive_bytes_per_second,
            Some(400)
        );
        assert_eq!(
            latest_in_minute[0].network_transmit_bytes_per_second,
            Some(800)
        );

        store
            .record_monitor_history_sample(&sample(86_400_001, 70.0, 700))
            .await
            .expect("insert a later sample and prune expired history");
        let expired_minute = store
            .list_monitor_history("host-1", 0, 0, 60_000, 600)
            .await
            .expect("query the expired minute");
        assert!(expired_minute.is_empty());

        let retained_samples = store
            .list_monitor_history("host-1", 60_000, 86_400_000, 60_000, 600)
            .await
            .expect("read samples that remain within retention");
        assert_eq!(retained_samples.len(), 2);
        assert_eq!(retained_samples[0].sampled_at_unix_ms, 119_999);
        assert_eq!(retained_samples[0].cpu_usage_percent, Some(40.0));
        assert_eq!(retained_samples[1].sampled_at_unix_ms, 86_400_001);
    }

    #[tokio::test]
    async fn jump_host_schema_persists_routes_and_restricts_referenced_deletion() {
        let database = TestDatabase::new();
        let store = create_current_database(database.path()).await;
        let schema_version: i64 = sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&store.pool)
            .await
            .expect("read the migrated schema version");
        assert_eq!(schema_version, 11);

        store
            .create_connection(&ConnectionStorageInput {
                id: "jump-host",
                group_id: None,
                name: "Jump host",
                hostname: "jump.example.test",
                port: 22,
                username: "tester",
                auth_kind: "password",
                connect_timeout_secs: 15,
                auto_reconnect: false,
                jump_host_id: None,
                credential_ref: "jump-credential",
                host_key_pin: None,
            })
            .await
            .expect("create a jump host");
        let target = store
            .create_connection(&ConnectionStorageInput {
                id: "target-host",
                group_id: None,
                name: "Target host",
                hostname: "target.example.test",
                port: 22,
                username: "tester",
                auth_kind: "password",
                connect_timeout_secs: 15,
                auto_reconnect: false,
                jump_host_id: Some("jump-host"),
                credential_ref: "target-credential",
                host_key_pin: None,
            })
            .await
            .expect("create a target using the jump host");

        assert_eq!(target.jump_host_id.as_deref(), Some("jump-host"));
        assert_eq!(
            store
                .count_jump_host_references("jump-host")
                .await
                .expect("count jump host references"),
            1
        );
        assert!(
            store.delete_connection("jump-host").await.is_err(),
            "a referenced jump host must not be deleted"
        );
        assert!(
            store
                .get_connection("jump-host")
                .await
                .expect("read the retained jump host")
                .is_some()
        );

        store
            .delete_connection("target-host")
            .await
            .expect("delete the dependent target");
        store
            .delete_connection("jump-host")
            .await
            .expect("delete the now-unreferenced jump host");
    }

    async fn insert_test_host(store: &Store) {
        sqlx::query(
            "INSERT INTO hosts \
             (id, group_id, name, hostname, port, username, auth_kind, credential_ref, created_at, updated_at) \
             VALUES ('host-1', NULL, 'Test host', 'host.example.test', 22, 'tester', 'password', 'credential-ref', datetime('now'), datetime('now'))",
        )
        .execute(&store.pool)
        .await
        .expect("insert test host");
    }

    async fn enable_test_mcp_host(store: &Store) {
        sqlx::query(
            "INSERT INTO app_settings (key, value_json, updated_at) \
             VALUES ('mcp_enabled', 'true', datetime('now'))",
        )
        .execute(&store.pool)
        .await
        .expect("enable MCP access");
        sqlx::query(
            "INSERT INTO mcp_host_policy (host_id, enabled, access_level, updated_at) \
             VALUES ('host-1', 1, 1, datetime('now'))",
        )
        .execute(&store.pool)
        .await
        .expect("authorize test host");
    }

    #[tokio::test]
    async fn mcp_open_does_not_create_a_missing_database() {
        let database = TestDatabase::new();
        assert!(!database.path().exists());

        let result = Store::open_mcp(database.path()).await;

        assert!(result.is_err());
        assert!(!database.path().exists());
    }

    #[tokio::test]
    async fn mcp_open_accepts_current_schema_and_can_write_audit() {
        let database = TestDatabase::new();
        drop(create_current_database(database.path()).await);

        let store = Store::open_mcp(database.path())
            .await
            .expect("open current schema for MCP");
        store
            .record_mcp_audit_event(
                "audit-1",
                None,
                None,
                "termarc_test",
                "verify MCP audit write access",
                "allowed",
                "success",
                1,
                None,
            )
            .await
            .expect("write MCP audit event");
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM audit_events")
            .fetch_one(&store.pool)
            .await
            .expect("read MCP audit event");

        assert_eq!(count, 1);
    }

    #[tokio::test]
    async fn mcp_open_rejects_an_older_schema_without_migrating_it() {
        let database = TestDatabase::new();
        let store = Store::open_writable(database.path())
            .await
            .expect("open test database");
        sqlx::raw_sql(include_str!("../migrations/0001_initial.sql"))
            .execute(&store.pool)
            .await
            .expect("apply only the first migration");
        drop(store);

        assert!(Store::open_mcp(database.path()).await.is_err());

        let store = Store::open_writable(database.path())
            .await
            .expect("reopen old schema");
        let version: i64 = sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&store.pool)
            .await
            .expect("read schema version");
        assert_eq!(version, 1);
    }

    #[tokio::test]
    async fn mcp_open_rejects_an_incomplete_current_schema() {
        let database = TestDatabase::new();
        let store = create_current_database(database.path()).await;
        sqlx::query("DROP TABLE mcp_path_grants")
            .execute(&store.pool)
            .await
            .expect("remove required table");
        drop(store);

        assert!(Store::open_mcp(database.path()).await.is_err());
    }

    #[tokio::test]
    async fn mcp_connection_requires_global_and_per_host_authorization() {
        let database = TestDatabase::new();
        let store = create_current_database(database.path()).await;
        insert_test_host(&store).await;

        assert!(
            store
                .get_mcp_authorized_connection("host-1")
                .await
                .expect("check disabled MCP")
                .is_none()
        );

        sqlx::query(
            "INSERT INTO app_settings (key, value_json, updated_at) \
             VALUES ('mcp_enabled', 'true', datetime('now'))",
        )
        .execute(&store.pool)
        .await
        .expect("enable MCP access");
        assert!(
            store
                .get_mcp_authorized_connection("host-1")
                .await
                .expect("check host without policy")
                .is_none()
        );

        sqlx::query(
            "INSERT INTO mcp_host_policy (host_id, enabled, access_level, updated_at) \
             VALUES ('host-1', 0, 0, datetime('now'))",
        )
        .execute(&store.pool)
        .await
        .expect("insert disabled host policy");
        assert!(
            store
                .get_mcp_authorized_connection("host-1")
                .await
                .expect("check disabled host policy")
                .is_none()
        );

        sqlx::query(
            "UPDATE mcp_host_policy SET enabled = 1, access_level = 1 WHERE host_id = 'host-1'",
        )
        .execute(&store.pool)
        .await
        .expect("enable host read access");
        let connection = store
            .get_mcp_authorized_connection("host-1")
            .await
            .expect("read authorized host")
            .expect("host should be authorized");
        let serialized = serde_json::to_value(connection).expect("serialize host connection");
        assert_eq!(serialized["hostname"], "host.example.test");
        assert!(serialized.get("credentialRef").is_none());

        sqlx::query("UPDATE app_settings SET value_json = 'false' WHERE key = 'mcp_enabled'")
            .execute(&store.pool)
            .await
            .expect("disable global MCP access");
        assert!(
            store
                .get_mcp_authorized_connection("host-1")
                .await
                .expect("recheck disabled MCP")
                .is_none()
        );
    }

    #[tokio::test]
    async fn mcp_builtin_diagnostics_are_available_at_level_one_without_action_grants() {
        let database = TestDatabase::new();
        let store = create_current_database(database.path()).await;
        insert_test_host(&store).await;

        store
            .save_mcp_settings(
                true,
                &[McpHostPolicyDraft {
                    host_id: "host-1".to_owned(),
                    access_level: 1,
                    write_roots: Vec::new(),
                    directory_create_enabled: false,
                    file_write_enabled: false,
                    command_action_grants: Vec::new(),
                    delete_enabled: false,
                    shell_command_enabled: false,
                }],
            )
            .await
            .expect("save Level 1 host policy");
        let connection = store
            .get_mcp_authorized_command("host-1")
            .await
            .expect("check built-in diagnostic access")
            .expect("Level 1 built-in diagnostics should be available");
        assert_eq!(connection.hostname, "host.example.test");

        store
            .save_mcp_settings(
                true,
                &[McpHostPolicyDraft {
                    host_id: "host-1".to_owned(),
                    access_level: 0,
                    write_roots: Vec::new(),
                    directory_create_enabled: false,
                    file_write_enabled: false,
                    command_action_grants: Vec::new(),
                    delete_enabled: false,
                    shell_command_enabled: false,
                }],
            )
            .await
            .expect("disable host MCP access");
        assert!(
            store
                .get_mcp_authorized_command("host-1")
                .await
                .expect("check disabled diagnostic access")
                .is_none()
        );
    }

    #[tokio::test]
    async fn mcp_path_grants_are_scoped_to_the_requested_operation() {
        let database = TestDatabase::new();
        let store = create_current_database(database.path()).await;
        insert_test_host(&store).await;
        enable_test_mcp_host(&store).await;
        for (id, operation, root) in [
            ("grant-create", "create_directory", "/srv/app/generated"),
            ("grant-write", "write_file", "/srv/app/new-files"),
        ] {
            sqlx::query(
                "INSERT INTO mcp_path_grants \
                 (id, host_id, operation, remote_root, recursive, approval_mode) \
                 VALUES (?, 'host-1', ?, ?, 1, 'unattended')",
            )
            .bind(id)
            .bind(operation)
            .bind(root)
            .execute(&store.pool)
            .await
            .expect("insert MCP path grant");
        }

        sqlx::query("UPDATE mcp_host_policy SET access_level = 2 WHERE host_id = 'host-1'")
            .execute(&store.pool)
            .await
            .expect("enable file read access");
        assert!(
            store
                .get_mcp_authorized_connection_at_least("host-1", 2)
                .await
                .expect("check Level 2 file-read access")
                .is_some()
        );
        assert!(
            store
                .get_mcp_authorized_connection_and_path_roots("host-1", "create_directory", 3)
                .await
                .expect("check Level 2 directory-write access")
                .is_none()
        );
        assert!(
            store
                .get_mcp_authorized_connection_and_path_roots("host-1", "write_file", 3)
                .await
                .expect("check Level 2 file write access")
                .is_none()
        );

        sqlx::query("UPDATE mcp_host_policy SET access_level = 3 WHERE host_id = 'host-1'")
            .execute(&store.pool)
            .await
            .expect("enable Level 3 file write access");
        let (_, create_roots) = store
            .get_mcp_authorized_connection_and_path_roots("host-1", "create_directory", 3)
            .await
            .expect("read directory creation access")
            .expect("Level 3 host should be authorized");
        assert_eq!(create_roots, ["/srv/app/generated"]);
        let (_, write_roots) = store
            .get_mcp_authorized_connection_and_path_roots("host-1", "write_file", 3)
            .await
            .expect("read file creation access")
            .expect("Level 3 host should be authorized");
        assert_eq!(write_roots, ["/srv/app/new-files"]);
    }

    #[tokio::test]
    async fn level_three_inherits_scoped_access_and_requires_a_shell_grant() {
        let database = TestDatabase::new();
        let store = create_current_database(database.path()).await;
        insert_test_host(&store).await;
        enable_test_mcp_host(&store).await;
        sqlx::query(
            "UPDATE mcp_host_policy SET access_level = 3, shell_command_enabled = 1 \
             WHERE host_id = 'host-1'",
        )
        .execute(&store.pool)
        .await
        .expect("enable Level 3 policy");

        assert!(
            store
                .get_mcp_authorized_connection("host-1")
                .await
                .expect("check Level 3 host details")
                .is_some()
        );
        assert!(
            store
                .get_mcp_authorized_connection_and_path_roots("host-1", "list_directory", 1)
                .await
                .expect("deny removed directory-listing access")
                .is_none()
        );
        assert!(
            store
                .get_mcp_authorized_shell_command("host-1")
                .await
                .expect("check Level 3 Shell access")
                .is_some()
        );
        let (enabled, hosts) = store
            .list_mcp_host_access_snapshot()
            .await
            .expect("list supported MCP hosts");
        assert!(enabled);
        assert_eq!(hosts.len(), 1);

        let policy = store
            .list_mcp_host_policies()
            .await
            .expect("read saved MCP policy for the settings page")
            .into_iter()
            .next()
            .expect("read test host policy");
        assert_eq!(policy.access_level, 3);
        assert!(policy.shell_command_enabled);

        sqlx::query(
            "UPDATE mcp_host_policy SET shell_command_enabled = 0 WHERE host_id = 'host-1'",
        )
        .execute(&store.pool)
        .await
        .expect("disable the Shell grant");
        assert!(
            store
                .get_mcp_authorized_shell_command("host-1")
                .await
                .expect("recheck Level 3 Shell access")
                .is_none()
        );
    }

    #[tokio::test]
    async fn level_two_reads_need_no_directory_grants_and_level_three_writes_are_scoped() {
        let database = TestDatabase::new();
        let store = create_current_database(database.path()).await;
        insert_test_host(&store).await;
        enable_test_mcp_host(&store).await;

        let policy = McpHostPolicyDraft {
            host_id: "host-1".to_owned(),
            access_level: 2,
            write_roots: Vec::new(),
            directory_create_enabled: false,
            file_write_enabled: false,
            command_action_grants: Vec::new(),
            delete_enabled: false,
            shell_command_enabled: false,
        };
        store
            .save_mcp_settings(true, &[policy])
            .await
            .expect("save Level 2 read-only settings");
        assert!(
            store
                .get_mcp_authorized_connection_at_least("host-1", 2)
                .await
                .expect("check Level 2 file-read access")
                .is_some()
        );
        assert!(
            store
                .get_mcp_authorized_connection_and_path_roots("host-1", "create_directory", 3)
                .await
                .expect("check Level 2 directory-write denial")
                .is_none()
        );
        assert!(
            store
                .get_mcp_authorized_connection_and_path_roots("host-1", "write_file", 3)
                .await
                .expect("check Level 2 file-write denial")
                .is_none()
        );

        store
            .save_mcp_settings(
                true,
                &[McpHostPolicyDraft {
                    host_id: "host-1".to_owned(),
                    access_level: 3,
                    write_roots: vec!["/srv/app/generated".to_owned()],
                    directory_create_enabled: true,
                    file_write_enabled: true,
                    command_action_grants: Vec::new(),
                    delete_enabled: false,
                    shell_command_enabled: false,
                }],
            )
            .await
            .expect("save Level 3 file-write settings");
        let (_, create_roots) = store
            .get_mcp_authorized_connection_and_path_roots("host-1", "create_directory", 3)
            .await
            .expect("check scoped directory creation access")
            .expect("Level 3 host should be authorized");
        assert_eq!(create_roots, ["/srv/app/generated"]);
        let (_, write_roots) = store
            .get_mcp_authorized_connection_and_path_roots("host-1", "write_file", 3)
            .await
            .expect("check scoped file-write access")
            .expect("Level 3 host should be authorized");
        assert_eq!(write_roots, ["/srv/app/generated"]);
    }

    #[tokio::test]
    async fn mcp_delete_requires_level_four_and_desktop_approval() {
        let database = TestDatabase::new();
        let store = create_current_database(database.path()).await;
        insert_test_host(&store).await;
        let policy = McpHostPolicyDraft {
            host_id: "host-1".to_owned(),
            access_level: 4,
            write_roots: vec!["/srv/app/data".to_owned()],
            directory_create_enabled: true,
            file_write_enabled: true,
            command_action_grants: Vec::new(),
            delete_enabled: true,
            shell_command_enabled: false,
        };
        store
            .save_mcp_settings(true, &[policy])
            .await
            .expect("save desktop-approval delete policy");

        let (connection, roots) = store
            .get_mcp_authorized_delete_path("host-1")
            .await
            .expect("check delete policy")
            .expect("Level 4 delete-enabled host should be listed");
        assert_eq!(connection.hostname, "host.example.test");
        assert_eq!(roots, ["/srv/app/data"]);
        let host_policy = store
            .list_mcp_host_policies()
            .await
            .expect("list host policy")
            .into_iter()
            .next()
            .expect("test host policy");
        assert!(host_policy.delete_enabled);
        assert_eq!(host_policy.write_roots, ["/srv/app/data"]);

        sqlx::query(
            "UPDATE mcp_path_grants SET approval_mode = 'unattended' \
             WHERE host_id = 'host-1' AND operation = 'delete_path'",
        )
        .execute(&store.pool)
        .await
        .expect("remove desktop approval mode");
        let (_, roots) = store
            .get_mcp_authorized_delete_path("host-1")
            .await
            .expect("check missing desktop grant")
            .expect("enabled Level 4 host remains present");
        assert!(roots.is_empty());

        sqlx::query("UPDATE mcp_host_policy SET access_level = 3 WHERE host_id = 'host-1'")
            .execute(&store.pool)
            .await
            .expect("lower host access level");
        assert!(
            store
                .get_mcp_authorized_delete_path("host-1")
                .await
                .expect("check lower access level")
                .is_none()
        );
        store.close().await;
    }

    #[tokio::test]
    async fn mcp_approval_is_digest_bound_single_use_and_expires_closed() {
        let database = TestDatabase::new();
        let store = create_current_database(database.path()).await;
        insert_test_host(&store).await;

        assert!(
            store
                .create_mcp_approval_request(McpApprovalRequestDraft {
                    id: "approval-approved",
                    host_id: "host-1",
                    host_name: "Test host",
                    hostname: "host.example.test",
                    port: 22,
                    username: "tester",
                    client_id: Some("test-client@1"),
                    target_path: "",
                    approval_kind: "execute_shell_command",
                    operation_detail: "touch /tmp/termarc-approval-probe",
                    request_digest: "a".repeat(64).as_str(),
                    created_at_unix_ms: 1_000,
                    expires_at_unix_ms: 61_000,
                })
                .await
                .expect("create approval request")
        );
        let pending = store
            .list_pending_mcp_approval_requests(2_000)
            .await
            .expect("list approval requests");
        assert_eq!(pending.len(), 1);
        assert!(pending[0].target_path.is_empty());
        assert_eq!(pending[0].approval_kind, "execute_shell_command");
        assert_eq!(
            pending[0].operation_detail,
            "touch /tmp/termarc-approval-probe"
        );
        assert_eq!(pending[0].client_id.as_deref(), Some("test-client@1"));
        assert!(
            !store
                .resolve_mcp_approval_request("approval-approved", &"b".repeat(64), true, 2_000)
                .await
                .expect("reject a mismatched digest")
        );
        assert!(
            store
                .resolve_mcp_approval_request("approval-approved", &"a".repeat(64), true, 2_000)
                .await
                .expect("approve exact request")
        );
        assert!(
            !store
                .resolve_mcp_approval_request("approval-approved", &"a".repeat(64), true, 2_000)
                .await
                .expect("reject a second decision")
        );
        assert_eq!(
            store
                .take_mcp_approval_decision("approval-approved", &"a".repeat(64), 2_001)
                .await
                .expect("consume approved request"),
            McpApprovalDecision::Approved
        );
        assert_eq!(
            store
                .take_mcp_approval_decision("approval-approved", &"a".repeat(64), 2_002)
                .await
                .expect("reject replayed request"),
            McpApprovalDecision::Missing
        );

        assert!(
            store
                .create_mcp_approval_request(McpApprovalRequestDraft {
                    id: "approval-expired",
                    host_id: "host-1",
                    host_name: "Test host",
                    hostname: "host.example.test",
                    port: 22,
                    username: "tester",
                    client_id: None,
                    target_path: "/srv/app/data/old.txt",
                    approval_kind: "delete_path",
                    operation_detail: "",
                    request_digest: "c".repeat(64).as_str(),
                    created_at_unix_ms: 3_000,
                    expires_at_unix_ms: 4_000,
                })
                .await
                .expect("create expiring approval request")
        );
        assert!(
            store
                .list_pending_mcp_approval_requests(4_000)
                .await
                .expect("expire pending request")
                .is_empty()
        );
        assert_eq!(
            store
                .take_mcp_approval_decision("approval-expired", &"c".repeat(64), 4_000)
                .await
                .expect("reject cleaned expired request"),
            McpApprovalDecision::Missing
        );
        let expired_request_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM mcp_approval_requests WHERE id = 'approval-expired'",
        )
        .fetch_one(&store.pool)
        .await
        .expect("verify expired request was removed");
        assert_eq!(expired_request_count, 0);

        assert!(
            store
                .create_mcp_approval_request(McpApprovalRequestDraft {
                    id: "approval-invalidated",
                    host_id: "host-1",
                    host_name: "Test host",
                    hostname: "host.example.test",
                    port: 22,
                    username: "tester",
                    client_id: None,
                    target_path: "/srv/app/data/new.txt",
                    approval_kind: "delete_path",
                    operation_detail: "",
                    request_digest: "d".repeat(64).as_str(),
                    created_at_unix_ms: 5_000,
                    expires_at_unix_ms: 6_000,
                })
                .await
                .expect("create request invalidated by settings update")
        );
        store
            .save_mcp_settings(true, &[])
            .await
            .expect("save changed permissions");
        assert_eq!(
            store
                .take_mcp_approval_decision("approval-invalidated", &"d".repeat(64), 5_001)
                .await
                .expect("reject approval after policy change"),
            McpApprovalDecision::Missing
        );
        store.close().await;
    }
}
