//! Isolated Windows calls. Each opened file, transaction and name buffer
//! has a single owner. No write-through fallback to a nontransactional path.
use super::{CHANGED, FAILED, INVALID, Outcome, UNKNOWN, UNSUPPORTED};
use std::{
    fs::{File, OpenOptions},
    io,
    os::windows::{
        fs::OpenOptionsExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    ptr,
};
use windows::{
    Win32::{
        Foundation::HANDLE,
        Security::Cryptography::{
            BCRYPT_USE_SYSTEM_PREFERRED_RNG, BCryptGenRandom, CRYPT_STRING_BASE64,
            CryptStringToBinaryW,
        },
        Storage::FileSystem::*,
    },
    core::{Error, PCWSTR},
};

const READ: u32 = 0x80000000;
const WRITE: u32 = 0x40000000;
const DELETE: u32 = 0x10000;

fn code(value: u32) -> u8 {
    match value {
        39 | 112 => 38,
        32 | 33 | 6800 => 31,
        80 | 183 | 2 | 3 => CHANGED,
        50 | 1 | 6700..=6899 => UNSUPPORTED,
        _ => FAILED,
    }
}
fn win(e: Error) -> u8 {
    code(e.code().0 as u32 & 0xffff)
}
pub(crate) fn io_err(e: io::Error) -> u8 {
    code(e.raw_os_error().unwrap_or_default() as u32)
}
fn wide(path: &str) -> Vec<u16> {
    path.encode_utf16().chain([0]).collect()
}

pub(crate) fn nonce() -> Outcome<String> {
    let mut data = [0u8; 16];
    // SAFETY: bounded output, Windows supplies the RNG provider.
    unsafe { BCryptGenRandom(None, &mut data, BCRYPT_USE_SYSTEM_PREFERRED_RNG) }
        .ok()
        .map_err(win)?;
    Ok(data.iter().map(|v| format!("{v:02x}")).collect())
}

pub(crate) fn decode(text: &str, limit: u32) -> Outcome<Vec<u8>> {
    if text.is_empty() {
        return Ok(vec![]);
    }
    if !text.len().is_multiple_of(4)
        || !text
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'+' | b'/' | b'='))
    {
        return Err(INVALID);
    }
    let encoded = text.encode_utf16().collect::<Vec<_>>();
    let mut n = 0;
    // SAFETY: first request is size-only. The second call writes at most
    // the size reserved in the owned vector, with identical encoded input.
    unsafe {
        CryptStringToBinaryW(&encoded, CRYPT_STRING_BASE64, None, &mut n, None, None)
            .map_err(|_| INVALID)?;
        if n == 0 || n > limit {
            return Err(INVALID);
        }
        let mut bytes = vec![0; n as usize];
        CryptStringToBinaryW(
            &encoded,
            CRYPT_STRING_BASE64,
            Some(bytes.as_mut_ptr()),
            &mut n,
            None,
            None,
        )
        .map_err(|_| INVALID)?;
        if n as usize != bytes.len() {
            return Err(INVALID);
        }
        Ok(bytes)
    }
}

pub(crate) fn current(path: &str, rename: bool, directory: bool) -> Outcome<Option<File>> {
    let flags = FILE_FLAG_OPEN_REPARSE_POINT.0
        | if directory {
            FILE_FLAG_BACKUP_SEMANTICS.0
        } else {
            0
        };
    let target = OpenOptions::new()
        .access_mode(READ | if rename { DELETE } else { 0 })
        .share_mode(FILE_SHARE_READ.0)
        .custom_flags(flags)
        .open(path);
    match target {
        Ok(file) => Ok(Some(file)),
        Err(e) if e.raw_os_error() == Some(2) => Ok(None),
        Err(e) => Err(io_err(e)),
    }
}

pub(crate) fn parent(path: &str) -> Outcome<File> {
    let parent = std::path::Path::new(path).parent().ok_or(INVALID)?;
    OpenOptions::new()
        .access_mode(0x20000)
        .share_mode(3)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0 | FILE_FLAG_BACKUP_SEMANTICS.0)
        .open(parent)
        .map_err(io_err)
}

pub(crate) struct Transaction(OwnedHandle);
impl Transaction {
    fn handle(&self) -> HANDLE {
        HANDLE(self.0.as_raw_handle())
    }
    pub fn new() -> Outcome<Self> {
        // SAFETY: default security, no inheritance, finite transaction timeout.
        let tx = unsafe {
            CreateTransaction(
                ptr::null_mut(),
                ptr::null_mut(),
                0,
                0,
                0,
                15000,
                PCWSTR::null(),
            )
        }
        .map_err(win)?;
        // SAFETY: CreateTransaction produced one owned handle, closed on drop.
        Ok(Self(unsafe { OwnedHandle::from_raw_handle(tx.0) }))
    }
    fn file(&self, path: &str, access: u32, create: bool) -> Outcome<File> {
        self.open_object(path, access, create, false)
    }
    pub(crate) fn moving(&self, path: &str) -> Outcome<File> {
        self.open_object(path, READ | DELETE, false, true)
    }
    pub(crate) fn empty_directory(&self, path: &str, create: bool) -> Outcome<()> {
        let name = wide(path);
        // SAFETY: both paths have been validated and the caller pins their ancestors.
        // The NUL-terminated buffer and transaction live throughout the call. No
        // recursive removal or non-transactional fallback is permitted.
        unsafe {
            if create {
                CreateDirectoryTransactedW(
                    PCWSTR::null(),
                    PCWSTR(name.as_ptr()),
                    None,
                    self.handle(),
                )
            } else {
                RemoveDirectoryTransactedW(PCWSTR(name.as_ptr()), self.handle())
            }
        }
        .map_err(win)
    }
    fn open_object(&self, path: &str, access: u32, create: bool, directory: bool) -> Outcome<File> {
        let name = wide(path);
        let mode = if create { CREATE_NEW } else { OPEN_EXISTING };
        let flags = if directory {
            FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS
        } else if create {
            FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_WRITE_THROUGH
        } else {
            FILE_FLAG_OPEN_REPARSE_POINT
        };
        // SAFETY: the transaction and NUL-terminated path remain alive for
        // this call. File takes the only owned copy of the resulting handle.
        let h = unsafe {
            CreateFileTransactedW(
                PCWSTR(name.as_ptr()),
                access,
                FILE_SHARE_READ,
                None,
                mode,
                flags,
                None,
                self.handle(),
                None,
                None,
            )
        }
        .map_err(win)?;
        Ok(unsafe { File::from_raw_handle(h.0) })
    }
    pub fn stage(&self, path: &str) -> Outcome<File> {
        self.file(path, READ | WRITE, true)
    }
    pub fn inspect(&self, path: &str) -> Outcome<File> {
        self.file(path, READ, false)
    }
    pub fn lock(&self, path: &str) -> Outcome<File> {
        self.file(path, READ | WRITE | DELETE, false)
    }
    pub fn restore(&self, path: &str, flags: u32, created: i64, modified: i64) -> Outcome<()> {
        let file = self.file(path, READ | WRITE, false)?;
        let basic = FILE_BASIC_INFO {
            CreationTime: created,
            LastWriteTime: modified,
            FileAttributes: flags,
            ..Default::default()
        };
        // SAFETY: file owns a live handle, input is the exact FileBasicInfo layout.
        unsafe {
            SetFileInformationByHandle(
                HANDLE(file.as_raw_handle()),
                FileBasicInfo,
                ptr::from_ref(&basic).cast(),
                size_of::<FILE_BASIC_INFO>() as u32,
            )
        }
        .map_err(|_| INVALID)
    }
    pub fn publish(self, path: &str, temporary: Option<&str>, existed: bool) -> Outcome<()> {
        self.move_staged(path, temporary, existed)?;
        self.commit()
    }
    /// Queue a change in the current KTM transaction. All staged paths and
    /// their receipt become visible together, or none of them are written.
    pub(crate) fn move_staged(
        &self,
        path: &str,
        temporary: Option<&str>,
        existed: bool,
    ) -> Outcome<()> {
        let target = wide(path);
        // SAFETY: paths are live through the OS calls. A previously absent
        // target never receives the REPLACE_EXISTING flag.
        unsafe {
            if let Some(temp) = temporary {
                let temp = wide(temp);
                let flags = if existed {
                    MOVEFILE_REPLACE_EXISTING
                } else {
                    MOVE_FILE_FLAGS(0)
                };
                MoveFileTransactedW(
                    PCWSTR(temp.as_ptr()),
                    PCWSTR(target.as_ptr()),
                    None,
                    None,
                    flags,
                    self.handle(),
                )
                .map_err(win)?;
            } else {
                DeleteFileTransactedW(PCWSTR(target.as_ptr()), self.handle()).map_err(win)?;
            }
            Ok(())
        }
    }
    pub(crate) fn commit(self) -> Outcome<()> {
        // SAFETY: the transaction owns the handle until this call returns.
        unsafe { CommitTransaction(self.handle()).map_err(|_| UNKNOWN) }
    }
}

pub(crate) fn rename(file: &File, path: &str) -> Outcome<()> {
    // FILE_RENAME_INFO on x64, zero ReplaceIfExists, no root handle.
    let bytes: Vec<u8> = path.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let len = 20 + bytes.len() + 2;
    let mut storage = vec![0u64; len.div_ceil(8)];
    // SAFETY: the aligned allocation includes the whole variable-width name
    // and a final NUL. No pointers are retained by Windows.
    unsafe {
        let buf = std::slice::from_raw_parts_mut(storage.as_mut_ptr().cast::<u8>(), len);
        buf[16..20].copy_from_slice(&(bytes.len() as u32).to_le_bytes());
        buf[20..20 + bytes.len()].copy_from_slice(&bytes);
        SetFileInformationByHandle(
            HANDLE(file.as_raw_handle()),
            FileRenameInfo,
            buf.as_ptr().cast(),
            len as u32,
        )
    }
    .map_err(win)
}
