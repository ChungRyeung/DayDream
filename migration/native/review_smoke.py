"""Synthetic selected-file review, correction, cumulative notes and Undo in a disposable profile."""
import json


def exercise_review(cli, root, raw, status, require):
    folder = root / "review"
    folder.mkdir()
    left, right, moved = [folder / file for file in ("early.txt", "late.txt", "moved.txt")]
    left.write_bytes(b"early\r\n")
    right.write_bytes(b"late\n")
    graph = json.loads(raw)
    graph["nodes"][1]["config"].update(dir=str(folder), files=[p.name for p in (left, right, moved)], tests=[])
    graph["nodes"][3]["config"]["requireTest"] = False
    run = cli("run", "-", stdin=json.dumps(graph))

    def review(action, *args, **kw):
        return cli("review", action, run, *args, **kw)

    def stamp(action="changes", *args):
        return review(action, *args).splitlines()[0]

    def act(op, node, *args):
        _, steps = status(run, "ready")
        return cli(op, run, node, *args, steps[node][1])

    _, steps = status(run, "ready")
    writer = steps["code"][1]
    bookmark = cli("review", "projects", "folder", str(folder)).split("\t")[0]
    pinned = cli("review", "projects", "pin", run, "code").split("\t")[0]
    require(cli("review", "projects", "get", pinned).endswith(run+"\tcode"), "lost saved role")
    cli("review", "projects", "forget", bookmark, reject="SHORTCUT_EXPIRED")
    cli("review", "projects", "forget", pinned)
    require(str(folder) not in cli("review", "projects"), "removed shortcut still visible")
    initial = stamp("files", "code")
    review("stage", "code", writer, initial, "move", left.name, moved.name)
    review("stage", "code", writer, initial, "remove", right.name, reject="STALE_CONFIRMATION")
    review("stage", "code", writer, stamp("files", "code"), "remove", right.name)
    require(left.is_file() and right.is_file() and not moved.exists(), "staging wrote the project")
    act("complete", "code", "staged")
    act("complete", "verify", "inspect all")
    old, _ = status(run, "review")
    key = stamp()
    require("+early" in review("diff", key, moved.name), "missing move")
    pair = (left.name, moved.name)
    paths = "\n".join(pair)
    incomplete = "출발·도착 경로를 함께 선택"
    for name in pair:
        require(set(review("linked", key, name).splitlines()) == set(pair), "missing move link")
        review("select", key, name, reject=incomplete)
    require(stamp() == key, "rejected selection changed the review")
    point = review("select", key, paths)
    require(point in cli("session", "points", run), "partial checkpoint missing")
    review("select", key, paths, reject="STALE_REVIEW")
    act("complete", "verify", "inspect subset")
    cli("apply", run, old, reject="CONFIRMATION_REQUIRED")
    review("revise", stamp(), "code", "also update late")
    require("also update late" in act("task", "code"), "lost correction request")
    act("edit", "code", right.name, "updated")
    act("complete", "code", "corrected")
    act("complete", "verify", "inspected")
    approved, _ = status(run, "review")
    cli("apply", run, approved)
    require(not left.exists() and moved.read_bytes() == b"early\r\n" and right.read_bytes() == b"updated",
            "wrong scoped publication")
    require(run in review("list"), "project history missing")
    note = stamp("series", run)
    review("note", run, note, "checked", "checked the selected changes")
    review("note", run, note, "checked", "stale", reject="STALE_REVIEW")
    require("checked the selected changes" in review("series", run), "lost private review note")
    require(str(folder) in review("backup"), "missing backup")
    dest = root / "export"
    review("export", str(dest))
    stored = json.loads((dest / "DayDream-backup.json").read_text(encoding="utf-8"))
    require(dict(stored["originals"])[right.name] == "late\n", "backup bytes differ")
    scope = stamp()
    for name in pair:
        review("undo", scope, name, reject=incomplete)
    require(stamp() == scope and not left.exists() and moved.read_bytes() == b"early\r\n",
            "rejected Undo changed the move")
    review("undo", scope, paths)
    partial, _ = status(run, "applied")
    require(partial != approved and not moved.exists() and left.read_bytes() == b"early\r\n"
            and right.read_bytes() == b"updated", "wrong paired partial Undo")
    review("undo", scope, right.name, reject="STALE_REVIEW")
    cli("undo", run, approved, reject="CONFIRMATION_REQUIRED")
    cli("undo", run, partial)
    status(run, "undone")
    require(not moved.exists() and left.read_bytes() == b"early\r\n" and right.read_bytes() == b"late\n",
            "wrong remaining Undo")
    print("\nPASS staged moves, paired partial approval, correction, notes, backup and paired Undo")
