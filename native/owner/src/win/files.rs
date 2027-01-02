//! Read-only NTFS candidate preflight. This module cannot publish a change.
//! Match C# ownership, file ID, time, stream, ACL and SHA-256 evidence.
use std::{
    fs::{File, OpenOptions},
    io::{self, Read},
    os::windows::{fs::OpenOptionsExt, io::AsRawHandle},
    path::PathBuf,
    ptr,
};
use windows::{
    Win32::{
        Foundation::{ERROR_HANDLE_EOF, FILETIME, HANDLE, HLOCAL, LocalFree},
        Security::{
            ACE_HEADER, ACL,
            Authorization::{
                ConvertSecurityDescriptorToStringSecurityDescriptorW, GetSecurityInfo,
                SDDL_REVISION_1, SE_FILE_OBJECT,
            },
            Cryptography::{BCRYPT_SHA256_ALG_HANDLE, BCryptHash},
            DACL_SECURITY_INFORMATION, GROUP_SECURITY_INFORMATION, GetAce,
            GetSecurityDescriptorControl, INHERITED_ACE, OWNER_SECURITY_INFORMATION,
            PSECURITY_DESCRIPTOR, SE_DACL_PROTECTED,
        },
        Storage::FileSystem::*,
    },
    core::{PCWSTR, PWSTR},
};

const LOCKED: u8 = 31;
const CHANGED: u8 = 32;
const UNSUPPORTED: u8 = 33;
const INVALID: u8 = 34;
const FAILED: u8 = 36;
type Result<T> = std::result::Result<T, u8>;

/// Digest at most one bounded data file or a descriptor.
pub fn digest(data: &[u8]) -> Result<String> {
    if data.len() > 8 * 1024 * 1024 {
        return Err(INVALID);
    }
    let mut sha = [0u8; 32];
    // SAFETY: SHA-256 pseudo-handle accepts an immutable input and 32 output bytes.
    unsafe { BCryptHash(BCRYPT_SHA256_ALG_HANDLE, None, data, &mut sha) }
        .ok()
        .map_err(|_| FAILED)?;
    Ok(sha.iter().map(|byte| format!("{byte:02x}")).collect())
}

struct Local(HLOCAL);
impl Drop for Local {
    fn drop(&mut self) {
        // SAFETY: uniquely owns LocalAlloc storage returned by a Windows security API.
        unsafe {
            let _ = LocalFree(Some(self.0));
        }
    }
}

fn security(handle: HANDLE, file: bool) -> Result<String> {
    let flags = OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
    let mut acl: *mut ACL = ptr::null_mut();
    let mut sd = PSECURITY_DESCRIPTOR::default();
    // SAFETY: the read handle stays open, the allocated security descriptor
    // owns the returned ACL, and both allocations survive all borrowed views.
    unsafe {
        GetSecurityInfo(
            handle,
            SE_FILE_OBJECT,
            flags,
            None,
            None,
            Some(&mut acl),
            None,
            Some(&mut sd),
        )
        .ok()
        .map_err(|_| INVALID)?;
        let _guard = Local(HLOCAL(sd.0));
        if acl.is_null() || sd.0.is_null() {
            return Err(INVALID);
        }
        let (mut control, mut revision) = (0, 0);
        GetSecurityDescriptorControl(sd, &mut control, &mut revision).map_err(|_| INVALID)?;
        if file && control & SE_DACL_PROTECTED.0 != 0 {
            return Err(INVALID);
        }
        for i in 0..if file { (*acl).AceCount } else { 0 } {
            let mut entry = ptr::null_mut();
            GetAce(acl, u32::from(i), &mut entry).map_err(|_| INVALID)?;
            let header = entry.cast::<ACE_HEADER>().as_ref().ok_or(INVALID)?;
            if u32::from(header.AceFlags) & INHERITED_ACE.0 == 0 {
                return Err(INVALID);
            }
        }
        let mut sddl = PWSTR::null();
        ConvertSecurityDescriptorToStringSecurityDescriptorW(
            sd,
            SDDL_REVISION_1,
            flags,
            &mut sddl,
            None,
        )
        .map_err(|_| INVALID)?;
        let _text = Local(HLOCAL(sddl.0.cast()));
        if sddl.is_null() {
            return Err(INVALID);
        }
        digest(sddl.to_string().map_err(|_| INVALID)?.as_bytes())
    }
}

/// Reject alternate data streams. Caller pins the same name and handle.
pub fn streams(path: &str) -> Result<()> {
    let name = path.encode_utf16().chain([0]).collect::<Vec<_>>();
    let mut data = WIN32_FIND_STREAM_DATA::default();
    // SAFETY: NUL-terminated path and writable fixed-size output. Close search
    // after probing the second stream, also when the result is invalid.
    unsafe {
        let find = FindFirstStreamW(
            PCWSTR(name.as_ptr()),
            FindStreamInfoStandard,
            ptr::from_mut(&mut data).cast(),
            None,
        )
        .map_err(|_| INVALID)?;
        let first = data.cStreamName;
        let next = FindNextStreamW(find, ptr::from_mut(&mut data).cast());
        FindClose(find).map_err(|_| INVALID)?;
        if !first
            .iter()
            .copied()
            .take_while(|c| *c != 0)
            .eq("::$DATA".encode_utf16())
            || next.is_ok()
            || next.unwrap_err().code() != ERROR_HANDLE_EOF.to_hresult()
        {
            return Err(INVALID);
        }
    }
    Ok(())
}
fn handle(file: &File) -> HANDLE {
    HANDLE(file.as_raw_handle())
}
/// Read the open handle's NTFS identity, timestamps, flags and link count.
pub fn info(file: &File) -> Result<BY_HANDLE_FILE_INFORMATION> {
    let mut data = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the file owns the live handle and the output is writable.
    unsafe { GetFileInformationByHandle(handle(file), &mut data) }.map_err(|_| FAILED)?;
    Ok(data)
}
fn file_id(data: &BY_HANDLE_FILE_INFORMATION) -> String {
    let id = u64::from(data.nFileIndexHigh) << 32 | u64::from(data.nFileIndexLow);
    format!("{}:{id}", data.dwVolumeSerialNumber)
}
fn ticks(time: FILETIME) -> u64 {
    u64::from(time.dwHighDateTime) << 32 | u64::from(time.dwLowDateTime)
}
fn native_error(e: io::Error) -> u8 {
    match e.raw_os_error() {
        Some(32 | 33 | 6800) => LOCKED,
        Some(2 | 3) => CHANGED,
        _ => FAILED,
    }
}

/// Keep every parent open without delete sharing and reject reparse points.
pub fn pin_parent(path: &str) -> Result<(String, Vec<File>)> {
    let root = path.get(..3).ok_or(INVALID)?;
    let parts: Vec<_> = path[3..].split('\\').collect();
    if !root.as_bytes()[0].is_ascii_alphabetic()
        || !root.ends_with(":\\")
        || parts.len() < 2
        || parts.len() > 256
        || path.chars().any(char::is_control)
        || parts
            .iter()
            .any(|p| p.is_empty() || p.ends_with(['.', ' ']) || p.contains([':', '/']))
    {
        return Err(INVALID);
    }
    let drive = root.encode_utf16().chain([0]).collect::<Vec<_>>();
    let mut format = [0u16; 32];
    // SAFETY: root is an absolute local drive and output includes capacity.
    unsafe {
        let name = PCWSTR(drive.as_ptr());
        if GetDriveTypeW(name) != 3 {
            return Err(UNSUPPORTED);
        }
        GetVolumeInformationW(name, None, None, None, None, Some(&mut format))
            .map_err(|_| UNSUPPORTED)?;
    }
    if !format
        .into_iter()
        .take_while(|c| *c != 0)
        .eq("NTFS".encode_utf16())
    {
        return Err(UNSUPPORTED);
    }
    let mut dir = PathBuf::from(root);
    let mut pins = Vec::new();
    for part in &parts[..parts.len() - 1] {
        dir.push(part);
        let pin = OpenOptions::new()
            .access_mode(0)
            .share_mode(3)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0 | FILE_FLAG_BACKUP_SEMANTICS.0)
            .open(&dir)
            .map_err(native_error)?;
        if info(&pin)?.dwFileAttributes & 0x410 != 0x10 {
            return Err(INVALID);
        }
        pins.push(pin);
    }
    let parent = file_id(&info(pins.last().ok_or(INVALID)?)?);
    Ok((parent, pins))
}

/// Capture the stable ID and descriptor of an open directory without
/// following reparse points. A move must preserve its complete ACL.
pub fn directory(file: &File) -> Result<(String, String)> {
    let data = info(file)?;
    if data.dwFileAttributes & !0x2020 != 0x10 {
        return Err(INVALID);
    }
    Ok((
        file_id(&data),
        format!(
            "{}:{}:{}",
            data.dwFileAttributes,
            ticks(data.ftCreationTime),
            security(handle(file), false)?
        ),
    ))
}

/// Read parent protection for comparison between two pinned directories.
pub fn protection(file: &File) -> Result<String> {
    if info(file)?.dwFileAttributes & 0x410 != 0x10 {
        return Err(INVALID);
    }
    security(handle(file), false)
}

fn read(path: &str, expected: &str, limit: u32) -> Result<String> {
    let (parent, _pins) = pin_parent(path)?;
    let file = match OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ.0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
        .open(path)
    {
        Ok(f) => f,
        Err(e) if e.raw_os_error() == Some(2) && expected == format!("{parent}:absent") => {
            return Ok("-".into());
        }
        Err(e) => return Err(native_error(e)),
    };
    let (id, metadata) = inspect(&file, &parent, limit)?;
    if id != expected {
        return Err(CHANGED);
    }
    streams(path)?;
    Ok(metadata)
}

/// Inspect an opened file from offset zero. The caller checks any streams
/// on the published name separately, including during an exclusive write.
pub fn inspect(file: &File, parent: &str, limit: u32) -> Result<(String, String)> {
    let data = info(file)?;
    if !matches!(data.dwFileAttributes, 0x20 | 0x2020)
        || data.nNumberOfLinks != 1
        || data.nFileSizeHigh != 0
        || data.nFileSizeLow > limit
    {
        return Err(INVALID);
    }
    let mut bytes = Vec::new();
    file.take(u64::from(limit) + 1)
        .read_to_end(&mut bytes)
        .map_err(native_error)?;
    let modified = ticks(data.ftLastWriteTime);
    let unix = i128::from(modified) - 116_444_736_000_000_000i128;
    if bytes.len() != data.nFileSizeLow as usize {
        return Err(CHANGED);
    }
    let acl = security(handle(file), true)?;
    let id = format!("{parent}:{}:{unix}:{}", file_id(&data), digest(&bytes)?);
    Ok((
        id,
        format!(
            "{}:{}:{modified}:{acl}",
            data.dwFileAttributes,
            ticks(data.ftCreationTime)
        ),
    ))
}

pub(crate) fn read_batch(raw: bool) -> Result<String> {
    let mut text = String::new();
    io::stdin()
        .take(4_194_305)
        .read_to_string(&mut text)
        .map_err(|_| INVALID)?;
    if text.len() > 4_194_304 || !text.ends_with('\n') {
        return Err(INVALID);
    }
    let rows: Vec<_> = text.lines().collect();
    if rows.is_empty() || rows.len() > 32 {
        return Err(INVALID);
    }
    let mut results = Vec::new();
    for row in rows {
        let (path, identity) = row.split_once('\t').ok_or(INVALID)?;
        results.push(read(
            path,
            identity,
            if raw { 8 * 1024 * 1024 } else { 128 * 1024 },
        )?);
    }
    Ok(results.join("\n"))
}
