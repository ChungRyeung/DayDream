//! Supervision for the official clients' structured pipes. Unlike a PTY,
//! no echoed terminal output is parsed as protocol frames.
#[cfg(windows)]
use std::os::windows::io::{AsRawHandle, OwnedHandle};
use std::{
    io,
    process::{Child, Command, Stdio},
};
pub struct Guard {
    reaped: bool,
    child: Child,
    #[cfg(windows)]
    _job: OwnedHandle,
}
impl Guard {
    pub fn spawn(cmd: &mut Command) -> io::Result<Self> {
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            use windows::Win32::{
                Foundation::HANDLE, System::JobObjects::AssignProcessToJobObject,
            };
            let job = super::platform::job()?;
            let mut child = cmd.creation_flags(0x08000000).spawn()?;
            // SAFETY: both handles remain owned and live. No question or
            // protocol request is written until membership is established.
            if unsafe {
                AssignProcessToJobObject(HANDLE(job.as_raw_handle()), HANDLE(child.as_raw_handle()))
            }
            .is_err()
            {
                let _ = child.kill();
                let _ = child.wait();
                return Err(io::Error::other("job assignment"));
            }
            Ok(Self {
                child,
                _job: job,
                reaped: false,
            })
        }
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::process::CommandExt;
            Ok(Self {
                child: cmd.process_group(0).spawn()?,
                reaped: false,
            })
        }
    }
    pub fn finished(&mut self) -> io::Result<Option<bool>> {
        let status = self.child.try_wait()?;
        self.reaped = status.is_some();
        Ok(status.map(|s| s.success()))
    }
    pub fn pipes(
        &mut self,
    ) -> io::Result<(
        std::process::ChildStdin,
        std::process::ChildStdout,
        std::process::ChildStderr,
    )> {
        let lost = || io::Error::other("pipes lost");
        Ok((
            self.child.stdin.take().ok_or_else(lost)?,
            self.child.stdout.take().ok_or_else(lost)?,
            self.child.stderr.take().ok_or_else(lost)?,
        ))
    }
}
impl Drop for Guard {
    fn drop(&mut self) {
        if self.reaped {
            return;
        }
        #[cfg(target_os = "linux")]
        {
            let group = self.child.id() as i32;
            // SAFETY: spawn created a separate group using process_group(0).
            // This private child hasn't been reaped, so its pid cannot recycle.
            if group > 1 {
                unsafe {
                    libc::kill(-group, libc::SIGKILL);
                }
            }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
