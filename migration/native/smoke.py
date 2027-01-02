r"""Smoke test for the portable Windows release.

    py -3 smoke.py C:\path\DayDream.exe
    py -3 smoke.py C:\path\DayDream.exe --python

By default the release PATH contains only System32. The optional switch also
permits this Python interpreter for a real unittest of the isolated candidate.
No provider, credentials, external account, package manager or Node is used.
"""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time


BEFORE = b"# before\r\nVALUE = 1\r\n"
AFTER = "# changed\nVALUE = 2\n"
TEST = (
    "import unittest\n"
    "from value import VALUE\n"
    "class SmokeTest(unittest.TestCase):\n"
    "    def test_result(self):\n"
    "        self.assertEqual(VALUE, 2)\n"
)
BOT = "native-smoke"
GOAL = "Change VALUE to 2 in the isolated copy."


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def workflow(project):
    def node(key, kind, **config):
        return {"id": key, "kind": kind, "label": key, "config": config}

    edges = (
        ("input.request", "code.request"),
        ("workspace.workspace", "code.workspace"),
        ("code.patch", "verify.patches"),
        ("verify.final", "approve.final"),
        ("verify.finalChecks", "approve.checks"),
        ("verify.final", "publish.final"),
        ("verify.finalChecks", "publish.checks"),
        ("approve.approval", "publish.approval"),
    )
    return json.dumps({
        "schema": 1,
        "name": "수동 smoke",
        "scope": "applicable",
        "localOnly": True,
        "nodes": [
            node("input", "Input", goal=GOAL, targets=[]),
            node("workspace", "Workspace", dir=str(project), base="current",
                 files=["value.py"], tests=["test_value.py"]),
            # Declares a route only. No launch/generate/terminal input.
            node("code", "Agent", role="code", provider="ollama", model="gemma4",
                 required=True, skills=[], hooks=[], paths=[], instruction=GOAL),
            node("verify", "Check", mode="integrate", minSuccess=1, requireTest=True),
            node("approve", "Approval"),
            node("publish", "Apply", postTest=False),
        ],
        "edges": [{"from": a, "to": b} for a, b in edges],
    }, ensure_ascii=False)


def isolated_env(root, use_python):
    system = Path(os.environ["SystemRoot"]).resolve()
    directories = [system / "System32"]
    if use_python:
        interpreter = Path(sys.executable).resolve(strict=True)
        require(interpreter.name.lower() == "python.exe", "Use a python.exe interpreter")
        directories.append(interpreter.parent)
    for directory in directories:
        require(not (directory / "node.exe").exists(), "Test PATH must exclude node.exe")
    # Fresh allowlist, including synthetic storage roots. No inherited AC_HOME.
    env = {
        "SystemRoot": str(system), "WINDIR": str(system), "OS": "Windows_NT",
        "ComSpec": str(system / "System32" / "cmd.exe"), "PATHEXT": ".EXE;.COM;.BAT;.CMD",
        "PATH": os.pathsep.join(map(str, directories)),
    }
    for name, folder in [("USERPROFILE", "u"), ("HOME", "u"), ("LOCALAPPDATA", "l"),
                         ("APPDATA", "r"), ("TMP", "t"), ("TEMP", "t")]:
        path = root / folder
        path.mkdir(exist_ok=True)
        env[name] = str(path)
    return env


def exercise(exe, root, use_python, auto=False, extensions=False, previous=None):
    env = isolated_env(root, use_python)
    if extensions:
        from extended_smoke import prepare
        prepare(env)
    endpoint = root / "l" / "ac" / ".native-v1" / "endpoint"
    project = root / "한글 project"
    project.mkdir()
    original = project / "value.py"
    original.write_bytes(BEFORE)
    tests = project / "test_value.py"
    tests.write_bytes(TEST.encode())
    graph = workflow(project)

    def cli(*args, stdin="", reject=None):
        print(args[0], end=" ", flush=True)
        # Never echo command arguments, HTTP tokens or arbitrary logs.
        result = subprocess.run(
            [str(exe), *args], input=stdin.encode(), stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, cwd=project, env=env, timeout=55, check=False,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        stderr = result.stderr.decode("utf-8", "replace")
        if reject is not None:
            require(result.returncode != 0 and reject in stderr,
                    f"{args[0]} should have failed with {reject}")
            return ""
        if result.returncode:
            tags = re.findall(r"\b[A-Z][A-Z0-9_]{2,63}\b", stderr)
            raise RuntimeError(f"{args[0]} failed ({result.returncode}) {' '.join(tags[:3])}")
        return result.stdout.decode("utf-8").rstrip("\r\n")

    def status(run, expected):
        lines = cli("status", run).splitlines()
        head = lines[0].split("\t", 2)
        require(head[0] == expected, f"expected {expected}, observed {head[0]}")
        nodes = {}
        for row in lines[1:]:
            fields = row.split("\t")
            require(len(fields) >= 9 and fields[8], "missing attempt ID")
            nodes[fields[0]] = (fields[1], fields[8])
        require(len(nodes) == 6, "unexpected graph")
        return head[1], nodes

    service = None
    def serve():
        nonlocal service
        if auto:
            cli("up")
            return
        service = subprocess.Popen([str(exe), "serve"], cwd=project, env=env, stdin=subprocess.DEVNULL,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                                   creationflags=subprocess.CREATE_NO_WINDOW)
        deadline = time.monotonic() + 12
        while not endpoint.exists() and service.poll() is None and time.monotonic() < deadline:
            time.sleep(0.05)
        require(endpoint.exists(), "service start failed")
        cli("up")

    def shutdown():
        cli("down")
        deadline = time.monotonic() + 8
        while endpoint.exists() and time.monotonic() < deadline:
            time.sleep(0.1)
        require(not endpoint.exists(), "endpoint survived shutdown")
        if service:
            service.wait(timeout=8)
        else:
            time.sleep(0.15)

    doctor = json.loads(cli("doctor"))
    require(doctor["verified"] and doctor["engine"] == "Rust" and doctor["node"] is False,
            "not a verified native package")
    require(not endpoint.exists(), "profile must start clean")
    try:
        historic = None
        if previous:
            target, exe = exe, previous
            serve()
            historic = cli("run", "-", stdin=graph)
            _, initial = status(historic, "ready")
            cli("edit", historic, "code", "value.py", "-", initial["code"][1], stdin=AFTER)
            shutdown()
            exe = target
        serve()
        require(endpoint.is_file(), "missing isolated endpoint")
        if historic:
            require(historic in cli("list"), "prior native execution missing")
            require("VALUE = 2" in cli("read", historic, "value.py"), "prior stage missing")
            status(historic, "ready")
            cli("cancel", historic)
            print("PASS prior native execution and staging")
        else:
            require(not cli("list"), "unexpected existing history")
        if extensions:
            from extended_smoke import exercise_features
            exercise_features(cli, root, project, env, graph, status, require, BEFORE, AFTER)
        preview = json.loads(cli("preview", "-", stdin=graph))
        require(len(preview["nodes"]) == 6, "wrong plan")
        run = cli("run", "-", stdin=graph)
        require(run and run in cli("list"), "new workflow missing from list")
        _, nodes = status(run, "ready")
        phase, attempt = nodes["code"]
        require(phase == "ready", "code node not ready")
        require(GOAL in cli("task", run, "code", attempt), "missing goal")
        require("value.py" in cli("files", run), "missing selected file")
        cli("edit", run, "code", "value.py", "-", "stale", stdin=AFTER, reject="STALE_ATTEMPT")
        require("VALUE = 1" in cli("read", run, "value.py"), "stale edit changed the copy")
        cli("question", run, "code", "Change the value?", attempt)
        _, nodes = status(run, "question")
        cli("answer", run, "code", "Yes", nodes["code"][1])
        _, nodes = status(run, "ready")
        attempt = nodes["code"][1]
        cli("edit", run, "code", "value.py", "-", attempt, stdin=AFTER)
        require(cli("read", run, "value.py") == AFTER.rstrip(), "copy is wrong")
        require(original.read_bytes() == BEFORE, "original touched before approval")
        cli("complete", run, "code", "Manual edit ready", attempt)
        _, nodes = status(run, "ready")
        phase, attempt = nodes["verify"]
        require(phase == "ready", "check not ready")
        if use_python:
            cli("check", run, "verify", "python", attempt)
            deadline = time.monotonic() + 35
            while cli("status", run).split("\t", 1)[0] == "running":
                require(time.monotonic() < deadline, "Python check timed out")
                time.sleep(0.15)
        else:
            cli("complete", run, "verify", "Manually inspected the copy", attempt)
        digest, review_nodes = status(run, "review")
        if not use_python:
            # Identical bytes after rewind must still invalidate prior approvals.
            previous = digest
            cli("rewind", run, "verify", review_nodes["verify"][1])
            _, nodes = status(run, "ready")
            cli("complete", run, "verify", "Reviewed again", nodes["verify"][1])
            digest, _ = status(run, "review")
            require(digest != previous, "stale approval reused")
            cli("apply", run, previous, reject="CONFIRMATION_REQUIRED")
        reviewed, changes = cli("diff", run).split("\n", 1)
        require(re.fullmatch("[0-9a-fA-F]{64}", digest) and reviewed == digest
                and "VALUE = 2" in changes, "review digest or diff mismatch")
        wrong = ("0" if digest[0] != "0" else "1") + digest[1:]
        cli("apply", run, wrong, reject="CONFIRMATION_REQUIRED")
        require(original.read_bytes() == BEFORE, "wrong digest changed the original")
        cli("apply", run, digest)
        require(original.read_bytes() == AFTER.encode(), "wrong bytes after approval")
        status(run, "applied")
        cli("apply", run, digest, reject="CONFIRMATION_REQUIRED")
        shutdown()

        serve()
        require(run in cli("list"), "workflow missing after restart")
        require(status(run, "applied")[0] == digest, "lost approval binding")
        cli("undo", run)
        status(run, "undone")
        require(original.read_bytes() == BEFORE and tests.read_bytes() == TEST.encode(),
                "Undo failed to restore exact original bytes")
        cli("undo", run, reject="CONFIRMATION_REQUIRED")

        cli("bot", "create", BOT, "-", stdin=graph)
        cli("bot", "memory", BOT, "-", stdin="Manual test only")
        cli("bot", "every", BOT, "1440")
        cli("bot", "pause", BOT)
        require(BOT in cli("bots"), "missing bot")
        second = cli("bot", "run", BOT)
        require(second != run, "bot reused previous workflow")
        status(second, "ready")
        cli("cancel", second)
        status(second, "cancelled")
        event = cli("bot", "event", BOT, "pc-event-1")
        cli("cancel", event)
        cli("bot", "event", BOT, "pc-event-1", reject="DUPLICATE_EVENT")
        cli("bot", "remove", BOT)
        require(BOT not in cli("bots"), "bot deletion failed")
        require(cli("mobile", "status").startswith("off"), "mobile enabled without consent")
        cli("usage")
        for op in ["history", "automation", "skills", "devices", "receipts"]:
            cli(op)
        api = json.loads(graph)
        api["localOnly"] = False
        api["nodes"][2]["config"].update(provider="openai-api",model="test-only")
        paid = cli("run", "-", stdin=json.dumps(api))
        _, sn = status(paid, "ready")
        if extensions:
            # Keep the API disabled. No key, HTTP request or payment is needed
            # to check that project settings survive restart across two runs.
            initial = cli("usage", "budget", "get", paid, "code")
            require(initial.startswith("0\t\t\t\t\n"), "unexpected API budget")
            cli("usage", "budget", "set", paid, "code", "0", "0", "1.125", "2")
            shutdown()
            serve()
            _, sn = status(paid, "ready")
            same = cli("run", "-", stdin=json.dumps(api))
            saved = cli("usage", "budget", "get", same, "code")
            require(saved.startswith("1\t0.000000000\t1.125\t2.000\t\n"), "lost project API budget")
            cli("cancel", same)
        cli("quote", paid, "code", sn["code"][1], reject="DIRECT_API_DISABLED")
        cli("paid", paid, "code", "never", sn["code"][1], reject="CONSENT_REQUIRED")
        cli("bot","create",BOT,"-",stdin=json.dumps(api),reject="PAID_BLOCKED")
        cli("cancel",paid)
        require(original.read_bytes() == BEFORE, "bot changed original")
        shutdown()
    finally:
        if auto and endpoint.exists():
            shutdown()
        if service and service.poll() is None:
            try:
                if endpoint.exists():
                    shutdown()
            finally:
                if service.poll() is None:
                    service.kill()
                    service.wait(timeout=5)
    print("PASS · Rust package, isolated workflow, approval, restart, Undo, bot, "
          + ("Python unittest" if use_python else "manual review"))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("exe", type=Path)
    parser.add_argument("--python", action="store_true",
                        help="also allow this interpreter's directory in PATH for unittest")
    parser.add_argument("--auto", action="store_true", help="also test redirected service autostart")
    parser.add_argument("--extensions", action="store_true", help="session, Git, usage, hook, post-test and Undo")
    parser.add_argument("--previous", type=Path, help="previous portable DayDream.exe for a separate upgrade fixture")
    args = parser.parse_args()
    require(os.name == "nt", "Windows required")
    exe = args.exe.resolve(strict=True)
    require(exe.is_file() and exe.name.lower() == "daydream.exe", "Expected DayDream.exe")
    with tempfile.TemporaryDirectory(prefix="dd-") as folder:
        previous = args.previous.resolve(strict=True) if args.previous else None
        exercise(exe, Path(folder).resolve(), args.python or args.extensions, args.auto, args.extensions, previous)


if __name__ == "__main__":
    main()
