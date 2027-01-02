"""Build a shareable local M7 summary without embedding private telemetry."""
from argparse import ArgumentParser
from hashlib import sha256
import json
from pathlib import Path
import subprocess
import sys

cli = ArgumentParser()
for key in ("telemetry", "tool", "out"):
    cli.add_argument("--" + key, type=Path, required=True)
cli.add_argument("--runs", type=int, nargs=3, required=True, metavar=("RECOVERY", "RUST", "LEGACY"))
args = cli.parse_args()
folder = Path(__file__).resolve().parent
binary = folder.parents[1] / "dist" / "DayDream-Native-windows-x64.exe"
digest = sha256(binary.read_bytes()).hexdigest()
assert digest == binary.with_suffix(".exe.sha256").read_text(encoding="ascii").strip().lower()
helper = binary.with_name("DayDream-Engine-windows-x64.exe")
rules = sha256(helper.read_bytes()).hexdigest()
assert rules == helper.with_suffix(".exe.sha256").read_text(encoding="ascii").strip().lower()
ledger = json.loads(args.telemetry.read_text(encoding="utf-8-sig"))
rows = {row["iteration"]: row for row in ledger["test_iterations"]}
runs = [[int(rows[i]["passed"]), int(rows[i]["total"])] for i in args.runs]
assert all(0 <= passed <= count and count > 0 for passed, count in runs)
template = folder / "report-template.html"
tmp = args.telemetry.with_name("m7-local-render.html")
subprocess.run([sys.executable, "-X", "utf8", str(args.tool), "render-infographic",
                "--telemetry", str(args.telemetry), "--template", str(template), "--out", str(tmp)], check=True)
prefix, suffix = template.read_text(encoding="utf-8").split('"__TELEMETRY_JSON_PLACEHOLDER__"')
local = tmp.read_text(encoding="utf-8")
assert local.startswith(prefix) and local.endswith(suffix)
verified = [digest, rules]
for name in ["Storage", "Effects", "Backup"]:
    exe = binary.with_name("DayDream-" + name + "-windows-x64.exe")
    fingerprint = sha256(exe.read_bytes()).hexdigest()
    assert fingerprint == exe.with_suffix(".exe.sha256").read_text(encoding="ascii").strip().lower()
    verified.append(fingerprint)
payload = json.dumps(dict(runs=runs, hash=" / ".join(verified)), allow_nan=False)
args.out.write_text(prefix + payload + suffix, encoding="utf-8")
print(payload)
