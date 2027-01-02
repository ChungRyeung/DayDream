//! Stateless drawing. No timers, processes or network requests originate here.
#![forbid(unsafe_code)]

use crate::draw::Painter;
use crate::model::{Action, Area, Focus, Preview, ROLES};
#[path = "live_scene.rs"]
mod observed;
use dd_terminal::Color;

/// ANSI base colors, the xterm 6×6×6 cube, then its grayscale ramp.
fn rgb(color: Color, fallback: u32) -> u32 {
    const BASE: [u32; 16] = [
        0x10151e, 0xf38080, 0x72d79e, 0xffd283, 0x80acff, 0xce97eb, 0x68d6df, 0xd4dbe7, 0x8291aa,
        0xffa4a4, 0x96f3bd, 0xffe3a6, 0xa4cbff, 0xecbdff, 0x9af1f8, 0xffffff,
    ];
    match color {
        Color::Default => fallback,
        Color::Rgb(r, g, b) => u32::from_be_bytes([0, r, g, b]),
        Color::Idx(i @ 0..=15) => BASE[usize::from(i)],
        Color::Idx(i @ 16..=231) => {
            let n = i - 16;
            let level = |v: u8| if v == 0 { 0 } else { 55 + v * 40 };
            u32::from_be_bytes([0, level(n / 36), level(n / 6 % 6), level(n % 6)])
        }
        Color::Idx(i) => 0x010101 * (8 + 10 * u32::from(i - 232)),
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Style {
    fg: u32,
    bg: u32,
    bold: bool,
    underline: bool,
}

struct Grid {
    area: Area,
    width: f32,
    height: f32,
    font: f32,
    ink: u32,
    paper: u32,
    contrast: bool,
}

fn reveal(start: u16, size: u16, cursor: u16) -> u16 {
    start
        .min(cursor)
        .max(cursor.saturating_sub(size.saturating_sub(1)))
}

#[test]
fn direct_cursor_stays_in_view() {
    assert_eq!(reveal(0, 28, 60), 33);
    assert_eq!(reveal(10, 15, 4), 4);
    assert_eq!(reveal(7, 15, 21), 7);
    assert_eq!(reveal(0, 1, 80), 80);
}

impl Grid {
    fn draw(
        &self,
        p: &Painter,
        term: &dd_terminal::Terminal,
        selected: bool,
        horizontal: u16,
        vertical: u16,
        typing: bool,
    ) {
        let screen = term.screen();
        let (rows, cols) = screen.size();
        let visible = rows.min((self.area.h / self.height) as u16);
        let mut left = horizontal.min(cols.saturating_sub((self.area.w / self.width) as u16));
        let total_cols = cols;
        let cols = cols.min((self.area.w / self.width) as u16);
        if visible == 0 || cols == 0 {
            return;
        }
        // At large zoom a shallow pane can fit only one of the parser's
        // two minimum rows. Keep the latest output above an empty prompt.
        let mut top = if visible == rows || screen.scrollback() != 0 {
            0
        } else if screen.alternate_screen() {
            rows.saturating_sub(visible).saturating_sub(vertical)
        } else {
            // Inspect the terminal cells in place. Avoid allocating a String
            // for every row in every visible session just to locate the tail.
            let end = (0..rows)
                .rev()
                .find(|&row| {
                    (0..total_cols)
                        .any(|c| screen.cell(row, c).is_some_and(|cell| cell.has_contents()))
                })
                .map_or(rows, |i| i + 1);
            end.min(rows)
                .saturating_sub(visible)
                .saturating_sub(vertical)
        };
        let (row, col) = screen.cursor_position();
        if typing && selected && !screen.hide_cursor() && screen.scrollback() == 0 {
            left = reveal(left, cols, col.min(total_cols - 1));
            top = reveal(top, visible, row.min(rows - 1));
        }
        let mut text = String::with_capacity(usize::from(cols));
        for row in top..top + visible {
            let y = self.area.y + f32::from(row - top) * self.height;
            let mut start = 0;
            let mut current = None;
            text.clear();
            for col in 0..cols {
                let Some(cell) = screen.cell(row, left + col) else {
                    break;
                };
                // Keep both halves of a wide glyph in the same style run.
                // Only the leading cell contributes text to DirectWrite.
                let attrs = term.style_cell(row, left + col).unwrap_or(cell);
                let mut style = Style {
                    fg: if self.contrast {
                        if attrs.fgcolor() == Color::Default {
                            self.ink
                        } else {
                            0xffff00
                        }
                    } else {
                        rgb(attrs.fgcolor(), self.ink)
                    },
                    bg: if self.contrast {
                        self.paper
                    } else {
                        rgb(attrs.bgcolor(), self.paper)
                    },
                    bold: attrs.bold(),
                    underline: attrs.underline(),
                };
                if attrs.inverse() {
                    std::mem::swap(&mut style.fg, &mut style.bg);
                }
                if let Some(previous) = current
                    && previous != style
                {
                    self.run(p, y, start..col, previous, &text);
                    text.clear();
                    start = col;
                }
                current = Some(style);
                if col == 0 && cell.is_wide_continuation() {
                    text.push(' ')
                } else if !cell.is_wide_continuation() {
                    if cell.has_contents() && !(cell.is_wide() && col + 1 == cols) {
                        text.push_str(cell.contents());
                    } else {
                        text.push(' ');
                    }
                }
            }
            if let Some(style) = current {
                self.run(p, y, start..cols, style, &text);
            }
        }
        let Some(col) = col.checked_sub(left) else {
            return;
        };
        if selected
            && !screen.hide_cursor()
            && screen.scrollback() == 0
            && (top..top + visible).contains(&row)
            && col < cols
        {
            let x = self.area.x + f32::from(col) * self.width;
            let bottom = self.area.y + f32::from(row - top + 1) * self.height;
            p.rect(x, bottom - 2., self.width, 2., self.ink);
        }
    }

    fn run(&self, p: &Painter, y: f32, cols: std::ops::Range<u16>, style: Style, text: &str) {
        let x = self.area.x + f32::from(cols.start) * self.width;
        let w = f32::from(cols.end - cols.start) * self.width;
        if style.bg != self.paper {
            p.rect(x, y, w, self.height, style.bg);
        }
        let text = text.trim_end_matches(' ');
        if !text.is_empty() {
            p.text(
                text,
                x,
                y,
                w,
                self.height,
                self.font,
                style.bold,
                true,
                style.fg,
            );
        }
        if style.underline {
            p.rect(x, y + self.height - 2., w, 1., style.fg);
        }
    }
}

/// A second viewport consumes the exact terminal parsed by the main window.
/// Never substitute the current main selection when the pin has expired.
pub(crate) fn pinned(
    p: &Painter,
    m: &Preview,
    width: f32,
    height: f32,
    slot: Option<usize>,
    ready: bool,
) -> windows::core::Result<()> {
    let (paper, bar, ink, accent) = if m.contrast {
        (0, 0, 0xffffff, 0xffff00)
    } else {
        (0x101620, 0x19212c, 0xf0f4fc, 0x8eb7ff)
    };
    p.begin(paper);
    p.rect(0., 0., width, 38., bar);
    let source = slot.and_then(|slot| {
        let l = m.live.as_ref()?;
        let pane = l.mirror.pane(slot)?;
        let i = l.mirror.node(slot)?;
        Some((l, slot, i, pane))
    });
    let Some((live, slot, i, pane)) = source else {
        p.text(
            m.tr(
                "연결 종료   ·   메인 창에서 새 CLI를 선택하고 F11을 누르세요.",
                "Disconnected   ·   Pick a live CLI in the main window and press F11.",
            ),
            12.,
            0.,
            width - 24.,
            38.,
            13.,
            true,
            false,
            accent,
        );
        return p.end();
    };
    let state = if pane.truncated() {
        m.tr("출력 누락", "Gap")
    } else if pane.replaying() {
        m.tr("복원 중", "Replay")
    } else {
        match pane.state() {
            dd_observer::State::Starting => m.tr("시작", "Starting"),
            dd_observer::State::Running => m.tr("실행", "Live"),
            dd_observer::State::Failed => m.tr("실패", "Failed"),
            dd_observer::State::Exited => m.tr("종료", "Exited"),
        }
    };
    let caption = format!(
        "{state}   ·   #{}    /    {}",
        crate::live::short(&live.mirror.graph().run),
        live.name(i)
    );
    p.text(
        &caption,
        12.,
        0.,
        width - 24.,
        38.,
        13.,
        true,
        false,
        accent,
    );
    let zoom = live.role_scale(i, m.zoom);
    let grid = Grid {
        area: Area::new(10., 44., width - 20., height - 82.),
        width: 7.65 * zoom,
        height: 18. * zoom,
        font: 12.5 * zoom,
        ink,
        paper,
        contrast: m.contrast,
    };
    crate::shell::palette::raw(|| {
        p.rect(0., 38., width, (height - 70.).max(0.), paper);
        grid.draw(
            p,
            pane.terminal(),
            true,
            live.horizontal[slot],
            live.vertical[slot],
            live.typing && i == m.selected,
        )
    });
    p.rect(0., height - 32., width, 32., bar);
    let hint =
        if ready {
            m.tr("클릭·Enter  메인 창에서 선택     /     F11  닫기     ·     F12  항상 위",
            "Click or Enter  Select in main window     /     F11  Close     ·     F12  Pin on top")
        } else {
            m.tr(
                "메인 창의 작업을 마치거나 패널을 복원한 뒤 선택하세요.",
                "Finish the current action or restore the main panel to select.",
            )
        };
    p.text(
        hint,
        12.,
        height - 32.,
        width - 24.,
        32.,
        12.,
        false,
        false,
        ink,
    );
    p.end()
}

pub(crate) fn paint(p: &Painter, m: &Preview) -> windows::core::Result<()> {
    if let Some(l) = &m.live {
        return observed::paint(p, m, l);
    }
    let (bg, surface, ink, muted, edge, accent, terminal) = if m.contrast {
        (0, 0, 0xffffff, 0xffffff, 0xffffff, 0xffff00, 0)
    } else {
        (
            0x10131a, 0x191e28, 0xf0f3fa, 0xa6b2c6, 0x303948, 0x8dc4ff, 0x10151e,
        )
    };
    let title = |a: Area, s: &str, size: f32, color: u32| {
        p.text(s, a.x, a.y, a.w, a.h, size, true, false, color)
    };
    let label = |a: Area, s: &str, size: f32, color: u32| {
        p.text(s, a.x, a.y, a.w, a.h, size, false, false, color)
    };
    let tr = |k: &'static str, e: &'static str| m.tr(k, e);
    let card = |r: Area, border, fill| {
        p.rounded(r.x, r.y, r.w, r.h, 8., border);
        let a = r.inset(1.);
        p.rounded(a.x, a.y, a.w, a.h, 7., fill);
    };
    p.begin(bg);
    p.rect(0., 0., m.width, 56., surface);
    p.rect(0., 55., m.width, 1., edge);
    p.rounded(17., 16., 25., 24., 7., accent);
    p.rounded(23., 21., 13., 14., 4., surface);
    p.rect(17., 16., 6., 24., accent);
    title(Area::new(53., 0., 116., 56.), "DayDream", 19., ink);
    label(
        Area::new(170., 0., (m.width - 615.).min(380.), 56.),
        tr(
            "모의 실행   ·   실제 연결은 PC Studio → 네이티브 창",
            "Demo   ·   To connect, open the native view in PC Studio",
        ),
        13.,
        muted,
    );
    for (a, b) in m.buttons() {
        let (s, on) = match a {
            Action::Count(1) => ("1", m.count == 1),
            Action::Count(4) => ("4", m.count == 4),
            Action::Count(_) => ("8", m.count == 8),
            Action::Density => (tr("노드 100", "100 nodes"), m.stress),
            Action::Replay => (
                if m.replaying {
                    tr("일시 정지", "Pause")
                } else {
                    tr("출력 재생", "Replay")
                },
                m.replaying,
            ),
            Action::Language => (tr("EN", "한"), false),
            Action::Contrast => (tr("대비", "B/W"), m.contrast),
            _ => continue,
        };
        card(
            b,
            if on { accent } else { edge },
            if on { accent } else { bg },
        );
        title(
            Area::new(b.x + if b.w < 50. { 11. } else { 12. }, b.y, b.w - 13., b.h),
            s,
            13.,
            if on { 0x10131a } else { ink },
        );
    }
    let mid = m.boundary();
    let g = m.graph();
    title(
        Area::new(18., 58., g.w, 39.),
        tr("워크플로우", "Workflow"),
        15.,
        if m.focus == Focus::Canvas {
            accent
        } else {
            ink
        },
    );
    title(
        Area::new(mid + 10., 58., m.width - mid - 25., 39.),
        &format!(
            "{}  /  {} · {}",
            tr("터미널", "Terminals"),
            m.label(m.selected),
            ROLES[m.selected].provider
        ),
        15.,
        if m.focus == Focus::Terminals {
            accent
        } else {
            ink
        },
    );
    p.rect(mid - 1., 64., 2., m.height - 124., edge);
    p.rounded(mid - 2., m.height / 2. - 18., 4., 36., 2., muted);
    card(g, edge, terminal);
    if !m.contrast {
        for j in 1..(g.h / 22.) as i32 {
            for i in 1..(g.w / 22.) as i32 {
                p.rect(
                    g.x + i as f32 * 22.,
                    g.y + j as f32 * 22.,
                    1.4,
                    1.4,
                    0x333b4a,
                );
            }
        }
    }
    if m.stress {
        for i in 0..50 {
            let a = m.tiny(2 * i);
            let b = m.tiny(2 * i + 1);
            let on = i % m.count == m.selected;
            let color = if on { accent } else { edge };
            p.line(a.x + a.w, a.y + a.h / 2., b.x, b.y + b.h / 2., 1.6, color);
            card(a, edge, surface);
            card(b, color, surface);
            title(a.inset(2.), "IN", 10., muted);
            title(
                b.inset(2.),
                &format!("{:02}", i + 1),
                11.,
                if on { accent } else { ink },
            );
        }
    } else {
        for i in 1..m.count {
            let last = m.node(i - 1);
            let node = m.node(i);
            let x = last.x + last.w / 2.;
            p.line(
                x,
                last.y + last.h,
                x,
                node.y,
                2.,
                if i == m.selected { accent } else { muted },
            );
        }
        for (i, slot) in ROLES.iter().enumerate().take(m.count) {
            let b = m.node(i);
            let on = m.selected == i;
            let hue = if m.contrast { accent } else { slot.color };
            card(
                b,
                if on { hue } else { edge },
                if on && !m.contrast { 0x202e42 } else { surface },
            );
            p.rounded(b.x - 3., b.y + b.h / 2. - 4., 8., 8., 4., hue);
            let t = b.h.min(46.);
            let y = b.y + (b.h - t) / 2.;
            let text = if b.h > 50. {
                m.label(i).to_owned()
            } else {
                format!("{} · {}", m.label(i), slot.provider)
            };
            let dy = if b.h > 50. { 12. } else { 0. };
            title(Area::new(b.x + 16., y - dy, b.w - 35., t), &text, 14., ink);
            if b.h > 50. {
                label(
                    Area::new(b.x + 16., y + dy, b.w - 40., t),
                    slot.provider,
                    13.,
                    muted,
                )
            }
            if b.w > 235. {
                p.text(
                    &format!("{:02}", i + 1),
                    b.x + b.w - 41.,
                    y,
                    36.,
                    t,
                    13.,
                    true,
                    true,
                    hue,
                )
            }
        }
    }
    for (i, pane) in m.panes.iter().take(m.count).enumerate() {
        let a = m.pane(i);
        if a.h < 20. || a.w < 32. {
            continue;
        }
        let on = i == m.selected;
        let hue = if m.contrast { accent } else { ROLES[i].color };
        card(a, if on { hue } else { edge }, terminal);
        let height = 18. * m.zoom;
        let header = (a.h - height - 8.).clamp(18., 33.);
        let offset = pane.terminal.screen().scrollback();
        let caption = if offset > 0 {
            format!("↑ {offset}   {}", m.label(i))
        } else if a.w < 160. {
            m.label(i).to_owned()
        } else {
            format!("{}   /   {}", m.label(i), ROLES[i].provider)
        };
        p.rounded(a.x + 10., a.y + (header - 8.) / 2., 8., 8., 4., hue);
        title(
            Area::new(a.x + 25., a.y + 1., a.w - 33., header - 1.),
            &caption,
            13.,
            if on { hue } else { ink },
        );
        p.rect(a.x + 1., a.y + header, a.w - 2., 1., edge);
        let grid = Grid {
            area: Area::new(a.x + 12., a.y + header + 5., a.w - 24., a.h - header - 8.),
            width: 7.65 * m.zoom,
            height,
            font: 12.5 * m.zoom,
            ink,
            paper: terminal,
            contrast: m.contrast,
        };
        grid.draw(p, &pane.terminal, on, 0, 0, false);
    }
    let edit = m.edit();
    card(
        Area::new(edit.x - 5., edit.y - 5., edit.w + 10., edit.h + 10.),
        edge,
        surface,
    );
    p.rect(0., m.height - 50., m.width, 1., edge);
    let keys = format!(
        "{} {:.0}%",
        tr(
            "↑ ↓ 선택   ·   F6 영역 이동   ·   F8 목록   ·   Ctrl +/− 확대",
            "↑ ↓ Select   ·   F6 Switch   ·   F8 List   ·   Ctrl +/− Zoom"
        ),
        m.zoom * 100.
    );
    let edit_keys = tr(
        "Tab 입력   ·   Esc 복귀   ·   Enter 모의 출력   ·   외부 전송 없음",
        "Tab Edit   ·   Esc Back   ·   Enter Local echo   ·   No dispatch",
    );
    let footer = Area::new(18., m.height - 49., m.width - 172., 49.);
    if footer.w < 860. {
        label(
            Area::new(footer.x, footer.y + 3., footer.w, 21.),
            &keys,
            12.,
            muted,
        );
        label(
            Area::new(footer.x, footer.y + 24., footer.w, 21.),
            edit_keys,
            12.,
            muted,
        );
    } else {
        label(footer, &format!("{keys}   ·   {edit_keys}"), 12., muted);
    }
    title(
        Area::new(m.width - 146., m.height - 49., 138., 49.),
        &format!("{}   {:02} / 40", tr("재생", "Replay"), m.step),
        13.,
        accent,
    );
    p.end()
}
