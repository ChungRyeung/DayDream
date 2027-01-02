//! The settings sheet is a standard, keyboard-navigable dialog. Keep the
//! unapplied options inside its own HWND. No app borrow spans a modal loop.
use super::*;

const WIDTH: i32 = 644;
const HEIGHT: i32 = 546;
const LAYOUTS: [(u8, u8); 4] = [(64, 1), (35, 0), (48, 2), (48, 0)];

#[derive(Clone, Copy, PartialEq, Debug)]
pub(super) struct Options {
    pub(super) english: bool,
    pub(super) light: bool,
    pub(super) contrast: bool,
    pub(super) layout: u8,
}
impl Options {
    pub(super) fn load(contrast: bool) -> Self {
        let layout = match prefs::load("terminals") {
            Some(raw) => serde_json::from_str::<serde_json::Value>(&raw)
                .ok()
                .and_then(|data| {
                    let split = u8::try_from(data["split"].as_u64()?).ok()?;
                    let mode = u8::try_from(data["layout"].as_u64()?).ok()?;
                    LAYOUTS
                        .iter()
                        .position(|v| *v == (split, mode))
                        .map(|i| i as u8 + 1)
                })
                .unwrap_or(0),
            None => 4,
        };
        Self {
            english: prefs::english(),
            light: prefs::light(),
            contrast,
            layout,
        }
    }
    pub(super) fn preset(self) -> Option<(u8, u8)> {
        LAYOUTS.get(self.layout.checked_sub(1)? as usize).copied()
    }
    fn encode(self) -> isize {
        self.english as isize
            | (self.light as isize) << 1
            | (self.contrast as isize) << 2
            | (self.layout as isize) << 3
    }
    fn decode(bits: isize) -> Self {
        Self {
            english: bits & 1 != 0,
            light: bits & 2 != 0,
            contrast: bits & 4 != 0,
            layout: ((bits >> 3) & 7) as u8,
        }
    }
    fn choose(&mut self, id: usize) {
        match id {
            110 | 111 => self.english = id == 111,
            120..=122 => {
                self.contrast = id == 122;
                if !self.contrast {
                    self.light = id == 121
                }
            }
            131..=134 => self.layout = (id - 130) as u8,
            _ => {}
        }
    }
    fn active(self, id: usize) -> bool {
        match id {
            110 | 111 => id == 110 + self.english as usize,
            120..=122 => {
                id == if self.contrast {
                    122
                } else {
                    120 + self.light as usize
                }
            }
            131..=134 => id == 130 + self.layout as usize,
            _ => false,
        }
    }
}
pub(super) enum Selection {
    Apply(Options),
    Go(usize),
}

const SHORTCUTS: [usize; 9] = [23, 24, 21, 15, 16, 17, 18, 14, 22];
fn name(id: usize) -> &'static str {
    let (ko, en) = match id {
        1 => ("적용", "Apply"),
        2 => ("취소", "Cancel"),
        110 => ("한국어", "한국어"),
        111 => ("English", "English"),
        120 => ("어둡게", "Dark"),
        121 => ("밝게", "Light"),
        122 => ("높은 대비", "High contrast"),
        131 => ("캔버스 중심", "Canvas"),
        132 => ("팀과 CLI", "Team and CLI"),
        133 => ("리뷰와 기록", "Review"),
        134 => ("기본 배치", "Default"),
        23 => ("새 실행 · 홈", "New run · Home"),
        24 => ("명령 팔레트  Ctrl+K", "Commands  Ctrl+K"),
        21 => ("선택한 노드의 참여 CLI 열기", "Open selected participant"),
        15 => ("스킬 관리", "Skills"),
        16 => ("개인 봇 · 자동화", "Bots and automation"),
        17 => ("휴대폰 연결", "Phone pairing"),
        18 => ("사용량 대시보드", "Usage dashboard"),
        14 => ("현황 및 기기 관리", "Reports and devices"),
        22 => ("버전 및 업데이트", "Version and updates"),
        _ => ("", ""),
    };
    if prefs::english() { en } else { ko }
}

pub(super) fn open(hwnd: HWND, current: Options) -> Option<Selection> {
    // DLGTEMPLATE with a zero menu, default class, zero title. Modal Windows
    // dialog manager takes care of Tab, Escape, focus restoration and teardown.
    let template = [(WS_POPUP | WS_CLIPCHILDREN).0, 0u32, 0, 0, 0, 0];
    // SAFETY: The DWORD-aligned template and the owner are live until return.
    let result = unsafe {
        DialogBoxIndirectParamW(
            Some(GetModuleHandleW(None).ok()?.into()),
            template.as_ptr().cast(),
            Some(hwnd),
            Some(procedure),
            LPARAM(current.encode()),
        )
    };
    if (256..=319).contains(&result) {
        Some(Selection::Apply(Options::decode(result - 256)))
    } else if SHORTCUTS.contains(&(result as usize)) {
        Some(Selection::Go(result as usize))
    } else {
        None
    }
}
fn state(hwnd: HWND) -> Options {
    // SAFETY: userdata holds only the packed integer written by this procedure.
    Options::decode(unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) })
}
fn rgb(c: u32) -> COLORREF {
    COLORREF(color(c).swap_bytes() >> 8)
}
fn px(scale: f32, logical: i32) -> i32 {
    (logical as f32 * scale).round() as i32
}
fn scale(hwnd: HWND) -> f32 {
    // SAFETY: read our own popup dimensions.
    unsafe {
        let mut r = RECT::default();
        let _ = GetClientRect(hwnd, &mut r);
        r.right.max(1) as f32 / WIDTH as f32
    }
}

fn arrange(hwnd: HWND, create_controls: bool) -> Result<()> {
    // SAFETY: the modal owner and all our child controls are live on this UI thread.
    unsafe {
        let owner = GetWindow(hwnd, GW_OWNER)?;
        let mut outer = RECT::default();
        GetWindowRect(owner, &mut outer)?;
        let monitor = MonitorFromWindow(owner, MONITOR_DEFAULTTONEAREST);
        let mut info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        GetMonitorInfoW(monitor, &mut info).ok()?;
        let r = info.rcWork;
        let f = (GetDpiForWindow(owner).max(96) as f32 / 96.)
            .min((r.bottom - r.top).max(1) as f32 / HEIGHT as f32)
            .min((r.right - r.left).max(1) as f32 / WIDTH as f32);
        let w = px(f, WIDTH);
        let h = px(f, HEIGHT);
        let x = ((outer.left + outer.right - w) / 2)
            .max(r.left)
            .min(r.right - w);
        let y = ((outer.top + outer.bottom - h) / 2)
            .max(r.top)
            .min(r.bottom - h);
        SetWindowPos(hwnd, None, x, y, w, h, SWP_NOZORDER | SWP_NOACTIVATE)?;
        let round = px(f, 32);
        let region = CreateRoundRectRgn(0, 0, w + 1, h + 1, round, round);
        if !region.is_invalid() && SetWindowRgn(hwnd, Some(region), true) == 0 {
            let _ = DeleteObject(region.into());
        }
        let button = |id: usize, left, top, width, height| -> Result<()> {
            let b = if create_controls {
                let label = windows::core::HSTRING::from(name(id));
                let b = CreateWindowExW(
                    WINDOW_EX_STYLE::default(),
                    w!("BUTTON"),
                    &label,
                    WS_CHILD | WS_TABSTOP | WS_VISIBLE | WINDOW_STYLE(BS_OWNERDRAW as u32),
                    0,
                    0,
                    1,
                    1,
                    Some(hwnd),
                    Some(HMENU(id as _)),
                    None,
                    None,
                )?;
                fields::track(b)?;
                b
            } else {
                GetDlgItem(Some(hwnd), id as i32)?
            };
            MoveWindow(
                b,
                px(f, left),
                px(f, top),
                px(f, width),
                px(f, height),
                true,
            )
        };
        button(110, 232, 78, 192, 36)?;
        button(111, 432, 78, 192, 36)?;
        for i in 0..3 {
            button(120 + i, 232 + i as i32 * 134, 124, 124, 36)?;
        }
        for i in 0..4 {
            button(131 + i, 20 + i as i32 * 153, 214, 145, 56)?;
        }
        for (i, id) in SHORTCUTS.into_iter().enumerate() {
            button(
                id,
                20 + (i % 3) as i32 * 204,
                326 + (i / 3) as i32 * 46,
                196,
                38,
            )?;
        }
        button(2, 410, 490, 100, 36)?;
        button(1, 518, 490, 106, 36)?;
    }
    Ok(())
}

struct Paint {
    dc: HDC,
    f: f32,
}
impl Paint {
    fn frame(&self, area: [i32; 4], radius: i32, fill: u32, line: u32) {
        let [x, y, w, h] = area.map(|v| px(self.f, v));
        let d = px(self.f, radius * 2);
        // SAFETY: all GDI stock objects remain valid until the DC is restored.
        unsafe {
            SelectObject(self.dc, GetStockObject(DC_BRUSH));
            SelectObject(self.dc, GetStockObject(DC_PEN));
            SetDCBrushColor(self.dc, rgb(fill));
            SetDCPenColor(self.dc, rgb(line));
            let _ = RoundRect(self.dc, x, y, x + w, y + h, d, d);
        }
    }
    fn text(&self, label: &str, area: [i32; 4], size: i32, ink: u32, center: bool) {
        let [x, y, w, h] = area.map(|v| px(self.f, v));
        let mut rect = RECT {
            left: x,
            top: y,
            right: x + w,
            bottom: y + h,
        };
        // SAFETY: restore the previous font before releasing our temporary HFONT.
        unsafe {
            let font = CreateFontW(
                -px(self.f, size),
                0,
                0,
                0,
                if size > 13 { 650 } else { 500 },
                0,
                0,
                0,
                DEFAULT_CHARSET,
                OUT_DEFAULT_PRECIS,
                CLIP_DEFAULT_PRECIS,
                CLEARTYPE_QUALITY,
                0,
                w!("Segoe UI Semibold"),
            );
            let saved = SelectObject(self.dc, font.into());
            SetBkMode(self.dc, TRANSPARENT);
            SetTextColor(self.dc, rgb(ink));
            let align = if center { DT_CENTER } else { DT_LEFT };
            DrawTextW(
                self.dc,
                &mut label.encode_utf16().collect::<Vec<_>>(),
                &mut rect,
                align | DT_SINGLELINE | DT_VCENTER | DT_END_ELLIPSIS | DT_NOPREFIX,
            );
            SelectObject(self.dc, saved);
            let _ = DeleteObject(font.into());
        }
    }
    fn base(&self, options: Options) {
        let label = |ko, en| if prefs::english() { en } else { ko };
        self.frame([0, 0, WIDTH, HEIGHT], 16, 0x1e1f22, 0x44464d);
        for y in [57, 176, 286, 470] {
            self.frame([1, y, WIDTH - 2, 1], 0, 0x34363b, 0x34363b)
        }
        self.text(
            label("환경 설정", "Preferences"),
            [20, 1, 384, 55],
            19,
            0xecedef,
            false,
        );
        self.text("DayDream   /   PC", [498, 1, 126, 55], 12, 0xa0a4ab, true);
        self.text(
            label("언어", "Language"),
            [20, 78, 200, 36],
            14,
            0xecedef,
            false,
        );
        self.text(
            label("화면 테마", "Appearance"),
            [20, 124, 200, 36],
            14,
            0xecedef,
            false,
        );
        self.text(
            label("라이브 스튜디오 배치", "Live studio layout"),
            [20, 177, 290, 36],
            14,
            0xecedef,
            false,
        );
        if options.layout == 0 {
            self.text(
                label("사용자 지정", "Custom"),
                [503, 177, 121, 36],
                12,
                0xa5e4cf,
                true,
            )
        }
        self.text(
            label("바로 가기", "Shortcuts"),
            [20, 287, 270, 38],
            14,
            0xecedef,
            false,
        );
        self.text(
            label("이 PC에 저장됩니다.", "Saved on this PC."),
            [20, 487, 372, 42],
            12,
            0xa0a4ab,
            false,
        );
    }
    fn button(&self, item: &DRAWITEMSTRUCT, options: Options) {
        let id = item.CtlID as usize;
        let on = options.active(id);
        let hover = fields::hovered(item.hwndItem);
        let focus = item.itemState.0 & (ODS_FOCUS.0 | ODS_SELECTED.0) != 0;
        let width = ((item.rcItem.right - item.rcItem.left) as f32 / self.f).round() as i32;
        let h = ((item.rcItem.bottom - item.rcItem.top) as f32 / self.f).round() as i32;
        let mut ink = 0xecedef;
        let fill = if id == 1 {
            ink = 0x112720;
            0xa5e4cf
        } else if on {
            ink = 0xa5e4cf;
            0x26282b
        } else if hover || focus {
            0x34363b
        } else {
            0x222327
        };
        let edge = if focus {
            0x98bdf5
        } else if hover || on || id == 1 {
            0xa5e4cf
        } else {
            0x44464d
        };
        self.frame([0, 0, width, h], 0, 0x1e1f22, 0x1e1f22);
        self.frame([0, 0, width, h], 8, fill, edge);
        if let Some((split, mode)) = id.checked_sub(131).and_then(|i| LAYOUTS.get(i)) {
            let x = (width - 46) / 2;
            let left = 46 * i32::from(*split) / 100;
            self.frame([x, 9, left - 2, 18], 2, 0x96b4ff, 0x96b4ff);
            let cols = if *mode == 1 { 1 } else { 2 };
            let rows = if *mode == 2 { 1 } else { 2 };
            for row in 0..rows {
                for col in 0..cols {
                    let w = (48 - left) / cols;
                    self.frame(
                        [
                            x + left + col * w,
                            9 + row * 20 / rows,
                            w - 2,
                            20 / rows - 2,
                        ],
                        2,
                        0xa5e4cf,
                        0xa5e4cf,
                    )
                }
            }
            self.text(name(id), [4, 29, width - 8, 25], 12, ink, true);
        } else {
            let title = if on {
                format!("✓  {}", name(id))
            } else {
                name(id).to_string()
            };
            self.text(&title, [4, 0, width - 8, h], 13, ink, true);
        }
    }
}

unsafe extern "system" fn procedure(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> isize {
    // SAFETY: this procedure is registered only for our modal dialog. Windows
    // supplies a DRAWITEMSTRUCT for the duration of a WM_DRAWITEM callback.
    unsafe {
        match msg {
            WM_INITDIALOG => {
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, l.0);
                set(
                    hwnd,
                    if prefs::english() {
                        "DayDream · Preferences"
                    } else {
                        "DayDream · 환경 설정"
                    },
                );
                if arrange(hwnd, true).is_err() {
                    let _ = EndDialog(hwnd, 0);
                }
                1
            }
            WM_DPICHANGED => {
                let _ = arrange(hwnd, false);
                1
            }
            WM_ERASEBKGND => 1,
            WM_PAINT => {
                let mut ps = PAINTSTRUCT::default();
                let dc = BeginPaint(hwnd, &mut ps);
                if !dc.is_invalid() {
                    let saved = SaveDC(dc);
                    Paint { dc, f: scale(hwnd) }.base(state(hwnd));
                    let _ = RestoreDC(dc, saved);
                }
                let _ = EndPaint(hwnd, &ps);
                1
            }
            WM_DRAWITEM if l.0 != 0 => {
                let item = &*(l.0 as *const DRAWITEMSTRUCT);
                if item.CtlType != ODT_BUTTON {
                    return 0;
                }
                let saved = SaveDC(item.hDC);
                Paint {
                    dc: item.hDC,
                    f: scale(hwnd),
                }
                .button(item, state(hwnd));
                let _ = RestoreDC(item.hDC, saved);
                1
            }
            WM_CLOSE => {
                let _ = EndDialog(hwnd, 0);
                1
            }
            WM_COMMAND if w.0 >> 16 == BN_CLICKED as usize => {
                let mut options = state(hwnd);
                let id = w.0 & 0xffff;
                match id {
                    1 => {
                        let _ = EndDialog(hwnd, 256 + options.encode());
                    }
                    2 => {
                        let _ = EndDialog(hwnd, 0);
                    }
                    110 | 111 | 120..=122 | 131..=134 => {
                        options.choose(id);
                        SetWindowLongPtrW(hwnd, GWLP_USERDATA, options.encode());
                        let _ =
                            RedrawWindow(Some(hwnd), None, None, RDW_INVALIDATE | RDW_ALLCHILDREN);
                    }
                    id if SHORTCUTS.contains(&id) => {
                        let _ = EndDialog(hwnd, id as isize);
                    }
                    _ => return 0,
                }
                1
            }
            _ => 0,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn staged_settings_preserve_custom_layout_and_do_not_collide_with_shortcuts() {
        for bits in 0..40 {
            let mut draft = Options::decode(bits);
            assert_eq!(draft.encode(), bits);
            assert!(!SHORTCUTS.contains(&(256 + draft.encode() as usize)));
            for id in [110, 111, 120, 121, 122, 131, 132, 133, 134] {
                draft.choose(id);
                assert!(draft.active(id));
                if id >= 131 {
                    assert_eq!(draft.preset(), Some(LAYOUTS[id - 131]));
                }
            }
        }
        assert_eq!(Options::decode(0).preset(), None);
    }
}
