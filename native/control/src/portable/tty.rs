//! An interactive terminal is restored on all normal exits. Redirected
//! streams and unsupported consoles stay on the line-oriented CLI.
#![allow(unsafe_code)]
use std::io::{self, IsTerminal};
#[cfg(windows)]
use windows::Win32::{Foundation::HANDLE, System::Console::*};
#[cfg(windows)]
pub(super) struct Raw(HANDLE, CONSOLE_MODE, HANDLE, CONSOLE_MODE);
#[cfg(target_os = "linux")]
pub(super) struct Raw(libc::termios);
impl Raw {
    pub(super) fn enter() -> Option<Self> {
        if !io::stdin().is_terminal() || !io::stdout().is_terminal() {
            return None;
        }
        // SAFETY: These are the inherited console handles, never closed by
        // this module. Both old modes are captured before either is changed.
        #[cfg(windows)]
        unsafe {
            let input = GetStdHandle(STD_INPUT_HANDLE).ok()?;
            let output = GetStdHandle(STD_OUTPUT_HANDLE).ok()?;
            let (mut old, mut out) = (CONSOLE_MODE(0), CONSOLE_MODE(0));
            GetConsoleMode(input, &mut old).ok()?;
            GetConsoleMode(output, &mut out).ok()?;
            let guard = Raw(input, old, output, out);
            SetConsoleMode(output, out | ENABLE_VIRTUAL_TERMINAL_PROCESSING).ok()?;
            SetConsoleMode(
                input,
                CONSOLE_MODE(
                    (old.0 | ENABLE_VIRTUAL_TERMINAL_INPUT.0)
                        & !(ENABLE_LINE_INPUT.0 | ENABLE_ECHO_INPUT.0 | ENABLE_PROCESSED_INPUT.0),
                ),
            )
            .ok()?;
            Some(guard)
        }
        // SAFETY: tcgetattr initializes the complete structure on success.
        // TCSANOW applies no changes to any file descriptor except stdin.
        #[cfg(target_os = "linux")]
        unsafe {
            let mut t = std::mem::MaybeUninit::uninit();
            if libc::tcgetattr(0, t.as_mut_ptr()) != 0 {
                return None;
            }
            let old = t.assume_init();
            let mut raw = old;
            raw.c_lflag &= !(libc::ICANON | libc::ECHO | libc::ISIG | libc::IEXTEN);
            raw.c_iflag &= !(libc::IXON | libc::ICRNL);
            raw.c_cc[libc::VMIN] = 1;
            raw.c_cc[libc::VTIME] = 0;
            (libc::tcsetattr(0, libc::TCSANOW, &raw) == 0).then_some(Raw(old))
        }
    }
}
impl Drop for Raw {
    fn drop(&mut self) {
        use std::io::Write;
        let _ = io::stdout().write_all(b"\x1b[?2004l\x1b[?25h\x1b[?1049l");
        let _ = io::stdout().flush();
        // SAFETY: restoring the same handles and modes captured at entry.
        #[cfg(windows)]
        unsafe {
            let _ = SetConsoleMode(self.0, self.1);
            let _ = SetConsoleMode(self.2, self.3);
        }
        #[cfg(target_os = "linux")]
        unsafe {
            libc::tcsetattr(0, libc::TCSANOW, &self.0);
        }
    }
}
