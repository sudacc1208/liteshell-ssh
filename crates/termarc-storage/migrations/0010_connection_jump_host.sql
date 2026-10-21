ALTER TABLE hosts
    ADD COLUMN jump_host_id TEXT REFERENCES hosts(id) ON DELETE RESTRICT
    CHECK (jump_host_id IS NULL OR jump_host_id <> id);

CREATE INDEX IF NOT EXISTS idx_hosts_jump_host_id
    ON hosts(jump_host_id) WHERE jump_host_id IS NOT NULL;

INSERT OR IGNORE INTO schema_migrations (version, applied_at)
VALUES (10, datetime('now'));

PRAGMA user_version = 10;
