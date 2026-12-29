//! Linux job and PTY launch gate. Each helper is a separate executable and
//! owns exactly one process tree. The runner is held behind a socket until
//! the parent acknowledges its PID. No shell interprets launch arguments.
use crate::protocol::Request;
use std::{
    cell::{Cell, RefCell},
    ffi::CString,
    fs::{self, File},
    io::{self, Read, Write},
    os::unix::{
        fs::{MetadataExt, OpenOptionsExt},
        io::{AsRawFd, FromRawFd},
        net::UnixStream,
    },
    path::Path,
    ptr,
    time::{Duration, Instant},
};

fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}
fn text(v: &[u16]) -> io::Result<String> {
    String::from_utf16(v.strip_suffix(&[0]).ok_or_else(invalid)?).map_err(|_| invalid())
}
fn strings(items: impl Iterator<Item = String>) -> io::Result<Vec<CString>> {
    items
        .map(|s| CString::new(s).map_err(|_| invalid()))
        .collect()
}
fn pointers(v: &[CString]) -> Vec<*const libc::c_char> {
    v.iter().map(|x| x.as_ptr()).chain([ptr::null()]).collect()
}

/// The descriptor of an opened target is used for exec, rather than a
/// second path lookup. Device and inode are taken from the client's pin.
struct Image {
    file: File,
    dir: CString,
    argv: Vec<CString>,
    env: Vec<CString>,
}
impl Image {
    fn parse(exe: &[u16], command: &[u16], cwd: &[u16], env: &[u16]) -> io::Result<Self> {
        let path = text(exe)?;
        let dir = text(cwd)?;
        if !Path::new(&path).is_absolute() || !Path::new(&dir).is_absolute() {
            return Err(invalid());
        }
        let (dev, ino, args): (u64, u64, Vec<String>) =
            serde_json::from_str(&text(command)?).map_err(|_| invalid())?;
        let mut file = File::options()
            .read(true)
            .custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY)
            .open(&path)?;
        let meta = file.metadata()?;
        let mut magic = [0; 4];
        file.read_exact(&mut magic)?;
        if !meta.is_file()
            || meta.dev() != dev
            || meta.ino() != ino
            || &magic != b"\x7fELF"
            || args.len() > 2048
        {
            return Err(invalid());
        }
        let argv = strings([path].into_iter().chain(args))?;
        let block = env.strip_suffix(&[0, 0]).ok_or_else(invalid)?;
        let mut values = vec![];
        for entry in block.split(|&u| u == 0).filter(|s| !s.is_empty()) {
            let item = String::from_utf16(entry).map_err(|_| invalid())?;
            let (key, _) = item.split_once('=').ok_or_else(invalid)?;
            if key.is_empty() || !key.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_') {
                return Err(invalid());
            }
            values.push(item)
        }
        Ok(Self {
            file,
            dir: CString::new(dir).map_err(|_| invalid())?,
            argv,
            env: strings(values.into_iter())?,
        })
    }
}

/// Only used in the dedicated single-session worker. A new session isolates
/// terminal signals; the worker adopts any descendants that detached from it.
pub struct Child {
    pub pid: u32,
    gate: RefCell<Option<UnixStream>>,
    registered: bool,
    drained: Cell<bool>,
}
impl Child {
    pub(crate) fn suspended(req: &mut Request) -> Option<(Self, File)> {
        let image = Image::parse(&req.exe, &req.command, &req.cwd, &req.env).ok()?;
        let mut pair = [-1; 2];
        // SAFETY: pipe2 initializes both slots with fresh, owned descriptors.
        let (reader, writer) = unsafe {
            if libc::pipe2(pair.as_mut_ptr(), libc::O_CLOEXEC) != 0 {
                return None;
            }
            (File::from_raw_fd(pair[0]), File::from_raw_fd(pair[1]))
        };
        Some((Self::start(image, &reader, false).ok()?, writer))
    }

    /// Spawn behind the same registration gate, with the slave as stdin/out/err.
    ///
    /// # Safety
    /// The caller must be a single-purpose, single-threaded helper without
    /// other children. This worker becomes its own descendant subreaper.
    pub unsafe fn tty(
        exe: &[u16],
        command: &[u16],
        cwd: &[u16],
        env: &[u16],
        slave: &File,
    ) -> io::Result<Self> {
        Self::start(Image::parse(exe, command, cwd, env)?, slave, true)
    }

    fn start(image: Image, input: &File, tty: bool) -> io::Result<Self> {
        let (mut gate, remote) = UnixStream::pair()?;
        gate.set_read_timeout(Some(Duration::from_secs(10)))?;
        let argv = pointers(&image.argv);
        let env = pointers(&image.env);
        let io = input.as_raw_fd();
        let control = remote.as_raw_fd();
        let parent_gate = gate.as_raw_fd();
        let exe = image.file.as_raw_fd();
        let dir = image.dir.as_ptr();
        if [io, control, parent_gate, exe].iter().any(|&fd| fd < 3) {
            return Err(invalid());
        }
        // SAFETY: no threads exist yet. Only descriptor operations, signal
        // setup and exec are used in the child. All strings, vectors and
        // pointers are prepared above. No unwind or destructor runs there.
        let pid = unsafe {
            if libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0 {
                return Err(io::Error::last_os_error());
            }
            let parent = libc::getpid();
            let pid = libc::fork();
            if pid == 0 {
                libc::close(parent_gate);
                if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL, 0, 0, 0) != 0
                    || libc::getppid() != parent
                    || libc::setsid() < 0
                    || libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0
                    || libc::chdir(dir) != 0
                    || libc::dup2(io, 0) < 0
                    || (tty
                        && (libc::ioctl(io, libc::TIOCSCTTY, 0) != 0
                            || libc::dup2(io, 1) < 0
                            || libc::dup2(io, 2) < 0))
                {
                    libc::_exit(126)
                }
                libc::close(io);
                libc::signal(libc::SIGPIPE, libc::SIG_DFL);
                let mut byte = 1u8;
                let addr = ptr::addr_of_mut!(byte).cast();
                if libc::write(control, addr, 1) != 1
                    || libc::read(control, addr, 1) != 1
                    || byte != 1
                {
                    libc::_exit(126)
                }
                libc::fexecve(exe, argv.as_ptr(), env.as_ptr());
                byte = 0;
                let _ = libc::write(control, ptr::addr_of!(byte).cast(), 1);
                libc::_exit(127)
            }
            pid
        };
        if pid < 0 {
            return Err(io::Error::last_os_error());
        }
        drop(remote);
        let mut child = Self {
            pid: pid as u32,
            gate: RefCell::new(None),
            registered: false,
            drained: Cell::new(false),
        };
        let mut ready = [0u8; 1];
        gate.read_exact(&mut ready)?;
        if ready != [1] {
            return Err(invalid());
        }
        child.registered = true;
        child.gate.replace(Some(gate));
        Ok(child)
    }

    pub fn registered(&self) -> bool {
        self.registered && !self.drained.get()
    }
    pub fn resume(&self) -> bool {
        let Some(mut gate) = self.gate.take() else {
            return false;
        };
        self.registered() && gate.write_all(&[1]).is_ok() && matches!(gate.read(&mut [0]), Ok(0))
    }
    /// Observe without reaping. The leader PID must remain reserved until
    /// stop_and_confirm has signalled its entire original process group.
    pub fn poll(&self, ms: u32) -> io::Result<Option<u32>> {
        if !self.registered() {
            return Err(invalid());
        }
        // SAFETY: waitid writes one siginfo structure for our unreaped leader.
        unsafe {
            let mut status: libc::siginfo_t = std::mem::zeroed();
            if libc::waitid(
                libc::P_PID,
                self.pid,
                &mut status,
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            ) != 0
            {
                return Err(io::Error::last_os_error());
            }
            if status.si_pid() == self.pid as i32 {
                let code = status.si_status() as u32;
                return Ok(Some(if status.si_code == libc::CLD_EXITED {
                    code
                } else {
                    128 + code
                }));
            }
        }
        std::thread::sleep(Duration::from_millis(ms.min(100) as u64));
        Ok(None)
    }
    pub fn stop_and_confirm(&self) -> bool {
        if self.drained.replace(true) {
            return true;
        }
        self.gate.take();
        // SAFETY: the leader has not yet been reaped. The session ID
        // therefore cannot be reused by an unrelated process group.
        unsafe {
            if self.registered {
                libc::kill(-(self.pid as i32), libc::SIGKILL);
            }
            libc::kill(self.pid as i32, libc::SIGKILL);
        }
        reap()
    }
}
impl Drop for Child {
    fn drop(&mut self) {
        self.stop_and_confirm();
    }
}

fn reap() -> bool {
    let deadline = Instant::now() + Duration::from_secs(3);
    let children = format!("/proc/self/task/{}/children", std::process::id());
    loop {
        if Instant::now() >= deadline {
            return false;
        }
        // SAFETY: helper is the sole child reaper of this process. A direct
        // child's PID cannot be reused until reaped in this loop.
        let result = unsafe { libc::waitpid(-1, ptr::null_mut(), libc::WNOHANG) };
        if result > 0 {
            continue;
        }
        if result < 0 {
            let e = io::Error::last_os_error();
            if e.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return e.raw_os_error() == Some(libc::ECHILD);
        }
        // Detached grandchildren are reparented here as their parents exit.
        if let Ok(list) = fs::read_to_string(&children) {
            for pid in list
                .split_whitespace()
                .filter_map(|s| s.parse::<i32>().ok())
                .filter(|&n| n > 1)
            {
                // SAFETY: positive PIDs from this helper's own kernel list.
                unsafe {
                    libc::kill(pid, libc::SIGKILL);
                }
            }
        }
        std::thread::sleep(Duration::from_millis(8));
    }
}
