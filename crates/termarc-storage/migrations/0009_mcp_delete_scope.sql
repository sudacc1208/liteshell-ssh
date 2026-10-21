CREATE TEMP TABLE mcp_write_scope_v9 AS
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

CREATE TEMP TABLE mcp_invalid_delete_level_v9 AS
SELECT policy.host_id
FROM mcp_host_policy policy
WHERE policy.access_level = 4
  AND (
      policy.delete_enabled = 0
      OR NOT EXISTS (
          SELECT 1 FROM mcp_write_scope_v9 write_scope
          WHERE write_scope.host_id = policy.host_id
      )
      OR EXISTS (
          SELECT 1 FROM mcp_write_scope_v9 write_scope
          WHERE write_scope.host_id = policy.host_id
            AND NOT EXISTS (
                SELECT 1 FROM mcp_path_grants delete_grant
                WHERE delete_grant.host_id = write_scope.host_id
                  AND delete_grant.remote_root = write_scope.remote_root
                  AND delete_grant.operation = 'delete_path'
                  AND delete_grant.recursive = 1
                  AND delete_grant.approval_mode = 'desktop'
            )
      )
      OR EXISTS (
          SELECT 1 FROM mcp_path_grants delete_grant
          WHERE delete_grant.host_id = policy.host_id
            AND delete_grant.operation = 'delete_path'
            AND delete_grant.recursive = 1
            AND delete_grant.approval_mode = 'desktop'
            AND NOT EXISTS (
                SELECT 1 FROM mcp_write_scope_v9 write_scope
                WHERE write_scope.host_id = delete_grant.host_id
                  AND write_scope.remote_root = delete_grant.remote_root
            )
      )
  );

UPDATE mcp_path_grants
SET approval_mode = 'disabled'
WHERE operation = 'delete_path'
  AND approval_mode = 'desktop'
  AND host_id IN (SELECT host_id FROM mcp_invalid_delete_level_v9);

UPDATE mcp_host_policy
SET access_level = CASE
        WHEN shell_command_enabled = 1 THEN 3
        WHEN EXISTS (
            SELECT 1 FROM mcp_write_scope_v9 write_scope
            WHERE write_scope.host_id = mcp_host_policy.host_id
        ) THEN 3
        ELSE 2
    END,
    delete_enabled = 0,
    policy_revision = policy_revision + 1,
    updated_at = datetime('now')
WHERE host_id IN (SELECT host_id FROM mcp_invalid_delete_level_v9);

DROP TABLE mcp_invalid_delete_level_v9;
DROP TABLE mcp_write_scope_v9;

INSERT OR IGNORE INTO schema_migrations (version, applied_at)
VALUES (9, datetime('now'));

PRAGMA user_version = 9;
