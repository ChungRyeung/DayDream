use super::*;
pub(super) fn overview(p: &Painter, v: &Preview, d: &Value, mouse: Point) -> String {
    let (w, h) = (v.width, v.height);
    let y = body_y(w);
    let cw = (w - 56.) / 3.;
    let narrow = cw < 240.;
    text(
        p,
        "계정 한도와 로컬 사용량",
        Area::new(17., y, 238., 24.),
        13.,
        true,
        INK,
    );
    if !narrow {
        text(
            p,
            "PC 조회 시점 기준   ·   계정 한도는 모델 필터와 별개",
            Area::new(w - 297., y, 290., 24.),
            11.5,
            false,
            SUB,
        )
    }
    for (i, (name, col)) in [("Codex", BLUE), ("Claude Code", ORANGE), ("Ollama", MINT)]
        .into_iter()
        .enumerate()
    {
        let x = 16. + i as f32 * (cw + 12.);
        let top = y + 30.;
        panel(p, Area::new(x, top, cw, 130.));
        p.rounded(x + 13., top + 17., 9., 9., 4.5, col);
        text(
            p,
            name,
            Area::new(x + 29., top + 5., cw - 34., 32.),
            14.,
            true,
            INK,
        );
        if i == 2 {
            let a = &d["local"];
            text(
                p,
                &format!("{} 토큰", s(&a[0])),
                Area::new(x + 13., top + 36., cw - 19., 34.),
                18.,
                true,
                MINT,
            );
            text(
                p,
                &format!("입력 {}   ·   출력 {}", s(&a[1]), s(&a[2])),
                Area::new(x + 13., top + 68., cw - 20., 23.),
                12.,
                false,
                SUB,
            );
            text(
                p,
                "로컬 실행 · 구독 한도 없음",
                Area::new(x + 13., top + 93., cw - 16., 26.),
                11.5,
                false,
                SUB,
            );
            continue;
        }
        for j in 0..2 {
            let m = &d["limits"][i][j];
            let b = (cw - 34.) / 2.;
            let left = x + 12. + j as f32 * (b + 10.);
            let val = m["used"].as_f64();
            text(
                p,
                if j == 0 { "5시간" } else { "주간" },
                Area::new(left, top + 35., b, 18.),
                11.5,
                false,
                SUB,
            );
            text(
                p,
                &val.map(|a| format!("{a:.1}%"))
                    .unwrap_or_else(|| "—".into()),
                Area::new(left, top + 51., b, 28.),
                17.,
                true,
                INK,
            );
            p.rounded(left, top + 81., b, 4., 2., EDGE);
            if let Some(a) = val.filter(|a| *a > 0.) {
                p.rounded(left, top + 81., b * (a as f32 / 100.).min(1.), 4., 2., col)
            }
            let state = if val.is_some() {
                format!("↻ {}", s(&m["reset"]))
            } else {
                "미조회".into()
            };
            text(
                p,
                &state,
                Area::new(left, top + 91., b, 23.),
                10.7,
                false,
                SUB,
            )
        }
    }
    kpi(p, w, y + 169., d);
    let mut tip = String::new();
    let top = y + 254.;
    let gw = (w - 44.) / 2.;
    let gh = h - top - 56.;
    if gh < 116. {
        return "창 높이를 늘리면 한도 추이를 표시합니다".into();
    }
    for (j, title) in ["5시간  5H", "주간  7D"].iter().enumerate() {
        let x = 16. + j as f32 * (gw + 12.);
        panel(p, Area::new(x, top, gw, gh));
        text(
            p,
            title,
            Area::new(x + 14., top + 4., 99., 36.),
            14.,
            true,
            if (j == 0 && d["tab"] == "5h") || (j == 1 && d["tab"] == "7d") {
                BLUE
            } else {
                INK
            },
        );
        if !narrow {
            text(
                p,
                "경과율  →  사용률",
                Area::new(x + 109., top + 4., gw - 119., 36.),
                11.,
                false,
                SUB,
            )
        }
        let plot = Area::new(x + 42., top + 46., gw - 67., gh - 79.);
        for n in 0..=2 {
            let z = plot.y + plot.h * n as f32 / 2.;
            p.rect(plot.x, z, plot.w, 1., EDGE);
            text(
                p,
                &(100 - 50 * n).to_string(),
                Area::new(x + 10., z - 10., 27., 20.),
                11.,
                false,
                SUB,
            );
            text(
                p,
                &format!("{}%", n * 50),
                Area::new(
                    plot.x + plot.w * n as f32 / 2. - 12.,
                    plot.y + plot.h + 6.,
                    41.,
                    18.,
                ),
                11.,
                false,
                SUB,
            )
        }
        for k in (0..100).step_by(3) {
            let t = k as f32 / 100.;
            p.line(
                plot.x + plot.w * t,
                plot.y + plot.h * (1. - t),
                plot.x + plot.w * (t + 0.013),
                plot.y + plot.h * (0.987 - t),
                1.,
                0x747a86,
            )
        }
        let mut any = false;
        for (i, col) in [BLUE, ORANGE].into_iter().enumerate() {
            let mut prev: Option<Point> = None;
            for dot in list(&d["limits"][i][j]["dots"]) {
                let x =
                    plot.x + plot.w * (dot[0].as_f64().unwrap_or(0.) as f32 / 100.).clamp(0., 1.);
                let used = dot[1].as_f64().unwrap_or(0.) as f32;
                let z = plot.y + plot.h * (1. - used / 100.).clamp(0., 1.);
                if let Some((u, v)) = prev {
                    p.line(u, v, x, z, 2., col)
                }
                let hover = (mouse.0 - x).abs() <= 10. && (mouse.1 - z).abs() <= 12.;
                let r = if hover { 5. } else { 2. };
                p.rounded(x - r, z - r, 2. * r, 2. * r, r, col);
                if hover {
                    tip = format!(
                        "{}    {}    {used:.1}%    ·    {} 관측",
                        ["Codex", "Claude Code"][i],
                        title,
                        s(&dot[2])
                    )
                }
                any = true;
                prev = Some((x, z))
            }
            if let Some((u, z)) = prev {
                p.rounded(u - 4., z - 4., 8., 8., 4., col)
            }
        }
        if !any {
            let z = plot.y + plot.h / 2.;
            p.rounded(plot.x + 3., z - 15., plot.w - 6., 30., 6., SURFACE);
            text(
                p,
                if narrow {
                    "관측값 없음"
                } else {
                    "초기화 시각이 있는 관측값이 없습니다"
                },
                Area::new(plot.x + 10., z - 15., plot.w - 14., 30.),
                11.5,
                false,
                SUB,
            );
        }
    }
    tip
}
