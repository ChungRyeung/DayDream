//! Desktop-only review commands. Notes and receipt inspection grant no execution authority.
use super::*;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fmt::Write as _;
const STALE: &str = "STALE_REVIEW";
const LIMIT: &str = "REVIEW_TOO_LARGE";
const NO: &str = "REVIEW_COMMAND";
mod batch;
mod projects;
pub(super) use batch::guard as guard_batch;
mod lines;
mod retention;
#[cfg(test)]
mod tests;
type Change = (String, Option<String>, Option<String>);
fn digest(bytes: &[u8]) -> Result<String> {
    dd_owner::ntfs::digest(bytes).map_err(|_| "REVIEW_DIGEST".into())
}
fn scope(raw: &str) -> Result<Vec<String>> {
    let paths = raw
        .lines()
        .map(|s| s.replace('\\', "/"))
        .collect::<Vec<_>>();
    if paths.is_empty()
        || paths.len() > 48
        || paths
            .iter()
            .enumerate()
            .any(|(n, p)| p.is_empty() || paths[..n].contains(p))
    {
        return Err("INVALID_SELECTION".into());
    }
    Ok(paths)
}
fn delta((name, old, new): &Change) -> String {
    let from = if old.is_none() { "/dev/null" } else { name };
    let to = if new.is_none() { "/dev/null" } else { name };
    let mut text = format!("--- {from}\n+++ {to}\n");
    for (marker, image) in [('-', old), ('+', new)] {
        let Some(body) = image else { continue };
        for part in body.split_inclusive('\n') {
            text.push(marker);
            text.push_str(&part.replace('\r', "\\r"))
        }
        if !body.is_empty() && !body.ends_with('\n') {
            text.push_str("\n\\ No newline at end of file\n")
        }
    }
    text
}
fn changes(run: &Run) -> Result<(String, String, Vec<Change>)> {
    let (hash, rows) = run.workspace().review_images()?;
    let raw = serde_json::to_vec(&(
        run.key(),
        run.state(),
        run.checked(),
        &hash,
        run.review_details(),
    ))
    .map_err(|_| STALE)?;
    Ok((digest(&raw)?, hash, rows))
}
fn changes_view(run: &Run) -> Result<String> {
    let (stamp, _, rows) = changes(run)?;
    let mut text = stamp;
    for (path, before, after) in &rows {
        let op = if before.is_none() {
            "추가"
        } else if after.is_none() {
            "삭제"
        } else {
            "수정"
        };
        let size = |b: &Option<String>| b.as_ref().map(String::len).unwrap_or(0);
        let linked = run.move_set(std::slice::from_ref(path), &rows);
        let note = if linked.len() > 1 {
            " · 이동 묶음"
        } else {
            ""
        };
        write!(
            text,
            "\n{path}\t{op} · {} → {} B{note}",
            size(before),
            size(after)
        )
        .map_err(|_| LIMIT)?;
    }
    Ok(text)
}
fn stage_view(run: &Run, node: &str) -> Result<String> {
    let ws = run.node_workspace(node)?;
    let mut text = ws.preview()?.0;
    for (path, image) in ws.selected_images()? {
        let note = image.map_or("비어 있는 경로".to_string(), |b| {
            format!("{} B", b.len())
        });
        write!(text, "\n{path}\t{note}").map_err(|_| LIMIT)?;
    }
    Ok(text)
}
fn check_visible(r: &Run) -> Result<()> {
    let c = r.folder().join("context.json");
    if c.try_exists().map_err(|_| "CONTEXT_IO")?
        && read_json::<serde_json::Value>(&c)?["lifecycle"] == "deleted"
    {
        return Err("SESSION_DELETED".into());
    }
    Ok(())
}
#[derive(Serialize, Deserialize)]
struct Note {
    stamp: String,
    at: u64,
    verdict: String,
    body: String,
}
struct Series {
    path: PathBuf,
    key: String,
    stamp: String,
    notes: Vec<Note>,
    body: String,
}
impl Series {
    fn view(&self) -> String {
        let mut text = format!("{}\n{}", self.stamp, self.body);
        for note in self.notes.iter().rev() {
            text.push_str(&format!(
                "\n\n{} · {} · {}\n{}",
                note.at,
                note.verdict,
                if self.key == note.stamp {
                    "현재 변경"
                } else {
                    "이전 변경"
                },
                note.body
            ))
        }
        text
    }
}
fn export(base: &Path, r: &Run, target: &str) -> Result<String> {
    use std::path::Component;
    let dir = Path::new(target);
    let parent = dir.parent().ok_or("INVALID_EXPORT_PATH")?;
    if !dir.is_absolute()
        || target.starts_with('\\')
        || (cfg!(windows) && target.contains('/'))
        || (cfg!(unix) && target.contains(['\\', ':']))
        || dir
            .components()
            .any(|p| matches!(p, Component::ParentDir | Component::CurDir))
        || (cfg!(windows) && target.get(2..).is_none_or(|s| s.contains(':')))
        || !parent.is_dir()
        || dir.try_exists().map_err(|_| "INVALID_EXPORT_PATH")?
    {
        return Err("FRESH_LOCAL_FOLDER_REQUIRED".into());
    }
    let normalized = |s: &Path| PathBuf::from(s.to_string_lossy().to_lowercase());
    let _lock = dd_owner::ntfs::pin_parent(target).map_err(|_| "INVALID_EXPORT_PATH")?;
    let approved = fs::canonicalize(parent).map_err(|_| "INVALID_EXPORT_PATH")?;
    let resolved = crate::canonical_text(&approved).ok_or("INVALID_EXPORT_PATH")?;
    if !resolved.eq_ignore_ascii_case(parent.to_str().ok_or(NO)?)
        || [base, r.workspace().root()]
            .iter()
            .any(|p| normalized(dir).starts_with(normalized(p)))
    {
        return Err("PRIVATE_DESTINATION_REQUIRED".into());
    }
    let (_, _, key) = r.workspace().backup_info()?;
    let images = r.workspace().baseline_images()?;
    if images
        .iter()
        .any(|(_, body)| body.as_deref().is_some_and(dd_pty::looks_secret))
    {
        return Err("PRIVATE_RECORD".into());
    }
    let data = serde_json::to_vec_pretty(
        &serde_json::json!({"schema":1,"fingerprint":key,"originals":images}),
    )
    .map_err(|_| LIMIT)?;
    fs::create_dir(dir).map_err(|_| "EXPORT_DIRECTORY")?;
    let file = dir.join("DayDream-backup.json");
    let _pins =
        dd_owner::ntfs::pin_parent(file.to_str().ok_or(NO)?).map_err(|_| "INVALID_EXPORT_PATH")?;
    let mut out = fs::File::create_new(&file).map_err(|_| "EXPORT_FILE")?;
    out.write_all(&data)
        .and_then(|_| out.sync_all())
        .map_err(|_| "EXPORT_FILE")?;
    Ok(format!("{}  {}", digest(&data)?, file.display()))
}
impl Core {
    fn series(&self, owner: &Run, ids: &str) -> Result<Series> {
        let mut runs = vec![];
        for id in ids.split([',', '\n']).map(str::trim) {
            let r = self.runs.get(id).ok_or("RUN_NOT_FOUND")?;
            check_visible(r)?;
            if runs.len() >= 32
                || owner.workspace().root() != r.workspace().root()
                || runs.iter().any(|(_, k, _)| k == &id)
            {
                return Err("SERIES_SCOPE".into());
            }
            runs.push((r.created(), id, r));
        }
        runs.sort_by_key(|v| v.0);
        let names = runs
            .iter()
            .map(|(_, id, _)| *id)
            .collect::<Vec<_>>()
            .join(",");
        let path = self
            .dir
            .join(format!("series-{}.json", digest(names.as_bytes())?));
        let mut history = String::new();
        let mut stamps = String::new();
        let mut files = BTreeMap::<String, (Option<String>, Option<String>, usize)>::new();
        let mut conflicts = vec![];
        let mut continuous = true;
        for (created, id, r) in runs {
            let (stamp, _, rows) = changes(r)?;
            continuous &= r.state() == "applied" && r.workspace().pending_undo_digest()?.is_none();
            stamps.push_str(&stamp);
            writeln!(
                history,
                "\n{id} · {created} · {}\n{}",
                r.state(),
                r.review_details()
            )
            .map_err(|_| LIMIT)?;
            for (file, old, new) in rows {
                let entry = files
                    .entry(file.clone())
                    .or_insert((old.clone(), old.clone(), 0));
                if entry.1 != old && !conflicts.contains(&file) {
                    conflicts.push(file.clone())
                }
                entry.1 = new.clone();
                entry.2 += 1;
                history.push_str(&delta(&(file, old, new)));
                if history.len() > 790000 {
                    return Err(LIMIT.into());
                }
            }
        }
        if files.is_empty() {
            return Err("NO_PATCH".into());
        }
        let repeated = files
            .iter()
            .filter(|(_, r)| r.2 > 1)
            .map(|(n, _)| n.clone())
            .collect::<Vec<_>>();
        let mut body = format!(
            "저장 기록 · 현재 원본과 다를 수 있습니다.\n여러 번 변경된 파일  {}\n",
            repeated.join(", ")
        );
        if continuous && conflicts.is_empty() {
            body.push_str("\n처음과 마지막 버전 차이\n");
            for (file, (old, new, _)) in files {
                if old != new {
                    body.push_str(&delta(&(file, old, new)))
                }
            }
        } else if !conflicts.is_empty() {
            body.push_str(&format!("연결되지 않는 변경  {}\n", conflicts.join(", ")))
        } else {
            body.push_str("초안 또는 복원된 변경이 있어 실행별로 표시합니다.\n")
        }
        body.push_str(&history);
        if body.len() > 810000 {
            return Err(LIMIT.into());
        }
        if dd_pty::looks_secret(&body) {
            return Err("PRIVATE_RECORD".into());
        }
        let key = digest(stamps.as_bytes())?;
        let notes = if path.try_exists().map_err(|_| "NOTES_IO")? {
            read_json(&path)?
        } else {
            vec![]
        };
        let stamp = digest(&serde_json::to_vec(&(&names, &key, &notes)).map_err(|_| NO)?)?;
        Ok(Series {
            path,
            key,
            stamp,
            notes,
            body,
        })
    }
    pub(super) fn review_command(&mut self, fields: &[&str]) -> Result<String> {
        if let ["batch", folder, rest @ ..] = fields {
            return self.batch_command(&projects::folder(folder)?, rest);
        }
        self.review_scoped(fields, false)
    }
    fn review_scoped(&mut self, fields: &[&str], grouped: bool) -> Result<String> {
        if let ["backups", args @ ..] = fields {
            return self.backups(args);
        }
        if let ["projects", args @ ..] = fields {
            return self.projects(args);
        }
        if let ["fileset", folder, args @ ..] = fields {
            let canonical = projects::folder(folder)?;
            let root = Path::new(&canonical);
            if !grouped && matches!(args.first(), Some(&"apply" | &"undo")) {
                batch::guard(&self.dir, root)?;
            }
            let normalized = PathBuf::from(canonical.to_lowercase());
            let overlaps = |path: &Path| {
                let key = PathBuf::from(
                    path.to_string_lossy()
                        .trim_start_matches(r"\\?\")
                        .to_lowercase(),
                );
                normalized.starts_with(&key) || key.starts_with(&normalized)
            };
            if dd_pty::looks_secret(&canonical)
                || canonical
                    .split(std::path::MAIN_SEPARATOR)
                    .any(|s| s.starts_with('.'))
                || [
                    "SystemRoot",
                    "ProgramFiles",
                    "ProgramFiles(x86)",
                    "ProgramData",
                    "LOCALAPPDATA",
                    "APPDATA",
                    "AC_HOME",
                ]
                .iter()
                .filter_map(std::env::var_os)
                .filter(|s| !s.is_empty())
                .any(|path| overlaps(Path::new(&path)))
                || std::env::var(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
                    .is_ok_and(|home| Path::new(&home.to_lowercase()).starts_with(&normalized))
            {
                return Err("OVERLAPPING_WORKSPACE".into());
            }
            if matches!(args.first(), Some(&"apply" | &"undo"))
                && self.runs.iter().any(|(id, run)| {
                    (run.count() > 0 || self.ops.busy(id)) && overlaps(run.workspace().root())
                })
            {
                return Err("먼저 이 폴더에서 실행 중인 작업을 마치세요.".into());
            }
            crate::project_policy::file_operation(&self.dir, &canonical, args)?;
            project::guard_file_target(root, args)?;
            return dd_effects::transaction::project_files(
                root,
                &self.dir,
                args,
                dd_pty::looks_secret,
            );
        }
        let [op, id, args @ ..] = fields else {
            return Err(NO.into());
        };
        let r = self.runs.get(*id).ok_or("RUN_NOT_FOUND")?;
        check_visible(r)?;
        match (*op, args) {
            ("changes", []) => return changes_view(r),
            (op @ ("lines" | "line-state" | "annotate"), fields) => {
                return lines::command(r, op, fields);
            }
            ("required", [stamp, raw]) => {
                if changes(r)?.0 != *stamp {
                    return Err(STALE.into());
                }
                return r.selection_summary(None, &scope(raw)?);
            }
            ("linked", [stamp, file]) => {
                let (actual, _, rows) = changes(r)?;
                if actual != *stamp || !rows.iter().any(|(path, _, _)| path == file) {
                    return Err(STALE.into());
                }
                return Ok(r.move_set(&[file.to_string()], &rows).join("\n"));
            }
            ("files", [node]) => return stage_view(r, node),
            ("diff", [stamp, file]) => {
                let (actual, _, rows) = changes(r)?;
                if actual != *stamp {
                    return Err(STALE.into());
                }
                return Ok(delta(
                    rows.iter()
                        .find(|(path, _, _)| path == file)
                        .ok_or("NOT_CHANGED")?,
                ));
            }
            ("backup", []) => {
                let (count, size, key) = r.workspace().backup_info()?;
                return Ok(format!(
                    "{} · {}\n{}개 파일 · 원본 기록 {} B\n{}\n{}",
                    r.workspace().root().display(),
                    r.state(),
                    count,
                    size,
                    key,
                    r.review_details()
                ));
            }
            ("export", [target]) => return export(&self.dir, r, target),
            ("list", []) => {
                let mut rows = self
                    .runs
                    .iter()
                    .filter(|(_, a)| {
                        a.workspace().root() == r.workspace().root() && check_visible(a).is_ok()
                    })
                    .map(|(id, a)| (a.created(), a.line(id)))
                    .collect::<Vec<_>>();
                rows.sort_by_key(|x| std::cmp::Reverse(x.0));
                return Ok(rows.into_iter().map(|x| x.1).collect::<Vec<_>>().join("\n"));
            }
            ("series", [ids]) => return Ok(self.series(r, ids)?.view()),
            ("note", [ids, stamp, verdict, text]) => {
                let mut report = self.series(r, ids)?;
                if report.stamp != *stamp {
                    return Err(STALE.into());
                }
                if report.notes.len() >= 40
                    || !matches!(*verdict, "checked" | "changes_requested")
                    || text.trim().is_empty()
                    || text.len() > 1500
                    || text.contains('\0')
                    || dd_pty::looks_secret(text)
                {
                    return Err("REVIEW_NOTE".into());
                }
                report.notes.push(Note {
                    stamp: report.key,
                    at: epoch(),
                    verdict: verdict.to_string(),
                    body: text.trim().into(),
                });
                save(&report.path, &report.notes)?;
                return Ok("OK".into());
            }
            _ => {}
        }
        if self.ops.busy(id) {
            return Err("JOB_PENDING".into());
        }
        if matches!(*op, "undo" | "select" | "revise" | "stage") {
            batch::guard(&self.dir, r.workspace().root())?;
        }
        if *op != "undo" {
            r.policy_guard()?;
            sessions::require_open(r)?
        }
        if let ("move-plan", [node, attempt, stamp, from, to]) = (*op, args) {
            return Ok(r.move_plan(node, attempt, stamp, from, to)?.0);
        }
        if let ("stage", [node, attempt, stamp, action, paths @ ..]) = (*op, args) {
            self.runs
                .get_mut(*id)
                .ok_or("RUN_NOT_FOUND")?
                .review_stage(node, attempt, stamp, action, paths)?;
            return Ok("OK".into());
        }
        let [stamp, other @ ..] = args else {
            return Err(NO.into());
        };
        let (actual, hash, rows) = changes(r)?;
        if actual != *stamp {
            return Err(STALE.into());
        }
        match (*op, other) {
            ("select", [raw]) => {
                let paths = scope(raw)?;
                if r.state() != "review"
                    || paths.len() >= rows.len()
                    || paths
                        .iter()
                        .any(|p| !rows.iter().any(|(name, _, _)| name == p))
                {
                    return Err("INVALID_SELECTION".into());
                }
                r.require_moves(&paths, &rows)?;
                let point = self.session(&["checkpoint", id, "부분 선택 전 사본"])?;
                self.runs.get_mut(*id).ok_or(NO)?.select_changes(&paths)?;
                Ok(point)
            }
            ("undo", [paths]) => {
                self.runs
                    .get_mut(*id)
                    .ok_or(NO)?
                    .undo_group(&hash, &scope(paths)?)?;
                Ok("OK".into())
            }
            ("revise", [node, message]) => {
                self.runs.get_mut(*id).ok_or(NO)?.revise(node, message)?;
                Ok("OK".into())
            }
            _ => Err(NO.into()),
        }
    }
}
