"""Attach the measured, local DayDream results to a copy of the skill telemetry."""
import argparse
import json
from pathlib import Path
import subprocess
import sys

here = Path(__file__).resolve().parent
root = here.parents[1]
parser = argparse.ArgumentParser()
parser.add_argument("--telemetry", required=True, type=Path)
parser.add_argument("--tool", required=True, type=Path)
parser.add_argument("--out", required=True, type=Path)
args = parser.parse_args()

def load(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))

def exact(result):
    return sum(i["exact"] for i in result["results"].values()) * len(result["variants"])

summary = load(here / "inventory/baseline.json")["summary"]
vt = load(here / "vt/compatible.json")
old = load(here / "vt/report.json")
assert vt["compared"] == old["compared"] and vt["xtermSha256"] == old["xtermSha256"]
assert vt["screenSha256"]["xterm"] == old["screenSha256"]["xterm"]
assert vt["screenSha256"]["rust"] == vt["screenSha256"]["xterm"]
probes = load(root / "native/probes.json")
for n in (1, 4, 8):
    assert sorted(p["trial"] for p in probes if p["panes"] == n) == [1, 2, 3]
idle = root / "native/idle.json"
local = load(args.telemetry)
local["daydream"] = dict(
    inventory={k: summary[k] for k in ["tracked","parsed","physicalLines"]},
    pinned=load(here / "regression.json")["suite"],
    forward=load(here / "forward.json")["suite"],
    exact=exact(vt),initial=exact(old),total=vt["compared"], probes=probes,
    idle=load(idle) if idle.exists() else None,
)
# Keep raw times in the private ledger. Only export numeric samples and
# relative source examples. Do not publish the skill's inferred project ROI.
args.telemetry.write_text(json.dumps(local, ensure_ascii=False, indent=2)+"\n",encoding="utf-8")
copy = args.telemetry.with_name("preview-report.json")
copy.write_text(json.dumps(local, ensure_ascii=False, indent=2)+"\n",encoding="utf-8")
temporary = copy.with_suffix(".html")
subprocess.run([sys.executable, "-X", "utf8", str(args.tool), "render-infographic",
                "--telemetry", str(copy), "--out", str(temporary),
                "--template", str(here / "report-template.html")],check=True)
full = load(copy)
public = {k:full[k] for k in ("daydream","spotlight")}
template = (here / "report-template.html").read_text(encoding="utf-8")
placeholder = '"__TELEMETRY_JSON_PLACEHOLDER__"'
assert template.count(placeholder) == 1
before, after = template.split(placeholder)
rendered = temporary.read_text(encoding="utf-8")
assert rendered.startswith(before) and rendered.endswith(after)
payload = json.dumps(public,ensure_ascii=False).replace("</","<\\/")
args.out.write_text(before+payload+after,encoding="utf-8")
print("Local report exported with aggregate results only")
