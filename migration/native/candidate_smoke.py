"""Two private candidate copies, real Python checks and an explicit final check."""
import copy
import json
from pathlib import Path
import time


def exercise(cli, raw, status, require, after):
    flow = json.loads(raw)
    flow["executionVersion"] = 2
    flow["name"] = "Candidate smoke"
    original = Path(flow["nodes"][1]["config"]["dir"]) / "value.py"
    before = original.read_bytes()
    blue = flow["nodes"][2]
    blue["config"]["groupId"] = "blue"
    green = copy.deepcopy(blue)
    green.update(id="other", label="other")
    green["config"]["groupId"] = "green"
    flow["nodes"].append(green)
    flow["nodes"][3]["config"] = dict(mode="compete", join="all_settled", minSuccess=1)
    flow["edges"].extend([
        {"from": "input.request", "to": "other.request"},
        {"from": "workspace.workspace", "to": "other.workspace"},
        {"from": "other.patch", "to": "verify.patches"},
    ])
    run = cli("run", "-", stdin=json.dumps(flow))

    # The baseline status helper deliberately asserts exactly six nodes.
    # This graph has seven. Read its current, rotated attempts independently.
    def snapshot(expected):
        lines = cli("status", run).splitlines()
        header = lines[0].split("\t", 2)
        require(header[0] == expected, f"competition expected {expected}, got {header[0]}")
        nodes = {row[0]: row[8] for row in (line.split("\t") for line in lines[1:])}
        require(len(nodes) == 7 and all(nodes.values()), "candidate attempts missing")
        return header[1], nodes

    def check(*target):
        _, attempts = snapshot("ready")
        cli("check", run, "verify", "python", *target, attempts["verify"])
        end = time.monotonic() + 25
        while cli("status", run).startswith("running\t"):
            require(time.monotonic() < end, "candidate worker still active")
            time.sleep(0.15)

    _, attempts = snapshot("ready")
    for node, contents in [("code", after), ("other", "VALUE = 3\n")]:
        cli("edit", run, node, "value.py", "-", attempts[node], stdin=contents)
        cli("complete", run, node, "staged", attempts[node])
    require("VALUE = 2" in cli("candidate", run, "blue", "value.py"), "wrong blue file")
    require("VALUE = 3" in cli("candidate", run, "green", "value.py"), "wrong green file")
    require("VALUE = 1" in cli("read", run, "value.py"), "unselected draft changed")
    check("blue")
    key = cli("candidate", run, "blue").splitlines()[0]
    cli("choose", run, "blue", key, reject="CANDIDATE_NOT_SELECTABLE")
    check("green")
    rows = cli("candidates", run)
    require("blue\tpassed\t" + key in rows and "green\tfailed\t" in rows,
            "unexpected candidate verdicts")
    cli("choose", run, "blue", "stale", reject="CANDIDATE_CHANGED")
    cli("choose", run, "blue", key)
    require("VALUE = 2" in cli("read", run, "value.py"), "selection not staged")
    _, attempts = snapshot("ready")
    cli("complete", run, "verify", "manual", attempts["verify"], reject="EXTERNAL_CHECK_REQUIRED")
    check()
    digest, _ = snapshot("review")
    require(digest and digest != key, "missing independent final approval key")
    require(original.read_bytes() == before, "candidate workflow edited original")
    cli("cancel", run)
    print("\nPASS competing candidate isolation, selection and recheck")
