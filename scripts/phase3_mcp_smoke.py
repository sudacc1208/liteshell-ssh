"""使用隔离 SQLite 配置验证 Phase 3 MCP stdio 工具"""

from __future__ import annotations

import json
import os
import queue
import sqlite3
import subprocess
import tempfile
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path


def run_credential_probe(executable: Path, command: str, reference: str, secret: str = "") -> str:
    result = subprocess.run(
        [str(executable), command, reference],
        input=secret,
        text=True,
        encoding="utf-8",
        capture_output=True,
        timeout=15,
        check=False,
    )
    if result.returncode != 0:
        raise SystemExit(
            f"Windows Credential Manager {command} probe failed: {result.stderr[-1000:]}"
        )
    return result.stdout.strip()


def call_mcp_tool(
    executable: Path,
    environment: dict[str, str],
    tool_name: str,
    arguments: dict[str, object],
) -> dict[str, object]:
    messages = [
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {"name": "phase3-smoke", "version": "0.1.0"},
            },
        },
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
        {
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {"name": tool_name, "arguments": arguments},
        },
    ]
    result = subprocess.run(
        [str(executable)],
        input="\n".join(json.dumps(message) for message in messages) + "\n",
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=environment,
        timeout=45,
        check=False,
    )
    if result.returncode != 0:
        raise SystemExit(
            f"MCP tool {tool_name} exited {result.returncode}: {result.stderr[-2000:]}"
        )
    responses = [
        json.loads(line) for line in result.stdout.splitlines() if line.strip()
    ]
    response = next((item for item in responses if item.get("id") == 2), None)
    if response is None or "error" in response:
        raise SystemExit(f"MCP tool {tool_name} failed: {response!r}")
    blocks = response.get("result", {}).get("content", [])
    content = "\n".join(
        block.get("text", "") for block in blocks if isinstance(block, dict)
    )
    try:
        decoded = json.loads(content)
    except json.JSONDecodeError as error:
        raise SystemExit(f"MCP tool {tool_name} returned invalid JSON content") from error
    if not isinstance(decoded, dict):
        raise SystemExit(f"MCP tool {tool_name} returned an invalid result")
    return decoded


class McpStdioSession:
    def __init__(self, executable: Path, environment: dict[str, str]) -> None:
        self.process = subprocess.Popen(
            [str(executable)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            bufsize=1,
            env=environment,
        )
        self.output: queue.Queue[str | None] = queue.Queue()
        self.responses: dict[object, dict[str, object]] = {}
        self.stderr_lines: list[str] = []
        self.stdout_reader = threading.Thread(target=self._read_stdout, daemon=True)
        self.stderr_reader = threading.Thread(target=self._read_stderr, daemon=True)
        self.stdout_reader.start()
        self.stderr_reader.start()
        self.send(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": {},
                    "clientInfo": {"name": "phase3-cancellation-smoke", "version": "0.1.0"},
                },
            }
        )
        try:
            response = self.receive(1)
            if "error" in response:
                raise SystemExit(f"MCP cancellation probe initialization failed: {response!r}")
            self.send({"jsonrpc": "2.0", "method": "notifications/initialized"})
        except BaseException:
            self.process.kill()
            self.process.wait()
            raise

    def __enter__(self) -> McpStdioSession:
        return self

    def __exit__(self, exception_type: object, exception: object, traceback: object) -> None:
        self.close()

    def _read_stdout(self) -> None:
        assert self.process.stdout is not None
        for line in self.process.stdout:
            self.output.put(line)
        self.output.put(None)

    def _read_stderr(self) -> None:
        assert self.process.stderr is not None
        self.stderr_lines.extend(self.process.stderr)

    def send(self, message: dict[str, object]) -> None:
        if self.process.stdin is None or self.process.stdin.closed:
            raise SystemExit("MCP cancellation probe stdin is closed")
        self.process.stdin.write(json.dumps(message) + "\n")
        self.process.stdin.flush()

    def receive(self, request_id: object, timeout: float = 20) -> dict[str, object]:
        if request_id in self.responses:
            return self.responses[request_id]
        deadline = time.monotonic() + timeout
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise SystemExit(f"Timed out waiting for MCP response {request_id!r}")
            try:
                line = self.output.get(timeout=remaining)
            except queue.Empty as error:
                raise SystemExit(
                    f"Timed out waiting for MCP response {request_id!r}"
                ) from error
            if line is None:
                raise SystemExit(
                    f"MCP server exited before response {request_id!r}: "
                    f"{''.join(self.stderr_lines)[-2000:]}"
                )
            try:
                response = json.loads(line)
            except json.JSONDecodeError as error:
                raise SystemExit("MCP cancellation probe received invalid JSON") from error
            if isinstance(response, dict) and "id" in response:
                self.responses[response["id"]] = response
                if response["id"] == request_id:
                    return response

    def call_tool(
        self,
        request_id: int,
        tool_name: str,
        arguments: dict[str, object],
        timeout: float = 20,
    ) -> dict[str, object]:
        self.send(
            {
                "jsonrpc": "2.0",
                "id": request_id,
                "method": "tools/call",
                "params": {"name": tool_name, "arguments": arguments},
            }
        )
        response = self.receive(request_id, timeout)
        if "error" in response:
            raise SystemExit(
                f"MCP cancellation probe tool {tool_name} failed: {response!r}"
            )
        blocks = response.get("result", {}).get("content", [])
        content = "\n".join(
            block.get("text", "") for block in blocks if isinstance(block, dict)
        )
        try:
            decoded = json.loads(content)
        except json.JSONDecodeError as error:
            raise SystemExit(
                f"MCP cancellation probe tool {tool_name} returned invalid JSON"
            ) from error
        if not isinstance(decoded, dict):
            raise SystemExit(
                f"MCP cancellation probe tool {tool_name} returned an invalid result"
            )
        return decoded

    def close(self) -> None:
        if self.process.stdin is not None and not self.process.stdin.closed:
            self.process.stdin.close()
        try:
            exit_code = self.process.wait(timeout=30)
        except subprocess.TimeoutExpired as error:
            self.process.kill()
            self.process.wait()
            raise SystemExit("MCP cancellation probe server did not stop after stdin closed") from error
        self.stdout_reader.join(timeout=5)
        self.stderr_reader.join(timeout=5)
        if exit_code != 0:
            raise SystemExit(
                f"MCP cancellation probe server exited {exit_code}: "
                f"{''.join(self.stderr_lines)[-2000:]}"
            )


def wait_for_mcp_audit_state(
    database_path: Path,
    host_id: str,
    tool_name: str,
    execution_result: str,
    error_kind: str | None,
    *,
    pending_delete_path: str | None = None,
    timeout: float = 30,
) -> None:
    deadline = time.monotonic() + timeout
    last_state: tuple[str, str | None] | None = None
    approval: tuple[str, str] | None = None
    while time.monotonic() < deadline:
        with closing(sqlite3.connect(database_path, timeout=1)) as connection:
            last_state = connection.execute(
                "SELECT execution_result, error_kind FROM audit_events "
                "WHERE host_id = ? AND tool_name = ? ORDER BY rowid DESC LIMIT 1",
                (host_id, tool_name),
            ).fetchone()
            if pending_delete_path is not None:
                approval = connection.execute(
                    "SELECT target_path, decision FROM mcp_approval_requests "
                    "WHERE host_id = ? AND approval_kind = 'delete_path' "
                    "ORDER BY created_at_unix_ms DESC LIMIT 1",
                    (host_id,),
                ).fetchone()
        if last_state == (execution_result, error_kind) and (
            pending_delete_path is None or approval == (pending_delete_path, "pending")
        ):
            return
        time.sleep(0.02)
    approval_state = f", pending delete approval was {approval!r}" if pending_delete_path is not None else ""
    raise SystemExit(
        f"MCP audit did not reach {execution_result}/{error_kind} for {tool_name}; "
        f"last state was {last_state!r}{approval_state}"
    )


def verify_mcp_delete_cancellation(
    executable: Path,
    environment: dict[str, str],
    database_path: Path,
    host_id: str,
) -> None:
    request_id = 300
    target_path = "/srv/app/delete-cancel.txt"
    with McpStdioSession(executable, environment) as session:
        session.send(
            {
                "jsonrpc": "2.0",
                "id": request_id,
                "method": "tools/call",
                "params": {
                    "name": "termarc_delete_path",
                    "arguments": {"host_id": host_id, "path": target_path},
                },
            }
        )
        wait_for_mcp_audit_state(
            database_path,
            host_id,
            "termarc_delete_path",
            "awaiting_approval",
            None,
            pending_delete_path=target_path,
        )

        session.send(
            {
                "jsonrpc": "2.0",
                "method": "notifications/cancelled",
                "params": {"requestId": request_id},
            }
        )
        session.send({"jsonrpc": "2.0", "id": request_id + 1, "method": "ping"})
        if "error" in session.receive(request_id + 1):
            raise SystemExit("MCP server did not respond after delete approval cancellation")
        wait_for_mcp_audit_state(
            database_path,
            host_id,
            "termarc_delete_path",
            "cancelled",
            "approval_cancelled",
        )
        if request_id in session.responses:
            raise SystemExit("MCP emitted a normal result for a cancelled delete request")

    if request_id in session.responses:
        raise SystemExit("MCP emitted a normal result after delete cancellation")
    while True:
        try:
            line = session.output.get_nowait()
        except queue.Empty:
            break
        if line is None:
            continue
        response = json.loads(line)
        if isinstance(response, dict) and response.get("id") == request_id:
            raise SystemExit("MCP emitted a normal result for a cancelled delete request")

    with closing(sqlite3.connect(database_path, timeout=1)) as connection:
        pending_count = connection.execute(
            "SELECT COUNT(*) FROM mcp_approval_requests WHERE host_id = ?",
            (host_id,),
        ).fetchone()[0]
        audit = connection.execute(
            "SELECT authorization_decision, execution_result, error_kind, operation_summary "
            "FROM audit_events WHERE host_id = ? AND tool_name = 'termarc_delete_path' "
            "ORDER BY rowid DESC LIMIT 1",
            (host_id,),
        ).fetchone()
    if pending_count != 0:
        raise SystemExit("Cancelled MCP delete left a reusable approval request")
    if audit != (
        "denied",
        "cancelled",
        "approval_cancelled",
        "请求桌面批准后删除一个远程路径",
    ):
        raise SystemExit(f"Cancelled MCP delete audit was incomplete or unsafe: {audit!r}")


def main() -> None:
    if os.name != "nt":
        raise SystemExit("This probe is intended for the Windows MSVC build")

    repository = Path(__file__).resolve().parents[1]
    executable = repository / "target" / "debug" / "termarc-mcp-server.exe"
    if not executable.is_file():
        raise SystemExit("Build first with: cargo build -p termarc-mcp-server")

    with tempfile.TemporaryDirectory(prefix="termarc-phase3-") as temporary:
        app_data = Path(temporary)
        database_path = app_data / "dev.termarc.desktop" / "termarc.db"
        database_path.parent.mkdir(parents=True)

        with closing(sqlite3.connect(database_path)) as connection:
            with connection:
                for migration in sorted(
                    (repository / "crates" / "termarc-storage" / "migrations").glob("*.sql")
                ):
                    connection.executescript(migration.read_text(encoding="utf-8"))
                connection.execute(
                    "INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, datetime('now'))",
                    ("mcp_enabled", "true"),
                )
                connection.execute(
                    """INSERT INTO hosts
                       (id, name, hostname, port, username, auth_kind, credential_ref,
                        created_at, updated_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))""",
                    (
                        "fixture-host",
                        "Fixture host",
                        "fixture.invalid",
                        22,
                        "fixture-user",
                        "private_key",
                        "fixture-secret-reference",
                    ),
                )
                connection.execute(
                    """INSERT INTO mcp_host_policy
                       (host_id, enabled, access_level, updated_at)
                       VALUES (?, 1, 1, datetime('now'))""",
                    ("fixture-host",),
                )
                connection.execute(
                    """INSERT INTO hosts
                       (id, name, hostname, port, username, auth_kind, credential_ref,
                        created_at, updated_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))""",
                    (
                        "legacy-level-three-host",
                        "Legacy Level 3 host",
                        "legacy.invalid",
                        22,
                        "fixture-user",
                        "private_key",
                        "fixture-secret-reference",
                    ),
                )
                connection.execute(
                    """INSERT INTO mcp_host_policy
                       (host_id, enabled, access_level, updated_at)
                       VALUES (?, 1, 3, datetime('now'))""",
                    ("legacy-level-three-host",),
                )
                connection.execute(
                    """INSERT INTO hosts
                       (id, name, hostname, port, username, auth_kind, credential_ref,
                        created_at, updated_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))""",
                    (
                        "fixture-level-four-host",
                        "Level 4 write/delete host",
                        "level-four.invalid",
                        22,
                        "fixture-user",
                        "private_key",
                        "fixture-secret-reference",
                    ),
                )
                connection.execute(
                    """INSERT INTO mcp_host_policy
                       (host_id, enabled, access_level, updated_at)
                       VALUES (?, 1, 4, datetime('now'))""",
                    ("fixture-level-four-host",),
                )
                connection.execute(
                    "UPDATE mcp_host_policy SET delete_enabled = 1 WHERE host_id = ?",
                    ("fixture-level-four-host",),
                )
                connection.execute(
                    """INSERT INTO mcp_path_grants
                       (id, host_id, operation, remote_root, recursive, approval_mode)
                       VALUES (?, ?, 'write_file', ?, 1, 'unattended')""",
                    (
                        "fixture-level-four-write-root",
                        "fixture-level-four-host",
                        "/srv/app",
                    ),
                )
                connection.execute(
                    """INSERT INTO mcp_path_grants
                       (id, host_id, operation, remote_root, recursive, approval_mode)
                       VALUES (?, ?, 'create_directory', ?, 1, 'unattended')""",
                    (
                        "fixture-level-four-create-root",
                        "fixture-level-four-host",
                        "/srv/app",
                    ),
                )
                connection.execute(
                    """INSERT INTO mcp_path_grants
                       (id, host_id, operation, remote_root, recursive, approval_mode)
                       VALUES (?, ?, 'write_file', ?, 1, 'unattended')""",
                    (
                        "fixture-level-four-write-home-root",
                        "fixture-level-four-host",
                        "/home/alice",
                    ),
                )
                connection.execute(
                    """INSERT INTO mcp_path_grants
                       (id, host_id, operation, remote_root, recursive, approval_mode)
                       VALUES (?, ?, 'create_directory', ?, 1, 'unattended')""",
                    (
                        "fixture-level-four-create-home-root",
                        "fixture-level-four-host",
                        "/home/alice",
                    ),
                )
                connection.execute(
                    """INSERT INTO mcp_path_grants
                       (id, host_id, operation, remote_root, recursive, approval_mode)
                       VALUES (?, ?, 'delete_path', ?, 1, 'desktop')""",
                    (
                        "fixture-level-four-delete-root",
                        "fixture-level-four-host",
                        "/srv/app",
                    ),
                )
                connection.execute(
                    """INSERT INTO mcp_path_grants
                       (id, host_id, operation, remote_root, recursive, approval_mode)
                       VALUES (?, ?, 'delete_path', ?, 1, 'desktop')""",
                    (
                        "fixture-level-four-delete-home-root",
                        "fixture-level-four-host",
                        "/home/alice",
                    ),
                )

        environment = os.environ.copy()
        environment["APPDATA"] = str(app_data)
        check_result = subprocess.run(
            [str(executable), "--check"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=environment,
            timeout=15,
            check=False,
        )
        if check_result.returncode != 0:
            raise SystemExit(f"MCP check failed for a valid database: {check_result.stderr[-2000:]}")

        missing_app_data = app_data / "missing-user-data"
        missing_environment = environment.copy()
        missing_environment["APPDATA"] = str(missing_app_data)
        missing_result = subprocess.run(
            [str(executable), "--check"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=missing_environment,
            timeout=15,
            check=False,
        )
        if missing_result.returncode == 0 or missing_app_data.exists():
            raise SystemExit("MCP check must fail without creating a missing user database")

        messages = [
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": {},
                    "clientInfo": {"name": "termarc-phase3-smoke", "version": "0.1.0"},
                },
            },
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
            {
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {"name": "termarc_list_hosts", "arguments": {}},
            },
            {
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "termarc_get_host",
                    "arguments": {"host_id": "fixture-host"},
                },
            },
            {
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/call",
                "params": {
                    "name": "termarc_get_system_info",
                    "arguments": {"host_id": "unauthorized-host"},
                },
            },
            {
                "jsonrpc": "2.0",
                "id": 6,
                "method": "tools/call",
                "params": {
                    "name": "termarc_create_directory",
                    "arguments": {
                        "host_id": "fixture-host",
                        "path": "/srv/app/unauthorized",
                    },
                },
            },
            {
                "jsonrpc": "2.0",
                "id": 7,
                "method": "tools/call",
                "params": {
                    "name": "termarc_get_host",
                    "arguments": {"host_id": "legacy-level-three-host"},
                },
            },
            {
                "jsonrpc": "2.0",
                "id": 8,
                "method": "tools/call",
                "params": {
                    "name": "termarc_write_file",
                    "arguments": {
                        "host_id": "fixture-host",
                        "path": "/srv/app/unauthorized.txt",
                        "content": "This write must be rejected before SSH",
                    },
                },
            },
            {
                "jsonrpc": "2.0",
                "id": 9,
                "method": "tools/call",
                "params": {
                    "name": "termarc_write_file",
                    "arguments": {
                        "host_id": "fixture-level-four-host",
                        "path": "/srv/app/oversize.txt",
                        "content": "x" * 65537,
                    },
                },
            },
            {
                "jsonrpc": "2.0",
                "id": 10,
                "method": "tools/call",
                "params": {
                    "name": "termarc_create_directory",
                    "arguments": {
                        "host_id": "fixture-level-four-host",
                        "path": "/var/spool/cron/termarc",
                    },
                },
            },
            {
                "jsonrpc": "2.0",
                "id": 11,
                "method": "tools/call",
                "params": {
                    "name": "termarc_write_file",
                    "arguments": {
                        "host_id": "fixture-level-four-host",
                        "path": "/etc/systemd/system/termarc.service",
                        "content": "This write must be rejected before SSH",
                    },
                },
            },
            {
                "jsonrpc": "2.0",
                "id": 13,
                "method": "tools/call",
                "params": {
                    "name": "termarc_create_directory",
                    "arguments": {
                        "host_id": "fixture-level-four-host",
                        "path": "/home/alice/.config/fish/conf.d/termarc",
                    },
                },
            },
            {
                "jsonrpc": "2.0",
                "id": 14,
                "method": "tools/call",
                "params": {
                    "name": "termarc_write_file",
                    "arguments": {
                        "host_id": "fixture-level-four-host",
                        "path": "/home/alice/.bash_profile",
                        "content": "This startup file must be rejected before SSH",
                    },
                },
            },
            {
                "jsonrpc": "2.0",
                "id": 15,
                "method": "tools/call",
                "params": {
                    "name": "termarc_execute_command",
                    "arguments": {
                        "host_id": "unauthorized-host",
                        "action_id": "list_processes",
                    },
                },
            },
            {
                "jsonrpc": "2.0",
                "id": 18,
                "method": "tools/call",
                "params": {
                    "name": "termarc_delete_path",
                    "arguments": {
                        "host_id": "fixture-host",
                        "path": "/srv/app/delete-denied.txt",
                    },
                },
            },
            {
                "jsonrpc": "2.0",
                "id": 19,
                "method": "tools/call",
                "params": {
                    "name": "termarc_execute_command",
                    "arguments": {
                        "host_id": "legacy-level-three-host",
                        "command": "touch /tmp/termarc-shell-must-not-run",
                    },
                },
            },
        ]
        payload = "\n".join(json.dumps(message) for message in messages) + "\n"
        process = subprocess.Popen(
            [str(executable)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            env=environment,
        )
        try:
            stdout, stderr = process.communicate(payload, timeout=15)
        except subprocess.TimeoutExpired:
            process.kill()
            stdout, stderr = process.communicate()
            raise SystemExit(
                f"MCP process did not exit after stdin closed; stderr={stderr[-2000:]}"
            )

        if process.returncode != 0:
            raise SystemExit(
                f"MCP process exited {process.returncode}; stderr={stderr[-2000:]}"
            )

        responses = [json.loads(line) for line in stdout.splitlines() if line.strip()]
        by_id = {response.get("id"): response for response in responses if "id" in response}
        expected_response_ids = {1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 14, 15, 18, 19}
        for request_id in expected_response_ids:
            if request_id not in by_id:
                raise SystemExit(
                    f"Missing MCP response {request_id}; stdout={stdout!r}; stderr={stderr[-2000:]}"
                )

        tool_names = {tool["name"] for tool in by_id[2]["result"]["tools"]}
        required_tools = {
            "termarc_list_hosts",
            "termarc_get_host",
            "termarc_test_connection",
            "termarc_get_system_info",
            "termarc_get_metrics",
            "termarc_list_directory",
            "termarc_read_file",
            "termarc_create_directory",
            "termarc_write_file",
            "termarc_execute_command",
            "termarc_delete_path",
        }
        removed_tools = {
            "termarc_upload_file",
            "termarc_download_file",
        }
        if tool_names != required_tools:
            raise SystemExit(
                f"Unexpected MCP tools: missing={sorted(required_tools - tool_names)}, "
                f"unexpected={sorted(tool_names - required_tools)}"
            )
        if tool_names & removed_tools:
            raise SystemExit(f"Removed MCP file tools are still exposed: {sorted(tool_names & removed_tools)}")

        host_list_text = "\n".join(
            block.get("text", "")
            for block in by_id[3]["result"].get("content", [])
        )
        host_details_text = "\n".join(
            block.get("text", "")
            for block in by_id[4]["result"].get("content", [])
        )
        host_list = json.loads(host_list_text)
        host_details = json.loads(host_details_text)
        if host_list["hosts"] != [
            {
                "id": "fixture-host",
                "name": "Fixture host",
                "hostname": "fixture.invalid",
                "port": 22,
                "username": "fixture-user",
            },
            {
                "id": "legacy-level-three-host",
                "name": "Legacy Level 3 host",
                "hostname": "legacy.invalid",
                "port": 22,
                "username": "fixture-user",
            },
            {
                "id": "fixture-level-four-host",
                "name": "Level 4 write/delete host",
                "hostname": "level-four.invalid",
                "port": 22,
                "username": "fixture-user",
            }
        ]:
            raise SystemExit(f"Unexpected authorized host list: {host_list!r}")
        if host_details["host"].get("authKind") != "private_key":
            raise SystemExit(f"Unexpected host details: {host_details!r}")
        if "credentialRef" in host_details["host"]:
            raise SystemExit("Credential reference leaked from termarc_get_host")
        denied_response = by_id[5].get("error", {}).get("message", "")
        if not denied_response.startswith("LiteShell denied"):
            raise SystemExit("MCP did not reject system info access to an unauthorized host")
        denied_create_response = by_id[6].get("error", {}).get("message", "")
        if not denied_create_response.startswith("LiteShell denied"):
            raise SystemExit("MCP did not reject directory creation for a Level 1 host")
        level_three_host = json.loads(
            "\n".join(
                block.get("text", "")
                for block in by_id[7]["result"].get("content", [])
            )
        )
        if level_three_host.get("host", {}).get("id") != "legacy-level-three-host":
            raise SystemExit("MCP did not expose the explicitly authorized Level 3 host")
        denied_file_write_response = by_id[8].get("error", {}).get("message", "")
        if not denied_file_write_response.startswith("LiteShell denied"):
            raise SystemExit("MCP did not reject file creation for a Level 1 host")
        denied_command_response = by_id[15].get("error", {}).get("message", "")
        if not denied_command_response.startswith("LiteShell denied"):
            raise SystemExit("MCP did not reject a fixed diagnostic action for an unauthorized host")
        denied_shell_response = by_id[19].get("error", {}).get("message", "")
        if not denied_shell_response.startswith("LiteShell denied"):
            raise SystemExit("MCP accepted an arbitrary Shell command without its Level 3 grant")
        denied_delete_text = "\n".join(
            block.get("text", "")
            for block in by_id[18]["result"].get("content", [])
        )
        denied_delete_result = json.loads(denied_delete_text)
        if denied_delete_result.get("result", {}).get("status") != "path_not_allowed":
            raise SystemExit("MCP did not reject deletion for a host without a delete grant")
        oversize_response = by_id[9]["result"].get("content", [])
        oversize_text = "\n".join(block.get("text", "") for block in oversize_response)
        oversize_result = json.loads(oversize_text)
        if oversize_result.get("result", {}).get("status") != "content_rejected":
            raise SystemExit("MCP did not reject a file larger than the 64 KiB limit")

        blocked_directory_text = "\n".join(
            block.get("text", "")
            for block in by_id[10]["result"].get("content", [])
        )
        blocked_directory_result = json.loads(blocked_directory_text)
        if blocked_directory_result.get("result", {}).get("status") != "path_not_allowed":
            raise SystemExit("MCP did not reject directory creation under the cron spool")

        blocked_file_text = "\n".join(
            block.get("text", "")
            for block in by_id[11]["result"].get("content", [])
        )
        blocked_file_result = json.loads(blocked_file_text)
        if blocked_file_result.get("result", {}).get("status") != "path_not_allowed":
            raise SystemExit("MCP did not reject file creation under the systemd directory")

        for request_id, label in (
            (13, "fish startup directory"),
            (14, "user shell startup file"),
        ):
            blocked_text = "\n".join(
                block.get("text", "")
                for block in by_id[request_id]["result"].get("content", [])
            )
            blocked_result = json.loads(blocked_text)
            if blocked_result.get("result", {}).get("status") != "path_not_allowed":
                raise SystemExit(f"MCP did not reject a write to the {label}")

        verify_mcp_delete_cancellation(
            executable,
            environment,
            database_path,
            "fixture-level-four-host",
        )

        with closing(sqlite3.connect(database_path)) as connection:
            audits = connection.execute(
                "SELECT tool_name, authorization_decision, execution_result FROM audit_events"
            ).fetchall()
        if len(audits) != 15 or set(audits) != {
            ("termarc_list_hosts", "allowed", "success"),
            ("termarc_get_host", "allowed", "success"),
            ("termarc_get_system_info", "denied", "blocked"),
            ("termarc_create_directory", "denied", "blocked"),
            ("termarc_write_file", "denied", "blocked"),
            ("termarc_execute_command", "denied", "blocked"),
            ("termarc_delete_path", "denied", "blocked"),
            ("termarc_delete_path", "denied", "cancelled"),
        }:
            raise SystemExit(f"Unexpected MCP audit rows: {audits!r}")

        def run_concurrent_client(client_name: str) -> None:
            concurrent_messages = [
                {
                    "jsonrpc": "2.0",
                    "id": 100,
                    "method": "initialize",
                    "params": {
                        "protocolVersion": "2024-11-05",
                        "capabilities": {},
                        "clientInfo": {"name": client_name, "version": "0.1.0"},
                    },
                },
                {"jsonrpc": "2.0", "method": "notifications/initialized"},
                *[
                    {
                        "jsonrpc": "2.0",
                        "id": request_id,
                        "method": "tools/call",
                        "params": {
                            "name": "termarc_list_hosts",
                            "arguments": {},
                        },
                    }
                    for request_id in range(101, 109)
                ],
            ]
            concurrent_payload = "\n".join(
                json.dumps(message) for message in concurrent_messages
            ) + "\n"
            client_process = subprocess.run(
                [str(executable)],
                input=concurrent_payload,
                capture_output=True,
                text=True,
                encoding="utf-8",
                env=environment,
                timeout=15,
                check=False,
            )
            if client_process.returncode != 0:
                raise SystemExit(
                    f"Concurrent MCP client {client_name} exited "
                    f"{client_process.returncode}: {client_process.stderr[-2000:]}"
                )
            client_responses = [
                json.loads(line)
                for line in client_process.stdout.splitlines()
                if line.strip()
            ]
            client_results = {
                response.get("id"): response
                for response in client_responses
                if "id" in response
            }
            if any(
                request_id not in client_results or "error" in client_results[request_id]
                for request_id in (100, *range(101, 109))
            ):
                raise SystemExit(
                    f"Concurrent MCP client {client_name} did not complete all calls: "
                    f"{client_process.stdout!r}; {client_process.stderr[-2000:]}"
                )

        with ThreadPoolExecutor(max_workers=2) as executor:
            list(executor.map(run_concurrent_client, ("phase3-smoke-a", "phase3-smoke-b")))

        with closing(sqlite3.connect(database_path)) as connection:
            concurrent_audit_count = connection.execute(
                "SELECT COUNT(*) FROM audit_events"
            ).fetchone()[0]
        if concurrent_audit_count != 31:
            raise SystemExit(
                "Concurrent MCP processes did not persist every audit event: "
                f"expected 31 rows, got {concurrent_audit_count}"
            )

        revocation_process = subprocess.Popen(
            [str(executable)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            bufsize=1,
            env=environment,
        )
        response_lines: queue.Queue[str | None] = queue.Queue()

        def forward_responses() -> None:
            assert revocation_process.stdout is not None
            for line in revocation_process.stdout:
                response_lines.put(line)
            response_lines.put(None)

        threading.Thread(target=forward_responses, daemon=True).start()

        def send_revocation_request(message: dict[str, object]) -> None:
            assert revocation_process.stdin is not None
            revocation_process.stdin.write(json.dumps(message) + "\n")
            revocation_process.stdin.flush()

        def read_revocation_response(expected_id: int) -> dict[str, object]:
            while True:
                try:
                    line = response_lines.get(timeout=15)
                except queue.Empty as error:
                    raise SystemExit(
                        f"Timed out waiting for MCP response {expected_id}"
                    ) from error
                if line is None:
                    raise SystemExit(
                        f"MCP process exited before response {expected_id}"
                    )
                response = json.loads(line)
                if response.get("id") == expected_id:
                    return response

        try:
            send_revocation_request(
                {
                    "jsonrpc": "2.0",
                    "id": 200,
                    "method": "initialize",
                    "params": {
                        "protocolVersion": "2024-11-05",
                        "capabilities": {},
                        "clientInfo": {
                            "name": "phase3-revocation-smoke",
                            "version": "0.1.0",
                        },
                    },
                }
            )
            send_revocation_request(
                {"jsonrpc": "2.0", "method": "notifications/initialized"}
            )
            send_revocation_request(
                {
                    "jsonrpc": "2.0",
                    "id": 201,
                    "method": "tools/call",
                    "params": {
                        "name": "termarc_get_host",
                        "arguments": {"host_id": "fixture-host"},
                    },
                }
            )
            if "error" in read_revocation_response(200):
                raise SystemExit("MCP initialization failed before revocation probe")
            if "error" in read_revocation_response(201):
                raise SystemExit("Authorized host lookup failed before revocation")

            with closing(sqlite3.connect(database_path)) as connection:
                with connection:
                    connection.execute(
                        "UPDATE mcp_host_policy SET enabled = 0 WHERE host_id = ?",
                        ("fixture-host",),
                    )

            send_revocation_request(
                {
                    "jsonrpc": "2.0",
                    "id": 202,
                    "method": "tools/call",
                    "params": {
                        "name": "termarc_get_host",
                        "arguments": {"host_id": "fixture-host"},
                    },
                }
            )
            revoked_response = read_revocation_response(202)
            revoked_message = revoked_response.get("error", {}).get("message", "")
            if not revoked_message.startswith("LiteShell denied"):
                raise SystemExit(
                    "MCP did not apply a host authorization revocation to the next call"
                )
        finally:
            if revocation_process.stdin is not None and not revocation_process.stdin.closed:
                revocation_process.stdin.close()
            try:
                revocation_exit = revocation_process.wait(timeout=15)
            except subprocess.TimeoutExpired:
                revocation_process.kill()
                revocation_exit = revocation_process.wait()
                raise SystemExit("MCP process did not exit after revocation probe")
            revocation_stderr = (
                revocation_process.stderr.read()
                if revocation_process.stderr is not None
                else ""
            )
            if revocation_exit != 0:
                raise SystemExit(
                    f"MCP process exited {revocation_exit} after revocation probe: "
                    f"{revocation_stderr[-2000:]}"
                )

        with closing(sqlite3.connect(database_path)) as connection:
            final_audit_count = connection.execute(
                "SELECT COUNT(*) FROM audit_events"
            ).fetchone()[0]
        if final_audit_count != 33:
            raise SystemExit(
                "MCP revocation probe did not persist both audit events: "
                f"expected 33 rows, got {final_audit_count}"
            )

    print(
        "Phase 3 MCP smoke passed: stdio handshake, eleven tools, access denial, "
        "delete approval cancellation, protected read/write paths, concurrent processes, "
        "live revocation, and audit"
    )


if __name__ == "__main__":
    main()
