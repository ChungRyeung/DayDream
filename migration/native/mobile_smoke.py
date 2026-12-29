r"""Exercise the portable PWA and RPC boundaries using a synthetic profile.

  python -B mobile_smoke.py C:\path\DayDream.exe

Only 127.0.0.1 is contacted. The HTTPS forwarding headers simulate the PC-side
proxy. This does not install a proxy, negotiate TLS or contact any real phone.
"""
import argparse
import datetime
import hmac
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import tempfile
import time
import uuid

import smoke
from smoke import require

HOST = "phone.example.invalid"
ORIGIN = "https://" + HOST


class Phone:
    def __init__(self):
        self.cookie = ""
        self.version = ""

    def http(self, path, data=None, status=200, origin=ORIGIN, selected=None):
        headers = {"Host": HOST, "X-Forwarded-Proto": "https", "Origin": origin,
                   "Sec-Fetch-Site": "same-origin"}
        if self.cookie:
            headers["Cookie"] = self.cookie
        if self.version:
            headers["X-DayDream-Mobile"] = self.version
        if selected:
            headers["X-DayDream-Run"] = selected
        body = None
        if data is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(data, ensure_ascii=False).encode()
        # http.client does not use environmental proxy settings or follow redirects.
        conn = http.client.HTTPConnection("127.0.0.1", 8766, timeout=12)
        try:
            conn.request("POST" if body else "GET", path, body=body, headers=headers)
            response = conn.getresponse()
            raw = response.read()
            require(response.status == status,
                    f"{path} expected HTTP {status}, got {response.status}")
            require("no-store" in response.getheader("Cache-Control", ""), "unexpected cache")
            if path == "/":
                self.version = response.getheader("X-DayDream-Mobile", "")
                require(self.version and self.version.encode() in raw, "missing shell version")
            if path == "/api/mobile/claim" and status == 200:
                cookie = response.getheader("Set-Cookie", "")
                require(all(v in cookie for v in ["Secure", "HttpOnly", "SameSite=Strict",
                                                  "__Host-DayDreamNative=", "Path=/"]),
                        "cookie protections missing")
                self.cookie = cookie.split(";", 1)[0]
            return raw
        finally:
            conn.close()

    def api(self, op, *args, **kwargs):
        return json.loads(self.http("/api/mobile/" + op, *args, **kwargs))


def push_consent(phone):
    # No run is shared, so there can be no transition or wake-up. Both
    # subscription and revocation complete before the first run is shared.
    idle = phone.api("state")
    require(idle["state"] == "paired" and "run" not in idle and "bot" not in idle,
            "unexpected automatic share")
    key = idle["push"]["publicKey"]
    require(len(key) == 87 and not idle["push"]["subscribed"], "bad VAPID public key")
    request = dict(publicKey=key, epoch=idle["push"]["epoch"], topics=["question"],
                   endpoint="https://web.push.apple.com/offline-test-subscription")
    phone.api("push", dict(request, endpoint="https://127.0.0.1/internal-only"), status=400)
    saved = phone.api("push", request)
    require(saved["subscribed"] and "endpoint" not in saved, "subscription exposed")
    phone.api("push", request, status=409)
    removed = phone.api("push", dict(epoch=saved["epoch"], disable=True))
    require(not removed["subscribed"], "push revocation failed")


def signed_hook(key, raw, delivery, status=202, tamper=False):
    tag = hmac.digest(key.encode(), raw, "sha256").hex()
    headers = {"Host": HOST, "X-Forwarded-Proto": "https", "Content-Type": "application/json",
               "X-Hub-Signature-256": "sha256=" + tag, "X-GitHub-Event": "issues",
               "X-GitHub-Delivery": str(delivery)}
    conn = http.client.HTTPConnection("127.0.0.1", 8766, timeout=12)
    try:
        conn.request("POST", "/hooks/github", body=raw + (b" " if tamper else b""), headers=headers)
        response = conn.getresponse()
        result = json.loads(response.read())
        require(response.status == status and result == {"ok": status == 202},
                f"webhook expected {status}, got {response.status}")
    finally:
        conn.close()


def bot_grants(cli, phone, graph, secret):
    name = "demo-mobile"

    def runs():
        return {row.split("\t")[0] for row in cli("list").splitlines()}

    def only_new(before):
        added = runs() - before
        require(len(added) == 1, "expected exactly one prepared bot run")
        cli("cancel", added.pop())

    cli("bot", "create", name, "-", stdin=json.dumps(graph))
    cli("bot", "every", name, "1440")
    cli("mobile", "manage", name, "view")
    view = phone.api("state")["bot"]
    require(view["name"] == name and "flow" not in view and "memory" not in view,
            "unexpected bot detail")
    phone.api("bot", dict(epoch=view["epoch"], op="run"), status=403)
    cli("mobile", "manage", name, "manage")
    owner = phone.api("state")["bot"]
    phone.api("bot", dict(epoch=owner["epoch"], op="memory"), status=403)
    pause = dict(epoch=owner["epoch"], op="pause")
    phone.api("bot", pause)
    phone.api("bot", pause, status=409)
    paused = phone.api("state")["bot"]
    require(not paused["enabled"], "failed to pause bot")
    phone.api("bot", dict(epoch=paused["epoch"], op="resume"))
    before = runs()
    phone.api("bot", dict(epoch=phone.api("state")["bot"]["epoch"], op="run"))
    only_new(before)
    cli("bot", "webhook", name, "issue_opened", "demo/test", "15", "23")
    require("bot" not in phone.api("state"), "PC edits did not invalidate bot grant")
    now = datetime.datetime.now(datetime.timezone.utc).isoformat()
    event = {"action": "opened", "repository": {"id": 15, "full_name": "demo/test"},
             "sender": {"id": 23}, "issue": {"number": 8, "id": 77, "user": {"id": 23},
             "created_at": now, "html_url": "https://github.com/demo/test/issues/8",
             "body": "UNTRUSTED_CONTENT_MUST_NOT_APPEAR"}}
    delivery = uuid.uuid4()
    raw = json.dumps(event).encode()
    before = runs()
    signed_hook(secret, raw, delivery, status=401, tamper=True)
    signed_hook(secret, json.dumps(dict(event, sender={"id": 87})).encode(), delivery, status=403)
    require(before == runs(), "unauthorized webhook produced a run")
    signed_hook(secret, raw, delivery)
    only_new(before)
    before = runs()
    signed_hook(secret, raw, delivery)
    signed_hook(secret, raw, uuid.uuid4())
    require(before == runs(), "delivery or source event replayed")
    require("UNTRUSTED_CONTENT" not in cli("bot", "history", name), "body retained")
    cli("bot", "webhook", name, "off")
    cli("bot", "remove", name)


def multi_device(cli, phone, graph, run):
    """Two independent browsers, two grants per phone, no network beyond loopback."""
    a = phone.api("state")["device"]
    cli("mobile", "share", run, "view", a)
    second = Phone()
    second.http("/")
    token = cli("mobile", "pair").splitlines()[0].split("#pair=")[1]
    cli("mobile", "confirm", second.api("claim", dict(token=token))["code"])
    b = second.api("state")["device"]
    require(a != b and "run" not in second.api("state"), "device grants leaked")
    cli("mobile", "share", run, "full", rejected="SELECT_MOBILE_DEVICE")
    copy = cli("run", "-", stdin=json.dumps(graph))
    cli("mobile", "share", copy, "review", a)
    cli("mobile", "share", copy, "view", b)
    require(phone.api("state", selected=copy)["scope"] == "review", "picker failed")
    require(second.api("state", selected=run)["run"] == copy, "unshared selection leaked")
    cli("mobile", "unshare", copy, a)
    require(phone.api("state")["run"] == run, "wrong grant removed")
    for name in ("test-one", "test-two"):
        cli("bot", "create", name, "-", stdin=json.dumps(graph))
        cli("bot", "every", name, "1440")
        cli("bot", "pause", name)
        stale = cli("bot", "schedule-review", name).splitlines()[0]
        cli("bot", "policy", name, "always", "4", "UTC")
        cli("bot", "schedule-approve", name, stale, rejected="PREVIEW_REQUIRED")
        digest = cli("bot", "schedule-review", name).splitlines()[0]
        cli("bot", "schedule-approve", name, digest)
        cli("mobile", "manage", name, "manage", a)
    cli("mobile", "manage", "test-two", "view", b)
    first = phone.api("state")
    require(len(first["bots"]) == 2 and len(second.api("state")["bots"]) == 1,
            "unexpected scope count")
    second.api("bot", dict(op="pause", epoch=first["bots"][1]["epoch"]), status=409)
    second.api("bot", dict(op="pause", epoch=second.api("state")["bot"]["epoch"]), status=403)
    phone.api("bot", dict(op="pause", epoch=first["bots"][1]["epoch"]))
    require(not second.api("state")["bot"]["enabled"], "peer state was not updated")
    cli("mobile", "unmanage", "test-one", a)
    require(phone.api("state")["bot"]["name"] == "test-two", "bot grants changed together")
    cli("mobile", "revoke", b)
    second.api("state", status=403)
    cli("mobile", "unmanage", "test-two", a)
    cli("mobile", "unshare", run, a)
    for name in ("test-one", "test-two"):
        cli("bot", "remove", name)
    cli("cancel", copy)
    print("PASS two scoped phones, run switching, per-bot roles, schedule reapproval")


def exercise(exe, root):
    env = smoke.isolated_env(root, False)
    secret = secrets.token_hex(32)
    env.update(DAYDREAM_WEB_PUSH_CONTACT="mailto:test@daydream.invalid",
               AC_BOT_WEBHOOK="1", AC_BOT_WEBHOOK_SECRET=secret)
    project = root / "mobile"
    project.mkdir()
    original = project / "value.py"
    original.write_bytes(smoke.BEFORE)
    (project / "test_value.py").write_bytes(smoke.TEST.encode())
    endpoint = root / "l" / "ac" / ".native-v1" / "endpoint"
    graph = json.loads(smoke.workflow(project))
    # Permit the isolated test run to be shared. All agents stay manual.
    graph["localOnly"] = False
    phone = Phone()
    service = subprocess.Popen([str(exe), "serve"], cwd=project, env=env,
                               stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)

    def cli(*args, stdin="", rejected=None):
        require(service.poll() is None and endpoint.is_file(), "owned service offline")
        try:
            p = subprocess.run([str(exe), *args], cwd=project, env=env,
                               input=stdin.encode(), stdout=subprocess.PIPE,
                               stderr=subprocess.PIPE, timeout=30,
                               creationflags=subprocess.CREATE_NO_WINDOW)
        except subprocess.TimeoutExpired:
            raise RuntimeError(f"{args[0]} timed out") from None
        if rejected:
            require(p.returncode != 0 and rejected.encode() in p.stderr, "unexpected permission")
            return ""
        require(p.returncode == 0, f"{args[0]} command failed")
        return p.stdout.decode().rstrip("\r\n")

    def attempt(node):
        lines = cli("status", run).splitlines()[1:]
        return next(row.split("\t")[8] for row in lines if row.startswith(node + "\t"))

    def share(scope):
        cli("mobile", "share", run, scope)
        state = phone.api("state")
        require(state["scope"] == scope and state["run"] == run, "wrong share")
        return {"run": run, "epoch": state["epoch"]}, state

    def commit(op, scope, before, after):
        grant, state = share(scope)
        require(state["canReview"] and original.read_bytes() == before, "review not ready")
        diff = phone.api("diff", grant)
        require("VALUE = 2" in diff["diff"] and diff["canApply"] == (op == "apply")
                and diff["canUndo"] == (op == "undo"), "unexpected review privileges")
        post = dict(grant, request=secrets.token_hex(16), digest=diff["digest"],
                    ticket=diff["ticket"])
        reply = phone.api(op, post)
        require(reply["done"] and reply == phone.api(op, post), "lost-response replay failed")
        phone.api(op, dict(post, digest="bad"), status=409)
        phone.api(op, dict(post, request=secrets.token_hex(16)), status=409)
        require(original.read_bytes() == after, "wrong bytes after " + op)

    try:
        deadline = time.monotonic() + 20
        while not endpoint.is_file() and service.poll() is None and time.monotonic() < deadline:
            time.sleep(0.05)
        require(endpoint.is_file(), "isolated service failed to start")
        require(endpoint.read_text().split()[1] == str(service.pid), "unexpected owner")
        require(cli("mobile", "status").startswith("off"), "mobile enabled by default")
        run = cli("run", "-", stdin=json.dumps(graph))
        cli("mobile", "enable", ORIGIN)
        phone.http("/")
        for asset in ["/mobile.js", "/mobile.css", "/manifest.webmanifest", "/sw.js", "/icon.svg"]:
            require(phone.http(asset), "missing asset")
        phone.api("state", status=403)
        url = cli("mobile", "pair").splitlines()[0]
        require(url.startswith(ORIGIN + "/#pair="), "missing pairing fragment")
        token = {"token": url.split("#pair=")[1]}
        phone.api("claim", token, status=403, origin="https://foreign.example.invalid")
        code = phone.api("claim", token)["code"]
        require(re.fullmatch(r"\d{6}", code), "invalid challenge")
        phone.api("claim", token, status=403)
        require(phone.api("state") == {"state": "pending"}, "unconfirmed device leaked data")
        cli("mobile", "confirm", code)
        push_consent(phone)
        multi_device(cli, phone, graph, run)
        bot_grants(cli, phone, graph, secret)
        private = cli("run", "-", stdin=smoke.workflow(project))
        cli("mobile", "share", private, "full", rejected="PC_ONLY")
        cli("cancel", private)
        cli("question", run, "code", "Change to 2?", attempt("code"))
        previous, public = share("view")
        require(public["state"] == "question" and public["question"] is None,
                "view exposed question content")
        for action in ["diff", "answer", "apply", "undo", "input", "terminal",
                       "start", "cancel", "restage"]:
            phone.api(action, previous, status=403)
        grant, state = share("answer")
        phone.api("answer", previous, status=409)
        q = state["question"]
        require(q["node"] == "code" and q["text"] == "Change to 2?", "wrong question")
        post = dict(grant, node=q["node"], attempt=q["attempt"], text="Yes",
                    request=secrets.token_hex(16))
        require(phone.api("answer", post)["done"], "answer rejected")
        require(phone.api("state")["state"] == "ready", "answer not received")
        cli("edit", run, "code", "value.py", "-", attempt("code"), stdin=smoke.AFTER)
        cli("complete", run, "code", "Manual edit", attempt("code"))
        cli("complete", run, "verify", "Manual inspection", attempt("verify"))
        grant, _ = share("review")
        review = phone.api("diff", grant)
        require(not review["canApply"] and not review["canUndo"], "review is writable")
        phone.api("apply", grant, status=403)
        commit("apply", "approve", smoke.BEFORE, smoke.AFTER.encode())
        commit("undo", "undo", smoke.AFTER.encode(), smoke.BEFORE)
        require(phone.api("state")["state"] == "undone", "status did not follow Undo")
        grant, state = share("full")
        require(state["canRestage"], "local run not eligible for restaging")
        create = dict(grant, request=secrets.token_hex(16))
        phone.api("restage", create)
        phone.api("restage", create, status=409)
        copy = phone.api("state")
        require(copy["scope"] == "control" and copy["run"] != run and copy["canStart"],
                "copy inherited approval or failed to prepare")
        cancel = dict(run=copy["run"], epoch=copy["epoch"], request=secrets.token_hex(16))
        phone.api("apply", cancel, status=403)
        phone.api("cancel", cancel)
        phone.api("cancel", cancel, status=409)
        require(phone.api("state")["state"] == "cancelled", "local cancel was lost")
        cli("mobile", "unshare")
        idle = phone.api("state")
        require(idle["state"] == "paired" and "bot" not in idle and "run" not in idle,
                "unshare failed")
        cli("mobile", "revoke")
        phone.api("state", status=403)
        cli("mobile", "disable")
        cli("down")
        require(service.wait(timeout=10) == 0 and not endpoint.exists(), "unclean shutdown")
    finally:
        if service.poll() is None:
            try:
                cli("down")
                service.wait(timeout=8)
            except Exception:
                if service.poll() is None:
                    service.terminate()
                    service.wait(timeout=8)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("exe", type=Path)
    args = parser.parse_args()
    require(os.name == "nt", "Windows required")
    exe = args.exe.resolve(strict=True)
    require(exe.name.lower() == "daydream.exe" and exe.is_file(), "Expected DayDream.exe")
    with tempfile.TemporaryDirectory(prefix="dd-") as folder:
        exercise(exe, Path(folder).resolve())
    print("PASS mobile loopback · pairing, push consent, bot grants, signed event, review, Undo, restage, revoke")


if __name__ == "__main__":
    main()
