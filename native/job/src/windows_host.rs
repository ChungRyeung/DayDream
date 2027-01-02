//! Win32 boundary. No child handle escapes this process, except the three
//! explicit stdio handles passed to the target itself.
use crate::protocol::Request;
use std::fs::File;
use std::mem::{size_of, size_of_val};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::ptr::from_ref;
use std::time::{Duration, Instant};
use windows::Win32::{
    Foundation::{HANDLE, HANDLE_FLAG_INHERIT, SetHandleInformation, WAIT_OBJECT_0, WAIT_TIMEOUT},
    System::{
        Console::{GetStdHandle, STD_ERROR_HANDLE, STD_OUTPUT_HANDLE},
        JobObjects::*,
        Pipes::CreatePipe,
        Threading::*,
    },
};
use windows::core::{BOOL, PCWSTR, PWSTR};

struct Attributes {
    raw: LPPROC_THREAD_ATTRIBUTE_LIST,
    _storage: Vec<usize>,
}
impl Drop for Attributes {
    fn drop(&mut self) {
        // SAFETY: created once by Initialize* and dropped before _storage.
        unsafe { DeleteProcThreadAttributeList(self.raw) }
    }
}
impl Attributes {
    fn new() -> Option<Self> {
        let mut n = 0;
        // SAFETY: first call only requests a size. The Vec's allocation stays
        // aligned and stable until DeleteProcThreadAttributeList completes.
        unsafe {
            let _ = InitializeProcThreadAttributeList(None, 2, None, &mut n);
            if !(1..=1_048_576).contains(&n) {
                return None;
            }
            let mut storage = vec![0_usize; n.div_ceil(size_of::<usize>())];
            let raw = LPPROC_THREAD_ATTRIBUTE_LIST(storage.as_mut_ptr().cast());
            InitializeProcThreadAttributeList(Some(raw), 2, None, &mut n).ok()?;
            Some(Self {
                raw,
                _storage: storage,
            })
        }
    }
    // SAFETY: the caller must retain values until the list is destroyed.
    unsafe fn set(&mut self, key: u32, values: &[HANDLE]) -> Option<()> {
        unsafe {
            UpdateProcThreadAttribute(
                self.raw,
                0,
                key as usize,
                Some(values.as_ptr().cast()),
                size_of_val(values),
                None,
                None,
            )
            .ok()
        }
    }
}
fn raw(handle: &OwnedHandle) -> HANDLE {
    HANDLE(handle.as_raw_handle())
}

fn new_job() -> Option<OwnedHandle> {
    // SAFETY: the anonymous job is exclusively owned. The information buffer
    // has the exact length and type required by JobObjectExtendedLimitInformation.
    unsafe {
        let job = OwnedHandle::from_raw_handle(CreateJobObjectW(None, None).ok()?.0);
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(
            raw(&job),
            JobObjectExtendedLimitInformation,
            from_ref(&limits).cast(),
            size_of_val(&limits) as u32,
        )
        .ok()?;
        Some(job)
    }
}
fn pipe() -> Option<(OwnedHandle, File)> {
    let (mut r, mut w) = (HANDLE::default(), HANDLE::default());
    // SAFETY: CreatePipe initializes both exclusively owned handles on success.
    unsafe {
        CreatePipe(&mut r, &mut w, None, 0).ok()?;
        Some((
            OwnedHandle::from_raw_handle(r.0),
            File::from_raw_handle(w.0),
        ))
    }
}
pub struct Child {
    job: OwnedHandle,
    process: OwnedHandle,
    thread: OwnedHandle,
    pub pid: u32,
}
impl Child {
    pub fn suspended(req: &mut Request) -> Option<(Self, File)> {
        let job = new_job()?;
        let (input, writer) = pipe()?;
        // SAFETY: borrowed inheritable handles live through CreateProcessW.
        // The job handle itself is deliberately absent from HANDLE_LIST.
        unsafe {
            let stdout = GetStdHandle(STD_OUTPUT_HANDLE).ok()?;
            let stderr = GetStdHandle(STD_ERROR_HANDLE).ok()?;
            let handles = [raw(&input), stdout, stderr];
            for h in handles {
                SetHandleInformation(h, HANDLE_FLAG_INHERIT.0, HANDLE_FLAG_INHERIT).ok()?;
            }
            let jobs = [raw(&job)];
            let mut attrs = Attributes::new()?;
            attrs.set(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &handles)?;
            attrs.set(PROC_THREAD_ATTRIBUTE_JOB_LIST, &jobs)?;
            let info = STARTUPINFOEXW {
                StartupInfo: STARTUPINFOW {
                    cb: size_of::<STARTUPINFOEXW>() as u32,
                    dwFlags: STARTF_USESTDHANDLES,
                    hStdInput: raw(&input),
                    hStdOutput: stdout,
                    hStdError: stderr,
                    ..Default::default()
                },
                lpAttributeList: attrs.raw,
            };
            let mut pi = PROCESS_INFORMATION::default();
            // The private decoder provides NUL-terminated fields, a mutable
            // command and a double-NUL-terminated UTF-16 environment.
            CreateProcessW(
                PCWSTR(req.exe.as_ptr()),
                Some(PWSTR(req.command.as_mut_ptr())),
                None,
                None,
                true,
                CREATE_NO_WINDOW
                    | CREATE_SUSPENDED
                    | CREATE_UNICODE_ENVIRONMENT
                    | EXTENDED_STARTUPINFO_PRESENT,
                Some(req.env.as_ptr().cast()),
                PCWSTR(req.cwd.as_ptr()),
                from_ref(&info).cast(),
                &mut pi,
            )
            .ok()?;
            Some((
                Self {
                    job,
                    process: OwnedHandle::from_raw_handle(pi.hProcess.0),
                    thread: OwnedHandle::from_raw_handle(pi.hThread.0),
                    pid: pi.dwProcessId,
                },
                writer,
            ))
        }
    }

    fn active(&self) -> Option<u32> {
        let mut stats = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        // SAFETY: job handle is alive and stats has the matching information class.
        unsafe {
            QueryInformationJobObject(
                Some(raw(&self.job)),
                JobObjectBasicAccountingInformation,
                (&raw mut stats).cast(),
                size_of_val(&stats) as u32,
                None,
            )
            .ok()?;
        }
        Some(stats.ActiveProcesses)
    }
    pub fn registered(&self) -> bool {
        let mut member = BOOL::default();
        // SAFETY: both handles are exclusively owned through this call.
        let observed =
            unsafe { IsProcessInJob(raw(&self.process), Some(raw(&self.job)), &mut member) };
        observed.is_ok() && member.as_bool() && self.pid != 0 && self.active() == Some(1)
    }
    pub fn resume(&self) -> bool {
        // SAFETY: only the primary thread of this suspended process is resumed.
        unsafe { ResumeThread(raw(&self.thread)) == 1 }
    }
    pub fn poll(&self, ms: u32) -> Result<Option<u32>, ()> {
        // SAFETY: process handle is alive; read the status only after signalled.
        unsafe {
            match WaitForSingleObject(raw(&self.process), ms) {
                WAIT_TIMEOUT => Ok(None),
                WAIT_OBJECT_0 => {
                    let mut code = 0;
                    GetExitCodeProcess(raw(&self.process), &mut code).map_err(|_| ())?;
                    Ok(Some(code))
                }
                _ => Err(()),
            }
        }
    }
    pub fn stop_and_confirm(&self) -> bool {
        // SAFETY: the job contains only this command and its descendants.
        if unsafe { TerminateJobObject(raw(&self.job), 1) }.is_err() {
            return false;
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            match self.active() {
                Some(0) => return true,
                Some(_) => std::thread::sleep(Duration::from_millis(10)),
                None => return false,
            }
        }
        false
    }
}
