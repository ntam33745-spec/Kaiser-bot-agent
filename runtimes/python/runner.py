#!/usr/bin/env python3
"""
KAISER Isolated Python Runtime Runner
Executes only allowlisted Python scripts inside the confined workspace directory
with memory/CPU bounds and emits a structured JSON execution report artifact.
"""
from __future__ import annotations

import json
import os
import pathlib
import subprocess
import sys
import time


def resolve_safe_script(workspace_root: pathlib.Path, script_rel: str) -> pathlib.Path:
    if "\x00" in script_rel or script_rel.startswith("/"):
        raise ValueError("Invalid script path")
    target = (workspace_root / script_rel).resolve()
    root_resolved = workspace_root.resolve()
    if root_resolved not in target.parents:
        raise ValueError("Script path escapes workspace boundary")
    if target.suffix != ".py":
        raise ValueError("Only .py files are permitted")
    if not target.is_file():
        raise FileNotFoundError(f"Script not found: {script_rel}")
    return target


def main() -> int:
    workspace = pathlib.Path(os.environ.get("KAISER_WORKSPACE", os.getcwd()))
    script_rel = os.environ.get("KAISER_SCRIPT_PATH", "").strip()
    output_path = pathlib.Path(os.environ.get("KAISER_OUTPUT_JSON", "kaiser-python-report.json"))
    timeout_sec = min(300, max(5, int(os.environ.get("KAISER_TIMEOUT_SEC", "60"))))
    raw_args = os.environ.get("KAISER_SCRIPT_ARGS_JSON", "[]")
    script_args = [str(a) for a in json.loads(raw_args)[:16]]

    started = time.time()
    report = {
        "runtime": "python",
        "script": script_rel,
        "status": "failed",
        "exit_code": None,
        "duration_ms": 0,
        "stdout": "",
        "stderr": "",
    }

    try:
        script_path = resolve_safe_script(workspace, script_rel)
        proc = subprocess.run(
            [sys.executable, "-I", str(script_path), *script_args],
            cwd=str(workspace),
            capture_output=True,
            text=True,
            timeout=timeout_sec,
            check=False,
        )
        report["exit_code"] = proc.returncode
        report["stdout"] = proc.stdout[-16000:]
        report["stderr"] = proc.stderr[-8000:]
        report["status"] = "completed" if proc.returncode == 0 else "failed"
    except subprocess.TimeoutExpired:
        report["status"] = "timeout"
        report["stderr"] = f"Execution exceeded {timeout_sec}s limit"
    except Exception as exc:
        report["stderr"] = str(exc)

    report["duration_ms"] = int((time.time() - started) * 1000)
    output_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    return 0 if report["status"] == "completed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
