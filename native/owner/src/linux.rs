//! Bind an existing client socket to the Linux kernel's accepted connection
//! before sending an RPC or any provider data. Never connect to a model here.
pub mod files;
pub mod push;
mod trust;
use super::Product;
use rustix::process::geteuid;
use std::{
    fs::{self, File},
    io::Read,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct Sockets {
    server: Option<u64>,
    client: Option<u64>,
}
fn loopback(address: &str) -> Option<u16> {
    let (ip, port) = address.split_once(':')?;
    // IPv4 and IPv4-mapped IPv6 endpoints from /proc/net/tcp{,6}.
    let local = if cfg!(target_endian = "little") {
        matches!(ip, "0100007F" | "0000000000000000FFFF00000100007F")
    } else {
        matches!(ip, "7F000001" | "00000000000000000000FFFF7F000001")
    };
    if !local || port.len() != 4 {
        return None;
    }
    u16::from_str_radix(port, 16).ok()
}
impl Sockets {
    fn append(&mut self, text: &str, server: u16, client: u16, uid: u32) -> Option<()> {
        for line in text.lines().skip(1) {
            let mut fields = line.split_ascii_whitespace();
            let Some(a) = fields.nth(1).and_then(loopback) else {
                continue;
            };
            let Some(b) = fields.next().and_then(loopback) else {
                continue;
            };
            if fields.next() != Some("01") {
                continue;
            }
            let dst = if (a, b) == (server, client) {
                &mut self.server
            } else if (a, b) == (client, server) {
                &mut self.client
            } else {
                continue;
            };
            if fields.nth(3)?.parse::<u32>().ok()? != uid {
                return None;
            }
            let id = fields.nth(1)?.parse::<u64>().ok()?;
            if id == 0 || dst.replace(id).is_some() {
                return None;
            }
        }
        Some(())
    }
    fn read(server: u16, client: u16) -> Option<(u64, u64)> {
        if client == 0 || server == 0 || client == server {
            return None;
        }
        let mut pair = Self::default();
        for path in ["/proc/net/tcp", "/proc/net/tcp6"] {
            const MAX: u64 = 16 * 1024 * 1024;
            let mut text = String::new();
            let f = match File::open(path) {
                Ok(f) => f,
                Err(e) if path.ends_with('6') && e.kind() == std::io::ErrorKind::NotFound => {
                    continue;
                }
                _ => return None,
            };
            if f.take(MAX + 1).read_to_string(&mut text).ok()? as u64 > MAX {
                return None;
            }
            pair.append(&text, server, client, geteuid().as_raw())?;
        }
        Some((pair.server?, pair.client?))
    }
}

fn holds(pid: u32, inode: u64) -> bool {
    let socket = PathBuf::from(format!("socket:[{inode}]"));
    fs::read_dir(format!("/proc/{pid}/fd")).is_ok_and(|fds| {
        fds.take(65536)
            .flatten()
            .any(|fd| fs::read_link(fd.path()).is_ok_and(|target| target == socket))
    })
}
struct Process {
    pid: u32,
    birth: u64,
    image: PathBuf,
    inode: (u64, u64),
}
impl Process {
    fn open(pid: u32, socket: u64) -> Option<Self> {
        let dir = PathBuf::from(format!("/proc/{pid}"));
        if pid == 0 || dir.metadata().ok()?.uid() != geteuid().as_raw() {
            return None;
        }
        let stat = fs::read_to_string(dir.join("stat")).ok()?;
        let birth = stat
            .rsplit_once(") ")?
            .1
            .split_ascii_whitespace()
            .nth(19)?
            .parse()
            .ok()?;
        let path = dir.join("exe");
        let image = fs::read_link(&path).ok()?;
        let loaded = fs::metadata(&path).ok()?;
        let real = fs::metadata(&image).ok()?;
        let inode = (loaded.dev(), loaded.ino());
        if (real.dev(), real.ino()) != inode || !real.is_file() || !holds(pid, socket) {
            return None;
        }
        Some(Self {
            pid,
            birth,
            image,
            inode,
        })
    }
    fn current(&self, socket: u64) -> bool {
        Self::open(self.pid, socket).is_some_and(|peer| {
            self.image == peer.image && self.birth == peer.birth && self.inode == peer.inode
        })
    }
}

/// Verify the service process and the connected socket in both directions.
/// Fail closed on inaccessible /proc entries, replacements or a missing peer.
pub fn service(server: u16, client: u16, pid: u32, exe: &Path) -> bool {
    let Some((peer, local)) = Sockets::read(server, client) else {
        return false;
    };
    let Some(p) = Process::open(pid, peer) else {
        return false;
    };
    holds(std::process::id(), local)
        && exe.canonicalize().ok().as_ref() == Some(&p.image)
        && Sockets::read(server, client) == Some((peer, local))
        && p.current(peer)
}

pub(super) fn inspect(product: Product, client: u16, daemon: u32) -> Option<String> {
    let server = product.port()?;
    let (peer, local) = Sockets::read(server, client)?;
    if !holds(daemon, local) {
        return None;
    }
    // Only look for a peer under the same effective user. Do not infer trust
    // from the port, process name, PATH or the user's ability to bind a port.
    let mut candidates = fs::read_dir("/proc")
        .ok()?
        .take(131072)
        .flatten()
        .filter_map(|p| {
            let pid = p.file_name().to_str()?.parse::<u32>().ok()?;
            let exe = fs::read_link(p.path().join("exe")).ok()?;
            if !trust::matches_product(product, &exe) {
                return None;
            }
            Process::open(pid, peer)
        });
    let proc = candidates.next()?;
    if candidates.next().is_some() {
        return None;
    }
    let hash = trust::trusted(product, &proc.image, Some(proc.inode))?;
    if Sockets::read(server, client)? != (peer, local)
        || !holds(daemon, local)
        || !proc.current(peer)
    {
        return None;
    }
    Some(format!(
        "{}\nlinux\n{}\n{}\n{}",
        proc.image.to_str()?,
        proc.pid,
        proc.birth,
        hash
    ))
}

pub(super) fn link(path: &str) -> Option<String> {
    let wanted = PathBuf::from(std::env::var_os("HOME")?).join(".lmstudio/bin/lms");
    if !wanted.is_absolute() || wanted != Path::new(path) || path.chars().any(char::is_control) {
        return None;
    }
    let real = wanted.canonicalize().ok()?;
    let hash = trust::trusted(Product::Link, &real, None)?;
    Some(format!("{path}\nlinux\n{hash}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{TcpListener, TcpStream};
    #[test]
    #[cfg(target_endian = "little")]
    fn table_requires_both_owners_and_detects_duplicates() {
        let rows = "sl local_address rem_address st tx_queue tr retrnsmt uid timeout inode\n0: 0100007F:0001 0100007F:0002 01 0 0 0 92 0 123 1\n1: 0100007F:0002 0100007F:0001 01 0 0 0 92 0 124 1\n";
        let mut pair = Sockets::default();
        assert!(pair.append(rows, 1, 2, 91).is_none());
        pair.append(rows, 1, 2, 92).unwrap();
        assert_eq!(
            pair,
            Sockets {
                server: Some(123),
                client: Some(124)
            }
        );
        assert!(pair.append(rows, 1, 2, 92).is_none());
        assert_eq!(
            loopback("0000000000000000FFFF00000100007F:1234"),
            Some(0x1234)
        );
        assert_eq!(loopback("00000000:ffff"), None);
    }
    #[test]
    fn exact_service_requires_matching_process_and_image() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let server = listener.local_addr().unwrap().port();
        let c = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (_s, _) = listener.accept().unwrap();
        let client = c.local_addr().unwrap().port();
        let path = std::env::current_exe().unwrap();
        let pid = std::process::id();
        assert!(service(server, client, pid, &path));
        assert!(!service(server, client, 0, &path));
        assert!(!service(server, client, pid, Path::new("/")));
    }
}
