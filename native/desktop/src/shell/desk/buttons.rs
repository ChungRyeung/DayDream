//! Use real Win32 buttons for keyboard, focus and accessibility. Only the
//! paint operation changes, so confirmations remain standard Windows dialogs.
use super::*;

pub(in crate::shell) fn draw_button(item: &DRAWITEMSTRUCT) -> bool {
    if item.CtlType != ODT_BUTTON {
        return false;
    }
    let pressed = item.itemState.0 & ODS_SELECTED.0 != 0;
    let disabled = item.itemState.0 & ODS_DISABLED.0 != 0;
    let focus = item.itemState.0 & ODS_FOCUS.0 != 0;
    let (contrast, primary, approval, board, home, nav) = with_window(|app| {
        let d = app.desk.as_ref()?;
        let index = d.actions.iter().position(|h| *h == item.hwndItem);
        let confirm = index
            .and_then(|i| d.form.actions.get(i))
            .is_some_and(|a| !a.1.is_empty());
        let nav = d.nav.iter().position(|h| *h == item.hwndItem);
        let home = d.canvas && d.form.title == "로컬 작업실";
        Some((
            app.view.contrast,
            index == Some(0) && !home || nav == Some(10) && d.canvas,
            confirm,
            d.canvas,
            home,
            nav,
        ))
    })
    .flatten()
    .unwrap_or_default();
    let rgb = |n: u32| COLORREF(color(n).swap_bytes() >> 8);
    let dc = item.hDC;
    let mut rect = item.rcItem;
    // SAFETY: Windows supplied a valid child button and drawing context for
    // WM_DRAWITEM. Never retain the HDC, pointer or a borrowed stock object.
    unsafe {
        let mut label = [0u16; 256];
        let n = GetWindowTextW(item.hwndItem, &mut label);
        let state = SaveDC(dc);
        if state == 0 {
            return false;
        }
        let brush = HBRUSH(GetStockObject(DC_BRUSH).0);
        let mut caption = String::from_utf16_lossy(&label[..n.max(0) as usize]);
        if caption == "밝은 배경" {
            caption = "☀".into()
        } else if caption == "어두운 배경" {
            caption = "☾".into()
        }
        let tab =
            home && (nav == Some(7) || matches!(caption.as_str(), "포트 연결" | "실행 계획 확인"));
        if board {
            let name = match (nav, caption.as_str()) {
                (Some(0), _) => "열기",
                (Some(1), _) => "새 흐름",
                (Some(6), _)
                    if rect.right < (94. * GetDpiForWindow(item.hwndItem) as f32 / 96.) as i32 =>
                {
                    "라이브"
                }
                (Some(6), _) => "라이브 스튜디오",
                (Some(7), _) if home => "노드 설정",
                (Some(8), _) if home => "노드 편집",
                (Some(10), _) => "실행 검토",
                (Some(11), _) if home => "?",
                (Some(15), _) => "사용량",
                (Some(16), _) if home => "하위 흐름",
                (_, "이전 카드") => "‹",
                (_, "다음 카드") => "›",
                (_, "실행 계획 확인") if home => "실행 계획",
                (_, "포트 연결") if home => "배선",
                (_, "고급 구성") if home => "한도 및 고급 구성",
                (_, "하위 워크플로우") if home => "하위 흐름 보관함",
                (_, text) => text,
            };
            caption = name.into();
        }
        if !board && nav == Some(8) {
            caption = "실행 상세".into();
        }
        if caption == "환경 설정" {
            caption = "•••".into()
        }
        if board && caption == "현황 · Alt+7" {
            caption = if crate::prefs::english() {
                "Status"
            } else {
                "현황"
            }
            .into()
        }
        if caption == "참여 CLI" {
            caption = "⌁ CLI".into()
        }
        let card = caption.contains('\n');
        let selected = caption.starts_with('●');
        let danger = ["삭제", "중지", "취소 요청", "폐기"]
            .iter()
            .any(|x| caption.contains(x));
        if !card {
            caption = crate::prefs::label(&caption).to_string();
        }
        let (bg, fg) = if contrast {
            if pressed {
                (0xffffff, 0)
            } else {
                (0, 0xffffff)
            }
        } else if disabled {
            (0x222327, 0x85878d)
        } else if pressed {
            (0x88cab5, 0x132621)
        } else if tab {
            (if nav == Some(7) { 0x44464d } else { 0x1e1f22 }, 0xecedef)
        } else if danger {
            (0x392629, 0xffacab)
        } else if approval {
            (0x352e23, 0xefd1a6)
        } else if primary {
            (0xa5e4cf, 0x112720)
        } else if selected {
            (0x273932, 0xb9eeda)
        } else if card {
            (0x1c1d20, 0xecedef)
        } else {
            (0x26282b, 0xecedef)
        };
        let hover = !disabled && !contrast && !pressed && super::fields::hovered(item.hwndItem);
        let bg = if hover && !primary && !selected && !danger && !approval {
            0x34383d
        } else {
            bg
        };
        let border = if focus || contrast {
            fg
        } else if primary || selected || hover || nav == Some(9) {
            0xa5e4cf
        } else if tab {
            bg
        } else if card {
            0x34363b
        } else {
            0x44464d
        };
        let px = (GetDpiForWindow(item.hwndItem) as f32 / 96.).max(1.);
        let first_row = board && matches!(nav, Some(0 | 1 | 4 | 5 | 6 | 10 | 12 | 13 | 14 | 15));
        SetDCBrushColor(
            dc,
            rgb(if contrast {
                0
            } else if first_row {
                0x17181a
            } else {
                0x1e1f22
            }),
        );
        FillRect(dc, &rect, brush);
        SelectObject(dc, GetStockObject(NULL_PEN));
        SelectObject(dc, brush.into());
        for (i, c) in [border, bg].into_iter().enumerate() {
            SetDCBrushColor(dc, rgb(c));
            let r = (15. * px) as i32;
            let d = i as i32;
            let _ = RoundRect(
                dc,
                rect.left + d,
                rect.top + d,
                rect.right + 1 - d,
                rect.bottom + 1 - d,
                r,
                r,
            );
        }
        rect.left += 3;
        rect.right -= 3;
        SetTextColor(dc, rgb(fg));
        SetBkColor(dc, rgb(bg));
        let font = SendMessageW(item.hwndItem, WM_GETFONT, None, None);
        if font.0 != 0 {
            SelectObject(dc, HGDIOBJ(font.0 as _));
        }
        let style = DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX;
        if card {
            let (name, summary) = caption.split_once('\n').unwrap_or_default();
            let mut title = String::new();
            if let Some((prefix, t)) = name.split_once("    ") {
                title = format!(
                    "{prefix}    {}",
                    crate::prefs::label(t.trim_end_matches('\r'))
                );
            }
            let name = if title.is_empty() { name } else { &title };
            let summary = crate::prefs::label(summary);
            let mut sub = rect;
            rect.left += (10. * px) as i32;
            rect.right -= (22. * px) as i32;
            sub.left += (34. * px) as i32;
            sub.right = rect.right;
            rect.bottom = (rect.bottom + rect.top) / 2;
            sub.top = rect.bottom - 1;
            rect.top += (3. * px) as i32;
            sub.bottom -= (3. * px) as i32;
            DrawTextW(
                dc,
                &mut name.encode_utf16().collect::<Vec<_>>(),
                &mut rect,
                style | DT_LEFT,
            );
            if !contrast {
                SetTextColor(dc, rgb(0xbcbfc5));
            }
            DrawTextW(
                dc,
                &mut summary.encode_utf16().collect::<Vec<_>>(),
                &mut sub,
                style | DT_LEFT,
            );
            rect.left = rect.right;
            rect.right = item.rcItem.right;
            rect.bottom = item.rcItem.bottom;
            DrawTextW(dc, &mut [0x203a], &mut rect, style | DT_CENTER);
            rect = item.rcItem;
        } else {
            if board && let Some(i) = nav {
                let mut buf = caption.encode_utf16().collect::<Vec<_>>();
                let mut size = RECT::default();
                DrawTextW(
                    dc,
                    &mut buf,
                    &mut size,
                    DT_CALCRECT | DT_SINGLELINE | DT_NOPREFIX,
                );
                let gap = (19. * px) as i32;
                let spare = rect.right - rect.left - size.right - gap;
                if spare >= 1
                    && super::icons::draw(
                        dc,
                        i,
                        rect.left + spare / 2,
                        rect.bottom / 2,
                        px,
                        rgb(fg),
                    )
                {
                    rect.left += gap;
                }
            }
            DrawTextW(
                dc,
                &mut caption.encode_utf16().collect::<Vec<_>>(),
                &mut rect,
                style | DT_CENTER,
            );
        }
        if focus {
            let _ = DrawFocusRect(dc, &rect);
        }
        let _ = RestoreDC(dc, state);
    }
    true
}
