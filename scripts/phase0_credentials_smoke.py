"""Verify same-user Windows Credential Manager access across processes."""

from __future__ import annotations

import secrets
import subprocess
import uuid
from pathlib import Path


def run_probe(executable: Path, command: str, reference: str, stdin: str = "") -> str:
    result = subprocess.run(
        [str(executable), command, reference],
        input=stdin,
        text=True,
        encoding="utf-8",
        capture_output=True,
        check=True,
        timeout=15,
    )
    return result.stdout.strip()


def main() -> None:
    if not __import__("sys").platform.startswith("win"):
        raise SystemExit("This probe requires Windows Credential Manager")

    repository = Path(__file__).resolve().parents[1]
    executable = repository / "target" / "debug" / "examples" / "phase0_credential_probe.exe"
    if not executable.is_file():
        raise SystemExit(
            "Build first with: cargo build -p termarc-security --example phase0_credential_probe"
        )

    reference = f"phase0-{uuid.uuid4()}"
    secret = secrets.token_urlsafe(32)
    try:
        if run_probe(executable, "write", reference, secret) != "stored":
            raise SystemExit("credential write returned an unexpected result")
        if run_probe(executable, "read", reference) != secret:
            raise SystemExit("a separate process could not read the same-user credential")
    finally:
        deleted = run_probe(executable, "delete", reference)

    if deleted != "deleted":
        raise SystemExit("credential cleanup returned an unexpected result")
    print("Windows Credential Manager smoke passed: write, cross-process read, delete")


if __name__ == "__main__":
    main()
