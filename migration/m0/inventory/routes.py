"""Rebuild the v1 PC/PWA route index from Git objects, without running the daemon."""
from collections import defaultdict
from pathlib import Path
import re
import subprocess

HERE = Path(__file__).resolve().parent
BASE = "746d49d157fb0a409df37ff38ba0c9ed191e698c"


def git(*args):
    return subprocess.check_output(["git", *args], cwd=HERE.parents[2]).decode("utf-8")


# Alternatives used by registration loops in this frozen version only.
loops = {
    ("bots", "mode"): ["pause", "resume"],
    ("bots", "action"): ["run", "replay"],
    ("conversation", "action"): ["pause", "resume", "handoff"],
    ("project-board", "action"): ["save", "remove", "link"],
    ("remote", "action"): ["reply", "retract"],
    ("server", "action"): ["undo", "recover", "confirm-kept"],
}
routes = defaultdict(dict)


def index(file, source):
    module = Path(file).stem
    constants = dict(re.findall(r"const (route|path|toggleRoute)\s*=\s*'(/api/[^']+)'", source))

    def add(position, target, method, path):
        assert re.fullmatch(r"/api/[-a-zA-Z0-9:/]+", path), path
        audience = "PWA" if target == "remote" or (module == "remote" and target == "app") else "PC"
        key = (method.upper(), path)
        assert key not in routes[audience], key
        routes[audience][key] = (file, source[:position].count("\n") + 1)

    # Fastify calls with a literal or a module-local prefix. Omit static resources.
    for match in re.finditer(r"\b(app|pc|remote)\??\.(get|post|put|patch|delete)\(\s*([^,\n]+),", source):
        target, method, expr = match.groups()
        var, _, suffix = (s.strip() for s in expr.partition("+"))
        if var == "path" and module == "server":
            for path in ("/api/events", "/api/runs/:id/events"):
                add(match.start(), target, method, path)
            continue
        prefix = constants.get(var, var.strip("'"))
        if not prefix.startswith("/api/"):
            assert module in ("pc-controls", "remote", "bot-events") or prefix.startswith("/"), (module, expr)
            continue
        if module == "bots" and suffix == "path":
            for sub in re.finditer(r"^ *pc\('([^']+)'", source, flags=re.M):
                add(sub.start(), target, method, prefix + sub[1])
            parts = ["reply", "retract"]
        elif suffix.startswith("("):
            parts = re.findall(r"'([^']+)'", suffix)
            assert len(parts) == 2
        elif not suffix or suffix.startswith("'"):
            parts = [suffix.strip("'")]
        else:
            parts = loops[module, suffix]
        for part in parts:
            add(match.start(), target, method, prefix + part)

    for match in re.finditer(r"app\.route\(\{(.*?)\n\s*\}\)", source, flags=re.S):
        url = re.search(r"url:\s*([^,]+)", match[1])[1]
        methods = re.search(r"method:\s*\[(.*?)\]", match[1])[1]
        for method in re.findall(r"'([A-Z]+)'", methods):
            add(match.start(), "app", method, constants.get(url, url.strip("'")))


def report():
    routes.clear()
    paths = git("grep", "-l", "-E", r"(app|pc|remote)\??\.(get|post|put|patch|delete|route)\(", BASE, "--", "daemon/*.ts")
    for blob in paths.splitlines():
        index(blob.split(":", 1)[1], git("show", blob))
    rows = ["# v1.0.0 PC·모바일 API 등록 위치", "",
            f"기준 `{BASE}`. 저장소 루트에서 `python migration/m0/inventory/routes.py`로 재생성한다.",
            "정적 파일·외부 공급자 호출·자동 HEAD 응답과 /api 외부의 UI 교환·웹훅은 제외한다. 동적 경로의 변수는 한 항목으로 센다.",
            "서버 등록 위치이며 실제 노출 여부는 에디션·인증·공유 범위·상태에 따라 달라진다. [화면별 계약](../surfaces.md)을 함께 본다.", ""]
    for audience in ["PC", "PWA"]:
        table = routes[audience]
        rows += [f"## {audience} · 메서드와 경로 {len(table)}쌍", "",
                 "| 메서드 | API | 등록 위치 |", "|---|---|---|"]
        for (method, path), (file, line) in sorted(table.items(), key=lambda x: x[0][::-1]):
            rows.append(f"| {method} | `{path}` | [{file} L{line}](../../../{file}#L{line}) |")
        print(audience, len(table))
        rows.append("")
    return "\n".join(rows)


if __name__ == "__main__":
    (HERE / "routes.md").write_bytes(report().encode("utf-8"))
