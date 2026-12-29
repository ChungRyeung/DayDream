"""Cross-reference the private v2.4 matrix, without publishing its contents or test data."""
import argparse
from pathlib import Path
import re

root = Path(__file__).resolve().parent
parser = argparse.ArgumentParser()
parser.add_argument("--docs", type=Path, default=root.parents[2] / "Agent-Canvas-통합자료")
docs = parser.parse_args().docs
spec = (docs / "Agent-Canvas-v2.4-personal.md").read_text(encoding="utf8")
status = (docs / "DayDream-v1.0.0-인수현황.md").read_text(encoding="utf8")
phases = {
    "0B": "M7·M9", "1A": "M3·M6", "1B": "M3·M7", "2A": "M4·M6",
    "2B": "M2·M3·M5", "3A": "M4·M5", "3B": "M4·M5·M6",
    "4": "M8", "5": "M4·M8", "6": "M8·M9"
}
overrides = {
    "M1·M2·M4": "V21 V23 V97", "M3·M5·M6": "V22 V74 V75 V76 V93",
    "M3·M6·M7": "V03 V04 V51 V81 V89 V91",
    "M3·M7·M8": "V08 V13 V77 V90 V101 V104",
    "M4·M7": "V60", "M3·M4·M8": "V73 V94 V95 V96",
    "M4·M8·M9": "V37 V61 V62",
}
links = {
    "U1": "V19 V95 V96", "U2": "V55 V78 V93", "U3": "V22",
    "U4": "V04 V24 V25 V98 V99", "U5": "V74 V99 V100",
    "U6": "V33 V59", "U7": "V22 V97", "U8": "V03 V89",
    "U9": "V03 V08 V72 V89 V97 V102",
}
items = {}
for part in re.split(r"^### 11\.\d+ ", spec, flags=re.M)[1:]:
    phase = part.partition("단계")[0].strip()
    for line in part.splitlines():
        match = re.match(r'^\| <a id="test-[^"]+"></a>([PV][\d-]+) \|', line)
        if not match:
            continue
        key = match[1]
        if key in items or phase not in phases:
            raise ValueError(key)
        stages = next((s for s, ids in overrides.items() if key in ids.split()), phases[phase])
        unit = "·".join(u for u, ids in links.items() if key in ids.split())
        jobs = "·".join(dict.fromkeys(re.findall(r"\[(DEV-[0-9]+[a-z]?)\]", line)))
        items[key] = [phase, jobs or "원문 확인", stages, unit or "—"]
expected = set(re.findall(r"\[([PV][\d-]+)\]\(Agent-Canvas-v2\.4-personal\.md#test-",status))
if len(items) != 135 or set(items) != expected:
    raise ValueError(f"Check acceptance records: {len(items)} / {len(expected)}, {set(items)^expected}")
for ids in [*links.values(), *overrides.values()]:
    assert not set(ids.split()) - set(items)
lines = ["# v2.4 제품 인수 조건과 Rust 이행 단계", "",
         "설계서와 기존 인수 현황의 ID 135개 대조. 원문의 하위 조건과 재시험 시점은 그대로 유지한다.",
         "U 번호는 관련 계약의 일부만 비교한다. 해당 사례가 일치해도 아래 제품 시험은 자동 합격하지 않는다.",
         "M0에서 모두 미판정으로 시작한다. 이후 버전·장비·수행 범위별 결과는 별도의 로컬 기록에 남긴다.", "",
         "| 조건 | 기존 단계 | 관련 작업 | 재확인 단계 제안 | 관련 사례 |",
         "|---|---|---|---|---|"]
for key, values in items.items():
    lines.append("| " + " | ".join([key, *values]) + " |")
(root / 'acceptance.md').write_text("\n".join(lines)+"\n",encoding="utf8")
print(len(items), "unique acceptance IDs mapped")
