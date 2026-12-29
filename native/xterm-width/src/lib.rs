//! Private wcwidth compatibility for vt100. This is not the general-purpose
//! unicode-width crate and must not be used to measure UI labels or strings.
//! V1 uses xterm.js Unicode 6. Preserve that grid even for modern emoji.
//! The generated table uses the same MIT notices as the bundled xterm.js.
#![forbid(unsafe_code)]
mod ranges;
use ranges::RANGES;

/// The single-character query used by vt100's grid and wrap logic.
pub trait UnicodeWidthChar {
    fn width(self) -> Option<usize>;
}

impl UnicodeWidthChar for char {
    fn width(self) -> Option<usize> {
        if self.is_control() {
            return None;
        }
        let cp = self as u32;
        if cp < 127 {
            return Some(1);
        }
        let idx = RANGES.partition_point(|&(_, last, _)| last < cp);
        Some(match RANGES.get(idx) {
            Some(&(start, _, width)) if cp >= start => width,
            _ => 1,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn legacy_widths() {
        for (c, w) in [('A', 1), ('😀', 1), ('가', 2), ('界', 2), ('\u{301}', 0)] {
            assert_eq!(c.width(), Some(w));
        }
        assert_eq!('\x1b'.width(), None);
        assert!(RANGES.windows(2).all(|pair| pair[0].1 < pair[1].0));
    }
}
