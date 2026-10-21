UPDATE mcp_host_policy
SET download_enabled = 0,
    upload_enabled = 0,
    updated_at = datetime('now');

DELETE FROM mcp_path_grants
WHERE operation IN ('list_directory', 'read_file', 'download_file', 'upload_file');

DELETE FROM mcp_local_path_grants;

INSERT OR IGNORE INTO schema_migrations (version, applied_at)
VALUES (6, datetime('now'));

PRAGMA user_version = 6;
