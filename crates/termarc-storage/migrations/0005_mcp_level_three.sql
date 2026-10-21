ALTER TABLE mcp_host_policy
ADD COLUMN shell_command_enabled INTEGER NOT NULL DEFAULT 0
CHECK (shell_command_enabled IN (0, 1));

ALTER TABLE mcp_approval_requests
ADD COLUMN approval_kind TEXT NOT NULL DEFAULT 'delete_path'
CHECK (approval_kind IN ('delete_path', 'execute_shell_command'));

ALTER TABLE mcp_approval_requests
ADD COLUMN operation_detail TEXT NOT NULL DEFAULT ''
CHECK (length(operation_detail) <= 16384);

INSERT OR IGNORE INTO schema_migrations (version, applied_at)
VALUES (5, datetime('now'));

PRAGMA user_version = 5;
