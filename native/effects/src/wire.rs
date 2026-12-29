//! Bounded, private line protocol. No environment-derived fallback paths.
use super::{INVALID, Outcome};
use std::io::{self, BufRead, Read};

pub(crate) struct Input {
    root: String,
    reader: io::StdinLock<'static>,
}

impl Input {
    pub fn new(root: String) -> Outcome<Self> {
        if root.len() < 4
            || root.ends_with(std::path::MAIN_SEPARATOR)
            || (cfg!(target_os = "linux") && !root.starts_with('/'))
            || root.chars().any(char::is_control)
        {
            return Err(INVALID);
        }
        Ok(Self {
            root,
            reader: io::stdin().lock(),
        })
    }
    pub fn line(&mut self, limit: usize) -> Outcome<String> {
        let mut text = String::new();
        (&mut self.reader)
            .take((limit + 2) as u64)
            .read_line(&mut text)
            .map_err(|_| INVALID)?;
        if text.pop() != Some('\n') || text.len() > limit || text.chars().any(char::is_control) {
            return Err(INVALID);
        }
        Ok(text)
    }
    pub fn path(&mut self) -> Outcome<String> {
        let path = self.line(98_304)?;
        let suffix = path
            .strip_prefix(&self.root)
            .and_then(|p| p.strip_prefix(std::path::MAIN_SEPARATOR))
            .ok_or(INVALID)?;
        if suffix.is_empty()
            || suffix.split(std::path::MAIN_SEPARATOR).any(|part| {
                part.is_empty()
                    || part.ends_with(['.', ' '])
                    || part.contains(['/', '\\', ':', '|', '*', '?', '<', '>', '"'])
                    || part.eq_ignore_ascii_case(".git")
            })
        {
            return Err(INVALID);
        }
        Ok(path)
    }
    pub fn count(&mut self, max: usize) -> Outcome<usize> {
        self.line(3)?
            .parse::<usize>()
            .ok()
            .filter(|n| (1..=max).contains(n))
            .ok_or(INVALID)
    }
}

pub(crate) fn check(accepted: bool, code: u8) -> Outcome<()> {
    if accepted { Ok(()) } else { Err(code) }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reject_root_only_or_unbounded_input() {
        assert!(Input::new("D:\\".into()).is_err());
        assert!(Input::new("".into()).is_err());
        assert!(Input::new("D:\\bad\nroot".into()).is_err());
    }
}
