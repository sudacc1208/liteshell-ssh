"""Exercise the Phase 0 MCP executable through real stdio pipes."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path


def main() -> None:
    repository = Path(__file__).resolve().parents[1]
    executable = repository / "target" / "debug" / "termarc-mcp-server.exe"
    if not executable.is_file():
        raise SystemExit("Build first with: cargo build -p termarc-mcp-server")

    messages = [
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {"name": "termarc-phase0-smoke", "version": "0.1.0"},
            },
        },
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
        {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
        {
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {"name": "termarc_phase0_health", "arguments": {}},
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
    )
    try:
        stdout, stderr = process.communicate(payload, timeout=15)
    except subprocess.TimeoutExpired:
        process.kill()
        stdout, stderr = process.communicate()
        raise SystemExit(f"MCP process did not exit after stdin closed; stderr={stderr[-2000:]}")

    if process.returncode != 0:
        raise SystemExit(f"MCP process exited {process.returncode}; stderr={stderr[-2000:]}")

    responses = [json.loads(line) for line in stdout.splitlines() if line.strip()]
    by_id = {response.get("id"): response for response in responses if "id" in response}
    for request_id in (1, 2, 3):
        if request_id not in by_id:
            raise SystemExit(f"Missing MCP response {request_id}; stdout={stdout!r}; stderr={stderr[-2000:]}")
        if "error" in by_id[request_id]:
            raise SystemExit(f"MCP request {request_id} failed: {by_id[request_id]['error']}")

    listed_tools = by_id[2]["result"]["tools"]
    names = {tool["name"] for tool in listed_tools}
    if "termarc_phase0_health" not in names:
        raise SystemExit(f"Health tool missing from tools/list: {sorted(names)}")

    result_text = "\n".join(
        block.get("text", "") for block in by_id[3]["result"].get("content", [])
    )
    if result_text != "phase0-ok":
        raise SystemExit(f"Unexpected health result: {result_text!r}")

    print("stdio MCP smoke passed: initialize, tools/list, tools/call")


if __name__ == "__main__":
    main()
