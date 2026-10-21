DELETE FROM mcp_approval_requests;

CREATE TEMP TABLE mcp_write_scope_v8 AS
SELECT DISTINCT directory_grant.host_id, directory_grant.remote_root
FROM mcp_path_grants directory_grant
INNER JOIN mcp_path_grants file_grant
    ON file_grant.host_id = directory_grant.host_id
   AND file_grant.remote_root = directory_grant.remote_root
WHERE directory_grant.operation = 'create_directory'
  AND directory_grant.recursive = 1
  AND directory_grant.approval_mode = 'unattended'
  AND file_grant.operation = 'write_file'
  AND file_grant.recursive = 1
  AND file_grant.approval_mode = 'unattended';

CREATE TEMP TABLE mcp_delete_scope_v8 AS
SELECT DISTINCT host_id, remote_root
FROM mcp_path_grants
WHERE operation = 'delete_path'
  AND recursive = 1
  AND approval_mode = 'desktop';

CREATE TABLE mcp_host_policy_v8 (
    host_id TEXT PRIMARY KEY NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
    access_level INTEGER NOT NULL DEFAULT 0 CHECK (access_level BETWEEN 0 AND 4),
    policy_revision INTEGER NOT NULL DEFAULT 0,
    delete_enabled INTEGER NOT NULL DEFAULT 0 CHECK (delete_enabled IN (0, 1)),
    shell_command_enabled INTEGER NOT NULL DEFAULT 0 CHECK (shell_command_enabled IN (0, 1)),
    updated_at TEXT NOT NULL
);

WITH mapped_policy AS (
    SELECT
        policy.*,
        CASE
            WHEN policy.enabled = 0 OR policy.access_level = 0 THEN 0
            WHEN policy.access_level = 1 THEN 1
            WHEN policy.access_level IN (2, 3)
             AND policy.delete_enabled = 1
             AND EXISTS (
                 SELECT 1 FROM mcp_write_scope_v8 write_scope
                 WHERE write_scope.host_id = policy.host_id
             )
             AND NOT EXISTS (
                 SELECT 1 FROM mcp_write_scope_v8 write_scope
                 WHERE write_scope.host_id = policy.host_id
                   AND NOT EXISTS (
                       SELECT 1 FROM mcp_delete_scope_v8 delete_scope
                       WHERE delete_scope.host_id = write_scope.host_id
                         AND delete_scope.remote_root = write_scope.remote_root
                   )
             )
             AND NOT EXISTS (
                 SELECT 1 FROM mcp_delete_scope_v8 delete_scope
                 WHERE delete_scope.host_id = policy.host_id
                   AND NOT EXISTS (
                       SELECT 1 FROM mcp_write_scope_v8 write_scope
                       WHERE write_scope.host_id = delete_scope.host_id
                         AND write_scope.remote_root = delete_scope.remote_root
                   )
             ) THEN 4
            WHEN policy.access_level = 2
             AND EXISTS (
                 SELECT 1 FROM mcp_write_scope_v8 write_scope
                 WHERE write_scope.host_id = policy.host_id
             ) THEN 3
            WHEN policy.access_level = 2 THEN 2
            WHEN policy.access_level = 3 THEN 3
            ELSE 0
        END AS mapped_access_level
    FROM mcp_host_policy policy
)
INSERT INTO mcp_host_policy_v8 (
    host_id, enabled, access_level, policy_revision, delete_enabled,
    shell_command_enabled, updated_at
)
SELECT
    host_id,
    enabled,
    mapped_access_level,
    policy_revision,
    CASE WHEN mapped_access_level = 4 THEN 1 ELSE 0 END,
    CASE WHEN mapped_access_level >= 3 THEN shell_command_enabled ELSE 0 END,
    updated_at
FROM mapped_policy;

DROP TABLE mcp_host_policy;
ALTER TABLE mcp_host_policy_v8 RENAME TO mcp_host_policy;

DROP TABLE mcp_write_scope_v8;
DROP TABLE mcp_delete_scope_v8;

UPDATE mcp_host_policy
SET policy_revision = policy_revision + 1,
    updated_at = datetime('now');

INSERT OR IGNORE INTO schema_migrations (version, applied_at)
VALUES (8, datetime('now'));

PRAGMA user_version = 8;
