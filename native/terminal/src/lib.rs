//! Display state for one DayDream pane. This crate owns no PTY or input handle.
//!
//! Feed bytes from the same session in order. Switching sessions or receiving
//! a new full snapshot requires [Terminal::reset] before replay.
//!
//! # Example
//!
//! Grids use columns first. A blank row is an empty string.
//!
//!     use dd_terminal::Terminal;
//!     let mut pane = Terminal::new(70, 2);
//!     pane.feed(b"\x1b[32mReady\x1b[0m\r\n");
//!     pane.feed("한글 😀".as_bytes());
//!     assert_eq!(pane.lines(), ["Ready", "한글 😀"]);

#![forbid(unsafe_code)]

pub use vt100::Color;

/// Maximum retained primary-screen rows, matching the M0 browser fixture.
pub const SCROLLBACK_ROWS: usize = 1_500;

/// One streaming VT decoder and its primary and alternate screen grids.
/// No raw replay log or OS callback is attached to the parser.
pub struct Terminal {
    parser: vt100::Parser,
}

// The daemon caps live terminals at 420x190. Allow smaller synthetic
// viewports, with room for at least one double-width character.
fn dimensions(cols: u16, rows: u16) -> (u16, u16) {
    (cols.clamp(2, 420), rows.clamp(1, 190))
}

impl Terminal {
    /// Creates an empty pane with dimensions clamped to 2–420 columns and 1–190 rows.
    #[must_use]
    pub fn new(cols: u16, rows: u16) -> Self {
        let (cols, rows) = dimensions(cols, rows);
        Self {
            parser: vt100::Parser::new(rows, cols, SCROLLBACK_ROWS),
        }
    }

    /// Consumes arbitrary byte fragments, preserving partial UTF-8 and escape sequences.
    pub fn feed(&mut self, bytes: &[u8]) {
        self.parser.process(bytes);
    }

    /// Changes the local grid without sending resize requests to any session.
    /// Shrinking can crop cells. Historical lines are not reflowed.
    pub fn resize(&mut self, cols: u16, rows: u16) {
        let (cols, rows) = dimensions(cols, rows);
        if self.parser.screen().size() != (rows, cols) {
            self.parser.screen_mut().set_size(rows, cols);
        }
    }

    /// Returns the visible text rows, including empty rows, without ANSI controls.
    /// Style and width information remains available through [Self::screen].
    #[must_use]
    pub fn lines(&self) -> Vec<String> {
        let screen = self.screen();
        screen.rows(0, screen.size().1).collect()
    }

    /// Read-only access to styled cells, cursor and VT modes in row/column order.
    #[must_use]
    pub fn screen(&self) -> &vt100::Screen {
        self.parser.screen()
    }

    /// Resolve style from the lead cell of a double-column glyph. The
    /// second column is a placeholder in vt100 but xterm renders both.
    pub fn style_cell(&self, row: u16, col: u16) -> Option<&vt100::Cell> {
        let cell = self.screen().cell(row, col)?;
        if cell.is_wide_continuation() && col > 0 {
            self.screen().cell(row, col - 1)
        } else {
            Some(cell)
        }
    }

    /// Sets the viewport offset from the newest row and returns the actual
    /// number of rows scrolled back. An offset of zero follows live output.
    pub fn scrollback(&mut self, offset: usize) -> usize {
        self.parser.screen_mut().set_scrollback(offset);
        self.screen().scrollback()
    }

    /// Drops both grids, history and in-progress decoder state. Keeps the pane size.
    pub fn reset(&mut self) {
        let (rows, cols) = self.screen().size();
        *self = Self::new(cols, rows);
    }
}

/// Four identical colored lines for one step of migration/m0/browser/scenario.js.
/// The M0 benchmark replays steps 1 through 40.
#[must_use]
pub fn sample_payload(step: u32) -> Vec<u8> {
    format!("\x1b[32mM0 #{step}\x1b[0m 한글 😀 review\r\n")
        .repeat(4)
        .into_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn m0_replay_byte_count_and_visible_rows() {
        let mut pane = Terminal::new(70, 17);
        pane.feed(b"M0 pane 0\r\n");
        let mut bytes = 0;
        for step in 1..=40 {
            let payload = sample_payload(step);
            bytes += payload.len();
            pane.feed(&payload);
        }
        let mut expected = Vec::new();
        for step in 37..=40 {
            for _ in 0..4 {
                expected.push(format!("M0 #{step} 한글 😀 review"));
            }
        }
        expected.push(String::new());
        assert_eq!(pane.lines(), expected);
        assert_eq!(bytes, 5_724);
    }

    #[test]
    fn split_invariance_for_utf8_ansi_and_cursor_state() {
        let payload = sample_payload(27);
        let mut whole = Terminal::new(70, 17);
        whole.feed(&payload);
        for split in 0..=payload.len() {
            let mut pane = Terminal::new(70, 17);
            pane.feed(&payload[..split]);
            pane.feed(&payload[split..]);
            assert_eq!(
                pane.screen().state_formatted(),
                whole.screen().state_formatted(),
                "split={split}"
            );
        }
        let mut single_bytes = Terminal::new(70, 17);
        for byte in payload.chunks(1) {
            single_bytes.feed(byte);
        }
        assert_eq!(single_bytes.lines(), whole.lines());
        assert_eq!(single_bytes.screen().cursor_position(), (4, 0));
    }

    #[test]
    fn legacy_grid_has_wide_hangul_single_column_emoji_and_shared_color() {
        let mut pane = Terminal::new(20, 3);
        pane.feed("\x1b[32m한글😀\x1b[0m!".as_bytes());
        assert_eq!(pane.screen().cursor_position(), (0, 6));
        assert_eq!(
            pane.style_cell(0, 1).unwrap().fgcolor(),
            vt100::Color::Idx(2)
        );
        assert_eq!(
            pane.style_cell(0, 3).unwrap().fgcolor(),
            vt100::Color::Idx(2)
        );
        assert_eq!(
            pane.screen().cell(0, 0).unwrap().fgcolor(),
            vt100::Color::Idx(2)
        );
        assert_eq!(
            pane.screen().cell(0, 5).unwrap().fgcolor(),
            vt100::Color::Default
        );
        assert_eq!(pane.lines(), ["한글😀!", "", ""]);
    }

    #[test]
    fn erase_and_overwrite_then_restore_primary_screen() {
        let mut pane = Terminal::new(20, 3);
        pane.feed(b"pending\rOK\x1b[K");
        assert_eq!(pane.lines(), ["OK", "", ""]);
        pane.feed(b"\x1b[?1049h\x1b[H\x1b[2JALT\x1b[?25l");
        assert!(pane.screen().alternate_screen());
        assert!(pane.screen().hide_cursor());
        assert_eq!(pane.lines(), ["ALT", "", ""]);
        pane.feed(b"\x1b[?25h\x1b[?1049l");
        assert!(!pane.screen().alternate_screen());
        assert_eq!(pane.lines(), ["OK", "", ""]);
    }

    #[test]
    fn bounded_scrollback_and_reset_discard_stale_history_and_partial_bytes() {
        let mut pane = Terminal::new(20, 3);
        for _ in 0..SCROLLBACK_ROWS + 15 {
            pane.feed(b"line\r\n");
        }
        assert_eq!(pane.scrollback(usize::MAX), SCROLLBACK_ROWS);
        assert_eq!(pane.scrollback(0), 0);
        pane.feed(b"\x1b[?1049h\x1b[?2004h\xf0\x9f");
        pane.reset();
        assert_eq!(pane.scrollback(usize::MAX), 0);
        assert!(!pane.screen().alternate_screen());
        assert!(!pane.screen().bracketed_paste());
        pane.feed(b"new");
        assert_eq!(pane.lines(), ["new", "", ""]);
    }

    #[test]
    fn resize_uses_columns_first_and_bounds_oversized_reports() {
        let mut pane = Terminal::new(0, 0);
        assert_eq!(pane.screen().size(), (1, 2));
        pane.resize(15, 2);
        pane.feed(b"abc");
        pane.resize(30, 4);
        assert_eq!(pane.lines(), ["abc", "", "", ""]);
        pane.resize(u16::MAX, u16::MAX);
        assert_eq!(pane.screen().size(), (190, 420));
    }
}
