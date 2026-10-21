ALTER TABLE mcp_host_policy
ADD COLUMN delete_enabled INTEGER NOT NULL DEFAULT 0 CHECK (delete_enabled IN (0, 1));

CREATE TABLE IF NOT EXISTS mcp_approval_requests (
    id TEXT PRIMARY KEY NOT NULL,
    host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    host_name TEXT NOT NULL,
    hostname TEXT NOT NULL,
    port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
    username TEXT NOT NULL,
    client_id TEXT,
    target_path TEXT NOT NULL,
    request_digest TEXT NOT NULL CHECK (length(request_digest) = 64),
    created_at_unix_ms INTEGER NOT NULL,
    expires_at_unix_ms INTEGER NOT NULL CHECK (expires_at_unix_ms > created_at_unix_ms),
    decision TEXT NOT NULL DEFAULT 'pending'
        CHECK (decision IN ('pending', 'approved', 'denied', 'expired', 'cancelled'))
);

CREATE INDEX IF NOT EXISTS idx_mcp_approval_requests_pending
ON mcp_approval_requests (decision, expires_at_unix_ms);

INSERT OR IGNORE INTO schema_migrations (version, applied_at)
VALUES (4, datetime('now'));

PRAGMA user_version = 4;
