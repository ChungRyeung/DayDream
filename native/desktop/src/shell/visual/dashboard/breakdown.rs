use super::*;
pub(super) fn breakdown(
    p: &Painter,
    v: &Preview,
    d: &Value,
    mouse: Point,
    offset: usize,
) -> String {
    let (w, h) = (v.width, v.height);
    let top = body_y(w);
    kpi(p, w, top + 5., d);
    let pos = top + 93.;
    panel(p, Area::new(16., pos, w - 32., (h - pos - 56.).max(1.)));
    let telemetry = tab(d) == 4;
    let rows = list(if telemetry { &d["table"] } else { &d["series"] });
    let heat = d["tab"] == "heat";
    let n = if heat {
        24
    } else {
        row_limit(h).min(rows.len())
    };
    let offset = offset.min(max_offset(d, h));
    let mut tip = String::new();
    text(
        p,
        if telemetry {
            "제공사 · 모델별 사용량"
        } else {
            s(&d["title"])
        },
        Area::new(32., pos + 7., w - 210., 29.),
        14.,
        true,
        INK,
    );
    if n < rows.len() {
        text(
            p,
            &format!("{}–{} / {}   ·  스크롤", offset + 1, offset + n, rows.len()),
            Area::new(w - 173., pos + 7., 152., 29.),
            11.5,
            false,
            SUB,
        )
    }
    let y = pos + 72.;
    let rh = if heat {
        ((h - y - 70.) / 24.).max(2.)
    } else {
        33.
    };
    if rows.is_empty() || (heat && list(&d["cols"]).is_empty()) {
        text(
            p,
            "선택한 기간과 범위에 기록이 없습니다.",
            Area::new(33., y, w - 68., 30.),
            13.,
            false,
            SUB,
        );
        return tip;
    }
    let half = w < 765.;
    let cw = if heat {
        48.
    } else if half {
        135.
    } else {
        232.
    };
    let start = 32. + cw;
    let width = (w - start - 31.).max(10.);
    let fields = [
        (0, "합계"),
        (1, "입력"),
        (2, "출력"),
        (4, "호출"),
        (6, "캐시 읽기"),
        (3, "적중률"),
        (5, "비용 USD"),
    ];
    let ncols = if telemetry {
        if half { 4 } else { fields.len() }
    } else {
        list(&d["cols"]).len().max(1)
    };
    let step = width / ncols as f32;
    text(
        p,
        if heat { "시간" } else { "연결" },
        Area::new(32., y - 31., cw, 28.),
        11.8,
        true,
        SUB,
    );
    for k in 0..ncols {
        if !telemetry && !k.is_multiple_of((48. / step).ceil().max(1.) as usize) {
            continue;
        }
        text(
            p,
            if telemetry {
                fields[k].1
            } else {
                s(&d["cols"][k])
            },
            Area::new(start + k as f32 * step, y - 31., step.max(47.), 28.),
            11.5,
            true,
            if k == 0 { BLUE } else { SUB },
        )
    }
    let peak = list(&d["series"])
        .iter()
        .flat_map(|r| list(&r[2]))
        .filter_map(Value::as_f64)
        .fold(0., f64::max);
    for (i, r) in rows.iter().skip(offset).take(n).enumerate() {
        let top = y + i as f32 * rh;
        let hover = Area::new(23., top, w - 46., rh).contains(mouse.0, mouse.1);
        if !heat {
            p.rect(26., top, w - 52., 1., EDGE);
            if hover {
                p.rect(26., top + 1., w - 52., rh - 1., 0x2e333d)
            }
        }
        if !heat || i % 3 == 0 || rh > 14. {
            text(
                p,
                s(&r[0]),
                Area::new(32., top, cw - 7., rh.max(14.)),
                11.8,
                true,
                if hover { BLUE } else { SUB },
            )
        }
        if hover {
            tip = s(&r[0]).into()
        }
        for k in 0..ncols {
            let x = start + k as f32 * step;
            if telemetry {
                text(
                    p,
                    s(&r[1][fields[k].0]),
                    Area::new(x, top, step - 2., rh),
                    11.8,
                    k == 0,
                    if k == 0 { BLUE } else { INK },
                );
                continue;
            }
            let raw = r[2][k].as_f64();
            let val = if peak > 0. {
                (raw.unwrap_or(0.) / peak) as f32
            } else {
                0.
            };
            let fill = if raw.is_none() {
                0x151619
            } else if val == 0. {
                0x2e3139
            } else if val < 0.1 {
                0x35456c
            } else if val < 0.45 {
                0x4c6599
            } else if val < 0.9 {
                0x7295de
            } else {
                ORANGE
            };
            let selected = hover && mouse.0 >= x && mouse.0 < x + step;
            if selected {
                tip = format!(
                    "{}   ·   {}   ·   {}   {}",
                    s(&r[0]),
                    s(&d["cols"][k]),
                    s(&d["metric"]),
                    s(&r[1][k])
                );
            }
            p.rounded(
                x,
                top,
                (step - 1.).max(1.),
                (rh - 1.5).max(1.),
                2.,
                if selected { MINT } else { fill },
            );
            if step > 54. && rh > 22. {
                text(
                    p,
                    s(&r[1][k]),
                    Area::new(x + 6., top, step - 9., rh - 2.),
                    11.5,
                    true,
                    if selected || val >= 0.45 {
                        SURFACE
                    } else {
                        INK
                    },
                )
            }
        }
    }
    tip
}
