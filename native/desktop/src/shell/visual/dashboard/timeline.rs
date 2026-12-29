use super::*;
pub(super) fn interval_limit(h: f32) -> usize {
    ((h - 385.) / 48.).clamp(1., 25.) as usize
}
pub(super) fn timeline(p: &Painter, v: &Preview, d: &Value, mouse: Point, offset: usize) -> String {
    let (w, h) = (v.width, v.height);
    let start = body_y(w);
    kpi(p, w, start + 5., d);
    let top = start + 93.;
    panel(p, Area::new(16., top, w - 32., (h - top - 56.).max(1.)));
    let rows = list(&d["intervals"]);
    let n = interval_limit(h);
    let first = offset.min(rows.len().saturating_sub(n));
    let last = (first + n).min(rows.len());
    let page = &rows[first..last];
    if page.is_empty() {
        text(
            p,
            "이 기간에 개별 호출 시간 기록이 없습니다.",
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
    let name = (w * 0.26).min(236.);
    let x = name + 35.;
    let right = if w < 640. { 100. } else { 179. };
    let width = (w - x - right - 30.).max(25.);
    let pos = |t: &Value| {
        x + width
            * (t.as_u64().unwrap_or(from).saturating_sub(from) as f64 / span).clamp(0., 1.) as f32
    };
    text(
        p,
        &format!(
            "역할별 호출 시간     {}–{} / {}건",
            d["page"].as_u64().unwrap_or_default() * 250 + first as u64 + 1,
            d["page"].as_u64().unwrap_or_default() * 250 + last as u64,
            d["calls"].as_u64().unwrap_or(rows.len() as u64)
        ),
        Area::new(31., top + 4., w - 48., 35.),
        14.,
        true,
        INK,
    );
    text(
        p,
        "연결 · 역할 / 모델",
        Area::new(31., top + 38., name - 6., 25.),
        11.5,
        true,
        SUB,
    );
    let y = top + 69.;
    let ticks = if width < 300. { 2 } else { 5 };
    for i in 0..=ticks {
        let a = i as f32 / ticks as f32;
        let z = x + a * width;
        let sec = span * a as f64 / 1000.;
        let label = if sec >= 3600. {
            format!("{:.1}h", sec / 3600.)
        } else {
            format!("{sec:.1}s")
        };
        text(
            p,
            &label,
            Area::new(z - 10., top + 38., 53., 25.),
            10.5,
            false,
            SUB,
        );
        p.rect(z, y, 1., page.len() as f32 * 48., EDGE);
    }
    let time = x + width + 25.;
    text(
        p,
        "소요 시간",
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
        "휠로 이동   ·   클릭해 고정   ·   Ctrl+클릭 당시 상태   ·   더블클릭 현재 실행".to_owned();
    for (i, r) in page.iter().enumerate() {
        let a = y + 48. * i as f32;
        let chosen = Area::new(23., a, w - 46., 48.).contains(mouse.0, mouse.1);
        if chosen {
            p.rect(25., a, w - 50., 48., 0x303743);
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
                "    ·    Ctrl+클릭 당시 상태    ·    더블클릭 현재 실행"
            } else if r[8].is_string() {
                "    ·    더블클릭해 실행 열기"
            } else {
                "    ·    이전 기록"
            });
        }
        p.rect(28., a, w - 56., 1., EDGE);
        text(
            p,
            s(&r[3]),
            Area::new(31., a + 2., name - 8., 23.),
            12.,
            true,
            INK,
        );
        text(
            p,
            s(&r[4]),
            Area::new(31., a + 23., name - 8., 21.),
            11.,
            false,
            SUB,
        );
        let left = pos(&r[0]);
        let color = if r[7] == true {
            ORANGE
        } else if chosen {
            BLUE
        } else {
            MINT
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
                s(&r[6]),
                Area::new(time + 71., a, 82., 48.),
                12.,
                true,
                INK,
            )
        }
    }
    tip
}
