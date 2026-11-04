use serde::Serialize;
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tracing_appender::non_blocking::WorkerGuard;
use tracing_subscriber::{Layer, filter::filter_fn, layer::SubscriberExt, util::SubscriberInitExt};

const LOG_TARGET: &str = "termarc::desktop";
const LOG_FILE_PREFIX: &str = "termarc";
const LOG_FILE_SUFFIX: &str = "jsonl";
const MAX_LOG_FILES_PER_INSTANCE: usize = 7;
const MAX_LOG_FILES_TO_SCAN: usize = 28;
const MAX_LOG_ENTRIES: usize = 500;
const MAX_BYTES_PER_FILE: u64 = 1024 * 1024;
const MAX_LOG_FILE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_LOG_LINE_BYTES: usize = 4096;
const LOG_RETENTION: Duration = Duration::from_secs(7 * 24 * 60 * 60);
const INSTANCE_LOCK_STARTUP_GRACE: Duration = Duration::from_secs(5);
const WARNING_INTERVAL: Duration = Duration::from_secs(60);
const SLOW_REMOTE_DIRECTORY_THRESHOLD: Duration = Duration::from_secs(5);

static LAST_WARNING_EVENTS: OnceLock<Mutex<HashMap<(&'static str, &'static str), Instant>>> =
    OnceLock::new();

/// 返回桌面端可查看的安全运行日志
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeLogEntry {
    pub timestamp: String,
    pub level: String,
    pub event: String,
    pub operation: Option<String>,
    pub error_kind: Option<String>,
    pub duration_ms: Option<u64>,
    pub result: Option<String>,
}

#[derive(Clone, Copy, Debug)]
pub enum RuntimeLogIssue {
    PathUnavailable,
    RecorderUnavailable,
    PermissionDenied,
    DirectoryUnavailable,
    ReadFailed,
}

impl RuntimeLogIssue {
    fn from_io(error: &io::Error) -> Self {
        match error.kind() {
            io::ErrorKind::PermissionDenied => Self::PermissionDenied,
            io::ErrorKind::NotFound | io::ErrorKind::AlreadyExists => Self::DirectoryUnavailable,
            _ => Self::ReadFailed,
        }
    }

    fn from_initialization(error: &io::Error) -> Self {
        match error.kind() {
            io::ErrorKind::PermissionDenied => Self::PermissionDenied,
            io::ErrorKind::NotFound | io::ErrorKind::AlreadyExists => Self::DirectoryUnavailable,
            _ => Self::RecorderUnavailable,
        }
    }

    pub fn user_message(self) -> &'static str {
        match self {
            Self::PathUnavailable => "无法确定应用运行日志目录",
            Self::RecorderUnavailable => "应用运行日志记录器初始化失败",
            Self::PermissionDenied => "没有权限访问应用运行日志",
            Self::DirectoryUnavailable => "应用运行日志目录不可用",
            Self::ReadFailed => "读取应用运行日志失败",
        }
    }
}

/// 持有日志目录与后台写入器，保证桌面进程运行期间日志持续落盘
pub struct RuntimeLogState {
    log_dir: PathBuf,
    instance_prefix: Option<String>,
    _worker_guard: Option<Mutex<WorkerGuard>>,
    _instance_lock: Option<File>,
    initialization_issue: Option<RuntimeLogIssue>,
}

impl RuntimeLogState {
    /// 初始化仅接收 LiteShell 自身事件的按日分段日志
    pub fn initialize(log_dir: PathBuf) -> Self {
        let (worker_guard, instance_lock, instance_prefix, initialization_issue) =
            match initialize_writer(&log_dir) {
                Ok((worker_guard, instance_lock, instance_prefix)) => (
                    Some(Mutex::new(worker_guard)),
                    Some(instance_lock),
                    Some(instance_prefix),
                    None,
                ),
                Err(error) => (
                    None,
                    None,
                    None,
                    Some(RuntimeLogIssue::from_initialization(&error)),
                ),
            };
        Self {
            log_dir,
            instance_prefix,
            _worker_guard: worker_guard,
            _instance_lock: instance_lock,
            initialization_issue,
        }
    }

    /// 创建不可用状态，避免日志目录无法解析时阻止桌面启动
    pub fn unavailable() -> Self {
        Self {
            log_dir: PathBuf::new(),
            instance_prefix: None,
            _worker_guard: None,
            _instance_lock: None,
            initialization_issue: Some(RuntimeLogIssue::PathUnavailable),
        }
    }

    /// 读取当前运行实例最近 500 条经过字段筛选的桌面日志
    pub fn list_recent(&self) -> Result<Vec<RuntimeLogEntry>, RuntimeLogIssue> {
        if self._worker_guard.is_none() {
            return Err(self
                .initialization_issue
                .unwrap_or(RuntimeLogIssue::RecorderUnavailable));
        }

        let instance_prefix = self
            .instance_prefix
            .as_deref()
            .ok_or(RuntimeLogIssue::RecorderUnavailable)?;
        let log_prefix = format!("{instance_prefix}.");
        let directory =
            fs::read_dir(&self.log_dir).map_err(|error| RuntimeLogIssue::from_io(&error))?;
        let mut paths = Vec::new();
        for item in directory {
            let entry = item.map_err(|error| RuntimeLogIssue::from_io(&error))?;
            let path = entry.path();
            let is_log = path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| {
                    name.starts_with(&log_prefix) && name.ends_with(&format!(".{LOG_FILE_SUFFIX}"))
                });
            if is_log
                && entry
                    .file_type()
                    .map_err(|error| RuntimeLogIssue::from_io(&error))?
                    .is_file()
            {
                let modified = entry
                    .metadata()
                    .map_err(|error| RuntimeLogIssue::from_io(&error))?
                    .modified()
                    .unwrap_or(UNIX_EPOCH);
                paths.push((modified, path));
            }
        }
        paths.sort_by(|(left_time, left_path), (right_time, right_path)| {
            left_time
                .cmp(right_time)
                .then_with(|| left_path.cmp(right_path))
        });
        let first_kept = paths.len().saturating_sub(MAX_LOG_FILES_TO_SCAN);
        let mut entries = Vec::new();

        for (_, path) in paths.into_iter().skip(first_kept) {
            let bytes = match read_file_tail(&path) {
                Ok(bytes) => bytes,
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(error) => return Err(RuntimeLogIssue::from_io(&error)),
            };
            for line in bytes.split(|byte| *byte == b'\n') {
                if line.len() > MAX_LOG_LINE_BYTES {
                    continue;
                }
                let Some(entry) = parse_log_line(line) else {
                    continue;
                };
                entries.push(entry);
            }
        }

        entries.sort_by(|left, right| left.timestamp.cmp(&right.timestamp));
        Ok(entries.into_iter().rev().take(MAX_LOG_ENTRIES).collect())
    }
}

fn initialize_writer(log_dir: &Path) -> io::Result<(WorkerGuard, File, String)> {
    fs::create_dir_all(log_dir)?;

    let instance_prefix = create_instance_prefix();
    let lock_path = log_dir.join(format!("{instance_prefix}.lock"));
    let instance_lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .open(&lock_path)?;
    if let Err(error) = instance_lock.try_lock() {
        let _ = fs::remove_file(&lock_path);
        return Err(error.into());
    }

    cleanup_expired_instance_logs(log_dir, &instance_prefix)?;
    let appender = SizeLimitedDailyAppender::new(log_dir, instance_prefix.clone())?;
    let (writer, worker_guard) = tracing_appender::non_blocking(appender);
    let layer = tracing_subscriber::fmt::layer()
        .json()
        .with_target(true)
        .with_timer(tracing_subscriber::fmt::time::UtcTime::rfc_3339())
        .with_ansi(false)
        .with_writer(writer)
        .with_filter(filter_fn(|metadata| metadata.target() == LOG_TARGET));

    if let Err(error) = tracing_subscriber::registry().with(layer).try_init() {
        drop(worker_guard);
        let _ = instance_lock.unlock();
        let _ = fs::remove_file(&lock_path);
        return Err(io::Error::other(error));
    }

    Ok((worker_guard, instance_lock, instance_prefix))
}

fn create_instance_prefix() -> String {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    format!("{LOG_FILE_PREFIX}.{}.{nonce:032}", std::process::id())
}

fn cleanup_expired_instance_logs(log_dir: &Path, current_prefix: &str) -> io::Result<()> {
    let cutoff = SystemTime::now()
        .checked_sub(LOG_RETENTION)
        .unwrap_or(UNIX_EPOCH);
    for item in fs::read_dir(log_dir)? {
        let entry = item?;
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let Some(instance_prefix) = name.strip_suffix(".lock") else {
            continue;
        };
        if instance_prefix == current_prefix || !is_instance_prefix(instance_prefix) {
            continue;
        }
        if !entry.file_type()?.is_file() {
            continue;
        }
        let lock_modified = entry
            .metadata()?
            .modified()
            .unwrap_or_else(|_| SystemTime::now());
        if SystemTime::now()
            .duration_since(lock_modified)
            .unwrap_or_default()
            < INSTANCE_LOCK_STARTUP_GRACE
        {
            continue;
        }

        let lock_path = entry.path();
        let lock_file = match OpenOptions::new().read(true).write(true).open(&lock_path) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        };
        match lock_file.try_lock() {
            Ok(()) => {
                let has_recent_logs =
                    prune_expired_instance_logs(log_dir, instance_prefix, cutoff)?;
                lock_file.unlock()?;
                if !has_recent_logs {
                    let _ = fs::remove_file(lock_path);
                }
            }
            Err(std::fs::TryLockError::WouldBlock) => {}
            Err(std::fs::TryLockError::Error(error)) => return Err(error),
        }
    }
    Ok(())
}

fn is_instance_prefix(prefix: &str) -> bool {
    let Some(parts) = prefix.strip_prefix(&format!("{LOG_FILE_PREFIX}.")) else {
        return false;
    };
    let mut parts = parts.split('.');
    parts.next().is_some_and(|pid| pid.parse::<u32>().is_ok())
        && parts
            .next()
            .is_some_and(|nonce| nonce.parse::<u128>().is_ok())
        && parts.next().is_none()
}

fn prune_expired_instance_logs(
    log_dir: &Path,
    instance_prefix: &str,
    cutoff: SystemTime,
) -> io::Result<bool> {
    let file_prefix = format!("{instance_prefix}.");
    let suffix = format!(".{LOG_FILE_SUFFIX}");
    let mut has_recent_logs = false;
    for item in fs::read_dir(log_dir)? {
        let entry = item?;
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if name.starts_with(&file_prefix) && name.ends_with(&suffix) && entry.file_type()?.is_file()
        {
            let path = entry.path();
            let modified = entry.metadata()?.modified().unwrap_or(UNIX_EPOCH);
            if modified <= cutoff {
                match fs::remove_file(path) {
                    Ok(()) => {}
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                    Err(error) => return Err(error),
                }
            } else {
                has_recent_logs = true;
            }
        }
    }
    Ok(has_recent_logs)
}

struct SizeLimitedDailyAppender {
    log_dir: PathBuf,
    instance_prefix: String,
    day: u64,
    file_path: PathBuf,
    file: File,
    bytes_written: u64,
    pending: Vec<u8>,
}

impl SizeLimitedDailyAppender {
    fn new(log_dir: &Path, instance_prefix: String) -> io::Result<Self> {
        let day = current_log_day();
        let (_, file_path, file, bytes_written) =
            open_daily_segment(log_dir, &instance_prefix, day, false)?;
        prune_instance_logs(log_dir, &instance_prefix, &file_path)?;
        Ok(Self {
            log_dir: log_dir.to_path_buf(),
            instance_prefix,
            day,
            file_path,
            file,
            bytes_written,
            pending: Vec::new(),
        })
    }

    fn switch_segment(&mut self, day: u64, force_new: bool) -> io::Result<()> {
        self.file.flush()?;
        let (_, file_path, file, bytes_written) =
            open_daily_segment(&self.log_dir, &self.instance_prefix, day, force_new)?;
        self.day = day;
        self.file_path = file_path;
        self.file = file;
        self.bytes_written = bytes_written;
        prune_instance_logs(&self.log_dir, &self.instance_prefix, &self.file_path)
    }
}

impl Write for SizeLimitedDailyAppender {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        if buffer.is_empty() {
            return Ok(0);
        }

        let day = current_log_day();
        if day != self.day {
            self.switch_segment(day, false)?;
        }
        let mut remaining = buffer;
        while let Some(newline) = remaining.iter().position(|byte| *byte == b'\n') {
            self.pending.extend_from_slice(&remaining[..=newline]);
            let line = std::mem::take(&mut self.pending);
            self.write_log_line(&line)?;
            remaining = &remaining[newline + 1..];
        }
        self.pending.extend_from_slice(remaining);
        if self.pending.len() > MAX_LOG_LINE_BYTES {
            self.pending.clear();
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "运行日志事件超过单行限制",
            ));
        }
        Ok(buffer.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        if !self.pending.is_empty() {
            let pending = std::mem::take(&mut self.pending);
            self.write_log_line(&pending)?;
        }
        self.file.flush()
    }
}

impl SizeLimitedDailyAppender {
    fn write_log_line(&mut self, line: &[u8]) -> io::Result<()> {
        if line.len() as u64 > MAX_LOG_FILE_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "运行日志事件超过单文件限制",
            ));
        }
        let day = current_log_day();
        if day != self.day {
            self.switch_segment(day, false)?;
        }
        if self.bytes_written.saturating_add(line.len() as u64) > MAX_LOG_FILE_BYTES {
            self.switch_segment(day, true)?;
        }
        self.file.write_all(line)?;
        self.bytes_written = self.bytes_written.saturating_add(line.len() as u64);
        Ok(())
    }
}

fn current_log_day() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
        / 86_400
}

fn open_daily_segment(
    log_dir: &Path,
    instance_prefix: &str,
    day: u64,
    force_new: bool,
) -> io::Result<(u32, PathBuf, File, u64)> {
    let latest = latest_daily_segment(log_dir, instance_prefix, day)?;
    if !force_new
        && let Some((segment, file_path, length)) = latest.as_ref()
        && *length < MAX_LOG_FILE_BYTES
    {
        let file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(file_path)?;
        return Ok((*segment, file_path.clone(), file, *length));
    }

    let segment = match latest.as_ref().map(|(segment, _, _)| *segment) {
        Some(u32::MAX) => return Err(io::Error::other("运行日志分段编号已耗尽")),
        Some(segment) => segment + 1,
        None => 0,
    };
    let file_path = daily_segment_path(log_dir, instance_prefix, day, segment);
    let file = OpenOptions::new()
        .create_new(true)
        .append(true)
        .open(&file_path)?;
    Ok((segment, file_path, file, 0))
}

fn latest_daily_segment(
    log_dir: &Path,
    instance_prefix: &str,
    day: u64,
) -> io::Result<Option<(u32, PathBuf, u64)>> {
    let prefix = format!("{instance_prefix}.{day:010}.");
    let suffix = format!(".{LOG_FILE_SUFFIX}");
    let mut latest = None;
    for item in fs::read_dir(log_dir)? {
        let entry = item?;
        if !entry.file_type()?.is_file() {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let Some(segment) = name
            .strip_prefix(&prefix)
            .and_then(|name| name.strip_suffix(&suffix))
            .and_then(|value| value.parse::<u32>().ok())
        else {
            continue;
        };
        let path = entry.path();
        let length = entry.metadata()?.len();
        if latest
            .as_ref()
            .is_none_or(|(current, _, _)| segment > *current)
        {
            latest = Some((segment, path, length));
        }
    }
    Ok(latest)
}

fn daily_segment_path(log_dir: &Path, instance_prefix: &str, day: u64, segment: u32) -> PathBuf {
    log_dir.join(format!(
        "{instance_prefix}.{day:010}.{segment:06}.{LOG_FILE_SUFFIX}"
    ))
}

fn prune_instance_logs(
    log_dir: &Path,
    instance_prefix: &str,
    current_path: &Path,
) -> io::Result<()> {
    let file_prefix = format!("{instance_prefix}.");
    let suffix = format!(".{LOG_FILE_SUFFIX}");
    let mut paths = Vec::new();
    for item in fs::read_dir(log_dir)? {
        let entry = item?;
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if name.starts_with(&file_prefix) && name.ends_with(&suffix) && entry.file_type()?.is_file()
        {
            let modified = entry.metadata()?.modified().unwrap_or(UNIX_EPOCH);
            paths.push((modified, entry.path()));
        }
    }
    paths.sort_by(|(left_time, left_path), (right_time, right_path)| {
        left_time
            .cmp(right_time)
            .then_with(|| left_path.cmp(right_path))
    });

    let cutoff = SystemTime::now()
        .checked_sub(LOG_RETENTION)
        .unwrap_or(UNIX_EPOCH);
    let mut remaining = paths.len();
    for (_, path) in paths {
        if path == current_path {
            continue;
        }
        let modified = fs::metadata(&path)?.modified().unwrap_or(UNIX_EPOCH);
        if remaining <= MAX_LOG_FILES_PER_INSTANCE && modified > cutoff {
            continue;
        }
        match fs::remove_file(path) {
            Ok(()) => remaining -= 1,
            Err(error) if error.kind() == io::ErrorKind::NotFound => remaining -= 1,
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

/// 记录应用生命周期事件，不附带异常文本或用户输入
pub fn record_application_event(event: &'static str) {
    tracing::info!(target: LOG_TARGET, event);
}

/// 记录桌面操作成功，不附带操作参数或远程数据
pub fn record_operation_completed(operation: &'static str) {
    tracing::info!(target: LOG_TARGET, event = "command_completed", operation);
}

/// 记录桌面操作失败，不附带异常文本或用户输入
pub fn record_operation_failed(operation: &'static str, error_kind: &'static str) {
    tracing::error!(target: LOG_TARGET, event = "command_failed", operation, error_kind);
}

/// 记录需要用户处理的桌面操作结果，不附带操作参数或远程数据
pub fn record_operation_warning(operation: &'static str, error_kind: &'static str) {
    tracing::warn!(target: LOG_TARGET, event = "command_attention", operation, error_kind);
}

/// 记录用户取消的桌面操作
pub fn record_operation_cancelled(operation: &'static str) {
    tracing::info!(target: LOG_TARGET, event = "command_cancelled", operation);
}

/// 记录超过门槛的远程目录读取耗时
pub fn record_slow_remote_directory(duration: Duration, result: &'static str) {
    if duration < SLOW_REMOTE_DIRECTORY_THRESHOLD {
        return;
    }

    let duration_ms = u64::try_from(duration.as_millis()).unwrap_or(u64::MAX);
    tracing::warn!(
        target: LOG_TARGET,
        event = "slow_operation",
        operation = "list_remote_directory",
        duration_ms,
        result,
    );
}

/// 按操作和安全错误类别限制重复警告的频率
pub fn record_operation_warning_rate_limited(operation: &'static str, error_kind: &'static str) {
    if should_record_rate_limited(operation, error_kind) {
        tracing::warn!(target: LOG_TARGET, event = "command_attention", operation, error_kind);
    }
}

/// 按操作和安全错误类别限制重复错误的频率
pub fn record_operation_failed_rate_limited(operation: &'static str, error_kind: &'static str) {
    if should_record_rate_limited(operation, error_kind) {
        tracing::error!(target: LOG_TARGET, event = "command_failed", operation, error_kind);
    }
}

fn should_record_rate_limited(operation: &'static str, error_kind: &'static str) -> bool {
    let times = LAST_WARNING_EVENTS.get_or_init(|| Mutex::new(HashMap::new()));
    let Ok(mut times) = times.lock() else {
        return false;
    };
    let key = (operation, error_kind);
    if times
        .get(&key)
        .is_some_and(|last| last.elapsed() < WARNING_INTERVAL)
    {
        return false;
    }
    times.insert(key, Instant::now());
    true
}

fn read_file_tail(path: &PathBuf) -> io::Result<Vec<u8>> {
    let mut file = File::open(path)?;
    let file_length = file.metadata()?.len();
    let start = file_length.saturating_sub(MAX_BYTES_PER_FILE);
    file.seek(SeekFrom::Start(start))?;

    let mut bytes = Vec::with_capacity(usize::try_from(file_length - start).unwrap_or(0));
    file.take(MAX_BYTES_PER_FILE).read_to_end(&mut bytes)?;
    if start > 0 {
        if let Some(newline) = bytes.iter().position(|byte| *byte == b'\n') {
            bytes.drain(..=newline);
        } else {
            bytes.clear();
        }
    }
    Ok(bytes)
}

fn parse_log_line(line: &[u8]) -> Option<RuntimeLogEntry> {
    let value: serde_json::Value = serde_json::from_slice(line).ok()?;
    if value.get("target")?.as_str()? != LOG_TARGET {
        return None;
    }

    let fields = value.get("fields")?;
    let event = fields.get("event")?.as_str()?;
    let level = value.get("level")?.as_str()?;
    let timestamp = value.get("timestamp")?.as_str()?;
    if !matches!(level, "INFO" | "WARN" | "ERROR") {
        return None;
    }

    Some(RuntimeLogEntry {
        timestamp: timestamp.to_owned(),
        level: level.to_owned(),
        event: event.to_owned(),
        operation: fields
            .get("operation")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned),
        error_kind: fields
            .get("error_kind")
            .and_then(serde_json::Value::as_str)
            .filter(|kind| is_allowed_error_kind(kind))
            .map(str::to_owned),
        duration_ms: fields
            .get("duration_ms")
            .and_then(serde_json::Value::as_u64),
        result: fields
            .get("result")
            .and_then(serde_json::Value::as_str)
            .filter(|result| is_allowed_result(result))
            .map(str::to_owned),
    })
}

fn is_allowed_result(result: &str) -> bool {
    matches!(result, "listed" | "rejected" | "failed")
}

fn is_allowed_error_kind(kind: &str) -> bool {
    matches!(
        kind,
        "operation_failed"
            | "authentication_rejected"
            | "host_key_confirmation_required"
            | "host_key_changed"
            | "destination_exists"
            | "remote_path_not_allowed"
            | "metrics_unavailable"
            | "remote_directory_unavailable"
            | "approval_request_unavailable"
            | "transfer_not_active"
            | "forward_not_active"
            | "database_initialization_failed"
    )
}

#[cfg(test)]
mod tests {
    use super::{RuntimeLogState, parse_log_line, record_application_event};
    use std::{
        fs, thread,
        time::{Duration, SystemTime, UNIX_EPOCH},
    };

    #[test]
    fn reads_only_allowlisted_log_fields() {
        let line = br#"{"timestamp":"2026-10-18T07:00:00Z","level":"WARN","target":"termarc::desktop","fields":{"event":"command_failed","operation":"test_connection","remote_output":"do not expose"}}"#;

        let entry = parse_log_line(line).expect("parse application log entry");

        assert_eq!(entry.timestamp, "2026-10-18T07:00:00Z");
        assert_eq!(entry.level, "WARN");
        assert_eq!(entry.event, "command_failed");
        assert_eq!(entry.operation.as_deref(), Some("test_connection"));
        let serialized = serde_json::to_string(&entry).expect("serialize filtered log entry");
        assert!(!serialized.contains("remote_output"));
        assert!(!serialized.contains("do not expose"));
    }

    #[test]
    fn ignores_unrelated_targets_and_unexpected_levels() {
        let unrelated = br#"{"timestamp":"2026-10-18T07:00:00Z","level":"INFO","target":"termarc_ssh","fields":{"event":"connected"}}"#;
        let trace = br#"{"timestamp":"2026-10-18T07:00:00Z","level":"TRACE","target":"termarc::desktop","fields":{"event":"terminal_data"}}"#;

        assert!(parse_log_line(unrelated).is_none());
        assert!(parse_log_line(trace).is_none());
    }

    #[test]
    fn initializes_a_daily_log_and_returns_its_safe_event_fields() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock is after the Unix epoch")
            .as_nanos();
        let log_dir = std::env::temp_dir().join(format!(
            "termarc-runtime-logs-{}-{unique}",
            std::process::id()
        ));
        let logs = RuntimeLogState::initialize(log_dir.clone());
        assert!(logs._worker_guard.is_some());

        record_application_event("application_started");
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        let entries = loop {
            let entries = logs.list_recent().expect("read test log entries");
            if !entries.is_empty() || std::time::Instant::now() >= deadline {
                break entries;
            }
            thread::sleep(Duration::from_millis(10));
        };

        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].event, "application_started");
        assert_eq!(entries[0].operation, None);

        drop(logs);
        fs::remove_dir_all(log_dir).expect("remove temporary test log directory");
    }
}
