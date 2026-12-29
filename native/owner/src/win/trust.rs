//! Read the signer from the same Authenticode state that was verified.
//! The executable is held open without write/delete sharing during the check.
use super::Product;
use std::{
    ffi::c_void,
    fs::{File, OpenOptions, symlink_metadata},
    os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::Path,
    ptr,
};
use windows::{
    Win32::{
        Foundation::{HANDLE, HWND},
        Security::{
            Cryptography::{CERT_NAME_SIMPLE_DISPLAY_TYPE, CertGetNameStringW},
            WinTrust::*,
        },
        Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT, FILE_SHARE_READ,
            GetDriveTypeW, GetFileInformationByHandle, GetFileVersionInfoSizeW,
            GetFileVersionInfoW, VerQueryValueW,
        },
    },
    core::PCWSTR,
};

pub(super) struct Image {
    _pin: File,
    pub(super) version: String,
    pub(super) id: String,
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}

fn verified_signer(state: HANDLE) -> Option<String> {
    if state.is_invalid() {
        return None;
    }
    // SAFETY: all pointer lifetimes are bounded by the verified state retained
    // by publisher(). Use the primary cryptographic signer, never its timestamp.
    unsafe {
        let data = WTHelperProvDataFromStateData(state);
        if data.is_null() {
            return None;
        }
        let signer = WTHelperGetProvSignerFromChain(data, 0, false, 0);
        if signer.is_null() {
            return None;
        }
        let certificate = WTHelperGetProvCertFromChain(signer, 0).as_ref()?.pCert;
        if certificate.is_null() {
            return None;
        }
        let mut text = [0u16; 256];
        let n = CertGetNameStringW(
            certificate,
            CERT_NAME_SIMPLE_DISPLAY_TYPE,
            0,
            None,
            Some(&mut text),
        ) as usize;
        if n <= 1 || n >= text.len() || text[n - 1] != 0 {
            return None;
        }
        String::from_utf16(&text[..n - 1]).ok()
    }
}

fn publisher(path: PCWSTR, handle: HANDLE) -> Option<String> {
    let mut file = WINTRUST_FILE_INFO {
        cbStruct: size_of::<WINTRUST_FILE_INFO>() as u32,
        pcwszFilePath: path,
        hFile: handle,
        ..Default::default()
    };
    let mut data = WINTRUST_DATA {
        cbStruct: size_of::<WINTRUST_DATA>() as u32,
        dwUIChoice: WTD_UI_NONE,
        fdwRevocationChecks: WTD_REVOKE_NONE,
        dwUnionChoice: WTD_CHOICE_FILE,
        Anonymous: WINTRUST_DATA_0 { pFile: &mut file },
        dwStateAction: WTD_STATEACTION_VERIFY,
        dwProvFlags: WTD_CACHE_ONLY_URL_RETRIEVAL | WTD_REVOCATION_CHECK_NONE,
        ..Default::default()
    };
    let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    let mut verify = |data: &mut WINTRUST_DATA| {
        // SAFETY: path, open handle and file record live throughout both
        // calls. The union tag names the active file member. No UI allowed.
        unsafe {
            WinVerifyTrust(
                HWND(ptr::without_provenance_mut(usize::MAX)),
                &mut action,
                ptr::from_mut(data).cast(),
            )
        }
    };
    let name = if verify(&mut data) == 0 {
        verified_signer(data.hWVTStateData)
    } else {
        None
    };
    data.dwStateAction = WTD_STATEACTION_CLOSE;
    verify(&mut data);
    name
}

fn version(path: PCWSTR) -> Option<String> {
    // SAFETY: caller owns a NUL-terminated path. Windows receives a bounded
    // writable resource buffer. Only read strings located inside this buffer.
    let size = unsafe { GetFileVersionInfoSizeW(path, None) };
    if size == 0 || size > 4 * 1024 * 1024 {
        return None;
    }
    let mut words = vec![0u32; (size as usize).div_ceil(4)];
    unsafe { GetFileVersionInfoW(path, None, size, words.as_mut_ptr().cast()) }.ok()?;
    let query = |key: &str, binary: bool| -> Option<&[u16]> {
        let mut dst: *mut c_void = ptr::null_mut();
        let mut n = 0;
        let key = wide(key);
        // SAFETY: original version resource and query string remain live,
        // output and length are separate, and returned range is checked.
        unsafe {
            VerQueryValueW(
                words.as_ptr().cast(),
                PCWSTR(key.as_ptr()),
                &mut dst,
                &mut n,
            )
        }
        .ok()
        .ok()?;
        let len = if binary { n as usize / 2 } else { n as usize };
        let pointer = dst.cast::<u16>();
        let offset = pointer.addr().checked_sub(words.as_ptr().addr())?;
        if !pointer.is_aligned() || offset.checked_add(len.checked_mul(2)?)? > size as usize {
            return None;
        }
        // SAFETY: checked alignment and bounds in an immutable live buffer.
        Some(unsafe { std::slice::from_raw_parts(pointer, len) })
    };
    for tr in query(r"\VarFileInfo\Translation", true)?
        .as_chunks::<2>()
        .0
        .iter()
        .take(64)
    {
        let key = format!(r"\StringFileInfo\{:04x}{:04x}\FileVersion", tr[0], tr[1]);
        if let Some(value) = query(&key, false) {
            let v = String::from_utf16(value.strip_suffix(&[0])?).ok()?;
            if v.len() <= 128 && !v.chars().any(char::is_control) {
                return Some(v);
            }
        }
    }
    None
}

pub(super) fn image(product: Product, path: &str) -> Option<Image> {
    let prefix = path.get(..3)?;
    if !prefix.as_bytes()[0].is_ascii_alphabetic()
        || !prefix.ends_with(":\\")
        || path.chars().any(char::is_control)
        || path[3..].contains([':', '/'])
        || path[3..]
            .split('\\')
            .any(|part| matches!(part, "" | "." | ".."))
    {
        return None;
    }
    let root = wide(prefix);
    // SAFETY: the fixed drive root is NUL terminated and never user supplied UNC.
    if unsafe { GetDriveTypeW(PCWSTR(root.as_ptr())) } != 3 {
        return None;
    }
    let location = Path::new(path);
    let name = location.file_name()?.to_str()?;
    for entry in location.ancestors().collect::<Vec<_>>().into_iter().rev() {
        if symlink_metadata(entry).ok()?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
            return None;
        }
    }
    let file = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ.0)
        .open(location)
        .ok()?;
    let handle = HANDLE(file.as_raw_handle());
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: file remains open and info is a writable output record.
    unsafe { GetFileInformationByHandle(handle, &mut info) }.ok()?;
    if info.nNumberOfLinks != 1 || info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
        return None;
    }
    let text = wide(path);
    let native = PCWSTR(text.as_ptr());
    if !product.accepts(name, &publisher(native, handle)?) {
        return None;
    }
    let id = format!(
        "{:08x}{:08x}{:08x}{:08x}{:08x}{:08x}{:08x}",
        info.dwVolumeSerialNumber,
        info.nFileIndexHigh,
        info.nFileIndexLow,
        info.ftLastWriteTime.dwHighDateTime,
        info.ftLastWriteTime.dwLowDateTime,
        info.nFileSizeHigh,
        info.nFileSizeLow
    );
    Some(Image {
        _pin: file,
        version: version(native).unwrap_or_default(),
        id,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires DAYDREAM_SIGNED_NODE pointing to an existing signed Node runtime"]
    fn read_local_signed_runtime_without_executing_it() {
        let exe = std::env::var("DAYDREAM_SIGNED_NODE").unwrap();
        let file = File::open(&exe).unwrap();
        let path = wide(&exe);
        let native = PCWSTR(path.as_ptr());
        let signer = publisher(native, HANDLE(file.as_raw_handle())).unwrap();
        assert!(!signer.is_empty());
        assert!(!version(native).unwrap().is_empty());
        assert!(!Product::Ollama.accepts("ollama.exe", &signer));
        assert!(!Product::Studio.accepts("lm studio.exe", &signer));
    }
}
