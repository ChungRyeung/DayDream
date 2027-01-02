//! Win32-only ownership boundary. The daemon owns neither a duplicated job
//! handle nor a handle inherited by the shell. Never resume an unverified job.
use crate::{Config, Size};
use std::{
    fs::File,
    io,
    mem::size_of,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    ptr::{from_mut, from_ref},
    sync::{Arc, Mutex},
    thread::sleep,
    time::{Duration, Instant},
};
use windows::{
    Win32::{
        Foundation::{HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT},
        System::{
            Console::{COORD, ClosePseudoConsole, CreatePseudoConsole, HPCON, ResizePseudoConsole},
            JobObjects::{
                CreateJobObjectW, IsProcessInJob, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
                JobObjectBasicAccountingInformation, JobObjectExtendedLimitInformation,
                QueryInformationJobObject, SetInformationJobObject, TerminateJobObject,
            },
            Pipes::CreatePipe,
            Threading::{
                CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, CreateProcessW,
                DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT, GetExitCodeProcess,
                InitializeProcThreadAttributeList, LPPROC_THREAD_ATTRIBUTE_LIST,
                PROC_THREAD_ATTRIBUTE_JOB_LIST, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
                PROCESS_INFORMATION, ResumeThread, STARTF_USESTDHANDLES, STARTUPINFOEXW,
                UpdateProcThreadAttribute, WaitForSingleObject,
            },
        },
    },
    core::{BOOL, PCWSTR, PWSTR},
};

/// Desktop shortcuts normally inherit neither the packaged Codex path nor
/// its launcher's environment. Resolve only the current user's registered
/// package with the known publisher, never search arbitrary project files.
pub(crate) fn codex_package() -> Option<std::path::PathBuf> {
    use windows::{
        Win32::Storage::Packaging::Appx::{
            FindPackagesByPackageFamily, GetPackagePathByFullName, PACKAGE_FILTER_HEAD,
        },
        core::w,
    };
    let mut names = [PWSTR::null(); 4];
    let mut count = names.len() as u32;
    let mut buffer = [0u16; 1024];
    let mut size = buffer.len() as u32;
    // SAFETY: the pointer array and backing UTF-16 storage are writable for
    // the lengths given by count and size. All returned pointers stay local.
    unsafe {
        FindPackagesByPackageFamily(
            w!("OpenAI.Codex_2p2nqsd0c76g0"),
            PACKAGE_FILTER_HEAD,
            &mut count,
            Some(names.as_mut_ptr()),
            &mut size,
            Some(PWSTR(buffer.as_mut_ptr())),
            None,
        )
        .ok()
        .ok()?;
    }
    if count != 1 || names[0].is_null() {
        return None;
    }
    let mut path = vec![0u16; 32768];
    let mut length = path.len() as u32;
    // SAFETY: names[0] is the single nul-terminated name in buffer; path
    // owns length writable UTF-16 units until the API call returns.
    unsafe {
        GetPackagePathByFullName(
            PCWSTR(names[0].0),
            &mut length,
            Some(PWSTR(path.as_mut_ptr())),
        )
        .ok()
        .ok()?;
    }
    let units = path.get(..length as usize)?.strip_suffix(&[0])?;
    let root = std::path::PathBuf::from(String::from_utf16(units).ok()?);
    let package = root.file_name()?.to_str()?.to_ascii_lowercase();
    let version = package
        .strip_prefix("openai.codex_")?
        .strip_suffix("_x64__2p2nqsd0c76g0")?;
    if version.is_empty() || !version.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        return None;
    }
    Some(root.join(r"app\resources\codex.exe"))
}

pub(crate) fn physical_bytes() -> Option<u64> {
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    let mut status = MEMORYSTATUSEX {
        dwLength: size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    // SAFETY: Win32 writes into a live, correctly sized MEMORYSTATUSEX.
    unsafe {
        GlobalMemoryStatusEx(&mut status).ok()?;
    }
    Some(status.ullTotalPhys)
}

fn handle(owned: &impl AsRawHandle) -> HANDLE {
    HANDLE(owned.as_raw_handle())
}
fn pipe() -> io::Result<(File, File)> {
    let (mut read, mut write) = (HANDLE::default(), HANDLE::default());
    // SAFETY: on success, the handles are distinct, valid, and not inheritable.
    unsafe {
        CreatePipe(&mut read, &mut write, None, 65536)?;
        Ok((
            File::from_raw_handle(read.0),
            File::from_raw_handle(write.0),
        ))
    }
}
pub(super) fn job() -> io::Result<OwnedHandle> {
    let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: one owner, no inherited handle. The typed input matches its class.
    unsafe {
        let h = OwnedHandle::from_raw_handle(CreateJobObjectW(None, PCWSTR::null())?.0);
        SetInformationJobObject(
            handle(&h),
            JobObjectExtendedLimitInformation,
            from_ref(&info).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )?;
        Ok(h)
    }
}
fn coord(Size(x, y): Size) -> COORD {
    COORD { X: x, Y: y }
}

/// Resize and shutdown must never race on an opaque HPCON.
pub struct Console(Mutex<Option<HPCON>>);
impl Console {
    /// Resize in character cells. A closed session cannot be reopened.
    pub fn resize(&self, size: Size) -> io::Result<()> {
        let guard = self
            .0
            .lock()
            .map_err(|_| io::Error::other("invalid console"))?;
        let h = guard.ok_or_else(|| io::Error::other("console closed"))?;
        // SAFETY: the guard holds the initialized console through this call.
        unsafe { ResizePseudoConsole(h, coord(size))? };
        Ok(())
    }
    fn close(&self) {
        let h = self.0.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(h) = h {
            // SAFETY: taking the option transfers sole ownership exactly once.
            unsafe { ClosePseudoConsole(h) };
        }
    }
}
impl Drop for Console {
    fn drop(&mut self) {
        self.close()
    }
}

struct Attributes(LPPROC_THREAD_ATTRIBUTE_LIST);
impl Drop for Attributes {
    fn drop(&mut self) {
        // SAFETY: the list was initialized and its backing allocation remains live.
        unsafe { DeleteProcThreadAttributeList(self.0) }
    }
}
struct Child {
    process: OwnedHandle,
    thread: OwnedHandle,
    pid: u32,
}
fn create(config: &mut Config, job: HANDLE, console: HPCON) -> io::Result<Child> {
    let mut size = 0;
    // SAFETY: discovery pass accepts no input buffer and returns the required size.
    let _ = unsafe { InitializeProcThreadAttributeList(None, 2, None, &mut size) };
    if size == 0 || size > 65536 {
        return Err(io::Error::other("invalid startup attribute size"));
    }
    let mut storage = vec![0usize; size.div_ceil(size_of::<usize>())];
    let ptr = LPPROC_THREAD_ATTRIBUTE_LIST(storage.as_mut_ptr().cast());
    let mut child = PROCESS_INFORMATION::default();
    // SAFETY: list storage is aligned, sized above, and survives deletion.
    // The job handle array and HPCON survive CreateProcessW. This API receives
    // HPCON by value and a pointer for the job list. Neither handle is inherited.
    unsafe {
        InitializeProcThreadAttributeList(Some(ptr), 2, None, &mut size)?;
        let attrs = Attributes(ptr);
        UpdateProcThreadAttribute(
            attrs.0,
            0,
            PROC_THREAD_ATTRIBUTE_JOB_LIST as usize,
            Some(from_ref(&job).cast()),
            size_of::<HANDLE>(),
            None,
            None,
        )?;
        UpdateProcThreadAttribute(
            attrs.0,
            0,
            PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
            Some(console.0 as *const _),
            size_of::<HPCON>(),
            None,
            None,
        )?;
        let mut startup = STARTUPINFOEXW::default();
        startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        // Explicit null standard handles prevent inheriting daemon pipes.
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.lpAttributeList = attrs.0;
        // SAFETY: Config validates NUL termination and mutable UTF-16 command
        // storage. PROCESS_INFORMATION transfers both handles on success.
        CreateProcessW(
            PCWSTR(config.exe.as_ptr()),
            Some(PWSTR(config.command.as_mut_ptr())),
            None,
            None,
            false,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED,
            Some(config.env.as_ptr().cast()),
            PCWSTR(config.cwd.as_ptr()),
            &startup.StartupInfo,
            &mut child,
        )?;
        Ok(Child {
            process: OwnedHandle::from_raw_handle(child.hProcess.0),
            thread: OwnedHandle::from_raw_handle(child.hThread.0),
            pid: child.dwProcessId,
        })
    }
}

/// A job with one suspended root and its console. Closing the final job
/// handle also terminates descendants when the host exits abnormally.
pub struct Session {
    job: OwnedHandle,
    console: Arc<Console>,
    child: Child,
    resumed: bool,
}
impl Session {
    /// Create one suspended root atomically inside a non-inheritable job.
    /// Returned files are input and output, respectively.
    pub fn open(mut config: Config) -> io::Result<(Self, File, File)> {
        let job = job()?;
        let (input, writer) = pipe()?;
        let (reader, output) = pipe()?;
        // SAFETY: each pipe end is valid for the duration of console setup
        // and process creation. Our duplicates close before returning.
        let h =
            unsafe { CreatePseudoConsole(coord(config.size), handle(&input), handle(&output), 0)? };
        let console = Arc::new(Console(Mutex::new(Some(h))));
        let child = create(&mut config, handle(&job), h)?;
        Ok((
            Self {
                job,
                console,
                child,
                resumed: false,
            },
            writer,
            reader,
        ))
    }
    /// Shared controller permits resizing, but cannot duplicate the job.
    pub fn console(&self) -> Arc<Console> {
        self.console.clone()
    }
    /// Verify enrollment before exposing the PID or making a launch decision.
    pub fn enrolled_pid(&self) -> io::Result<u32> {
        let mut enrolled = BOOL::default();
        // SAFETY: both handles are live; no child code has to run for this query.
        unsafe {
            IsProcessInJob(
                handle(&self.child.process),
                Some(handle(&self.job)),
                &mut enrolled,
            )?;
        }
        if !enrolled.as_bool() || self.child.pid == 0 {
            return Err(io::Error::other("job enrollment failed"));
        }
        Ok(self.child.pid)
    }
    /// Resume exactly once after the PC acknowledges child registration.
    pub fn resume(&mut self) -> io::Result<()> {
        self.enrolled_pid()?;
        // SAFETY: the primary thread is retained from suspended creation.
        if self.resumed || unsafe { ResumeThread(handle(&self.child.thread)) } != 1 {
            return Err(io::Error::other("could not resume"));
        }
        self.resumed = true;
        Ok(())
    }
    /// Wait up to 25 ms. An actual exit code of 259 is preserved.
    pub fn poll(&self) -> io::Result<Option<u32>> {
        let process = handle(&self.child.process);
        // SAFETY: process is live through both calls; code is writable.
        unsafe {
            match WaitForSingleObject(process, 25) {
                WAIT_TIMEOUT => Ok(None),
                WAIT_OBJECT_0 => {
                    let mut code = 0;
                    GetExitCodeProcess(process, &mut code)?;
                    Ok(Some(code))
                }
                _ => Err(io::Error::last_os_error()),
            }
        }
    }
    /// End all descendants, require zero active processes within three
    /// seconds, then close ConPTY while another thread drains buffered output.
    pub fn finish(self) -> io::Result<()> {
        let job = handle(&self.job);
        let until = Instant::now() + Duration::from_secs(3);
        // SAFETY: job is live throughout. Typed accounting buffer corresponds
        // exactly to the requested information class.
        unsafe {
            TerminateJobObject(job, 1)?;
            loop {
                let mut stats = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
                QueryInformationJobObject(
                    Some(job),
                    JobObjectBasicAccountingInformation,
                    from_mut(&mut stats).cast(),
                    size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                    None,
                )?;
                if stats.ActiveProcesses == 0 {
                    break;
                }
                if Instant::now() >= until {
                    return Err(io::Error::other("job drain timeout"));
                }
                sleep(Duration::from_millis(10));
            }
        }
        self.console.close();
        Ok(())
    }
}
