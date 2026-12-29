//! Offline counterpart to migration/m0/vt/compare.mjs.
//! A line of hex is ONE write, even when it cuts a UTF-8 or VT sequence.
//! '?' snapshots the synthetic fixture. A step number checks the M0 generator.
//! No shell, PTY, credentials or terminal control sequences on stdout.
#![forbid(unsafe_code)]

use dd_terminal::{Terminal, sample_payload};
use std::io::{self, BufRead};
use vt100::Color;

const COLS: u16 = 70;
const ROWS: u16 = 17;

fn snapshot(term: &mut Terminal) {
    let history = term.scrollback(usize::MAX);
    term.scrollback(0);
    let screen = term.screen();
    let (y, x) = screen.cursor_position();
    println!(
        "{x}\t{y}\t{history}\t{}\t{}",
        screen.alternate_screen(),
        screen.bracketed_paste()
    );
    for (row, line) in term.lines().into_iter().enumerate() {
        let mut green = String::new();
        let mut hangul = String::new();
        let mut emoji = String::new();
        for col in 0..COLS {
            let cell = screen.cell(row as u16, col).unwrap();
            if term.style_cell(row as u16, col).unwrap().fgcolor() == Color::Idx(2) {
                green.push_str(&format!("{col},"));
            }
            let width = if cell.is_wide() { '2' } else { '1' };
            match cell.contents() {
                "한" | "글" => hangul.push(width),
                "😀" => emoji.push(width),
                _ => {}
            }
        }
        // Only printable fixture rows can enter the tab-separated protocol.
        assert!(!line.chars().any(char::is_control));
        println!("{line}\t{green}\t{hangul}\t{emoji}");
    }
}

fn main() {
    let mut term = Terminal::new(COLS, ROWS);
    let mut pending = Vec::new();
    for command in io::stdin().lock().lines() {
        let command = command.unwrap();
        if command == "reset" {
            assert!(pending.is_empty());
            term.reset();
        } else if let Some(step) = command.strip_prefix('?') {
            if !step.is_empty() {
                assert_eq!(pending, sample_payload(step.parse().unwrap()));
            }
            pending.clear();
            snapshot(&mut term);
        } else {
            assert!(command.is_ascii() && command.len().is_multiple_of(2));
            let start = pending.len();
            for i in (0..command.len()).step_by(2) {
                pending.push(u8::from_str_radix(&command[i..i + 2], 16).unwrap());
            }
            term.feed(&pending[start..]);
        }
    }
    assert!(pending.is_empty());
}
