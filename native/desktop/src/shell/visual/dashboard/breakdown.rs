use super::*;
const HEAT: [u32; 7] = [
    INSET, 0x262f48, 0x333f65, 0x3f548f, 0x4b65b2, 0x5b7de4, 0xefa45a,
];

fn shade(value: Option<f64>, peak: f64) -> usize {
    let n = value.unwrap_or_default();
    if n <= 0. || peak <= 0. {
        0
    } else if n >= peak {
        6
    } else {
        (1. + 4. * (n / peak).sqrt()).round().clamp(1., 5.) as usize
    }
}

fn day_summary(rows: &[Value], idx: usize, metric: &str) -> String {
    let mut best = None;
    let mut total = 0.;
    for row in rows {
        if let Some(n) = row[2][idx].as_f64() {
            total += n;
            if best.is_none_or(|(_, peak)| n > peak) {
                best = Some((s(&row[0]), n));
            }
        }
    }
    let Some((time, peak)) = best else {
        return tr("기록 없음", "No readings").to_owned();
    };
    let fmt = |n: f64| match metric {
        "cost" => compact(&format!("$ {n:.5}")),
        "time" => format!("{n:.1}s"),
        _ => compact(&format!("{n:.0}")),
    };
    format!(
        "{} {}    ·    {} {time} ({})",
        tr("보고 합계", "Reported"),
        fmt(total),
        tr("피크", "Peak"),
        fmt(peak)
    )
}
fn legend(p: &Painter, y: f32, w: f32) {
    if w < 620. {
        return;
    }
    let x = w - 193.;
    text(
        p,
        tr("적음", "Low"),
        Area::new(x - 36., y, 34., 28.),
        11.5,
        false,
        SUB,
    );
    for (i, col) in HEAT.into_iter().enumerate() {
        p.rounded(x + i as f32 * 16., y + 8., 12., 12., 3., col)
    }
    text(
        p,
        tr("최대", "Max"),
        Area::new(w - 78., y, 48., 28.),
        11.5,
        false,
        SUB,
    );
}

pub(super) fn breakdown(
    p: &Painter,
    v: &Preview,
    d: &Value,
    mouse: Point,
    offset: usize,
) -> String {
    let (w, h) = (v.width, v.height);
    let top = body_y(w);
    kpi(p, w, top, kpi_h(w, h), d);
    let pos = table_top(w, h);

    let telemetry = tab(d) == 4;
    let rows = list(if telemetry { &d["table"] } else { &d["series"] });
    let heat = d["tab"] == "heat";
    let extra = if heat && h > 790. && !list(&d["table"]).is_empty() {
        (h * 0.17).clamp(110., 164.)
    } else {
        0.
    };
    let bottom = h - 52. - extra;
    panel(p, Area::new(16., pos, w - 32., bottom - pos));
    if extra > 0. {
        overview::model_cards(p, Area::new(16., bottom + 13., w - 32., extra - 13.), d)
    }
    let n = if heat {
        24
    } else {
        row_limit(w, h).min(rows.len())
    };
    let offset = offset.min(max_offset(d, w, h));
    let mut tip = String::new();
    text(
        p,
        if telemetry {
            tr("제공사 · 모델별 사용량", "Usage by provider and model")
        } else {
            s(&d["title"])
        },
        Area::new(32., pos + 7., w - 210., 29.),
        14.,
        true,
        INK,
    );
    if heat {
        legend(p, pos + 7., w)
    }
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
    let line = heat && bottom - y > 165.;
    let rh = if heat {
        ((bottom - y - if line { 59. } else { 10. }) / 24.).max(2.)
    } else {
        34.
    };
    if rows.is_empty() || (heat && list(&d["cols"]).is_empty()) {
        text(
            p,
            tr(
                "선택한 기간과 범위에 기록이 없습니다.",
                "No records for this selection.",
            ),
            Area::new(33., y, w - 68., 30.),
            13.,
            false,
            SUB,
        );
        return tip;
    }
    let half = w < 765.;
    if !heat {
        p.rounded(26., y - 32., w - 52., 31., 5., INSET)
    }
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
        (7, "캐시 쓰기"),
        (3, "적중률"),
        (5, "비용 USD"),
    ];
    let ncols = if telemetry {
        ((width / 75.).floor() as usize).clamp(2, fields.len())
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
    let selected_day = if mouse.0 >= start
        && mouse.0 < start + width
        && mouse.1 >= y - 32.
        && mouse.1 < y + rh * 24.
    {
        ((mouse.0 - start) / step) as usize
    } else {
        ncols - 1
    };
    let every = if heat && step >= 13. {
        5
    } else {
        (48. / step).ceil().max(1.) as usize
    };
    for k in 0..ncols {
        if heat && k == selected_day {
            p.rounded(
                start + k as f32 * step,
                y - 28.,
                (step - 2.).max(2.),
                23.,
                5.,
                ACTIVE,
            )
        }
        if !telemetry
            && k != ncols - 1
            && (!k.is_multiple_of(every) || (ncols - 1 - k) as f32 * step < 49.)
        {
            continue;
        }
        text(
            p,
            if telemetry {
                fields[k].1
            } else {
                s(&d["cols"][k])
            },
            Area::new(
                (start + k as f32 * step).min(w - 67.),
                y - 31.,
                step.max(47.),
                28.,
            ),
            11.5,
            true,
            if (heat && k == selected_day) || (!heat && k == 0) {
                BLUE
            } else {
                SUB
            },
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
        if !heat || i % 6 == 0 || i == 23 {
            let label = s(&r[0]);
            let hour;
            let show = if heat {
                hour = format!("{i:02}:00");
                &hour
            } else {
                label
            };
            let (pro, _) = label.split_once(" · ").unwrap_or((label, ""));
            let color = provider(pro).1;
            if !heat {
                p.rounded(34., top + 13., 8., 8., 4., color)
            }
            let dx = if heat { 0. } else { 15. };
            text(
                p,
                show,
                Area::new(32. + dx, top, cw - 7. - dx, rh.max(14.)),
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
                    &compact(s(&r[1][fields[k].0])),
                    Area::new(x, top, step - 2., rh),
                    11.8,
                    k == 0,
                    if k == 0 { BLUE } else { INK },
                );
                continue;
            }
            let raw = r[2][k].as_f64();
            let shade = shade(raw, peak);
            let fill = HEAT[shade];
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
            let cell = Area::new(
                x,
                top,
                (step - if heat { 2. } else { 3. }).max(1.),
                (rh - 2.).max(1.),
            );
            let inset: f32 = if selected {
                1.8
            } else if heat && k == selected_day {
                0.85
            } else {
                0.
            };
            if inset > 0. {
                p.rounded(
                    x,
                    top,
                    cell.w,
                    cell.h,
                    3.,
                    if selected { MINT } else { 0x59766d },
                );
            }
            let face = cell.inset(inset.min(cell.h.min(cell.w) * 0.35));
            p.rounded(face.x, face.y, face.w, face.h, 2.5, fill);
            if !heat && step > 54. && rh > 22. {
                text(
                    p,
                    s(&r[1][k]),
                    Area::new(x + 6., top, step - 9., rh - 2.),
                    11.5,
                    true,
                    if shade >= 5 { SURFACE } else { INK },
                )
            }
        }
    }
    if line {
        p.rounded(32., bottom - 47., w - 64., 34., 7., INSET);
        let summary = day_summary(rows, selected_day, s(&d["metricKey"]));
        text(
            p,
            &format!(
                "{}   ·   {}     {}",
                s(&d["cols"][selected_day]),
                s(&d["metric"]),
                summary
            ),
            Area::new(44., bottom - 47., w - 88., 34.),
            12.,
            true,
            INK,
        )
    }
    tip
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn day_summary_uses_only_measured_cells() {
        let v = serde_json::json!([["00:00", [], [0, null]], ["11:00", [], [7, null]]]);
        assert!(day_summary(list(&v), 0, "tokens").contains("11:00 (7)"));
        assert!(!day_summary(list(&v), 1, "tokens").contains('0'));
        assert_eq!(shade(Some(0.), 0.), 0);
        assert_eq!(shade(Some(7.), 7.), 6);
    }
}
