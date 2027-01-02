//! Explicit desktop file operations, independent of model-visible text copies.
//! A receipt and its backup commit in the same NTFS transaction as the change.
use super::super::{stage, temporary};
use super::*;
use crate::{ASSET, sys::Transaction};
use std::io::{Read, Seek};

const BAD: &str = "INVALID_FILE_OPERATION";
const FORMAT: &str = "UNSUPPORTED_ASSET";
const LIMIT: &str = "FILE_OPERATION_LIMIT";
const MOVE: &str = "move";
const COPY: &str = "binary";
const DELETE: &str = "remove";
const MKDIR: &str = "mkdir";

fn relative(raw: &str) -> Result<String> {
    let p = valid_path(raw)?;
    require(
        p.len() <= 512
            && !p
                .chars()
                .any(|c| matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
            && !p.split(std::path::MAIN_SEPARATOR).any(|s| {
                s.starts_with('.')
                    || s.trim() != s
                    || [
                        "secret",
                        "passwd",
                        "password",
                        "token",
                        "credential",
                        "privatekey",
                        "keyfile",
                        ".sqlite",
                        ".bak",
                        ".ovpn",
                        ".rdp",
                    ]
                    .iter()
                    .any(|word| s.to_ascii_lowercase().contains(word))
                    || matches!(
                        s.to_ascii_lowercase().as_str(),
                        "appdata"
                            | "windows"
                            | "system32"
                            | "programdata"
                            | "system volume information"
                            | "recovery"
                            | "secrets"
                            | "secret"
                            | "credentials"
                            | "desktop.ini"
                            | "ntuser.dat"
                    )
            }),
        UNSAFE,
    )?;
    Ok(p)
}
fn extension(path: &Path) -> String {
    path.extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
}
fn binary(path: &Path, b: &[u8]) -> Result<()> {
    let tag = |code: &[u8]| b.starts_with(code);
    let riff = |code: &[u8]| tag(b"RIFF") && b.get(8..12) == Some(code);
    let ok = match extension(path).as_str() {
        "png" => tag(b"\x89PNG\r\n\x1a\n"),
        "jpg" | "jpeg" => tag(b"\xff\xd8\xff"),
        "gif" => tag(b"GIF87a") || tag(b"GIF89a"),
        "ico" => tag(b"\0\0\x01\0"),
        "bmp" => tag(b"BM"),
        "webp" => riff(b"WEBP"),
        "wav" => riff(b"WAVE"),
        "woff" => tag(b"wOFF"),
        "woff2" => tag(b"wOF2"),
        "bin" => {
            b.contains(&0)
                && ![
                    &b"MZ"[..],
                    b"PK",
                    b"\x7fELF",
                    b"\xfe\xed\xfa",
                    b"\xcf\xfa\xed\xfe",
                    b"#!",
                ]
                .iter()
                .any(|magic| tag(magic))
        }
        _ => false,
    };
    require(ok, FORMAT)
}
// Require exact spelling even on case-insensitive volumes. For a new
// destination compare its parent, not the nonexistent final component.
fn exact(path: &Path) -> Result<()> {
    let resolved = fs::canonicalize(path).map_err(|_| CONFLICT)?;
    #[cfg(target_os = "linux")]
    {
        require(name(&resolved)? == name(path)?, "CHECK_PATH_CASE")
    }
    #[cfg(windows)]
    require(
        name(&resolved)?.strip_prefix(r"\\?\") == Some(name(path)?),
        "CHECK_PATH_CASE",
    )
}
fn snapshot(file: &mut File, path: &Path, parent: &str) -> Result<Snapshot> {
    let (id, attrs) = ntfs::inspect(file, parent, ASSET).map_err(commit::map)?;
    ntfs::streams(name(path)?).map_err(commit::map)?;
    file.rewind().map_err(|_| IO)?;
    let mut bytes = vec![];
    file.take(ASSET as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| IO)?;
    require(id.ends_with(&hash(&bytes)?), CONFLICT)?;
    Ok(Snapshot { id, attrs, bytes })
}
fn read_asset(path: &Path, parent: &str) -> Result<Snapshot> {
    let Some(mut file) = sys::current(name(path)?, false, false).map_err(commit::map)? else {
        return Ok(Snapshot {
            id: format!("{parent}:absent"),
            attrs: "-".into(),
            bytes: vec![],
        });
    };
    exact(path)?;
    let value = snapshot(&mut file, path, parent)?;
    binary(path, &value.bytes)?;
    Ok(value)
}
#[derive(Default)]
struct Tree {
    count: usize,
    bytes: usize,
    report: String,
    manifest: String,
}
impl Tree {
    fn scan(
        &mut self,
        path: &Path,
        tail: &str,
        file: &mut File,
        secret: fn(&str) -> bool,
    ) -> Result<()> {
        self.count += 1;
        require(!secret(tail), "SECRET_DETECTED")?;
        require(self.count <= 256 && tail.len() <= 512, LIMIT)?;
        let is_dir = file.metadata().map_err(|_| IO)?.is_dir();
        if !is_dir {
            let snap = snapshot(file, path, "-")?;
            require(
                !secret(&String::from_utf8_lossy(&snap.bytes)),
                "SECRET_DETECTED",
            )?;
            self.bytes += snap.bytes.len();
            require(self.bytes <= 32 * 1024 * 1024, LIMIT)?;
            if std::str::from_utf8(&snap.bytes).is_err() || snap.bytes.contains(&0) {
                binary(path, &snap.bytes)?;
            }
            self.manifest
                .push_str(&format!("F\t{tail}\t{}\t{}\n", snap.id, snap.attrs));
            self.report.push_str(&format!(
                "{}\t{} B · {}\n",
                if tail.is_empty() {
                    "원본 파일"
                } else {
                    tail
                },
                snap.bytes.len(),
                hash(&snap.bytes)?
            ));
            return Ok(());
        }
        let (id, attrs) = ntfs::directory(file).map_err(commit::map)?;
        self.manifest
            .push_str(&format!("D\t{tail}\t{id}\t{attrs}\n"));
        self.report.push_str(&format!(
            "{}\\\n",
            if tail.is_empty() {
                "원본 폴더"
            } else {
                tail
            }
        ));
        let mut children = vec![];
        for entry in fs::read_dir(path).map_err(|_| IO)? {
            let child = entry
                .map_err(|_| IO)?
                .file_name()
                .into_string()
                .map_err(|_| UNSAFE)?;
            require(self.count + children.len() < 256, LIMIT)?;
            children.push(child);
        }
        children.sort();
        for part in children {
            let entry = path.join(&part);
            let sub = if tail.is_empty() {
                relative(&part)?
            } else {
                relative(&format!("{tail}/{part}"))?
            };
            let mut handle = sys::current(name(&entry)?, false, true)
                .map_err(commit::map)?
                .ok_or(CONFLICT)?;
            self.scan(&entry, &sub, &mut handle, secret)?;
        }
        Ok(())
    }
    fn inspect(path: &Path, tx: Option<&Transaction>, secret: fn(&str) -> bool) -> Result<Self> {
        let mut file = if let Some(tx) = tx {
            tx.moving(name(path)?).map_err(commit::map)?
        } else {
            sys::current(name(path)?, false, true)
                .map_err(commit::map)?
                .ok_or(CONFLICT)?
        };
        let mut tree = Self::default();
        tree.scan(path, "", &mut file, secret)?;
        exact(path)?;
        Ok(tree)
    }
}
struct Plan {
    kind: String,
    from: String,
    to: String,
    proof: String,
    summary: String,
    previous: Snapshot,
    candidate: Snapshot,
    pins: Vec<File>,
}
fn describe(value: &Snapshot) -> Result<String> {
    Ok(if value.exists() {
        format!("{} B · {}", value.bytes.len(), hash(&value.bytes)?)
    } else {
        "없음".into()
    })
}
fn new_directories(root: &Path, target: &str) -> Result<Plan> {
    let to = relative(target)?;
    let mut partial = PathBuf::new();
    for component in to.split(std::path::MAIN_SEPARATOR) {
        partial.push(component);
        let path = root.join(&partial);
        let (parent, pins) = ntfs::pin_parent(name(&path)?).map_err(commit::map)?;
        exact(path.parent().ok_or(UNSAFE)?)?;
        if let Some(existing) = sys::current(name(&path)?, false, true).map_err(commit::map)? {
            ntfs::directory(&existing).map_err(commit::map)?;
            continue;
        }
        let from = name(&partial)?.to_owned();
        let n = Path::new(&to).components().count() - partial.components().count() + 1;
        require(n <= 16, LIMIT)?;
        let empty = Snapshot {
            id: String::new(),
            attrs: "-".into(),
            bytes: vec![],
        };
        return Ok(Plan {
            kind: MKDIR.into(),
            proof: parent,
            summary: format!(
                "새 폴더 {n}개\n첫 새 경로  {from}\n최종 경로  {to}\nUndo는 생성한 폴더가 모두 비었을 때만 가능합니다."
            ),
            from,
            to,
            pins,
            previous: empty.clone(),
            candidate: empty,
        });
    }
    Err("DESTINATION_EXISTS".into())
}
/// The receipt binds every created directory and the existing parent. Remove
/// from the leaves up within the transaction. Any new content aborts the lot.
fn directories(
    tx: &Transaction,
    root: &Path,
    first: &str,
    last: &str,
    undo: Option<&str>,
    pins: &mut Vec<File>,
) -> Result<String> {
    let mut paths = vec![root.join(first)];
    let suffix = Path::new(last).strip_prefix(first).map_err(|_| DAMAGED)?;
    let mut path = paths[0].clone();
    for child in suffix.components() {
        path.push(child);
        paths.push(path.clone());
    }
    require(paths.len() <= 16, LIMIT)?;
    let (mut proof, parents) = ntfs::pin_parent(name(&paths[0])?).map_err(commit::map)?;
    pins.extend(parents);
    let mut inherited = None;
    #[cfg(target_os = "linux")]
    let mut batch = tx
        .directories(&paths, undo.is_none())
        .map_err(commit::map)?
        .into_iter();
    for p in &paths {
        #[cfg(windows)]
        if undo.is_none() {
            tx.empty_directory(name(p)?, true).map_err(commit::map)?
        }
        #[cfg(windows)]
        let file = tx.moving(name(p)?).map_err(commit::map)?;
        #[cfg(target_os = "linux")]
        let file = batch.next().ok_or(DAMAGED)?;
        let (id, attrs) = ntfs::directory(&file).map_err(commit::map)?;
        if undo.is_some() {
            exact(p)?;
        }
        // NTFS applies inherited ACLs to newly-created descendants at commit.
        // Bind each descendant to the root ACL, then check actual ACLs on undo.
        let (metadata, acl) = attrs.rsplit_once(':').ok_or(DAMAGED)?;
        let expected = inherited.get_or_insert_with(|| acl.to_owned());
        if undo.is_some() {
            require(acl == expected, CONFLICT)?;
        }
        proof.push_str(&format!("\t{id}\t{metadata}:{expected}"));
    }
    let seal = hash(proof.as_bytes())?;
    if let Some(expected) = undo {
        require(seal == expected, CONFLICT)?;
        #[cfg(windows)]
        for p in paths.iter().rev() {
            tx.empty_directory(name(p)?, false)
                .map_err(|_| "FOLDER_CHANGED_OR_NOT_EMPTY")?;
        }
    }
    Ok(seal)
}
fn plan(
    root: &Path,
    kind: &str,
    from: &str,
    to: &str,
    tx: Option<&Transaction>,
    secret: fn(&str) -> bool,
) -> Result<Plan> {
    require(!secret(from) && !secret(to), "SECRET_DETECTED")?;
    if kind == MKDIR {
        require(from.is_empty(), BAD)?;
        return new_directories(root, to);
    }
    require(matches!(kind, MOVE | COPY | DELETE), BAD)?;
    let from = relative(from)?;
    let to = if kind == DELETE {
        require(to.is_empty(), BAD)?;
        from.clone()
    } else {
        relative(to)?
    };
    let src = root.join(&from);
    let dst = root.join(&to);
    let (a, mut pins) = ntfs::pin_parent(name(&src)?).map_err(commit::map)?;
    let (b, other) = ntfs::pin_parent(name(&dst)?).map_err(commit::map)?;
    pins.extend(other);
    exact(dst.parent().ok_or(UNSAFE)?)?;
    let mut previous = Snapshot {
        id: String::new(),
        attrs: "-".into(),
        bytes: vec![],
    };
    let mut candidate = previous.clone();
    let (proof, summary) = if kind == MOVE {
        let same = from.eq_ignore_ascii_case(&to);
        require(from != to && (!same || src.parent() == dst.parent()), BAD)?;
        require(
            !Path::new(&to.to_lowercase()).starts_with(from.to_lowercase()) || same,
            BAD,
        )?;
        if !same || cfg!(target_os = "linux") {
            require(
                sys::current(name(&dst)?, false, true)
                    .map_err(commit::map)?
                    .is_none(),
                "DESTINATION_EXISTS",
            )?
        }
        let acl = |p: &Path| {
            ntfs::protection(&sys::parent(name(p)?).map_err(commit::map)?).map_err(commit::map)
        };
        let access = acl(&src)?;
        require(access == acl(&dst)?, "PARENT_ACL_MISMATCH")?;
        let tree = Tree::inspect(&src, tx, secret)?;
        if tree.manifest.starts_with("F\t") {
            require(extension(&src) == extension(&dst), BAD)?
        }
        let evidence = hash(tree.manifest.as_bytes())?;
        (
            format!("{access}:{evidence}"),
            format!(
                "{}  →  {}\n항목 {}개 · {} B\n{}",
                from, to, tree.count, tree.bytes, tree.report
            ),
        )
    } else {
        previous = read_asset(&dst, &b)?;
        if kind == COPY {
            require(
                extension(&src) == extension(&dst) && !from.eq_ignore_ascii_case(&to),
                FORMAT,
            )?;
            candidate = read_asset(&src, &a)?;
            require(candidate.exists(), "SOURCE_MISSING")?;
        }
        require(!candidate.same_content(&previous), "NO_CHANGES")?;
        for item in [&candidate, &previous] {
            require(
                !secret(&String::from_utf8_lossy(&item.bytes)),
                "SECRET_DETECTED",
            )?;
        }
        let source = if kind == DELETE {
            "삭제".to_owned()
        } else {
            format!("후보 {from} · 후보 파일 유지")
        };
        (
            format!(
                "{}:{}:{}:{}",
                candidate.id, candidate.attrs, previous.id, previous.attrs
            ),
            format!(
                "{source}\n대상 {to}\n변경 전  {}\n변경 후  {}",
                describe(&previous)?,
                describe(&candidate)?
            ),
        )
    };
    Ok(Plan {
        kind: kind.into(),
        from,
        to,
        proof: format!("{a}\t{b}\t{proof}"),
        summary,
        previous,
        candidate,
        pins,
    })
}

fn publish(tx: &Transaction, p: &Path, data: &[u8]) -> Result<()> {
    let target = name(p)?;
    let tmp = temporary(target).map_err(commit::map)?;
    let (parent, _pins) = ntfs::pin_parent(target).map_err(commit::map)?;
    let (id, _) = stage(tx, &tmp, &parent, data, "-", ASSET).map_err(commit::map)?;
    require(id.ends_with(&hash(data)?), DAMAGED)?;
    tx.move_staged(target, Some(&tmp), false)
        .map_err(commit::map)
}
fn key(s: &str) -> Result<&str> {
    require(
        s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()),
        BAD,
    )?;
    Ok(s)
}
struct Desk<'a> {
    secret: fn(&str) -> bool,
    root: &'a Path,
    log: PathBuf,
    project: String,
    binding: String,
}
struct Receipt {
    scope: String,
    kind: String,
    from: String,
    to: String,
    prior: Snapshot,
    post: String,
    report: String,
    seal: String,
    undone: bool,
}
impl Desk<'_> {
    fn ticket(&self, p: &Plan, id: &str) -> Result<String> {
        let text = format!(
            "{}\t{}\t{}\t{}\t{}\t{}\t{}",
            self.binding, id, p.kind, p.from, p.to, p.proof, p.summary
        );
        Ok(format!("{id}{}", hash(text.as_bytes())?))
    }
    fn relocate(&self, tx: &Transaction, p: &Plan) -> Result<()> {
        let source = self.root.join(&p.from);
        let dest = self.root.join(&p.to);
        let mut path = name(&source)?.to_owned();
        if cfg!(windows) && p.from.eq_ignore_ascii_case(&p.to) {
            let tmp = temporary(&path).map_err(commit::map)?;
            tx.move_staged(&tmp, Some(&path), false)
                .map_err(commit::map)?;
            path = tmp;
        }
        tx.move_staged(name(&dest)?, Some(&path), false)
            .map_err(commit::map)
    }
    fn apply(&self, kind: &str, from: &str, to: &str, ticket: &str) -> Result<String> {
        let id = key(ticket.get(..32).ok_or(BAD)?)?;
        let receipt = self.log.join(format!("{id}.dd"));
        require(!plain(&receipt)?, "APPROVAL_CONSUMED")?;
        let tx = Transaction::new().map_err(commit::map)?;
        #[cfg(target_os = "linux")]
        tx.bind(self.root, &self.log).map_err(commit::map)?;
        let mut p = plan(self.root, kind, from, to, Some(&tx), self.secret)?;
        require(self.ticket(&p, id)? == ticket, STALE)?;
        let post = if kind == MKDIR {
            directories(&tx, self.root, &p.from, &p.to, None, &mut p.pins)?
        } else if kind == MOVE {
            self.relocate(&tx, &p)?;
            let [a, b, seal] = p.proof.split('\t').collect::<Vec<_>>()[..] else {
                return Err(BAD.into());
            };
            format!("{b}\t{a}\t{seal}")
        } else {
            if p.previous.exists() {
                publish(&tx, &self.log.join(format!("{id}.bin")), &p.previous.bytes)?;
            }
            let image = commit::replace_bounded(
                &tx,
                &self.root.join(&p.to),
                &p.previous,
                &p.candidate,
                false,
                &mut p.pins,
                ASSET,
            )?;
            format!("{}\t{}", image.id, image.attrs)
        };
        let record = format!(
            "{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}",
            self.project,
            self.binding,
            p.kind,
            p.from,
            p.to,
            p.previous.id,
            p.previous.attrs,
            post,
            p.summary
        );
        let seal = hash(format!("{id}\n{record}").as_bytes())?;
        publish(&tx, &receipt, format!("{seal}\n{record}").as_bytes())?;
        tx.commit().map_err(|_| RECOVERY)?;
        Ok(id.into())
    }
    fn receipt(&self, id: &str) -> Result<Receipt> {
        let id = key(id)?;
        let raw = read_record(&self.log.join(format!("{id}.dd")))?;
        let content = std::str::from_utf8(&raw).map_err(|_| DAMAGED)?;
        let (seal, record) = content.split_once('\n').ok_or(DAMAGED)?;
        require(hash(format!("{id}\n{record}").as_bytes())? == seal, DAMAGED)?;
        let parts = record.splitn(9, '\n').collect::<Vec<_>>();
        let [project, scope, kind, from, to, old, attrs, post, report] = parts[..] else {
            return Err(DAMAGED.into());
        };
        require(
            project == self.project && matches!(kind, COPY | DELETE | MOVE | MKDIR),
            DAMAGED,
        )?;
        let mark = self.log.join(format!("{id}.undo"));
        let undone = plain(&mark)?;
        if undone {
            require(read_record(&mark)? == seal.as_bytes(), DAMAGED)?;
        }
        Ok(Receipt {
            scope: scope.into(),
            kind: kind.into(),
            from: relative(from)?,
            to: relative(to)?,
            prior: Snapshot {
                id: old.into(),
                attrs: attrs.into(),
                bytes: vec![],
            },
            post: post.into(),
            report: report.into(),
            seal: seal.into(),
            undone,
        })
    }
    fn undo(&self, id: &str, ticket: &str) -> Result<String> {
        let mut r = self.receipt(id)?;
        require(
            !r.undone && ticket == r.seal && self.binding == r.scope,
            STALE,
        )?;
        let tx = Transaction::new().map_err(commit::map)?;
        #[cfg(target_os = "linux")]
        tx.bind(self.root, &self.log).map_err(commit::map)?;
        let mut pins = vec![];
        if r.kind == MKDIR {
            directories(&tx, self.root, &r.from, &r.to, Some(&r.post), &mut pins)?;
        } else if r.kind == MOVE {
            let p = plan(self.root, MOVE, &r.to, &r.from, Some(&tx), self.secret)?;
            require(p.proof == r.post, CONFLICT)?;
            self.relocate(&tx, &p)?;
            pins.extend(p.pins);
        } else {
            let dst = self.root.join(&r.to);
            let (parent, handles) = ntfs::pin_parent(name(&dst)?).map_err(commit::map)?;
            pins.extend(handles);
            exact(dst.parent().ok_or(UNSAFE)?)?;
            let actual = read_asset(&dst, &parent)?;
            require(
                r.post == format!("{}\t{}", actual.id, actual.attrs),
                CONFLICT,
            )?;
            if r.prior.exists() {
                let backup = self.log.join(format!("{id}.bin"));
                let mut file = sys::current(name(&backup)?, false, false)
                    .map_err(commit::map)?
                    .ok_or(DAMAGED)?;
                r.prior.bytes = snapshot(&mut file, &backup, "-")?.bytes;
                require(r.prior.id.ends_with(&hash(&r.prior.bytes)?), DAMAGED)?;
                binary(&dst, &r.prior.bytes)?;
            }
            commit::replace_bounded(&tx, &dst, &actual, &r.prior, true, &mut pins, ASSET)?;
        }
        publish(&tx, &self.log.join(format!("{id}.undo")), ticket.as_bytes())?;
        tx.commit().map_err(|_| RECOVERY)?;
        Ok(id.into())
    }
    fn list(&self) -> Result<String> {
        let mut list = vec![];
        for row in fs::read_dir(&self.log).map_err(|_| IO)? {
            let row = row.map_err(|_| IO)?;
            let file = row.file_name().into_string().map_err(|_| DAMAGED)?;
            let Some(id) = file.strip_suffix(".dd") else {
                continue;
            };
            let result = self.receipt(id);
            let title = match result {
                Ok(r) => format!(
                    "{} · {} · {}",
                    if r.undone { "복원됨" } else { "적용됨" },
                    r.kind,
                    r.to
                ),
                Err(_) => "기록 확인 필요".into(),
            };
            list.push((
                row.metadata().map_err(|_| IO)?.modified().map_err(|_| IO)?,
                format!("{id}\t{title} · {}", id.get(..8).ok_or(DAMAGED)?),
            ));
        }
        list.sort_unstable_by(|a, b| b.cmp(a));
        Ok(list
            .into_iter()
            .take(256)
            .map(|(_, row)| row)
            .collect::<Vec<_>>()
            .join("\n"))
    }
}

/// Local PC command only. Every path in args is interpreted relative to
/// the explicit project. Neither the backup path nor raw bytes cross RPC.
pub fn project_files(
    root: &Path,
    profile: &Path,
    args: &[&str],
    secret: fn(&str) -> bool,
) -> Result<String> {
    let (root_id, _project) = folder(root)?;
    let (_, _home) = folder(profile)?;
    let base = name(profile)?.to_lowercase();
    let actual = name(root)?.to_lowercase();
    require(
        !Path::new(&actual).starts_with(&base) && !Path::new(&base).starts_with(&actual),
        UNSAFE,
    )?;
    let project = hash(format!("{root_id}\t{actual}").as_bytes())?;
    let log = profile.join(format!("files-{}", &project[..24]));
    if !log.try_exists().map_err(|_| IO)? {
        fs::create_dir(&log).map_err(|_| IO)?
    }
    let (log_id, _lock) = folder(&log)?;
    let _gate = guard(&log)?;
    let _lease = disk::lease()?;
    #[cfg(target_os = "linux")]
    sys::recover(root, &log).map_err(|_| RECOVERY)?;
    let (repo, _repo) = git(root)?;
    let binding = hash(format!("{project}\t{log_id}\t{repo}").as_bytes())?;
    let desk = Desk {
        secret,
        root,
        project,
        log,
        binding,
    };
    match args {
        ["plan", kind, from, to] => {
            let p = plan(root, kind, from, to, None, secret)?;
            let stamp = desk.ticket(&p, &sys::nonce().map_err(commit::map)?)?;
            Ok(format!("{stamp}\n{}", p.summary))
        }
        ["apply", kind, from, to, ticket] => desk.apply(kind, from, to, ticket),
        // Group recovery reuses the original operation identifier. A
        // receipt written before a crash must never result in a new copy.
        ["observe", kind, from, to, ticket] if *kind != MKDIR => {
            let id = key(ticket.get(..32).ok_or(BAD)?)?;
            if !plain(&desk.log.join(format!("{id}.dd")))? {
                let p = plan(root, kind, from, to, None, secret)?;
                require(desk.ticket(&p, id)? == *ticket, CONFLICT)?;
                return Ok("waiting".into());
            }
            let r = desk.receipt(id)?;
            require(
                r.scope == desk.binding
                    && *kind == r.kind
                    && relative(from)? == r.from
                    && (if *kind == DELETE {
                        to.is_empty()
                    } else {
                        relative(to)? == r.to
                    }),
                STALE,
            )?;
            if r.undone {
                return Ok("undone".into());
            }
            if r.kind == MOVE {
                let inverse = plan(root, MOVE, &r.to, &r.from, None, secret)?;
                require(inverse.proof == r.post, CONFLICT)?;
            } else {
                let dst = root.join(&r.to);
                let (parent, _pins) = ntfs::pin_parent(name(&dst)?).map_err(commit::map)?;
                let live = read_asset(&dst, &parent)?;
                require(r.post == format!("{}\t{}", live.id, live.attrs), CONFLICT)?;
            }
            Ok(format!("done\t{}", r.seal))
        }
        ["list"] => desk.list(),
        ["mapping", id] => {
            let receipt = desk.receipt(id)?;
            if receipt.kind != MOVE {
                return Ok(String::new());
            }
            require(receipt.scope == desk.binding, STALE)?;
            let (from, to) = if receipt.undone {
                (&receipt.to, &receipt.from)
            } else {
                (&receipt.from, &receipt.to)
            };
            let expected = if receipt.undone {
                let [b, a, seal] = receipt.post.split('\t').collect::<Vec<_>>()[..] else {
                    return Err(DAMAGED.into());
                };
                format!("{a}\t{b}\t{seal}")
            } else {
                receipt.post
            };
            let now = plan(root, MOVE, to, from, None, secret)?;
            require(now.proof == expected, CONFLICT)?;
            Ok(format!(
                "{}\t{}",
                from.replace('\\', "/"),
                to.replace('\\', "/")
            ))
        }
        ["inspect", id] => {
            let r = desk.receipt(id)?;
            Ok(format!(
                "{}\n{} · {} · {}\n{}",
                if r.undone { "-" } else { &r.seal },
                if r.undone { "복원됨" } else { "적용됨" },
                r.kind,
                id,
                r.report
            ))
        }
        ["undo", id, ticket] => desk.undo(id, ticket),
        _ => Err(BAD.into()),
    }
}
