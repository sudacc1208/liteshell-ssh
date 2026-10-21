"""验证 MCP 独立读取共享 SQLite、即时读取授权变化和并发审计写入"""

from __future__ import annotations

import json
import os
import queue
import sqlite3
import subprocess
import tempfile
import threading
from contextlib import closing
from pathlib import Path
from typing import Any


def require_executable(path: Path, build_command: str) -> Path:
    if not path.is_file():
        raise SystemExit(f"Build first with: {build_command}")
    return path


class McpPipe:
    def __init__(self, process: subprocess.Popen[str]) -> None:
        self.process = process
        self.responses: queue.Queue[str] = queue.Queue()
        self.reader = threading.Thread(target=self._read_responses, daemon=True)
        self.reader.start()
        self.next_id = 1

    def _read_responses(self) -> None:
        assert self.process.stdout is not None
        for line in self.process.stdout:
            self.responses.put(line)

    def notify(self, method: str, params: dict[str, Any] | None = None) -> None:
        assert self.process.stdin is not None
        message: dict[str, Any] = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            message["params"] = params
        self.process.stdin.write(json.dumps(message) + "\n")
        self.process.stdin.flush()

    def request(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        request_id = self.next_id
        self.next_id += 1
        assert self.process.stdin is not None
        message = {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params}
        self.process.stdin.write(json.dumps(message) + "\n")
        self.process.stdin.flush()

        while True:
            try:
                line = self.responses.get(timeout=15)
            except queue.Empty as error:
                raise TimeoutError(f"MCP request {method} timed out") from error
            response = json.loads(line)
            if response.get("id") == request_id:
                if "error" in response:
                    raise RuntimeError(f"MCP request {method} failed: {response['error']}")
                return response["result"]

    def call_tool(self, name: str, arguments: dict[str, Any] | None = None) -> str:
        result = self.request(
            "tools/call",
            {"name": name, "arguments": arguments or {}},
        )
        if result.get("isError"):
            raise RuntimeError(f"MCP tool {name} returned an error: {result!r}")
        return "\n".join(block.get("text", "") for block in result.get("content", []))

    def close(self) -> str:
        if self.process.stdin is not None and not self.process.stdin.closed:
            self.process.stdin.close()
        self.process.wait(timeout=15)
        self.reader.join(timeout=2)
        assert self.process.stderr is not None
        return self.process.stderr.read()


def main() -> None:
    if os.name != "nt":
        raise SystemExit("This probe is intended for the Windows MSVC build")

    repository = Path(__file__).resolve().parents[1]
    mcp = require_executable(
        repository / "target" / "debug" / "termarc-mcp-phase0.exe",
        "cargo build -p termarc-mcp-server --features phase0-validation --bin termarc-mcp-phase0",
    )
    writer = require_executable(
        repository / "target" / "debug" / "examples" / "phase0_sqlite_probe.exe",
        "cargo build -p termarc-storage --example phase0_sqlite_probe",
    )

    with tempfile.TemporaryDirectory(prefix="termarc-phase0-") as temporary:
        database = Path(temporary) / "termarc-phase0.db"
        subprocess.run([str(writer), str(database), "seed", "0"], check=True, timeout=15)

        with closing(sqlite3.connect(database)) as connection:
            with connection:
                connection.execute(
                    """INSERT INTO hosts
                       (id, name, hostname, port, username, auth_kind, credential_ref,
                        created_at, updated_at)
                       VALUES (?, ?, ?, ?, ?, ?, NULL, datetime('now'), datetime('now'))""",
                    (
                        "phase0-fixture",
                        "Local test fixture",
                        "fixture.invalid",
                        22,
                        "probe-user",
                        "password",
                    ),
                )
                connection.execute(
                    """INSERT INTO mcp_host_policy
                       (host_id, enabled, access_level, updated_at)
                       VALUES (?, 1, 1, datetime('now'))""",
                    ("phase0-fixture",),
                )

        env = os.environ.copy()
        env["TERMARC_PHASE0_DB_PATH"] = str(database)
        writers = [
            subprocess.Popen(
                [str(writer), str(database), f"writer-{index}", "500"],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
            )
            for index in range(2)
        ]
        server = subprocess.Popen(
            [str(mcp)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            env=env,
        )
        protocol = McpPipe(server)

        try:
            protocol.request(
                "initialize",
                {
                    "protocolVersion": "2024-11-05",
                    "capabilities": {},
                    "clientInfo": {"name": "termarc-shared-config-smoke", "version": "0.1.0"},
                },
            )
            protocol.notify("notifications/initialized")
            listed = protocol.request("tools/list", {})
            tool_names = {tool["name"] for tool in listed["tools"]}
            required_tools = {
                "termarc_phase0_read_shared_config",
                "termarc_phase0_audit_count",
                "termarc_phase0_check_host_policy",
            }
            if not required_tools.issubset(tool_names):
                raise RuntimeError(f"SQLite probe tools missing: {sorted(tool_names)}")

            config_text = protocol.call_tool("termarc_phase0_read_shared_config")
            config = json.loads(config_text)
            if config != [
                {
                    "id": "phase0-fixture",
                    "name": "Local test fixture",
                    "hostname": "fixture.invalid",
                    "port": 22,
                    "username": "probe-user",
                }
            ]:
                raise RuntimeError(f"MCP read unexpected test configuration: {config!r}")

            policy_arguments = {"host_id": "phase0-fixture"}
            if protocol.call_tool("termarc_phase0_check_host_policy", policy_arguments) != "enabled":
                raise RuntimeError("MCP did not read the enabled fixture policy")
            with closing(sqlite3.connect(database)) as connection:
                with connection:
                    connection.execute(
                        "UPDATE mcp_host_policy SET enabled = 0, updated_at = datetime('now') WHERE host_id = ?",
                        ("phase0-fixture",),
                    )
            if protocol.call_tool("termarc_phase0_check_host_policy", policy_arguments) != "disabled":
                raise RuntimeError("MCP reused a stale host policy after revocation")

            for child in writers:
                stdout, stderr = child.communicate(timeout=30)
                if child.returncode != 0:
                    raise RuntimeError(f"SQLite writer exited {child.returncode}: {stderr[-2000:]}")

            if protocol.call_tool("termarc_phase0_audit_count") != "1000":
                raise RuntimeError("MCP did not observe all concurrent audit writes")
            stderr = protocol.close()
            if server.returncode != 0:
                raise RuntimeError(f"MCP process exited {server.returncode}: {stderr[-2000:]}")
        finally:
            if server.poll() is None:
                server.kill()
                server.wait(timeout=5)
            for child in writers:
                if child.poll() is None:
                    child.kill()
                    child.wait(timeout=5)

        with closing(sqlite3.connect(database)) as connection:
            count = connection.execute(
                "SELECT COUNT(*) FROM audit_events WHERE tool_name = 'phase0_probe'"
            ).fetchone()[0]
        if count != 1000:
            raise RuntimeError(f"Expected 1,000 concurrent audit rows; found {count}")

    print("SQLite/MCP smoke passed: shared config, immediate policy revocation, and 1,000 concurrent audit writes")


if __name__ == "__main__":
    main()
