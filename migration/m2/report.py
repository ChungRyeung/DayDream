"""Export the skill report with only local measurement data in its payload."""
import argparse
import json
from pathlib import Path
import re
import subprocess
import sys

parser = argparse.ArgumentParser()
parser.add_argument("--telemetry", type=Path, required=True)
parser.add_argument("--tool", type=Path, required=True)
parser.add_argument("--out", type=Path, required=True)
args = parser.parse_args()
here = Path(__file__).resolve().parent

def load(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))

comparison = load(here / "contrast-final.json")
digest = comparison["nativeSha256"]
assert re.fullmatch(r"[0-9a-f]{64}", digest)
sessions = load(here / "transport.json")["samples"]
frames = load(here.parent / "m1/timing.json")
assert len(frames) == 3 and all(f["recreated"] for f in frames)
assert [s["sessions"] for s in sessions] == [1,4,8]
assert all(s["selectionReplies"] == 2*s["sessions"] for s in sessions)
assert sorted(x["panes"] for x in comparison["samples"]) == [1,1,1,4,4,4,8,8,8]
data = dict(
    sessions=[{k:t[k] for k in ("sessions","pages","selectionReplies","replayMs")} for t in sessions],
    frames=[{k:f[k] for k in ("inputToFlushP95us","splitIntervalP95us")} for f in frames],
    samples=[dict(panes=s["panes"], **{k:dict(privateBytes=s[k]["privateBytes"]) for k in ("web","native")})
             for s in comparison["samples"]])
assert all(ch not in json.dumps(data) for ch in "<>&")
data["hash"] = digest
local = load(args.telemetry)
local["m2"] = data
copy = args.telemetry.with_name("m2-report.json")
copy.write_text(json.dumps(local, ensure_ascii=False), encoding="utf-8")
template = here / "report-template.html"
tmp = copy.with_suffix(".html")
subprocess.run([sys.executable, "-X", "utf8", str(args.tool), "render-infographic",
                "--telemetry", str(copy), "--template", str(template), "--out", str(tmp)], check=True)
before, after = template.read_text(encoding="utf-8").split('"__TELEMETRY_JSON_PLACEHOLDER__"')
result = tmp.read_text(encoding="utf-8")
assert result.startswith(before) and result.endswith(after)
assert load(copy)["m2"] == data
args.out.write_text(before + json.dumps({"m2": data}, allow_nan=False) + after, encoding="utf-8")
print("Written local M2 report containing only the viewer digest and numeric samples")
