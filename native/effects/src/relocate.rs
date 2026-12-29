//! Same-volume, handle-based rename with an exact manifest. No replacement,
//! fallback copy, recursive delete or unapproved child is permitted.
#![forbid(unsafe_code)]
use super::{
    ASSET, CHANGED, FAILED, INVALID, Outcome, sys,
    wire::{Input, check},
};
use dd_owner::ntfs;
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{self, Write},
    path::Path,
};

struct Member {
    directory: bool,
    identity: String,
    metadata: String,
}
struct Manifest {
    members: BTreeMap<String, Member>,
    publish: bool,
    bytes: u64,
}

impl Manifest {
    fn collect(input: &mut Input, source: &str, publish: bool) -> Outcome<Self> {
        let mut members = BTreeMap::new();
        let prefix = format!("{source}{}", std::path::MAIN_SEPARATOR);
        for _ in 0..input.count(256)? {
            let name = input.path()?;
            check(name == source || name.starts_with(&prefix), INVALID)?;
            let directory = match input.line(1)?.as_str() {
                "D" => true,
                "F" => false,
                _ => return Err(INVALID),
            };
            let record = Member {
                directory,
                identity: input.line(240)?,
                metadata: input.line(160)?,
            };
            check(members.insert(name, record).is_none(), INVALID)?;
        }
        Ok(Self {
            members,
            publish,
            bytes: 0,
        })
    }
    fn visit(&mut self, path: &str, file: &File) -> Outcome<()> {
        let expected = self.members.remove(path).ok_or(CHANGED)?;
        if !expected.directory {
            self.bytes += file.metadata().map_err(sys::io_err)?.len();
            check(self.bytes <= 32 * 1024 * 1024, INVALID)?;
            let (id, meta) = ntfs::inspect(file, "-", ASSET)?;
            check(
                id == format!("-:{}", expected.identity) && meta == expected.metadata,
                CHANGED,
            )?;
            return ntfs::streams(path);
        }
        let (id, meta) = ntfs::directory(file)?;
        check(id == expected.identity, CHANGED)?;
        if self.publish {
            check(meta == expected.metadata, CHANGED)?
        } else {
            writeln!(io::stdout(), "{path}|{meta}").map_err(|_| FAILED)?
        }
        for entry in fs::read_dir(path).map_err(sys::io_err)? {
            let entry = entry.map_err(sys::io_err)?.path();
            let name = entry.to_str().ok_or(INVALID)?;
            check(self.members.contains_key(name), CHANGED)?;
            let child = sys::current(name, false, true)?.ok_or(CHANGED)?;
            self.visit(name, &child)?;
        }
        Ok(())
    }
}

pub(crate) fn run(input: &mut Input, publish: bool) -> Outcome<()> {
    let from = input.path()?;
    let to = input.path()?;
    let (a, _from) = ntfs::pin_parent(&from)?;
    let (b, _to) = ntfs::pin_parent(&to)?;
    check(
        a == input.line(64)? && b == input.line(64)? && a.split(':').next() == b.split(':').next(),
        CHANGED,
    )?;
    check(
        ntfs::protection(&sys::parent(&from)?)? == ntfs::protection(&sys::parent(&to)?)?,
        INVALID,
    )?;
    let mut manifest = Manifest::collect(input, &from, publish)?;
    let source = sys::current(&from, true, true)?.ok_or(CHANGED)?;
    let exact = Path::new(&from);
    let dir = fs::read_dir(exact.parent().ok_or(INVALID)?).map_err(sys::io_err)?;
    check(
        dir.filter_map(Result::ok)
            .any(|e| e.path().as_os_str() == exact.as_os_str()),
        CHANGED,
    )?;
    manifest.visit(&from, &source)?;
    check(manifest.members.is_empty(), CHANGED)?;
    check(sys::current(&to, false, true)?.is_none(), CHANGED)?;
    if publish {
        sys::rename(&source, &to)?
    }
    Ok(())
}
