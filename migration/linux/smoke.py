"""Linux-only, no-provider rehearsal against a trusted extracted DayDream package.

    python3 smoke.py /path/to/daydream
    python3 smoke.py /path/to/daydream --manual

The default uses the installed Python unittest runner for a synthetic fixture.
--manual records a human-style check instead. No providers are invoked.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time


BEFORE = b"# Original\r\nVALUE = 1\r\n"
AFTER = b"# Revised\nVALUE = 2\n"
TEST = (
    b"import unittest\n"
    b"from value import VALUE\n"
    b"class SmokeTest(unittest.TestCase):\n"
    b"    def test_result(self):\n"
    b"        self.assertEqual(VALUE, 2)\n"
)
GOAL = "Change VALUE to 2 in the isolated copy."


def require(ok: bool, message: str) -> None:
    if not ok:
        raise RuntimeError(message)


def workflow(project: Path) -> str:
    def node(key: str, kind: str, **config: object) -> dict:
        return {"id": key, "kind": kind, "label": key, "config": config}

    edges = [
        ("input.request", "code.request"),
        ("workspace.workspace", "code.workspace"),
        ("code.patch", "verify.patches"),
        ("verify.final", "approve.final"),
        ("verify.finalChecks", "approve.checks"),
        ("verify.final", "publish.final"),
        ("verify.finalChecks", "publish.checks"),
        ("approve.approval", "publish.approval"),
    ]
    return json.dumps({
        "schema": 1, "name": "Linux · 수동 검토", "scope": "applicable", "localOnly": True,
        "nodes": [
            node("input", "Input", goal=GOAL, targets=[]),
            node("workspace", "Workspace", dir=str(project), base="current",
                 files=["value.py"], tests=["test_value.py"]),
            # A declared route only. The test never calls launch, auto or generate.
            node("code", "Agent", role="code", provider="ollama", model="gemma4",
                 required=True, skills=[], hooks=[], paths=[], instruction=GOAL),
            node("verify", "Check", mode="integrate", minSuccess=1, requireTest=True),
            node("approve", "Approval"),
            node("publish", "Apply", postTest=False),
        ],
        "edges": [{"from": a, "to": b} for a, b in edges],
    }, ensure_ascii=False)


def exercise(exe: Path, temp: Path, manual: bool) -> None:
    # Start with an allowlist. No original profiles, keys, shell init or proxies.
    env = {"PATH": "/usr/bin:/bin:/usr/local/bin", "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8"}
    for key in ("HOME", "AC_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME",
                "XDG_RUNTIME_DIR", "XDG_STATE_HOME", "TMPDIR"):
        folder = temp / key
        folder.mkdir(mode=0o700)
        env[key] = str(folder)
    endpoint = temp / "AC_HOME/.native-v1/endpoint"
    project = temp / "한글 project"
    project.mkdir(mode=0o700)
    original = project / "value.py"
    tests = project / "test_value.py"
    original.write_bytes(BEFORE)
    tests.write_bytes(TEST)
    workflow_json = workflow(project)

    def cli(*args: str, data: bytes = b"", reject: str | None = None) -> str:
        # No arbitrary arguments, logs or endpoint contents on stdout.
        try:
            proc = subprocess.run(
                [exe, *args], cwd=project, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                input=data, check=False, timeout=50,
            )
        except subprocess.TimeoutExpired:
            raise RuntimeError(f"{args[0]} timed out") from None
        if reject is not None:
            require(proc.returncode != 0 and reject.encode() in proc.stderr,
                    f"{args[0]} did not reject {reject}")
            return ""
        if proc.returncode != 0:
            codes = re.findall(rb"\b[A-Z][A-Z0-9_]{2,63}\b", proc.stderr)
            raise RuntimeError(f"{args[0]} failed ({proc.returncode}) {b' '.join(codes[:3]).decode()}")
        return proc.stdout.decode("utf8").rstrip("\r\n")

    def status(expected: str) -> tuple[str, dict]:
        lines = cli("status", run).splitlines()
        head = lines[0].split("\t")
        require(len(head) >= 2 and head[0] == expected, f"expected {expected} state, got {head[0]}")
        fields = [row.split("\t") for row in lines[1:]]
        require(len(fields) == 6 and all(len(row) >= 9 and row[8] for row in fields), "missing attempt")
        return head[1], {row[0]: (row[1], row[8]) for row in fields}

    service = None

    def start() -> None:
        nonlocal service
        require(not endpoint.exists(), "endpoint already exists")
        service = subprocess.Popen(
            [exe, "serve"], env=env, cwd=project, stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        deadline = time.monotonic() + 20
        while service.poll() is None and not endpoint.is_file() and time.monotonic() < deadline:
            time.sleep(0.05)
        require(endpoint.is_file() and service.poll() is None, "isolated service unavailable")
        require(endpoint.read_bytes().split(b" ")[1] == str(service.pid).encode(), "wrong service PID")
        require("DayDream" in cli("info"), "missing service identity")

    def shutdown() -> None:
        require(service is not None and service.poll() is None, "service exited unexpectedly")
        cli("down")
        require(service.wait(timeout=12) == 0 and not endpoint.exists(), "unclean service shutdown")

    try:
        doctor = json.loads(cli("doctor"))
        require(doctor["verified"] and doctor["engine"] == "Rust" and doctor["node"] is False,
                "not a verified native package")
        start()
        require(not cli("list"), "test profile must start empty")
        preview = json.loads(cli("preview", "-", data=workflow_json.encode()))
        require(len(preview["nodes"]) == 6, "invalid preview")
        run = cli("run", "-", data=workflow_json.encode())
        require(bool(run) and run in cli("list"), "missing run")
        _, stages = status("ready")
        phase, code = stages["code"]
        require(phase == "ready" and GOAL in cli("task", run, "code", code), "role not ready")
        print("PASS isolated Linux service, workflow preview and role context")
        cli("edit", run, "code", "value.py", "-", "stale", data=AFTER, reject="STALE_ATTEMPT")
        cli("edit", run, "code", "value.py", "-", code, data=AFTER)
        require(cli("read", run, "value.py") == AFTER.decode().rstrip(), "unexpected isolated copy")
        require(original.read_bytes() == BEFORE, "original modified before approval")
        cli("complete", run, "code", "Manual edit prepared", code)
        _, stages = status("ready")
        phase, check = stages["verify"]
        require(phase == "ready", "check is not ready")
        if manual:
            cli("complete", run, "verify", "Manual review of the isolated copy", check)
        else:
            cli("check", run, "verify", "python", check)
            deadline = time.monotonic() + 45
            while cli("status", run).startswith("running\t"):
                require(time.monotonic() < deadline, "Python unittest timed out")
                time.sleep(0.15)
        digest, _ = status("review")
        reviewed, changes = cli("diff", run).split("\n", 1)
        require(bool(re.fullmatch("[0-9a-fA-F]{64}", digest)) and digest == reviewed
                and "VALUE = 2" in changes, "review digest does not match the proposed edit")
        wrong = ("1" if digest[0] == "0" else "0") + digest[1:]
        cli("apply", run, wrong, reject="CONFIRMATION_REQUIRED")
        require(original.read_bytes() == BEFORE, "wrong digest changed the original")
        cli("apply", run, reviewed)
        status("applied")
        require(original.read_bytes() == AFTER, "published bytes differ")
        cli("apply", run, reviewed, reject="CONFIRMATION_REQUIRED")
        print("PASS isolated edit,", "manual review," if manual else "Python unittest,",
              "approval, apply and duplicate rejection")
        shutdown()
        start()
        require(run in cli("list") and status("applied")[0] == reviewed, "lost review on restart")
        cli("undo", run)
        status("undone")
        require(original.read_bytes() == BEFORE and tests.read_bytes() == TEST,
                "Undo did not restore exact bytes")
        cli("undo", run, reject="CONFIRMATION_REQUIRED")
        shutdown()
        print("PASS restart, byte-for-byte Undo and clean shutdown")
    finally:
        if service is not None and service.poll() is None:
            try:
                shutdown()
            except (RuntimeError, subprocess.TimeoutExpired):
                if service.poll() is None:
                    service.terminate()
                    try:
                        service.wait(timeout=6)
                    except subprocess.TimeoutExpired:
                        service.kill()
                        service.wait(timeout=4)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("executable", type=Path, nargs="?", default=Path(__file__).with_name("daydream"))
    parser.add_argument("--manual", action="store_true", help="Use an explicit manual verification step.")
    opts = parser.parse_args()
    if sys.platform != "linux":
        parser.error("This integration test requires Linux.")
    exe_path = opts.executable.resolve(strict=True)
    if not exe_path.is_file() or not os.access(exe_path, os.X_OK):
        parser.error("Pass the executable from a trusted extracted Linux release.")
    with tempfile.TemporaryDirectory(prefix="daydream-linux-smoke-") as directory:
        exercise(exe_path, Path(directory).resolve(), opts.manual)
