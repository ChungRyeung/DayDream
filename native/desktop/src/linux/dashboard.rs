//! Revisioned Linux usage, resource and phone pairing overlays.
//! All data comes from the filtered desktop report. User gestures identify
//! only a visible row in that revision, never a provider-supplied run ID.
#![forbid(unsafe_code)]
use super::skin::{self, line_text, web};
use crate::{prefs, work::decode_string};
use eframe::egui::{self, Color32 as Color, Rect, RichText, Sense, Stroke, Ui, Vec2, pos2, vec2};
use serde_json::Value;
use std::str::Split;

const BLUE: Color = Color::from_rgb(97, 143, 236);
const GREEN: Color = Color::from_rgb(42, 171, 146);
const ORANGE: Color = Color::from_rgb(226, 132, 79);
const RED: Color = Color::from_rgb(212, 87, 91);
const TABS: [(&str, &str, &str); 7] = [
    ("overview", "진행률 %", "Overview"),
    ("timeline", "타임라인 · 간트", "Timeline"),
    ("matrix", "토큰 매트릭스", "Matrix"),
    ("heat", "35일 히트맵", "35 days"),
    ("telemetry", "텔레메트리", "Telemetry"),
    ("plan", "분석 · 배정", "Planning"),
    ("resources", "PC 자원", "Resources"),
];

fn tr<'a>(ko: &'a str, en: &'a str) -> &'a str {
    if prefs::english() { en } else { ko }
}
fn list(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}
fn s(v: &Value) -> &str {
    v.as_str().unwrap_or("—")
}
fn value(v: &Value) -> Option<f32> {
    v.as_f64()
        .map(|x| x as f32)
        .filter(|x| x.is_finite() && *x >= 0.)
}
fn empty(ui: &mut Ui) {
    ui.weak(tr(
        "선택한 범위에 기록이 없습니다.",
        "No data in this selection.",
    ));
}

fn parse_usage(raw: &str) -> Option<Value> {
    let d: Value = serde_json::from_str(&decode_string(raw)?).ok()?;
    (list(&d["totals"]).len() == 12
        && list(&d["intervals"]).len() <= 250
        && list(&d["table"]).len() <= 64
        && list(&d["series"]).len() <= 64
        && list(&d["cols"]).len() <= 200
        && list(&d["series"])
            .iter()
            .all(|row| list(&row[2]).len() <= 200)
        && list(&d["limits"]).len() == 2
        && list(&d["limits"])
            .iter()
            .all(|x| list(x).len() == 2 && list(x).iter().all(|y| list(&y["dots"]).len() <= 256)))
    .then_some(d)
}

pub(super) fn draw(ui: &mut Ui, raw: &str) -> Option<String> {
    let mut fields = raw.split('\t');
    let rev = fields.next()?.parse::<u64>().ok()?;
    match fields.next()? {
        "usage" => {
            let report = parse_usage(fields.next()?)?;
            if fields.next().is_some() {
                return None;
            }
            return dashboard(ui, &report).map(|cmd| format!("EDIT\t{rev}\tusage\t{cmd}"));
        }
        "resources" => {
            resources(ui, &mut fields)?;
        }
        "qr" => {
            qr(ui, &mut fields)?;
        }
        "heat" | "line" | "bars" => legacy(ui, &mut fields)?,
        _ => {}
    }
    None
}
fn dashboard(ui: &mut Ui, d: &Value) -> Option<String> {
    let mut action = None;
    let tab = match s(&d["tab"]) {
        "5h" | "7d" => "overview",
        "calls" => "telemetry",
        name => name,
    };
    let c = web(ui);
    ui.horizontal_wrapped(|ui| {
        ui.label(
            RichText::new(tr("사용량 대시보드", "Usage dashboard"))
                .size(16.)
                .strong(),
        );
        egui::Frame::NONE
            .fill(c.nav)
            .inner_margin(4)
            .corner_radius(8)
            .show(ui, |ui| {
                ui.horizontal_wrapped(|ui| {
                    ui.spacing_mut().item_spacing.x = 3.;
                    for (id, ko, en) in TABS {
                        if skin::tab(ui, tr(ko, en), id == tab).clicked() {
                            action = Some(id.into());
                        }
                    }
                });
            });
        ui.colored_label(c.ok, "●");
        ui.small(s(&d["now"]));
    });
    ui.separator();
    if tab == "resources" {
        meter(ui, &d["metrics"]);
        return action;
    }
    ui.horizontal_wrapped(|ui| {
        ui.small(format!(
            "{}   ·   {}",
            s(&d["range"]),
            prefs::label(s(&d["metric"]))
        ));
        for (key, ko, en) in [
            ("scope", "전체 기록", "All records"),
            ("provider", "전체 연결", "All providers"),
            ("model", "전체 모델", "All models"),
            ("role", "전체 역할", "All roles"),
        ] {
            let label = d[key]
                .as_str()
                .filter(|f| !matches!(*f, "*" | "all" | ""))
                .unwrap_or(tr(ko, en));
            ui.small(label);
        }
    });
    egui::ScrollArea::vertical()
        .id_salt(("metrics", tab))
        .auto_shrink([false; 2])
        .show(ui, |ui| {
            if tab == "overview" {
                accounts(ui, d);
            }
            if tab == "overview" {
                ui.strong(tr("DayDream 작업 기록", "DayDream activity"));
            }
            totals(ui, d);
            ui.add_space(5.);
            match tab {
                "overview" => overview(ui, d, &mut action),
                "timeline" => timeline(ui, d, &mut action),
                "matrix" | "heat" => {
                    skin::card(ui, 13)
                        .show(ui, |ui| {
                            ui.set_min_width(ui.available_width());
                            heatmap(ui, d, tab == "heat", &mut action);
                        })
                        .inner
                }
                "plan" => plan(ui, d),
                "telemetry" => telemetry(ui, d),
                _ => empty(ui),
            }
            ui.add_space(10.);
            ui.weak(tr(
                "— 미제공   ·   직접 입력한 CLI의 토큰은 집계되지 않을 수 있습니다.",
                "— Unreported   ·   Interactive terminals may not report usage.",
            ));
        });
    action
}
fn totals(ui: &mut Ui, d: &Value) {
    let c = web(ui);
    let numeric = |name: &str| {
        d[name]
            .as_u64()
            .map_or_else(|| "—".to_owned(), |v| v.to_string())
    };
    let a = &d["totals"];
    let data = [
        (
            tr("총 토큰", "Total tokens"),
            s(&a[0]).to_owned(),
            format!(
                "{} {} · {} {}",
                tr("입력", "In"),
                s(&a[1]),
                tr("출력", "Out"),
                s(&a[2])
            ),
        ),
        (
            tr("캐시 적중률", "Cache hit"),
            s(&a[3]).to_owned(),
            format!("{} {}", tr("캐시 읽기", "Read"), s(&a[6])),
        ),
        (
            tr("호출 기록", "Calls"),
            s(&a[4]).to_owned(),
            format!("{} {}", tr("토큰 보고", "Reported"), s(&a[11])),
        ),
        (
            tr("사용한 연결", "Providers"),
            numeric("providers"),
            format!("{} {}", tr("모델", "Models"), numeric("models")),
        ),
        (
            tr("비용 합계", "Total cost"),
            s(&a[5]).to_owned(),
            format!("{} {}", tr("가격 정보", "Priced"), s(&a[10])),
        ),
        (
            tr("실패", "Failed"),
            s(&a[8]).to_owned(),
            format!("{} {}", tr("비용 추산", "Estimates"), s(&a[9])),
        ),
    ];
    let cols = if ui.available_width() < 800. { 3 } else { 6 };
    skin::card(ui, 8).show(ui, |ui| {
        let w = ui.available_width() / cols as f32;
        let (b, _) = ui.allocate_exact_size(
            vec2(ui.available_width(), 70. * (6 / cols) as f32),
            Sense::hover(),
        );
        let p = ui.painter_at(b);
        for (i, (label, value, detail)) in data.iter().enumerate() {
            let pos = b.min + vec2((i % cols) as f32 * w, (i / cols) as f32 * 70.);
            if i % cols != 0 {
                p.line_segment(
                    [pos + vec2(0., 3.), pos + vec2(0., 67.)],
                    Stroke::new(1_f32, c.line),
                );
            }
            for (text, top, size, fg) in [
                (*label, 0., 12., c.secondary),
                (
                    value.as_str(),
                    23.,
                    19.,
                    if i == 0 { c.live } else { c.text },
                ),
                (detail.as_str(), 47., 11.7, c.meta),
            ] {
                line_text(
                    &p,
                    Rect::from_min_size(pos + vec2(10., top), vec2(w - 18., 22.)),
                    text,
                    egui::FontId::proportional(size),
                    fg,
                );
            }
        }
    });
}
fn accounts(ui: &mut Ui, d: &Value) {
    let c = web(ui);
    ui.strong(tr(
        "계정 한도와 로컬 사용량",
        "Account limits and local usage",
    ));
    let cols = if ui.available_width() >= 725. { 3 } else { 1 };
    for row in 0..3 / cols {
        ui.columns(cols, |group| {
            for (col, ui) in group.iter_mut().enumerate() {
                let i = row * cols + col;
                let (name, tone) = [
                    ("Codex", c.live),
                    (
                        "Claude Code",
                        if c.panel.r() < 128 {
                            skin::rgb(0xf49971)
                        } else {
                            skin::rgb(0xb55325)
                        },
                    ),
                    ("Ollama", c.ok),
                ][i];
                skin::card(ui, 14).show(ui, |ui| {
                    ui.set_min_width(ui.available_width());
                    ui.set_min_height(117.);
                    ui.horizontal(|ui| {
                        ui.colored_label(tone, "●");
                        ui.strong(name);
                        let last = (0..2).find_map(|k: usize| d["limits"][i][k]["at"].as_str());
                        if let Some(time) = last {
                            ui.add(
                                egui::Label::new(RichText::new(time).color(c.ok).size(12.))
                                    .truncate(),
                            );
                        }
                    });
                    if i == 2 {
                        let a = &d["local"];
                        ui.label(
                            RichText::new(format!("{} {}", s(&a[0]), tr("토큰", "tokens")))
                                .size(21.)
                                .strong(),
                        );
                        ui.small(format!(
                            "{} {} · {} {} · {} {}",
                            s(&a[4]),
                            tr("회", "calls"),
                            tr("입력", "In"),
                            s(&a[1]),
                            tr("출력", "Out"),
                            s(&a[2])
                        ));
                        ui.small(tr(
                            "로컬 실행 · 구독 한도 없음",
                            "Local runs · no plan quota",
                        ));
                    } else {
                        ui.columns(2, |within| {
                            for (k, ui) in within.iter_mut().enumerate() {
                                let label = [tr("5시간", "5h"), tr("주간", "7d")][k];
                                let data = &d["limits"][i][k];
                                let value = value(&data["used"]);
                                ui.horizontal(|ui| {
                                    ui.small(label);
                                    ui.label(
                                        RichText::new(
                                            value
                                                .map_or_else(|| "—".into(), |v| format!("{v:.0}%")),
                                        )
                                        .size(19.)
                                        .strong(),
                                    );
                                });
                                let (bar, _) = ui.allocate_exact_size(
                                    vec2(ui.available_width(), 5.),
                                    Sense::hover(),
                                );
                                ui.painter().rect_filled(bar, 3., c.line);
                                if let Some(v) = value {
                                    ui.painter().rect_filled(
                                        Rect::from_min_size(
                                            bar.min,
                                            vec2(bar.width() * (v / 100.).min(1.), 5.),
                                        ),
                                        3.,
                                        tone,
                                    );
                                }
                                ui.add(
                                    egui::Label::new(
                                        RichText::new(format!("↻ {}", s(&data["reset"])))
                                            .size(11.8)
                                            .color(c.meta),
                                    )
                                    .truncate(),
                                );
                            }
                        });
                        ui.small(tr("한도 조회 · 제공사 기준", "Limits reported by provider"));
                    }
                });
            }
        });
    }
}
fn meter(ui: &mut Ui, m: &Value) {
    ui.weak(tr(
        "2초마다 갱신   ·   — 측정 불가",
        "Refreshes every 2s   ·   — Unavailable",
    ));
    let fields = [
        ("시스템 CPU", "System CPU", "%"),
        ("DayDream CPU", "DayDream CPU", "%"),
        ("사용 가능 RAM", "Available RAM", "MiB"),
        ("DayDream 메모리", "DayDream memory", "MiB"),
        ("GPU 사용률", "GPU load", "%"),
        ("사용 VRAM", "Used VRAM", "MiB"),
        ("예상 여유 VRAM", "Free VRAM", "MiB"),
        ("참여 CLI 메모리", "Terminal memory", "MiB"),
        ("활동 중인 작업", "Active tasks", ""),
        ("참여 CLI", "Live terminals", ""),
    ];
    egui::ScrollArea::vertical()
        .id_salt("resource-meter")
        .show(ui, |ui| {
            for row in 0..5 {
                ui.columns(2, |cols| {
                    for (col, ui) in cols.iter_mut().enumerate() {
                        let i = row * 2 + col;
                        let (ko, en, unit) = fields[i];
                        let num = m[i].as_u64();
                        let label = num.map_or_else(|| "—".into(), |n| format!("{n} {unit}"));
                        card(
                            ui,
                            tr(ko, en),
                            &label,
                            "",
                            num.filter(|_| unit == "%").map(|x| x as f32),
                        );
                    }
                });
                ui.add_space(5.);
            }
        });
}
fn card(ui: &mut Ui, title: &str, label: &str, detail: &str, ratio: Option<f32>) {
    skin::card(ui, 14).show(ui, |ui| {
        ui.set_min_width(ui.available_width());
        ui.weak(title);
        ui.label(RichText::new(label).strong().size(18.));
        if !detail.is_empty() {
            ui.small(detail);
        }
        if let Some(n) = ratio {
            ui.add(
                egui::ProgressBar::new((n / 100.).min(1.))
                    .desired_height(5.)
                    .fill(if n >= 90. { ORANGE } else { GREEN }),
            );
        }
    });
}
fn overview(ui: &mut Ui, d: &Value, action: &mut Option<String>) {
    let c = web(ui);
    let count = if ui.available_width() >= 694. { 2 } else { 1 };
    for row in 0..2 / count {
        ui.columns(count, |cols| {
            for (col, ui) in cols.iter_mut().enumerate() {
                let j = row * count + col;
                let (id, title) = [("5h", tr("5시간", "5 hours")), ("7d", tr("주간", "7 days"))][j];
                skin::card(ui, 13).show(ui, |ui| {
                    ui.horizontal(|ui| {
                        if skin::tab(ui, title, d["tab"] == id).clicked() {
                            *action = Some(id.into());
                        }
                        ui.small(tr("경과율 · 사용률", "Elapsed · usage"));
                    });
                    let (outer, resp) =
                        ui.allocate_exact_size(vec2(ui.available_width(), 211.), Sense::hover());
                    let rect =
                        Rect::from_min_max(outer.min + vec2(28., 8.), outer.max - vec2(24., 24.));
                    if !rect.is_positive() {
                        return;
                    }
                    let p = ui.painter_at(outer);
                    let pos = |x: f32, y: f32| {
                        pos2(
                            rect.left() + rect.width() * x.clamp(0., 100.) / 100.,
                            rect.bottom() - rect.height() * y.clamp(0., 100.) / 100.,
                        )
                    };
                    let ref_line = [pos(0., 0.), pos(100., 100.)];
                    p.add(egui::Shape::convex_polygon(
                        vec![pos(0., 100.), ref_line[0], ref_line[1]],
                        c.bad.gamma_multiply(0.05),
                        Stroke::NONE,
                    ));
                    for y in [0., 50., 100.] {
                        p.line_segment([pos(0., y), pos(100., y)], Stroke::new(1_f32, c.line));
                        p.text(
                            pos(0., y) - vec2(5., 0.),
                            egui::Align2::RIGHT_CENTER,
                            format!("{y:.0}"),
                            egui::FontId::proportional(11.),
                            c.meta,
                        );
                    }
                    let ticks = if j == 0 { 2 } else { 7 };
                    for x in 0..=ticks {
                        let n = x as f32 * 100. / ticks as f32;
                        p.line_segment([pos(n, 0.), pos(n, 100.)], Stroke::new(1_f32, c.line));
                        p.text(
                            pos(n, 0.) + vec2(0., 6.),
                            egui::Align2::CENTER_TOP,
                            if j == 0 {
                                format!("{n:.0}%")
                            } else {
                                format!("{x}D")
                            },
                            egui::FontId::proportional(11.),
                            c.meta,
                        );
                    }
                    p.extend(egui::Shape::dashed_line(
                        &ref_line,
                        Stroke::new(1_f32, c.outline),
                        4.,
                        5.,
                    ));
                    let mut tip = None;
                    let mut nearest = 22.;
                    let mut last_label = None;
                    for (i, name, color) in [
                        (0, "Codex", c.live),
                        (
                            1,
                            "Claude",
                            if ui.visuals().dark_mode {
                                skin::rgb(0xf49971)
                            } else {
                                skin::rgb(0xb55325)
                            },
                        ),
                    ] {
                        let mut last = None;
                        for dot in list(&d["limits"][i][j]["dots"]) {
                            if let (Some(x), Some(y)) = (value(&dot[0]), value(&dot[1])) {
                                let here = pos(x, y);
                                if let Some(before) = last {
                                    p.line_segment([before, here], Stroke::new(2_f32, color));
                                }
                                last = Some(here);
                                if let Some(dist) = resp
                                    .hover_pos()
                                    .map(|m| m.distance(here))
                                    .filter(|&v| v < nearest)
                                {
                                    nearest = dist;
                                    tip =
                                        Some((here, format!("{}   {name}   {y:.1}%", s(&dot[2]))));
                                }
                            }
                        }
                        if let Some(dot) = last {
                            p.circle(dot, 3.7, color, Stroke::new(1_f32, c.panel));
                            let mut center = dot
                                + vec2(
                                    if dot.x + 56. > outer.right() {
                                        -31.
                                    } else {
                                        31.
                                    },
                                    0.,
                                );
                            center.y = center.y.clamp(rect.top() + 9., rect.bottom() - 9.);
                            if last_label.is_some_and(|v: egui::Pos2| {
                                (center.y - v.y).abs() < 20. && (center.x - v.x).abs() < 50.
                            }) {
                                center.y += if center.y + 30. > rect.bottom() {
                                    -20.
                                } else {
                                    20.
                                };
                            }
                            let b = Rect::from_center_size(center, vec2(47., 18.));
                            p.rect_filled(b, 4., color);
                            p.text(
                                center,
                                egui::Align2::CENTER_CENTER,
                                name,
                                egui::FontId::proportional(11.),
                                c.base,
                            );
                            last_label = Some(center);
                        }
                    }
                    if let Some((point, title)) = tip {
                        p.line_segment(
                            [pos2(point.x, rect.bottom()), point],
                            Stroke::new(1_f32, c.meta),
                        );
                        p.circle_stroke(point, 5., Stroke::new(1.5_f32, c.text));
                        resp.on_hover_text(title);
                    }
                    if last_label.is_none() {
                        empty(ui)
                    } else {
                        ui.small(tr(
                            "점선은 균등 사용선입니다.",
                            "Dashed line shows even usage.",
                        ));
                    }
                });
            }
        });
    }
    ui.add_space(7.);
    ui.strong(tr("연결별 작업 기록", "Activity by provider"));
    telemetry(ui, d);
}
fn timeline(ui: &mut Ui, d: &Value, action: &mut Option<String>) {
    let rows = list(&d["intervals"]);
    if rows.is_empty() {
        return empty(ui);
    }
    let start = rows
        .iter()
        .filter_map(|r| r[0].as_u64())
        .min()
        .unwrap_or_default();
    let end = rows
        .iter()
        .filter_map(|r| r[1].as_u64())
        .max()
        .unwrap_or(start);
    let to_x = |v: &Value| {
        v.as_u64().unwrap_or(start).saturating_sub(start) as f32
            / end.saturating_sub(start).max(1) as f32
    };
    ui.weak(tr(
        "Ctrl+클릭 당시 상태   ·   더블클릭 현재 실행",
        "Ctrl+click for a snapshot   ·   Double-click to open the run",
    ));
    let page = d["page"].as_u64().unwrap_or_default().saturating_add(1);
    ui.label(format!(
        "{}  ·  {page} / {}",
        s(&d["title"]),
        d["calls"].as_u64().unwrap_or_default().div_ceil(250).max(1)
    ));
    for (index, r) in rows.iter().enumerate() {
        let (rect, response) =
            ui.allocate_exact_size(vec2(ui.available_width(), 51.), Sense::click());
        if !ui.is_rect_visible(rect) {
            continue;
        }
        let p = ui.painter_at(rect);
        let can_open = r[8].is_string();
        if response.hovered() && can_open {
            p.rect_filled(rect, 4., ui.visuals().widgets.hovered.bg_fill);
        }
        let tone = if r[7] == true { RED } else { GREEN };
        let fg = ui.visuals().text_color();
        p.text(
            rect.min + vec2(5., 2.),
            egui::Align2::LEFT_TOP,
            format!("{}   {}   {}", s(&r[2]), s(&r[3]), s(&r[4])),
            egui::FontId::proportional(13.),
            fg,
        );
        p.text(
            rect.min + vec2(5., 20.),
            egui::Align2::LEFT_TOP,
            format!(
                "{}   ·   {} {}",
                s(&r[5]),
                prefs::label(s(&d["metric"])),
                s(&r[6])
            ),
            egui::FontId::proportional(11.5),
            fg,
        );
        let x = |v| rect.left() + rect.width() * to_x(v).min(1.);
        let bar = Rect::from_min_max(
            pos2(x(&r[0]).min(rect.right() - 4.), rect.bottom() - 12.),
            pos2(x(&r[1]).max(x(&r[0]) + 4.), rect.bottom() - 5.),
        );
        p.rect_filled(bar, 3., tone);
        if can_open {
            if response.clicked() && ui.input(|i| i.modifiers.ctrl) && r[12].is_u64() {
                *action = Some(format!("past:{index}"))
            } else if response.double_clicked() {
                *action = Some(format!("open:{index}"))
            }
            response.on_hover_cursor(egui::CursorIcon::PointingHand);
        }
    }
}

fn telemetry(ui: &mut Ui, d: &Value) {
    if list(&d["table"]).is_empty() {
        return empty(ui);
    }
    egui::ScrollArea::horizontal()
        .id_salt("telemetry-columns")
        .show(ui, |ui| {
            egui::Grid::new("metrics")
                .striped(true)
                .spacing([14., 8.])
                .show(ui, |ui| {
                    let columns = [
                        (1, "입력", "In"),
                        (2, "출력", "Out"),
                        (6, "캐시 읽기", "Cached"),
                        (7, "캐시 쓰기", "Written"),
                        (0, "총 토큰", "Tokens"),
                        (4, "호출", "Calls"),
                        (5, "비용", "Cost"),
                        (3, "적중률", "Hit rate"),
                        (8, "실패", "Failed"),
                    ];
                    ui.strong(tr("제공사 · 모델", "Provider · model"));
                    for (_, ko, en) in columns {
                        ui.strong(tr(ko, en));
                    }
                    ui.end_row();
                    for row in list(&d["table"]) {
                        ui.label(s(&row[0]));
                        for (i, _, _) in columns {
                            ui.monospace(s(&row[1][i]));
                        }
                        ui.end_row();
                    }
                    ui.strong(tr("합계", "Total"));
                    for (i, _, _) in columns {
                        ui.strong(s(&d["totals"][i]));
                    }
                    ui.end_row();
                });
        });
}

fn maximum(d: &Value) -> f32 {
    list(&d["series"])
        .iter()
        .flat_map(|r| list(&r[2]))
        .filter_map(value)
        .fold(0., f32::max)
        .max(0.000001)
}
fn plan(ui: &mut Ui, d: &Value) {
    if list(&d["series"]).is_empty() {
        return empty(ui);
    }
    ui.strong(s(&d["title"]));
    ui.weak(tr(
        "과거 보고량 기준   ·   배정은 오른쪽 패널에서 변경합니다.",
        "Reported history   ·   Use the inspector to assign roles.",
    ));
    let max = maximum(d);
    for row in list(&d["series"]) {
        let n = value(&row[2][0]);
        ui.horizontal_wrapped(|ui| {
            ui.strong(s(&row[0]));
            ui.label(s(&row[1][0]));
        });
        if let Some(v) = n {
            ui.add(
                egui::ProgressBar::new(v / max)
                    .fill(BLUE)
                    .desired_height(10.),
            );
        }
        ui.add_space(7.);
    }
}
fn heatmap(ui: &mut Ui, d: &Value, hours: bool, action: &mut Option<String>) {
    if list(&d["series"]).is_empty() {
        return empty(ui);
    }
    ui.strong(s(&d["title"]));
    if !hours {
        egui::ScrollArea::horizontal()
            .id_salt("horizontal-matrix")
            .show(ui, |ui| {
                egui::Grid::new("matrix")
                    .spacing([6., 5.])
                    .striped(true)
                    .show(ui, |ui| {
                        ui.strong(tr("제공사 · 모델", "Provider · model"));
                        for col in list(&d["cols"]) {
                            ui.strong(s(col));
                        }
                        ui.end_row();
                        let max = maximum(d);
                        for (i, row) in list(&d["series"]).iter().enumerate() {
                            ui.label(s(&row[0]));
                            for j in 0..list(&d["cols"]).len() {
                                let text = s(&row[1][j]);
                                if let Some(n) = value(&row[2][j]) {
                                    let response = ui.add(
                                        egui::ProgressBar::new(n / max)
                                            .desired_width(80.)
                                            .desired_height(22.)
                                            .text(text),
                                    );
                                    if response.interact(Sense::click()).clicked() {
                                        *action = Some(format!("cell:{i}:{j}"));
                                    }
                                } else {
                                    ui.weak("—");
                                }
                            }
                            ui.end_row();
                        }
                    });
            });
        return;
    }
    let max = maximum(d);
    let cols = list(&d["cols"]);
    let series = list(&d["series"]);
    if cols.is_empty() {
        return;
    }
    let margin = 41.;
    let w = ui.available_width().max(margin + 35.);
    let dx = (w - margin) / cols.len() as f32;
    let dy = 16.;
    let (rect, resp) =
        ui.allocate_exact_size(vec2(w, dy * series.len() as f32 + 23.), Sense::click());
    let p = ui.painter_at(rect);
    let fg = ui.visuals().text_color();
    let font = egui::FontId::monospace(11.);
    for (j, col) in cols.iter().enumerate() {
        if j % (40. / dx).ceil().max(1.) as usize == 0 {
            p.text(
                rect.min + vec2(margin + dx * j as f32, 0.),
                egui::Align2::LEFT_TOP,
                s(col),
                font.clone(),
                fg,
            );
        }
    }
    let mut hover = None;
    for (i, row) in series.iter().enumerate() {
        let y = rect.top() + 22. + i as f32 * dy;
        if i % 3 == 0 {
            p.text(
                pos2(rect.left(), y),
                egui::Align2::LEFT_TOP,
                format!("{i:02}:00"),
                font.clone(),
                fg,
            );
        }
        for (j, col) in cols.iter().enumerate() {
            let x = rect.left() + margin + j as f32 * dx;
            let cell = Rect::from_min_size(pos2(x, y), vec2((dx - 1.).max(1.), dy - 2.));
            let ratio = value(&row[2][j]).map(|n| (n / max).sqrt());
            let tint = match ratio {
                Some(n) if n >= 0.99 => ORANGE,
                Some(n) => BLUE.gamma_multiply(0.28 + 0.72 * n),
                None => ui.visuals().faint_bg_color,
            };
            p.rect_filled(cell, 2., tint);
            if resp.hover_pos().is_some_and(|mouse| cell.contains(mouse)) {
                if ratio.is_some() && resp.clicked() {
                    *action = Some(format!("cell:{i}:{j}"));
                }
                hover = Some(format!("{}   {i:02}:00   ·   {}", s(col), s(&row[1][j])));
                p.rect_stroke(cell, 2., Stroke::new(1.5_f32, fg), egui::StrokeKind::Inside);
            }
        }
    }
    if resp.clicked() {
        ui.data_mut(|m| m.insert_temp(resp.id, hover.clone().unwrap_or_default()));
    }
    let message = hover
        .or_else(|| ui.data(|m| m.get_temp::<String>(resp.id)))
        .unwrap_or_default();
    ui.weak(message);
}

fn resources(ui: &mut Ui, parts: &mut Split<'_, char>) -> Option<()> {
    let decode = |v: &str| {
        if v.len() <= 1200 {
            decode_string(v)
        } else {
            None
        }
    };
    ui.heading(decode(parts.next()?)?);
    for _ in 0..6 {
        let title = decode(parts.next()?)?;
        let label = decode(parts.next()?)?;
        let detail = decode(parts.next()?)?;
        let n = parts.next()?.parse::<f32>().ok()?.max(-1.);
        card(
            ui,
            &title,
            &label,
            &detail,
            (0.0..=100.0).contains(&n).then_some(n),
        );
    }
    for _ in 0..parts.next()?.parse::<usize>().ok().filter(|&n| n <= 16)? {
        let waiting = parts.next()? == "1";
        let label = decode(parts.next()?)?;
        let provider = decode(parts.next()?)?;
        let reason = decode(parts.next()?)?;
        ui.colored_label(
            if waiting { ORANGE } else { GREEN },
            format!("{label}   {provider}   {reason}"),
        );
    }
    Some(())
}
fn legacy(ui: &mut Ui, parts: &mut Split<'_, char>) -> Option<()> {
    let title = decode_string(parts.next()?)?;
    let n = parts
        .next()?
        .parse::<usize>()
        .ok()
        .filter(|v| (1..=200).contains(v))?;
    let k = parts
        .next()?
        .parse::<usize>()
        .ok()
        .filter(|v| (1..=64).contains(v))?;
    let cols = (0..n)
        .map(|_| decode_string(parts.next()?))
        .collect::<Option<Vec<_>>>()?;
    ui.heading(title);
    for _ in 0..k {
        ui.strong(decode_string(parts.next()?)?);
        for col in &cols {
            let x = parts
                .next()?
                .parse::<i16>()
                .ok()
                .filter(|v| (-1..=100).contains(v))?;
            if x >= 0 {
                ui.add(egui::ProgressBar::new(x as f32 / 100.).text(format!("{col}   {x}%")));
            }
        }
    }
    Some(())
}
fn qr(ui: &mut Ui, parts: &mut Split<'_, char>) -> Option<()> {
    let width = parts
        .next()?
        .parse::<usize>()
        .ok()
        .filter(|n| (1..=200).contains(n))?;
    let matrix = parts.next()?;
    if parts.next().is_some()
        || matrix.len() != width * width
        || !matrix.bytes().all(|b| matches!(b, b'0' | b'1'))
    {
        return None;
    }
    let pixel = ui.ctx().pixels_per_point();
    let module = (ui.available_width().min(440.) * pixel / (width + 8) as f32)
        .floor()
        .max(1.)
        / pixel;
    let (rect, _) =
        ui.allocate_exact_size(Vec2::splat(module * (width + 8) as f32), Sense::hover());
    ui.painter().rect_filled(rect, 0., Color::WHITE);
    for (i, b) in matrix.bytes().enumerate() {
        if b == b'1' {
            let point = rect.min + vec2((i % width + 4) as f32, (i / width + 4) as f32) * module;
            ui.painter().rect_filled(
                Rect::from_min_size(point, Vec2::splat(module)),
                0.,
                Color::BLACK,
            );
        }
    }
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::work::encode;
    use serde_json::json;

    #[test]
    fn native_reports_render_without_starting_a_server_or_replaying_a_call() {
        let context = egui::Context::default();
        let mut d = json!({
            "limits":[[{"used":7.0, "dots":[[1,7,"10:20"]]}, null],[null,null]],
            "totals":vec!["—";12], "intervals":[[1000,1020,"10:20","Local","Tiny","20ms","3",false,"R","local","code","N",1]],
            "series":[["Local",["3"],[3]]],"table":[["Local",vec!["—";12]]],"cols":["code"],
            "metrics":[2,1,512,20,null,null,null,10,1,1]
        });
        for (tab, _, _) in TABS {
            d["tab"] = tab.into();
            let data = format!("17\tusage\t{}", encode(&d.to_string()));
            let frame = context.run(egui::RawInput::default(), |ctx| {
                egui::CentralPanel::default().show(ctx, |ui| {
                    assert!(draw(ui, &data).is_none());
                });
            });
            assert!(!frame.shapes.is_empty());
        }
        d["intervals"] = json!(vec![Value::Null; 251]);
        assert!(parse_usage(&encode(&d.to_string())).is_none());
    }
}
