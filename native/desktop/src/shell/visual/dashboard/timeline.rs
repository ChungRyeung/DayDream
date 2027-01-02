use super::*;
fn offset_label(sec: f64) -> String {
    if sec >= 3600. {
        format!("+{:.1}h", sec / 3600.)
    } else if sec >= 60. {
        format!("+{:.1}m", sec / 60.)
    } else if sec > 0. && sec < 1. {
        format!("+{:.0}ms", sec * 1000.)
    } else {
        format!("+{sec:.1}s")
    }
}

pub(super) fn interval_limit(w: f32, h: f32) -> usize {
    ((h - table_top(w, h) - 134.) / 48.).clamp(1., 25.) as usize
}
pub(super) fn timeline(p: &Painter, v: &Preview, d: &Value, mouse: Point, offset: usize) -> String {
    let (w, h) = (v.width, v.height);
    let start = body_y(w);
    kpi(p, w, start, kpi_h(w, h), d);
    let top = table_top(w, h);
    panel(p, Area::new(16., top, w - 32., (h - top - 56.).max(1.)));
    let rows = list(&d["intervals"]);
    let n = interval_limit(w, h);
    let first = offset.min(rows.len().saturating_sub(n));
    let last = (first + n).min(rows.len());
    let page = &rows[first..last];
    if page.is_empty() {
        text(
            p,
            tr(
                "이 기간에 개별 호출 시간 기록이 없습니다.",
                "There are no timed calls in this range.",
            ),
            Area::new(33., top + 16., w - 70., 36.),
            13.,
            true,
            SUB,
        );
        return String::new();
    }
    let from = page
        .iter()
        .filter_map(|r| r[0].as_u64())
        .min()
        .unwrap_or_default();
    let end = page
        .iter()
        .filter_map(|r| r[1].as_u64())
        .max()
        .unwrap_or_default();
    let span = end.saturating_sub(from).max(1) as f64;
    let name = (w * 0.28).min(211.);
    let x = name + 35.;
    let right = if w < 640. { 100. } else { 179. };
    let width = (w - x - right - 30.).max(44.);
    let pos = |t: &Value| {
        x + width
            * (t.as_u64().unwrap_or(from).saturating_sub(from) as f64 / span).clamp(0., 1.) as f32
    };
    text(
        p,
        &format!(
            "{}     {}–{} / {}",
            tr("역할별 호출 시간", "Call timeline"),
            d["page"].as_u64().unwrap_or_default() * 250 + first as u64 + 1,
            d["page"].as_u64().unwrap_or_default() * 250 + last as u64,
            d["calls"].as_u64().unwrap_or(rows.len() as u64)
        ),
        Area::new(33., top + 5., w - 48., 35.),
        14.,
        true,
        INK,
    );
    if w >= 620. {
        let start_label = page
            .iter()
            .find(|row| row[0] == from)
            .map(|r| s(&r[2]))
            .unwrap_or("—");
        text(
            p,
            &format!("{}   {start_label}", tr("첫 호출", "First call")),
            Area::new(w - 212., top + 5., 188., 35.),
            11.8,
            false,
            SUB,
        );
    }
    text(
        p,
        tr("연결 · 역할 / 모델", "Provider · role / model"),
        Area::new(31., top + 38., name - 6., 25.),
        11.5,
        true,
        SUB,
    );
    let y = top + 69.;
    let ticks = (width / 71.).clamp(1., 5.) as usize;
    for i in 0..=ticks {
        let a = i as f32 / ticks as f32;
        let z = x + a * width;
        let sec = span * a as f64 / 1000.;
        let label = if i == 0 {
            tr("시작", "Start").into()
        } else {
            offset_label(sec)
        };
        text(
            p,
            &label,
            Area::new((z - 16.).clamp(x, x + width - 42.), top + 38., 54., 25.),
            10.5,
            false,
            SUB,
        );
    }
    let time = x + width + 25.;
    text(
        p,
        tr("소요 시간", "Duration"),
        Area::new(time, top + 38., 72., 25.),
        11.5,
        true,
        SUB,
    );
    if w >= 640. {
        text(
            p,
            s(&d["metric"]),
            Area::new(time + 71., top + 38., 78., 25.),
            11.5,
            true,
            BLUE,
        )
    }
    let mut tip =
        tr("휠로 이동   ·   클릭해 고정   ·   Ctrl+클릭 당시 상태   ·   더블클릭 현재 실행","Scroll rows   ·   Click to pin   ·   Ctrl+click for a snapshot   ·   Double-click for the run").to_owned();
    for (i, r) in page.iter().enumerate() {
        let a = y + 48. * i as f32;
        let chosen = Area::new(25., a, w - 50., 48.).contains(mouse.0, mouse.1);
        if chosen {
            p.rect(25., a, w - 50., 48., ACTIVE);
            tip = format!(
                "{}    {}    {}    ·    {}    ·    {} {}",
                s(&r[2]),
                s(&r[3]),
                s(&r[4]),
                s(&r[5]),
                s(&d["metric"]),
                s(&r[6])
            );
            tip.push_str(if r[11].is_string() {
                tr(
                    "    ·    Ctrl+클릭 당시 상태    ·    더블클릭 현재 실행",
                    "    ·    Ctrl+click snapshot    ·    Double-click to open",
                )
            } else if r[8].is_string() {
                tr(
                    "    ·    더블클릭해 실행 열기",
                    "    ·    Double-click to open",
                )
            } else {
                tr("    ·    이전 기록", "    ·    Legacy")
            });
        }
        p.rect(28., a, w - 56., 1., EDGE);
        let (brand, tone) = provider(s(&r[9]));
        p.rounded(35., a + 10., 8., 8., 4., tone);
        for k in 0..=ticks {
            p.rect(x + width * k as f32 / ticks as f32, a + 7., 1., 34., EDGE)
        }
        let subtitle = if let Some(id) = r[8].as_str().filter(|_| name >= 182.) {
            format!("{} · {}", id.chars().take(8).collect::<String>(), s(&r[4]))
        } else {
            s(&r[4]).to_string()
        };
        text(
            p,
            &format!("{brand} · {}", s(&r[10])),
            Area::new(49., a + 2., name - 19., 23.),
            12.,
            true,
            INK,
        );
        text(
            p,
            &subtitle,
            Area::new(35., a + 23., name - 6., 21.),
            11.,
            false,
            SUB,
        );
        let left = pos(&r[0]);
        let color = if r[7] == true {
            0xff8f87
        } else if chosen {
            INK
        } else {
            tone
        };
        p.rounded(
            left.min(x + width - 4.),
            a + 17.,
            (pos(&r[1]) - left).max(4.),
            13.,
            4.,
            color,
        );
        text(p, s(&r[5]), Area::new(time, a, 66., 48.), 12., true, SUB);
        if w >= 640. {
            text(
                p,
                &compact(s(&r[6])),
                Area::new(time + 71., a, 82., 48.),
                12.,
                true,
                INK,
            )
        }
    }
    tip
}
