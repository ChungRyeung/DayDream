//! The plots use the same clock as the recorded quota samples. No inferred
//! login status, projected spend, or interpolated provider observations.
use super::*;

struct Layout {
    cards: [Area; 3],
    metrics: Area,
    plots: [Area; 2],
    summary: Option<Area>,
}
impl Layout {
    fn new(w: f32, h: f32) -> Self {
        let top = body_y(w);
        let short = h - top < 490.;
        let gap = if short { 8. } else { 13. };
        let card_h = if short {
            98.
        } else if h < 790. {
            127.
        } else {
            152.
        };
        let cw = (w - 56.) / 3.;
        let cards =
            std::array::from_fn(|i| Area::new(16. + i as f32 * (cw + 12.), top + 29., cw, card_h));
        let kpiy = top + 29. + card_h + if short { gap } else { 47. };
        let metrics = Area::new(16., kpiy, w - 32., kpi_h(w, h));
        let plot_y = kpiy + metrics.h + gap;
        let gy = h - plot_y - 52.;
        let gh = if gy > 355. {
            (h * 0.3).clamp(238., 296.)
        } else {
            gy
        };
        let gw = (w - 44.) / 2.;
        let plots = std::array::from_fn(|i| Area::new(16. + i as f32 * (gw + 12.), plot_y, gw, gh));
        let summary =
            (gy > 355.).then(|| Area::new(16., plot_y + gh + gap, w - 32., gy - gh - gap));
        Self {
            cards,
            metrics,
            plots,
            summary,
        }
    }
}
pub(super) fn action(w: f32, h: f32, mouse: Point) -> Option<&'static str> {
    let layout = Layout::new(w, h);
    for (card, id) in
        layout
            .cards
            .into_iter()
            .zip(["account:codex", "account:claude", "account:ollama"])
    {
        if card.contains(mouse.0, mouse.1) {
            return Some(id);
        }
    }
    for (plot, id) in layout.plots.into_iter().zip(["5h", "7d"]) {
        if plot.h >= 100. && Area::new(plot.x, plot.y, plot.w, 36.).contains(mouse.0, mouse.1) {
            return Some(id);
        }
    }
    None
}

fn quota_text(percent: Option<f64>) -> String {
    match percent {
        Some(v) if v.fract() == 0. => format!("{v:.0}%"),
        Some(v) => format!("{v:.1}%"),
        None => "—".into(),
    }
}

fn account(p: &Painter, card: Area, d: &Value, i: usize, mouse: Point) {
    let (x, y, w, h) = (card.x, card.y, card.w, card.h);
    let (name, color) = provider(["codex", "claude", "ollama"][i]);
    let pad = if w >= 230. { 16. } else { 9. };
    let left = x + pad;
    let right = x + w - pad;
    let short = h < 120.;
    let wide = w >= 272.;
    panel(p, card);
    let over = card.contains(mouse.0, mouse.1);
    if over {
        p.rounded(x, y, w, h, 13., color);
        p.rounded(x + 1., y + 1., w - 2., h - 2., 12., PANEL)
    }
    let title = y + if short { 18. } else { 23. };
    p.rounded(left, title - 4.5, 9., 9., 4.5, color);
    text(
        p,
        if i == 1 && w < 146. { "Claude" } else { name },
        Area::new(left + 16., title - 14., w - 2. * pad - 16., 28.),
        if w < 146. { 12. } else { 14. },
        true,
        INK,
    );
    if wide {
        let last = (0..2).find_map(|j: usize| d["limits"][i][j]["at"].as_str());
        let label = if over {
            tr("한도 조회 열기", "View limits")
        } else if i == 2 {
            tr("PC 기록", "PC records")
        } else {
            last.unwrap_or_else(|| tr("한도 조회", "Check limits"))
        };
        let width = estimated(label, 12.) + 6.;
        text(
            p,
            label,
            Area::new(right - width, title - 12., width, 24.),
            12.,
            true,
            if over || last.is_some() { MINT } else { SUB },
        );
    }
    let value_y = y + if short {
        34.
    } else if h > 145. {
        53.
    } else {
        42.
    };
    if i == 2 {
        let a = &d["local"];
        let label = if w < 168. {
            compact(s(&a[0]))
        } else {
            format!("{} {}", compact(s(&a[0])), tr("토큰", "tokens"))
        };
        let dx = if wide { 76. } else { 0. };
        if wide {
            text(
                p,
                tr("PC 기록 합계", "PC total"),
                Area::new(left, value_y + 3., dx, 26.),
                12.,
                true,
                SUB,
            );
        }
        text(
            p,
            &label,
            Area::new(left + dx, value_y, w - 2. * pad - dx, 29.),
            if w < 230. { 16. } else { 21. },
            true,
            INK,
        );
        let info = if w < 212. {
            format!("{} {}", s(&a[4]), tr("회", "calls"))
        } else {
            format!(
                "{} {} · {} {} · {} {}",
                s(&a[4]),
                tr("회", "calls"),
                tr("입력", "In"),
                compact(s(&a[1])),
                tr("출력", "Out"),
                compact(s(&a[2]))
            )
        };
        text(
            p,
            &info,
            Area::new(left, value_y + 30., w - 2. * pad, 22.),
            11.8,
            false,
            SUB,
        );
        if !short {
            text(
                p,
                if w < 180. {
                    tr("로컬 실행", "Local")
                } else {
                    tr("로컬 실행 · 구독 한도 없음", "Local runs · no plan quota")
                },
                Area::new(left, y + h - 32., w - 2. * pad, 22.),
                12.,
                false,
                SUB,
            )
        }
        return;
    }
    let gap = if wide { 20. } else { 8. };
    let part = (w - 2. * pad - gap) / 2.;
    for j in 0..2 {
        let m = &d["limits"][i][j];
        let used = m["used"].as_f64();
        let value = quota_text(used);
        let x = left + j as f32 * (part + gap);
        let label = if j == 0 {
            if part < 99. {
                "5H"
            } else {
                tr("5시간", "5 hours")
            }
        } else if part < 99. {
            "7D"
        } else {
            tr("주간", "Weekly")
        };
        let size = if wide {
            21.
        } else if part >= 79. {
            16.
        } else {
            13.
        };
        let offset = if part < 75. {
            0.
        } else {
            (part - estimated(&value, size) - 1.).max(0.)
        };
        let stacked = offset < estimated(label, 12.) + 5.;
        let dy = if stacked { -5. } else { 0. };
        text(
            p,
            label,
            Area::new(
                x,
                value_y + dy,
                if stacked { part } else { offset },
                if stacked { 14. } else { 31. },
            ),
            if part < 75. { 10. } else { 12. },
            true,
            SUB,
        );
        let dx = if stacked { 0. } else { offset };
        text(
            p,
            &value,
            Area::new(
                x + dx,
                value_y + if stacked { 9. } else { 0. },
                part - dx,
                if stacked { 20. } else { 27. },
            ),
            size,
            true,
            INK,
        );
        let meter = value_y + 31.;
        if let Some(v) = used {
            p.rounded(x, meter, part, 5., 2.5, TRACK);
            p.rounded(
                x,
                meter,
                part * (v as f32 / 100.).clamp(0., 1.),
                5.,
                2.5,
                color,
            );
        } else {
            for k in 0..(part / 7.) as u32 {
                p.rect(x + k as f32 * 7., meter + 2., 4., 1., 0x44464d)
            }
        }
        let reset = match m["reset"].as_str() {
            Some(v) if part >= 91. => format!("↻ {v}"),
            Some(v) => v.split_whitespace().last().unwrap_or("—").to_owned(),
            None if used.is_some() => "—".to_owned(),
            None => tr("미조회", "—").to_owned(),
        };
        text(
            p,
            &reset,
            Area::new(x, meter + 7., part, 20.),
            if part < 100. { 11. } else { 12. },
            false,
            SUB,
        )
    }
    if h > 145. && w >= 210. {
        text(
            p,
            if i == 0 {
                tr("Codex · 계정 한도", "Codex · Account limits")
            } else {
                tr("Claude Code · 계정 한도", "Claude Code · Account limits")
            },
            Area::new(left, y + h - 33., w - 2. * pad, 20.),
            12.,
            false,
            SUB,
        );
    }
}

fn pace(p: &Painter, r: Area, d: &Value, j: usize, mouse: Point) -> String {
    let (x, y, w, h) = (r.x, r.y, r.w, r.h);
    let full = h >= 202.;
    let active = d["tab"] == ["5h", "7d"][j];
    let title = if j == 0 {
        tr("5시간  5H", "5 hours")
    } else {
        tr("주간  7D", "Weekly")
    };
    panel(p, r);
    text(
        p,
        title,
        Area::new(x + 16., y + 5., 77., 33.),
        14.,
        true,
        if active { BLUE } else { INK },
    );
    if w > 246. {
        text(
            p,
            tr("기간 경과율 · 사용률", "Time elapsed · used"),
            Area::new(x + 94., y + 5., w - 104., 33.),
            12.,
            false,
            SUB,
        )
    }
    let top = if full { 54. } else { 40. };
    let plot = Area::new(
        x + if w > 290. { 46. } else { 36. },
        y + top,
        w - if w > 290. { 75. } else { 58. },
        h - top - if full { 66. } else { 31. },
    );
    let bottom = plot.y + plot.h;
    // The shaded part of the chart is ahead of a uniform consumption pace.
    let stripes = (plot.w / 4.).clamp(16., 180.) as usize;
    let stripe = plot.w / stripes as f32;
    for k in 0..stripes {
        let fraction = (k as f32 + 0.5) / stripes as f32;
        p.rect(
            plot.x + stripe * k as f32,
            plot.y,
            stripe + 0.05,
            plot.h * (1. - fraction),
            0x2d292c,
        );
    }
    for n in 0..=2 {
        let z = plot.y + plot.h * n as f32 / 2.;
        p.rect(plot.x, z, plot.w, 1., EDGE);
        text(
            p,
            &(100 - 50 * n).to_string(),
            Area::new(x + 9., z - 9., 26., 18.),
            11.6,
            false,
            SUB,
        );
        let tick = plot.x + plot.w * n as f32 / 2.;
        p.rect(tick, plot.y, 1., plot.h, EDGE);
        centered(
            p,
            &format!("{}%", n * 50),
            Area::new(tick - 20., bottom + 4., 40., 18.),
            11.3,
            SUB,
        );
    }
    let dashed = (plot.w.hypot(plot.h) / 9.).max(1.) as usize;
    for k in 0..dashed {
        let t = k as f32 / dashed as f32;
        let next = t + 0.44 / dashed as f32;
        p.line(
            plot.x + plot.w * t,
            bottom - plot.h * t,
            plot.x + plot.w * next,
            bottom - plot.h * next,
            1.,
            0x747a86,
        );
    }
    let mut any = false;
    let mut nearest = None;
    let mut distance = 16f32.powi(2);
    let mut previous_tag = None;
    for (i, tone) in [BLUE, ORANGE].into_iter().enumerate() {
        let mut prev = None;
        let dots = list(&d["limits"][i][j]["dots"]);
        for dot in dots {
            let (Some(elapsed), Some(used)) = (dot[0].as_f64(), dot[1].as_f64()) else {
                continue;
            };
            let u = plot.x + plot.w * (elapsed as f32 / 100.).clamp(0., 1.);
            let z = bottom - plot.h * (used as f32 / 100.).clamp(0., 1.);
            if let Some((a, b)) = prev {
                p.line(a, b, u, z, 2.2, tone)
            }
            if dots.len() < 36 {
                p.rounded(u - 1.9, z - 1.9, 3.8, 3.8, 1.9, tone)
            }
            let d2 = (mouse.0 - u).powi(2) + (mouse.1 - z).powi(2);
            if d2 <= distance {
                distance = d2;
                nearest = Some((i, tone, u, z, used, s(&dot[2])));
            }
            prev = Some((u, z));
            any = true;
        }
        if let Some((u, z)) = prev {
            p.rounded(u - 5., z - 5., 10., 10., 5., PANEL);
            p.rounded(u - 4., z - 4., 8., 8., 4., tone);
            if full && plot.w > 190. {
                let label = ["Codex", "Claude"][i];
                let left = if u + 64. > plot.x + plot.w {
                    u - 62.
                } else {
                    u + 8.
                };
                let mut top = (z - 9.).clamp(plot.y, bottom - 20.);
                if let Some((px, py)) = previous_tag
                    && f32::abs(left - px) < 55.
                    && f32::abs(top - py) < 22.
                {
                    top = if top + 43. < bottom {
                        py + 21.
                    } else {
                        py - 21.
                    };
                }
                p.rounded(left, top, 54., 19., 4., tone);
                centered(p, label, Area::new(left, top, 54., 19.), 11.6, INSET);
                previous_tag = Some((left, top));
            }
        }
    }
    if !any {
        let mid = plot.y + plot.h * 0.5;
        let width = (plot.w - 2.).min(260.);
        let left = plot.x + (plot.w - width) / 2.;
        p.rounded(left, mid - 15., width, 30., 8., SURFACE);
        let label = if width < 240. {
            tr("관측값 없음", "No readings")
        } else {
            tr(
                "초기화 시각이 있는 관측값이 없습니다",
                "No readings with a reset time",
            )
        };
        centered(p, label, Area::new(left, mid - 15., width, 30.), 11.5, SUB);
    }
    if full {
        for k in 0..3 {
            p.rect(x + 18. + k as f32 * 6., y + h - 23., 3.5, 1., SUB)
        }
        text(
            p,
            tr("균등 사용선", "Even pace"),
            Area::new(x + 42., y + h - 34., 88., 23.),
            11.5,
            false,
            SUB,
        );
        if w >= 322. {
            text(
                p,
                tr("점을 선택해 고정", "Click a point to pin"),
                Area::new(x + w - 146., y + h - 34., 136., 23.),
                11.5,
                false,
                SUB,
            )
        }
    }
    if let Some((i, tone, u, z, used, at)) = nearest {
        p.rect(u, z, 1., bottom - z, SUB);
        p.rounded(u - 6., z - 6., 12., 12., 6., PANEL);
        p.rounded(u - 4.5, z - 4.5, 9., 9., 4.5, tone);
        let tip = format!(
            "{}   {}     {at}",
            ["Codex", "Claude"][i],
            quota_text(Some(used))
        );
        if plot.w > 218. {
            let left = (u - 98.).clamp(plot.x, plot.x + plot.w - 200.);
            let top = if z - 38. > plot.y { z - 38. } else { z + 9. };
            p.rounded(left, top, 200., 30., 7., tone);
            p.rounded(left + 1., top + 1., 198., 28., 6., INSET);
            centered(p, &tip, Area::new(left, top, 200., 30.), 12., INK);
        }
        return tip;
    }
    String::new()
}

pub(super) fn model_cards(p: &Painter, r: Area, d: &Value) {
    let rows = list(&d["table"]);
    if rows.is_empty() {
        panel(p, r);
        centered(
            p,
            tr(
                "선택한 범위에 모델별 기록이 없습니다.",
                "No model records in this selection.",
            ),
            r,
            12.,
            SUB,
        );
        return;
    }
    let count = (r.w / 226.).clamp(1., 4.) as usize;
    let n = count.min(rows.len());
    let cw = (r.w + 11.) / n as f32 - 11.;
    for (i, row) in rows.iter().take(n).enumerate() {
        let fields = &row[1];
        let label = s(&row[0]);
        let (key, model) = label.split_once(" · ").unwrap_or((label, "—"));
        let (name, tone) = provider(key);
        let x = r.x + i as f32 * (cw + 11.);
        panel(p, Area::new(x, r.y, cw, r.h));
        p.rounded(x + 14., r.y + 15., 9., 9., 4.5, tone);
        text(
            p,
            name,
            Area::new(x + 30., r.y + 5., cw - 41., 28.),
            13.,
            true,
            INK,
        );
        let values = format!(
            "{} {}   ·   {} {}",
            compact(s(&fields[0])),
            tr("토큰", "tokens"),
            s(&fields[4]),
            tr("회", "calls")
        );
        if r.h >= 96. {
            p.rounded(
                x + 12.,
                r.y + 36.,
                cw - 24.,
                (r.h - 68.).max(26.),
                7.,
                INSET,
            );
            text(
                p,
                &values,
                Area::new(x + 21., r.y + 35., cw - 36., r.h - 68.),
                14.,
                true,
                INK,
            );
            text(
                p,
                model,
                Area::new(x + 14., r.y + r.h - 32., cw - 26., 27.),
                12.,
                false,
                SUB,
            );
        } else {
            text(
                p,
                &values,
                Area::new(x + 14., r.y + 30., cw - 28., 24.),
                12.,
                true,
                SUB,
            );
        }
    }
}

pub(super) fn overview(p: &Painter, v: &Preview, d: &Value, mouse: Point) -> String {
    let (w, h) = (v.width, v.height);
    let layout = Layout::new(w, h);
    let top = body_y(w);
    text(
        p,
        tr("계정 한도와 로컬 사용량", "Account limits and local usage"),
        Area::new(17., top, 275., 23.),
        14.,
        true,
        INK,
    );
    if w >= 622. {
        text(
            p,
            tr(
                "사용한 비율 · ↻ 초기화 시각 · PC 현지 시각",
                "Used · ↻ reset · local time",
            ),
            Area::new(w - 282., top, 268., 23.),
            12.,
            false,
            SUB,
        );
    }
    for (i, card) in layout.cards.iter().enumerate() {
        account(p, *card, d, i, mouse)
    }
    let card = layout.cards[0];
    if layout.metrics.y - card.y - card.h > 32. {
        text(
            p,
            tr("DayDream 작업 기록", "DayDream activity"),
            Area::new(17., layout.metrics.y - 36., 194., 26.),
            14.,
            true,
            INK,
        );
        if w >= 505. {
            text(
                p,
                s(&d["range"]),
                Area::new(w - 189., layout.metrics.y - 36., 178., 26.),
                12.,
                false,
                SUB,
            );
        }
    }
    kpi(p, w, layout.metrics.y, layout.metrics.h, d);
    if layout.plots[0].h < 100. {
        return tr(
            "창 높이를 늘리면 한도 추이를 표시합니다",
            "Increase the window height for pace plots.",
        )
        .into();
    }
    let mut tip = String::new();
    for (j, r) in layout.plots.into_iter().enumerate() {
        let hint = pace(p, r, d, j, mouse);
        if !hint.is_empty() {
            tip = hint
        }
    }
    if let Some(r) = layout.summary {
        model_cards(p, r, d)
    }
    tip
}
