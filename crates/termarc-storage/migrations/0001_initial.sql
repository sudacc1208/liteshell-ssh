CREATE TABLE IF NOT EXISTS host_groups (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS hosts (
    id TEXT PRIMARY KEY NOT NULL,
    group_id TEXT REFERENCES host_groups(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    hostname TEXT NOT NULL,
    port INTEGER NOT NULL DEFAULT 22 CHECK (port BETWEEN 1 AND 65535),
    username TEXT NOT NULL,
    auth_kind TEXT NOT NULL CHECK (auth_kind IN ('password', 'private_key')),
    credential_ref TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS host_activity (
    host_id TEXT PRIMARY KEY NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    last_connected_at TEXT,
    favorite INTEGER NOT NULL DEFAULT 0 CHECK (favorite IN (0, 1)),
    connect_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS host_key_pins (
    host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    algorithm TEXT NOT NULL,
    fingerprint_sha256 TEXT NOT NULL,
    first_seen_at TEXT NOT NULL,
    confirmed_at TEXT,
    PRIMARY KEY (host_id, algorithm)
);

CREATE TABLE IF NOT EXISTS mcp_host_policy (
    host_id TEXT PRIMARY KEY NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
    access_level INTEGER NOT NULL DEFAULT 0 CHECK (access_level BETWEEN 0 AND 3),
    policy_revision INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mcp_path_grants (
    id TEXT PRIMARY KEY NOT NULL,
    host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    operation TEXT NOT NULL,
    remote_root TEXT NOT NULL,
    recursive INTEGER NOT NULL DEFAULT 0 CHECK (recursive IN (0, 1)),
    approval_mode TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mcp_action_grants (
    id TEXT PRIMARY KEY NOT NULL,
    host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    action_id TEXT NOT NULL,
    argument_schema_json TEXT NOT NULL,
    approval_mode TEXT NOT NULL,
    UNIQUE (host_id, action_id)
);

CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY NOT NULL,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_events (
    id TEXT PRIMARY KEY NOT NULL,
    recorded_at TEXT NOT NULL,
    client_id TEXT,
    host_id TEXT,
    tool_name TEXT NOT NULL,
    operation_summary TEXT NOT NULL,
    authorization_decision TEXT NOT NULL,
    execution_result TEXT NOT NULL,
    duration_ms INTEGER NOT NULL,
    error_kind TEXT
);

CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY NOT NULL,
    applied_at TEXT NOT NULL
);

INSERT OR IGNORE INTO schema_migrations (version, applied_at)
VALUES (1, datetime('now'));

PRAGMA user_version = 1;
