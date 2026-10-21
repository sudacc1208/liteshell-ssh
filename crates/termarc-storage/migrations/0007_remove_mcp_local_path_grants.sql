DROP TABLE IF EXISTS mcp_local_path_grants;

INSERT OR IGNORE INTO schema_migrations (version, applied_at)
VALUES (7, datetime('now'));

PRAGMA user_version = 7;
