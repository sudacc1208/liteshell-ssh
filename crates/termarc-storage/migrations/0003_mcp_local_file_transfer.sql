ALTER TABLE mcp_host_policy
    ADD COLUMN download_enabled INTEGER NOT NULL DEFAULT 0
        CHECK (download_enabled IN (0, 1));

ALTER TABLE mcp_host_policy
    ADD COLUMN upload_enabled INTEGER NOT NULL DEFAULT 0
        CHECK (upload_enabled IN (0, 1));

CREATE TABLE IF NOT EXISTS mcp_local_path_grants (
    id TEXT PRIMARY KEY NOT NULL,
    host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    operation TEXT NOT NULL CHECK (operation IN ('upload_file', 'download_file')),
    local_root TEXT NOT NULL,
    UNIQUE (host_id, operation, local_root)
);

CREATE INDEX IF NOT EXISTS mcp_local_path_grants_host_operation_idx
    ON mcp_local_path_grants (host_id, operation);

INSERT OR IGNORE INTO schema_migrations (version, applied_at)
VALUES (3, datetime('now'));

PRAGMA user_version = 3;
