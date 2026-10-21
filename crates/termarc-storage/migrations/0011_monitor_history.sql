CREATE TABLE monitor_history (
    host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    minute_started_at_unix_ms INTEGER NOT NULL CHECK (minute_started_at_unix_ms >= 0),
    sampled_at_unix_ms INTEGER NOT NULL CHECK (
        sampled_at_unix_ms >= minute_started_at_unix_ms
        AND sampled_at_unix_ms < minute_started_at_unix_ms + 60000
    ),
    cpu_usage_percent REAL CHECK (cpu_usage_percent IS NULL OR (cpu_usage_percent >= 0 AND cpu_usage_percent <= 100)),
    memory_usage_percent REAL CHECK (memory_usage_percent IS NULL OR (memory_usage_percent >= 0 AND memory_usage_percent <= 100)),
    network_receive_bytes_per_second INTEGER CHECK (
        network_receive_bytes_per_second IS NULL OR network_receive_bytes_per_second >= 0
    ),
    network_transmit_bytes_per_second INTEGER CHECK (
        network_transmit_bytes_per_second IS NULL OR network_transmit_bytes_per_second >= 0
    ),
    PRIMARY KEY (host_id, minute_started_at_unix_ms)
);

CREATE INDEX idx_monitor_history_minute
    ON monitor_history(host_id, minute_started_at_unix_ms DESC);

INSERT OR IGNORE INTO schema_migrations (version, applied_at)
VALUES (11, datetime('now'));

PRAGMA user_version = 11;
