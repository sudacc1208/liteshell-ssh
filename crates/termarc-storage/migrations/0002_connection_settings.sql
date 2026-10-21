ALTER TABLE hosts
    ADD COLUMN connect_timeout_secs INTEGER NOT NULL DEFAULT 15
    CHECK (connect_timeout_secs BETWEEN 1 AND 120);

ALTER TABLE hosts
    ADD COLUMN auto_reconnect INTEGER NOT NULL DEFAULT 0
    CHECK (auto_reconnect IN (0, 1));

CREATE UNIQUE INDEX IF NOT EXISTS idx_host_groups_name_nocase
    ON host_groups(name COLLATE NOCASE);

INSERT OR IGNORE INTO schema_migrations (version, applied_at)
VALUES (2, datetime('now'));

PRAGMA user_version = 2;
