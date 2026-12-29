"""Offline synthetic native integration tests, invoked by smoke.py --extensions."""
import http.client
import json
import os
from pathlib import Path
import shutil
import subprocess
import time
import uuid


def prepare(env):
    git = Path(shutil.which("git.exe")).resolve(strict=True)
    if (git.parent / "node.exe").exists():
        raise RuntimeError("Git directory should not supply Node")
    env["PATH"] += os.pathsep + str(git.parent)


def check_monitor(root, run, require, graph):
    """Never print tokens. Only use the loopback port from our isolated endpoint."""
    endpoint = root / "l" / "ac" / ".native-v1" / "endpoint"
    port, _, secret = endpoint.read_text(encoding="ascii").split()

    def get(path, expected=200, token=True, origin=False, post=None, epoch=None, key=None):
        headers = {"Authorization": "Bearer " + secret} if token else {}
        if origin:
            headers["Origin"] = "http://127.0.0.1:" + port
        if post is not None:
            headers["Content-Type"] = "application/json"
        if epoch:
            headers["X-DayDream-Control"] = epoch
        if key:
            headers["Idempotency-Key"] = key
        connection = http.client.HTTPConnection("127.0.0.1", int(port), timeout=8)
        try:
            connection.request("GET" if post is None else "POST", path,
                               body=None if post is None else json.dumps(post), headers=headers)
            reply = connection.getresponse()
            body = reply.read()
            require(reply.status == expected, "PC monitor returned unexpected status")
            require(secret.encode() not in body and b"Change VALUE to 2" not in body,
                    "monitor leaked authorization or prompt")
            return json.loads(body) if expected == 200 else None
        finally:
            connection.close()

    get("/api/health", 403, token=False)
    get("/api/runs", 403, origin=True)
    get("/api/runs/" + run + "/cancel", 404)
    require(get("/api/health")["readOnly"], "monitor capabilities")
    require(any(row["id"] == run for row in get("/api/runs")), "monitor list")
    view = get("/api/runs/" + run)
    require(view["allowedActions"] == ["watch"] and len(view["nodes"]) == 6, "monitor details")
    require(get("/api/runs/" + run + "/decision-state")["nativeState"] == "ready", "monitor state")
    require(get("/api/runs/snapshot?since=0&epoch=prior")["runs"], "snapshot not refreshed")
    require(get("/api/flows")["flows"] and get("/api/subflows")["flows"], "monitor library")
    flow = "/api/flows/" + get("/api/flows")["flows"][0]["id"]
    require(get(flow + "/versions")["versions"] and get(flow + "/versions/1")["graph"]["redacted"],
            "flow summaries unavailable")
    require(get("/api/flows/validate", post={"graph": graph})["allowed"], "valid graph rejected")
    require(get("/api/flows/plan", post={"graph": graph})["graph"]["redacted"], "missing plan")
    get("/api/flows/run", 403, post={"graph": graph})
    for section in ("context", "checks", "hooks"):
        require(get("/api/runs/" + run + "/" + section)["redacted"], "monitor metadata")
    live = "/api/runs/" + run + "/live"
    current = get(live)
    require(current["events"] and current["controllable"], "missing run events")
    pause = {"action": "pause", "revision": current["revision"]}
    key = str(uuid.uuid4())
    epoch = get("/api/health")["pcControl"]["epoch"]
    get(live, 403, post=pause, key=key)
    get(live, 403, post=pause, key=key, epoch=epoch, token=False)
    get(live, 403, post=pause, key=key, epoch=epoch, origin=True)
    get(live, 400, post=pause, epoch=epoch)
    paused = get(live, post=pause, key=key, epoch=epoch)
    require(paused["paused"] and paused == get(live, post=pause, key=key, epoch=epoch), "pause replay")
    resume = {"action": "resume", "revision": paused["revision"]}
    get(live, 409, post=resume, key=key, epoch=epoch)
    require(not get(live, post=resume, key=str(uuid.uuid4()), epoch=epoch)["paused"], "failed resume")
    get("/api/runs/" + run + "/apply", 403, post={}, key=str(uuid.uuid4()), epoch=epoch)
    for path in ("/api/usage/dashboard", "/api/runs/" + run + "/usage"):
        require(any(row["id"] == run for row in get(path)["runs"]), "monitor usage")


def check_discovery(cli, root, project, raw, status, require):
    cache = root / "u" / ".codex" / "plugins" / "cache" / "lab" / "tools" / "1.0" / "skills"
    skill = cache / "trial" / "SKILL.md"
    skill.parent.mkdir(parents=True)
    skill.write_text("local synthetic instructions", encoding="utf8")
    ctx = project / "AGENTS.md"
    ctx.write_text("local synthetic context", encoding="utf8")
    found = cli("resource", "discover", str(project))
    require(str(skill) in found and str(ctx) in found and "synthetic" not in found, "skill discovery")
    require("trial" not in cli("resource", "list"), "discovery registered files")
    key = cli("resource", "inspect", str(skill)).splitlines()[0]
    cli("resource", "add", "skill", "trial", str(skill), key)
    require("local synthetic instructions" in cli("resource", "show", "skill", "trial"), "skill approval")
    context_key = cli("resource", "inspect", str(ctx)).splitlines()[0]
    cli("resource", "add", "context", "notes", str(ctx), context_key)
    doc = json.loads(raw)
    agent = doc["nodes"][2]["config"]
    agent.update(skills=["trial@" + key], contexts=["notes@" + context_key])
    doc["localOnly"] = False
    cli("run", "-", stdin=json.dumps(doc), reject="RESOURCE_REVIEW_REQUIRED")
    doc["localOnly"] = True
    run = cli("run", "-", stdin=json.dumps(doc))
    _, nodes = status(run, "ready")
    attempt = nodes["code"][1]
    task = cli("task", run, "code", attempt)
    require("local synthetic instructions" in task and "local synthetic context" in task, "unbound materials")
    require(str(skill) not in task and str(ctx) not in task, "material paths leaked into prompt")
    skill.write_text("changed after approval", encoding="utf8")
    cli("task", run, "code", attempt, reject="RESOURCE_REVIEW_REQUIRED")
    cli("cancel", run)
    cli("resource", "remove", "skill", "trial")
    cli("resource", "remove", "context", "notes")
    ctx.unlink()


def nested_blocks(cli, raw, require):
    """Use the same immutable versions and resolved port lookup as the editor."""
    doc = json.loads(raw)
    child = next(n for n in doc["nodes"] if n["id"] == "code")
    for name in ("inner", "middle", "outer", "limit"):
        fragment = json.dumps({
            "nodes": [child], "edges": [],
            "inputs": {"request": ["code.request"], "workspace": ["code.workspace"]},
            "outputs": {"patch": ["code.patch"]},
        })
        if name == "limit":
            cli("subflow", "save", name, "-", stdin=fragment, reject="SUBFLOW_DEPTH")
            break
        if name == "middle":
            cli("subflow", "save", "inner", "-", stdin=fragment, reject="RECURSIVE_SUBFLOW")
        stamp = cli("subflow", "save", name, "-", stdin=fragment)
        key, version, digest = stamp.split("\t")
        child = {"id": "code", "kind": "Subflow",
                 "config": {"name": key, "version": int(version), "digest": digest}}
    stored = json.loads(cli("subflow", "show", "outer", "1"))
    view = json.loads(cli("subflow", "inspect", "outer", "1"))
    require(stored["pin"] == view["pin"] == child["config"], "changed subflow pin")
    require(stored["definition"]["nodes"][0]["config"]["name"] == "middle", "missing child")
    require(view["definition"]["outputs"]["patch"] == ["code__code__code.patch"], "lost wire")
    doc["executionVersion"] = 1
    inline = {"id": "code", "kind": "Subflow", "config": view["definition"]}
    doc["nodes"] = [inline if n["id"] == "code" else n for n in doc["nodes"]]
    expanded = json.loads(cli("preview", "-", stdin=json.dumps(doc)))
    require(expanded["executionVersion"] == 1 and len(expanded["nodes"]) == 6, "v1 rules lost")
    inline_run = cli("run", "-", stdin=json.dumps(doc))
    require("code__code__code__code" in cli("status", inline_run), "unresolved embedded subflow")
    cli("cancel", inline_run)
    doc["nodes"] = [child if n["id"] == "code" else n for n in doc["nodes"]]
    cli("preview", "-", stdin=json.dumps(doc))
    run = cli("run", "-", stdin=json.dumps(doc))
    require("code__code__code__code" in cli("status", run), "unresolved subflow")
    cli("cancel", run)


def exercise_features(cli, root, project, env, raw, status, require, before, after):
    check_discovery(cli, root, project, raw, status, require)
    nested_blocks(cli, raw, require)
    def completed(run, name):
        limit = time.monotonic() + 25
        while time.monotonic() < limit:
            data = cli("jobs", run)
            if f"{name}  running" not in data:
                if f"{name}  passed" not in data:
                    raise RuntimeError("Job did not pass " + repr(data[:280]))
                return data
            time.sleep(0.15)
        raise TimeoutError("worker still active")

    hook = root / "u" / ".daydream" / "plugins" / "demo" / "hooks" / "inspect.py"
    hook.parent.mkdir(parents=True)
    hook.write_text("from pathlib import Path\nassert Path('value.py').is_file()\nprint('hook-ok')\n", encoding="utf8")
    require(str(hook) in cli("resource", "discover", str(project)), "plugin hook missing")
    source = cli("resource", "inspect", str(hook))
    cli("resource", "add", "hook", "inspect", str(hook), source.splitlines()[0])
    flow = json.loads(raw)
    flow["nodes"][2]["config"]["hooks"] = ["inspect"]
    flow["nodes"][-1]["config"]["postTest"] = True
    saved = cli("library", "save", "trial", "-", stdin=json.dumps(flow))
    require(saved in cli("library", "list"), "saved version missing")
    run = cli("library", "run", saved)
    check_monitor(root, run, require, flow)
    require("hook" in cli("graph", run), "resources missing")
    _, nodes = status(run, "ready")
    current = nodes["code"][1]
    point = cli("session", "checkpoint", run, "before")
    require(point in cli("session", "points", run), "missing checkpoint")
    cli("session", "pin", run, "small scoped change", "2")
    require("small scoped change" in cli("session", "preview", run, "Continue"), "lost pin")
    stale = cli("hook", "preview", run, "code", "inspect").splitlines()[0]
    cli("edit", run, "code", "value.py", "-", current, stdin=after)
    cli("hook", "run", run, "code", "inspect", stale, reject="HOOK_STALE")
    ticket = cli("hook", "preview", run, "code", "inspect").splitlines()[0]
    cli("hook", "run", run, "code", "inspect", ticket)
    require("hook-ok" in completed(run, "hook"), "hook stdout")
    cli("hook", "run", run, "code", "inspect", ticket, reject="HOOK_APPROVAL")
    for op, args, expected in [("restore", [point], "VALUE = 1"), ("fork", [], "VALUE = 2")]:
        child = cli("session", op, run, *args, "Continue on copy")
        require(expected in cli("read", child, "value.py"), "wrong continuation content")
        require(run in cli("session", "show", child), "lost session lineage")
        cli("cancel", child)
    cli("session", "queue", run, "Start next turn")
    cli("complete", run, "code", "staged", current)
    _, nodes = status(run, "ready")
    cli("check", run, "verify", "python", nodes["verify"][1])
    end = time.monotonic() + 25
    while cli("status", run).startswith("running") and time.monotonic() < end:
        time.sleep(0.15)
    reviewed, _ = status(run, "review")
    cli("apply", run, reviewed)
    completed(run, "post")
    require((project / "value.py").read_text() == after, "applied file missing")
    require("Start next turn" in cli("session", "list") or any(
        "Start next turn" in cli("session", "show", row.split()[0])
        for row in cli("session", "list").splitlines()), "queue lost")
    cli("undo", run)
    require((project / "value.py").read_bytes() == before, "undo changed bytes")
    for tab in ("timeline", "matrix", "heat", "plan", "telemetry"):
        require(cli("usage", "dashboard", tab, "7d", "tokens", "*", "*", "*", "all", "-", "-", "-"), "usage output")
    # Local, read-only Git object source. No network, no checkout, no commits.
    src = Path(__file__).resolve().parents[2]
    copy, folder = root / "git-copy", root / "git-linked"
    def git(*args):
        subprocess.run([shutil.which("git.exe"), "-c", "core.hooksPath=NUL", *args],
                       cwd=root, env=dict(env, GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="NUL",
                       GIT_ALLOW_PROTOCOL="file", GIT_NO_LAZY_FETCH="1", GIT_TERMINAL_PROMPT="0"),
                       timeout=20, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    git("clone", "--no-checkout", "--local", "--shared", str(src), str(copy))
    git("-C", str(copy), "worktree", "add", "--no-checkout", "--detach", str(folder), "HEAD")
    (folder / "LICENSE").write_bytes(b"draft fixture\n")
    spec = json.loads(raw)
    spec["nodes"][1]["config"].update(dir=str(folder), files=["LICENSE"], tests=[])
    run = cli("run", "-", stdin=json.dumps(spec))
    _, nodes = status(run, "ready")
    refs = cli("git", "list", run)
    require("worktree-HEAD" in refs, "linked worktree not listed")
    source = refs.split("\t")[0]
    require("draft fixture" in cli("git", "compare", run, source, "LICENSE"), "comparison failed")
    cli("git", "take", run, "code", source, "LICENSE", nodes["code"][1])
    require("draft fixture" not in cli("read", run, "LICENSE"), "draft not updated")
    require((folder / "LICENSE").read_bytes() == b"draft fixture\n", "git changed original")
    cli("cancel", run)
    from candidate_smoke import exercise
    exercise(cli, raw, status, require, after)
    from review_smoke import exercise_review
    exercise_review(cli, root, raw, status, require)
    # Run the documented live branching and repeated agent example itself.
    guide = (src / "native/host/WORKFLOW.md").read_text(encoding="utf8")
    flow = json.loads(guide.split("```json", 1)[1].split("```", 1)[0])
    next(n for n in flow["nodes"] if n["kind"] == "Workspace")["config"].update(
        dir=str(project), files=["value.py"])
    run = cli("run", "-", stdin=json.dumps(flow))
    def act(op, node, *values):
        rows = [s.split("\t") for s in cli("status", run).splitlines()[1:]]
        attempt = next(row[8] for row in rows if row[0] == node)
        cli(op, run, node, *values, attempt)
    act("answer", "pick", "docs")
    for node in ("panel__first", "panel__second"):
        act("complete", node, "plan " + node)
    act("complete", "docs", "again")
    act("edit", "docs", "value.py", after)
    act("complete", "docs", "done")
    act("complete", "check", "Manual review")
    events = cli("events", run)
    require("branch_yes" in events and "repeat" in events and "skipped" in events, "missing path history")
    require(cli("status", run).startswith("review\t"), "dynamic workflow did not reach review")
    cli("cancel", run)
    print("\nPASS extended native controls")
