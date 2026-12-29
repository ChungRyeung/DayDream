//! Windows-only observation. No socket, child process or network redirect is
//! created here. The caller holds the original TCP socket across both scans.
use super::Product;
use std::net::Ipv4Addr;
use windows::{
    Win32::{
        Foundation::{CloseHandle, ERROR_INSUFFICIENT_BUFFER, FILETIME, HANDLE, WAIT_TIMEOUT},
        NetworkManagement::IpHelper::{
            GetExtendedTcpTable, MIB_TCP_STATE_ESTAB, TCP_TABLE_OWNER_PID_ALL,
        },
        Networking::WinSock::AF_INET,
        System::Threading::{
            GetProcessTimes, OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
            PROCESS_SYNCHRONIZE, QueryFullProcessImageNameW, WaitForSingleObject,
        },
    },
    core::PWSTR,
};

pub mod files;
pub mod push;
mod trust;

// A table consists of a DWORD followed by count MIB_TCPROW_OWNER_PID rows.
// Read the six DWORDs explicitly. A growing table must never be truncated.
fn rows() -> Option<Vec<u32>> {
    let mut bytes = 0u32;
    for _ in 0..4 {
        if bytes > 16 * 1024 * 1024 {
            return None;
        }
        let mut words = vec![0u32; (bytes as usize).div_ceil(4)];
        let out = (!words.is_empty()).then(|| words.as_mut_ptr().cast());
        // SAFETY: the vector owns aligned storage for at least bytes bytes,
        // or no storage for a size-only probe. No pointers escape this call.
        let code = unsafe {
            GetExtendedTcpTable(
                out,
                &mut bytes,
                false,
                AF_INET.0.into(),
                TCP_TABLE_OWNER_PID_ALL,
                0,
            )
        };
        if code == ERROR_INSUFFICIENT_BUFFER.0 {
            continue;
        }
        if code != 0 || words.is_empty() || bytes as usize > words.len() * 4 {
            return None;
        }
        return Some(words);
    }
    None
}

fn endpoints(words: &[u32], server: u16, client: u16, daemon: u32) -> Option<u32> {
    let (&len, data) = words.split_first()?;
    let data = data.get(..(len as usize).checked_mul(6)?)?;
    let loopback = u32::from_ne_bytes(Ipv4Addr::LOCALHOST.octets());
    let mut owner = None;
    let mut reverse = false;
    for row in data.as_chunks::<6>().0 {
        if row[0] != MIB_TCP_STATE_ESTAB.0 as u32 || row[1] != loopback || row[3] != loopback {
            continue;
        }
        let pair = (u16::from_be(row[2] as u16), u16::from_be(row[4] as u16));
        if pair == (server, client) {
            if row[5] == 0 || owner.is_some() {
                return None;
            }
            owner = Some(row[5]);
        } else if pair == (client, server) {
            if row[5] != daemon || reverse {
                return None;
            }
            reverse = true;
        }
    }
    if !reverse {
        return None;
    }
    owner
}

struct Process(HANDLE);
impl Drop for Process {
    fn drop(&mut self) {
        // SAFETY: this handle is owned exclusively by Process.
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}
impl Process {
    fn open(pid: u32) -> Option<Self> {
        // SAFETY: read-only handle, no inheritance, released in Drop.
        unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                false,
                pid,
            )
        }
        .ok()
        .map(Self)
    }
    fn path(&self) -> Option<String> {
        let mut path = vec![0u16; 32768];
        let mut n = path.len() as u32;
        // SAFETY: n is the capacity in UTF-16 units, Windows writes n on return.
        unsafe {
            QueryFullProcessImageNameW(self.0, PROCESS_NAME_WIN32, PWSTR(path.as_mut_ptr()), &mut n)
        }
        .ok()?;
        String::from_utf16(path.get(..n as usize)?).ok()
    }
    fn birth(&self) -> Option<u64> {
        let [mut start, mut end, mut kernel, mut user] = [FILETIME::default(); 4];
        // SAFETY: four disjoint writable FILETIME structures.
        unsafe { GetProcessTimes(self.0, &mut start, &mut end, &mut kernel, &mut user) }.ok()?;
        let filetime = (u64::from(start.dwHighDateTime) << 32) | u64::from(start.dwLowDateTime);
        // Preserve the C# UTC tick epoch, not the JS millisecond epoch.
        filetime.checked_add(504_911_232_000_000_000)
    }
    fn running(&self) -> bool {
        // SAFETY: valid synchronizable process handle. Fail on WAIT_FAILED.
        unsafe { WaitForSingleObject(self.0, 0) == WAIT_TIMEOUT }
    }
}

pub(super) fn service(server: u16, client: u16, pid: u32, exe: &std::path::Path) -> bool {
    let owner = || rows().and_then(|data| endpoints(&data, server, client, std::process::id()));
    if owner() != Some(pid) {
        return false;
    }
    let Some(handle) = Process::open(pid) else {
        return false;
    };
    let Some(path) = handle.path() else {
        return false;
    };
    std::fs::canonicalize(path)
        .is_ok_and(|real| std::fs::canonicalize(exe).as_ref().ok() == Some(&real))
        && owner() == Some(pid)
        && handle.running()
}
pub(super) fn inspect(product: Product, client: u16, daemon: u32) -> Option<String> {
    let server = product.port()?;
    let lookup = || endpoints(&rows()?, server, client, daemon);
    let pid = lookup()?;
    let process = Process::open(pid)?;
    let path = process.path()?;
    let born = process.birth()?;
    let image = trust::image(product, &path)?;
    if lookup()? != pid || !process.running() || process.path()? != path {
        return None;
    }
    Some(format!(
        "{path}\n{}\n{pid}\n{born}\n{}",
        image.version, image.id
    ))
}

pub(super) fn link(path: &str) -> Option<String> {
    if !path
        .to_ascii_lowercase()
        .ends_with(r"\.lmstudio\bin\lms.exe")
    {
        return None;
    }
    let image = trust::image(Product::Link, path)?;
    Some(format!("{path}\n{}\n{}", image.version, image.id))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{TcpListener, TcpStream};

    #[test]
    fn synthetic_rows_reject_ambiguous_or_stale_owners() {
        let ip = u32::from_ne_bytes([127, 0, 0, 1]);
        let s = u32::from(11434u16.to_be());
        let c = u32::from(43210u16.to_be());
        let rows = [2, 5, ip, s, ip, c, 88, 5, ip, c, ip, s, 41];
        let check = |w: &[u32]| endpoints(w, 11434, 43210, 41);
        assert_eq!(check(&rows), Some(88));
        for n in 0..rows.len() {
            assert_eq!(check(&rows[..n]), None);
        }
        for i in [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] {
            let mut changed = rows;
            changed[i] = 0;
            assert_eq!(check(&changed), None);
        }
        let mut duplicate = rows.to_vec();
        duplicate[0] = 3;
        duplicate.extend_from_slice(&rows[1..7]);
        assert_eq!(check(&duplicate), None);
    }

    #[test]
    #[ignore = "needs Windows TCP owner table access, unavailable in the build sandbox"]
    fn owned_fixture_socket_reuses_no_model_ports_and_sends_no_data() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let address = listener.local_addr().unwrap();
        let client = TcpStream::connect(address).unwrap();
        let (_server, peer) = listener.accept().unwrap();
        assert_eq!(peer, client.local_addr().unwrap());
        let pid = std::process::id();
        let words = rows().unwrap();
        assert_eq!(
            endpoints(&words, address.port(), peer.port(), pid),
            Some(pid)
        );
        assert_eq!(endpoints(&words, address.port(), peer.port(), 0), None);
        let process = Process::open(pid).unwrap();
        assert!(process.running());
        assert!(process.birth().unwrap() > 504_911_232_000_000_000);
        assert!(trust::image(Product::Ollama, &process.path().unwrap()).is_none());
    }
}
