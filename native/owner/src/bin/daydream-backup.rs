//! Private M7 backup endpoint. Never accepts a path or payload from argv.
//! Open exclusively on creation, flush, rewind and read back on the same handle.
#![forbid(unsafe_code)]

const LIMIT: usize = 8 * 1024 * 1024;
const INVALID: u8 = 34;
const NO_SPACE: u8 = 35;
const CHANGED: u8 = 32;

fn name(receipt: &str) -> Result<String, u8> {
    if receipt.len() != 36
        || !receipt.bytes().enumerate().all(|(i, c)| {
            if [8, 13, 18, 23].contains(&i) {
                c == b'-'
            } else {
                c.is_ascii_hexdigit()
            }
        })
    {
        return Err(INVALID);
    }
    Ok(format!("{receipt}.json"))
}

#[cfg(any(windows, target_os = "linux"))]
fn run() -> Result<(), u8> {
    use dd_owner::ntfs;
    #[cfg(windows)]
    use std::{fs::OpenOptions, os::windows::fs::OpenOptionsExt};
    use std::{
        io::{self, Read, Seek, Write},
        path::Path,
    };
    #[cfg(windows)]
    use windows::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
    let map = |e: io::Error| match e.raw_os_error() {
        #[cfg(windows)]
        Some(39 | 112 | 1816) => NO_SPACE,
        #[cfg(target_os = "linux")]
        Some(28 | 122) => NO_SPACE,
        _ => CHANGED,
    };
    let mut packet = Vec::new();
    io::stdin()
        .take((LIMIT + 32769) as u64)
        .read_to_end(&mut packet)
        .map_err(map)?;
    let at = packet
        .iter()
        .position(|c| *c == b'\n')
        .filter(|n| *n <= 32768)
        .ok_or(INVALID)?;
    let header = std::str::from_utf8(&packet[..at]).map_err(|_| INVALID)?;
    let mut fields = header.split('\t');
    let create = match fields.next() {
        Some("create") => true,
        Some("read") => false,
        _ => return Err(INVALID),
    };
    let folder = Path::new(fields.next().ok_or(INVALID)?);
    if folder.file_name() != Some("backups".as_ref()) {
        return Err(INVALID);
    }
    let path = folder.join(name(fields.next().ok_or(INVALID)?)?);
    let expected = fields.next().ok_or(INVALID)?;
    let bytes = &packet[at + 1..];
    if fields.next().is_some()
        || expected.len() != 64
        || !expected.bytes().all(|c| c.is_ascii_hexdigit())
        || bytes.len() > LIMIT
        || create == bytes.is_empty()
        || (create && ntfs::digest(bytes)? != expected)
    {
        return Err(INVALID);
    }
    let path = path.to_str().ok_or(INVALID)?;
    let (_, _pins) = ntfs::pin_parent(path)?;
    #[cfg(target_os = "linux")]
    let f = ntfs::pinned_file(path, &_pins, create)?;
    #[cfg(windows)]
    let f = OpenOptions::new()
        .read(true)
        .create_new(create)
        .write(create)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
        .share_mode(1)
        .open(path)
        .map_err(map)?;
    let validate = || {
        let info = ntfs::info(&f)?;
        if info.dwFileAttributes & (0x10 | 0x400 | 0x40) != 0
            || info.nNumberOfLinks != 1
            || info.nFileSizeHigh != 0
            || info.nFileSizeLow as usize > LIMIT
        {
            return Err(CHANGED);
        }
        ntfs::streams(path)?;
        Ok(info.nFileSizeLow as usize)
    };
    validate()?;
    if create {
        (&f).write_all(bytes).map_err(map)?;
        f.sync_all().map_err(map)?;
        (&f).rewind().map_err(map)?;
    }
    let size = validate()?;
    let mut out = Vec::with_capacity(size);
    (&f).take((LIMIT + 1) as u64)
        .read_to_end(&mut out)
        .map_err(map)?;
    if out.len() != size
        || validate()? != size
        || ntfs::digest(&out)? != expected
        || (create && out != bytes)
    {
        return Err(CHANGED);
    }
    if !create {
        io::stdout().write_all(&out).map_err(map)?
    }
    Ok(())
}

fn main() -> std::process::ExitCode {
    #[cfg(any(windows, target_os = "linux"))]
    return run().err().unwrap_or(0).into();
    #[cfg(not(any(windows, target_os = "linux")))]
    INVALID.into()
}

#[test]
fn only_receipt_names() {
    assert!(name("01234567-89ab-cdef-0123-456789abcdef").is_ok());
    for n in ["..\\a", "a:b", "x", "01234567-89ab-cdef-0123-456789abcd/f"] {
        assert!(name(n).is_err());
    }
}
