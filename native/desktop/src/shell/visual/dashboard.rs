//! Local-only dashboard. The side pane stays accessible and owns all provider actions.
#![forbid(unsafe_code)]
use super::*;
use serde_json::Value;
mod breakdown;
mod overview;
mod timeline;
use breakdown::breakdown;
use overview::overview;
use timeline::{interval_limit, timeline};
const SURFACE: u32 = 0x1e1f22;
const INSET: u32 = 0x17181a;
const TRACK: u32 = 0x323338;
const ACTIVE: u32 = 0x303646;
const PANEL: u32 = 0x232427;
const EDGE: u32 = 0x34363b;
const INK: u32 = 0xecedef;
const SUB: u32 = 0xa0a4ab;
const BLUE: u32 = 0x96b4ff;
const MINT: u32 = 0x7bd8bc;
const ORANGE: u32 = 0xf39770;
const TABS: [(&str, &str); 7] = [
    ("overview", "진행률 %"),
    ("timeline", "타임라인 · 간트"),
    ("matrix", "토큰 매트릭스"),
    ("heat", "35일 히트맵"),
    ("telemetry", "텔레메트리"),
    ("plan", "분석 · 배정"),
    ("resources", "PC 자원"),
];
fn list(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}
fn s(v: &Value) -> &str {
    v.as_str().unwrap_or("—")
}
fn tab(d: &Value) -> usize {
    match s(&d["tab"]) {
        "5h" | "7d" => 0,
        "calls" => 4,
        key => TABS.iter().position(|t| t.0 == key).unwrap_or(0),
    }
}
pub(super) fn parse(raw: &str) -> Option<Value> {
    let d: Value = serde_json::from_str(raw).ok()?;
    (list(&d["totals"]).len() == 12
        && list(&d["intervals"]).len() <= 250
        && list(&d["table"]).len() <= 64
        && list(&d["series"]).len() <= 64
        && list(&d["cols"]).len() <= 200
        && list(&d["series"]).iter().all(|r| list(&r[2]).len() <= 200)
        && list(&d["limits"]).len() == 2
        && list(&d["limits"])
            .iter()
            .all(|r| list(r).len() == 2 && list(r).iter().all(|m| list(&m["dots"]).len() <= 256)))
    .then_some(d)
}
fn tr<'a>(ko: &'a str, en: &'a str) -> &'a str {
    if crate::prefs::english() { en } else { ko }
}

fn tab_rect(w: f32, i: usize) -> Area {
    // Reserve header space for live report actions even when the inspector is open.
    let (x, y, right) = if w >= 940. {
        (169., 16., w - 160.)
    } else {
        (16., 51., w - 16.)
    };
    let widths = [80., 113., 116., 98., 100., 96., 86.];
    let max: f32 = widths.iter().sum();
    let scale = ((right - x) / max).clamp(0.0, 1.);
    let left = x + widths[..i].iter().sum::<f32>() * scale;
    Area::new(left, y, widths[i] * scale - 2., 28.)
}

pub(super) fn cycle(d: &Value, right: bool) -> &'static str {
    TABS[(tab(d) + if right { 1 } else { 6 }) % 7].0
}

fn body_y(w: f32) -> f32 {
    if w >= 940. { 117. } else { 145. }
}

fn kpi_h(w: f32, h: f32) -> f32 {
    if w < 660. {
        84.
    } else if h < 650. {
        66.
    } else {
        96.
    }
}

fn table_top(w: f32, h: f32) -> f32 {
    body_y(w) + kpi_h(w, h) + 14.
}
fn row_limit(w: f32, h: f32) -> usize {
    ((h - table_top(w, h) - 135.) / 34.).max(1.) as usize
}

pub(super) fn cell_at(d: &Value, w: f32, h: f32, p: Point, offset: usize) -> Option<String> {
    if !matches!(d["tab"].as_str(), Some("heat" | "matrix")) {
        return None;
    }
    let heat = d["tab"] == "heat";
    let extra = if heat && h > 790. && !list(&d["table"]).is_empty() {
        (h * 0.17).clamp(110., 164.)
    } else {
        0.
    };
    let y = table_top(w, h) + 72.;
    let bottom = h - 52. - extra;
    let rh = if heat {
        ((bottom - y - if bottom - y > 165. { 59. } else { 10. }) / 24.).max(2.)
    } else {
        34.
    };
    let start = 32.
        + if heat {
            48.
        } else if w < 765. {
            135.
        } else {
            232.
        };
    let step = (w - start - 31.).max(10.) / list(&d["cols"]).len().max(1) as f32;
    if p.0 < start || p.1 < y {
        return None;
    }
    let row = ((p.1 - y) / rh) as usize;
    if row >= if heat { 24 } else { row_limit(w, h) } {
        return None;
    }
    let i = row + offset.min(max_offset(d, w, h));
    let j = ((p.0 - start) / step) as usize;
    d["series"][i][2][j]
        .as_f64()
        .map(|_| format!("cell:{i}:{j}"))
}

pub(super) fn interval_at(d: &Value, w: f32, h: f32, p: Point, offset: usize) -> Option<usize> {
    if tab(d) != 1 || p.0 < 25. || p.0 >= w - 25. || p.1 > h - 50. {
        return None;
    }
    let y = p.1 - table_top(w, h) - 69.;
    let n = interval_limit(w, h);
    if !(0. ..48. * n as f32).contains(&y) {
        return None;
    }
    let row = offset.min(max_offset(d, w, h)) + (y / 48.) as usize;
    d["intervals"][row][8].as_str().map(|_| row)
}

pub(super) fn max_offset(d: &Value, w: f32, h: f32) -> usize {
    let n = match tab(d) {
        4 => list(&d["table"]).len(),
        1 => {
            return list(&d["intervals"])
                .len()
                .saturating_sub(interval_limit(w, h));
        }
        2 | 5 => list(&d["series"]).len(),
        _ => 0,
    };
    n.saturating_sub(row_limit(w, h))
}
fn text(p: &Painter, t: &str, r: Area, size: f32, bold: bool, col: u32) {
    if r.w > 1. && r.h > 1. {
        p.text(t, r.x, r.y, r.w, r.h, size, bold, false, col)
    }
}
fn estimated(t: &str, size: f32) -> f32 {
    crate::prefs::label(t)
        .chars()
        .map(|c| {
            if c.is_ascii_whitespace() {
                0.28
            } else if c.is_ascii() {
                0.57
            } else {
                1.0
            }
        })
        .sum::<f32>()
        * size
}
fn centered(p: &Painter, t: &str, r: Area, size: f32, col: u32) {
    let pad = ((r.w - estimated(t, size)) / 2.).max(1.);
    text(
        p,
        t,
        Area::new(r.x + pad, r.y, r.w - pad, r.h),
        size,
        true,
        col,
    )
}
fn panel(p: &Painter, r: Area) {
    p.rounded(r.x, r.y, r.w, r.h, 13., EDGE);
    p.rounded(r.x + 1., r.y + 1., r.w - 2., r.h - 2., 12., PANEL);
}
fn rule(p: &Painter, y: f32, w: f32) {
    p.rect(0., y, w, 1., EDGE)
}

fn compact(t: &str) -> String {
    if let Some(amount) = t
        .strip_prefix('$')
        .and_then(|x| x.trim().parse::<f64>().ok())
    {
        return if amount > 0. && amount < 0.01 {
            t.to_owned()
        } else {
            format!("${amount:.2}")
        };
    }
    if let Ok(n) = t.parse::<u64>() {
        for (threshold, unit) in [(1_000_000_000, "B"), (1_000_000, "M"), (1_000, "K")] {
            if n >= threshold {
                return format!("{:.2}{unit}", n as f64 / threshold as f64);
            }
        }
    }
    t.to_owned()
}

fn provider(name: &str) -> (&str, u32) {
    match name {
        "codex" => ("Codex", BLUE),
        "claude" => ("Claude Code", ORANGE),
        "ollama" => ("Ollama", MINT),
        "gemini" => ("Gemini CLI", 0x9095ff),
        "lmstudio" => ("LM Studio", 0xc6a6fe),
        other => (other, 0xc6a6fe),
    }
}
struct Control<'a> {
    area: Area,
    action: &'static str,
    label: &'a str,
    active: bool,
    filter: bool,
}
fn controls(d: &Value, w: f32, details: bool) -> Vec<Control<'_>> {
    let mut items = vec![];
    let head_y = if w >= 940. { 15. } else { 10. };
    let mut add = |area, action, label, active, filter| {
        items.push(Control {
            area,
            action,
            label,
            active,
            filter,
        })
    };
    add(
        Area::new(w - 148., head_y, 31., 30.),
        "refresh",
        "↻",
        false,
        false,
    );
    let secondary = d["subPanel"] == true;
    add(
        Area::new(w - 114., head_y, 64., 30.),
        if secondary { "refresh" } else { "details" },
        if secondary {
            tr("돌아가기", "Back")
        } else if w < 940. && !details {
            tr("패널 F10", "Panel F10")
        } else {
            tr("세부 정보", "Details")
        },
        details && !secondary,
        false,
    );
    add(
        Area::new(w - 46., head_y, 30., 30.),
        "close",
        "×",
        false,
        false,
    );
    if tab(d) == 6 {
        return items;
    }
    let y = body_y(w) - 43.;
    let compact = w < 530.;
    let mut x = 16.;
    let available = (w - 94.).min(515.);
    for (key, ko, en, part, short) in [
        ("scope", "전체 기록", "All records", 0.209, "범위"),
        ("provider", "전체 연결", "All providers", 0.231, "연결"),
        ("model", "전체 모델", "All models", 0.35, "모델"),
        ("role", "전체 역할", "All roles", 0.21, "역할"),
    ] {
        let label = match s(&d[key]) {
            "*" | "all" if compact => short,
            "*" | "all" => tr(ko, en),
            "native" => tr("네이티브", "Native"),
            "legacy" => tr("이전 기록", "Legacy"),
            "project" => tr("작업 폴더", "Project"),
            "run" => tr("현재 실행", "This run"),
            a => a,
        };
        let width = available * part;
        add(
            Area::new(x, y, width - 7., 31.),
            "filters",
            label,
            false,
            true,
        );
        x += width;
    }
    if w - x >= 374. {
        let timeline = tab(d) == 1;
        let options = if timeline {
            [
                ("period:3h", "3시간", "3h"),
                ("period:24h", "24시간", "24h"),
                ("period:7d", "7일", "7d"),
                ("period:35d", "35일", "35d"),
                ("period:custom", "직접 지정", "Custom"),
            ]
        } else {
            [
                ("metric:tokens", "총 토큰", "Tokens"),
                ("metric:output", "출력", "Output"),
                ("metric:cache", "캐시 읽기", "Cached"),
                ("metric:cost", "비용 ($)", "Cost ($)"),
                ("metric:calls", "호출 수", "Calls"),
            ]
        };
        let key = s(&d[if timeline { "periodKey" } else { "metricKey" }]);
        let width = ((w - 82. - x) / 5.).min(71.);
        for (action, ko, en) in options {
            add(
                Area::new(x, y + 1., width - 2., 29.),
                action,
                tr(ko, en),
                action.split_once(':').is_some_and(|(_, k)| k == key),
                false,
            );
            x += width;
        }
    }
    add(
        Area::new(w - 71., y, 55., 31.),
        "reset",
        tr("초기화", "Reset"),
        false,
        false,
    );
    items
}
pub(super) fn action(d: &Value, w: f32, h: f32, p: Point) -> Option<&'static str> {
    if w < 355. || h < 448. {
        return None;
    }
    for (i, (key, _)) in TABS.iter().enumerate() {
        if tab_rect(w, i).contains(p.0, p.1) {
            return Some(key);
        }
    }
    for item in controls(d, w, false) {
        if item.area.contains(p.0, p.1) {
            return Some(item.action);
        }
    }
    if tab(d) == 0 {
        return overview::action(w, h, p);
    }
    None
}

fn header(p: &Painter, w: f32, d: &Value, mouse: Point, details: bool) {
    let y = body_y(w);
    let center = if w >= 940. { 30. } else { 25. };
    p.line(19., center - 7., 19., center + 7., 1.5, BLUE);
    p.line(19., center + 7., 34., center + 7., 1.5, BLUE);
    for (i, dy) in [1., -5., -1.].iter().enumerate() {
        let x = 23. + 4. * i as f32;
        p.line(x, center + *dy, x, center + 4., 2., BLUE)
    }
    text(
        p,
        tr("사용량 대시보드", "Usage report"),
        Area::new(43., center - 20., 126., 40.),
        16.,
        true,
        INK,
    );
    let last = tab_rect(w, 6);
    let first = tab_rect(w, 0);
    p.rounded(
        first.x - 3.,
        first.y - 3.,
        last.x + last.w - first.x + 6.,
        34.,
        8.,
        INSET,
    );
    for (i, (_, name)) in TABS.iter().enumerate() {
        let r = tab_rect(w, i);
        let active = i == tab(d);
        let over = r.contains(mouse.0, mouse.1);
        if active || over {
            p.rounded(r.x, r.y, r.w, r.h, 6., if active { ACTIVE } else { TRACK })
        }
        let short = [
            "진행률",
            "타임라인",
            "매트릭스",
            "히트맵",
            "상세",
            "배정",
            "PC",
        ][i];
        let brief = ["진행", "시간", "행렬", "히트", "상세", "배정", "PC"][i];
        let en = [
            "Pace",
            "Timeline",
            "Matrix",
            "Heatmap",
            "Telemetry",
            "Plan",
            "PC",
        ][i];
        let compact = ["%", "Time", "Grid", "Heat", "Log", "Plan", "PC"][i];
        let label = if r.w < 58. {
            tr(brief, compact)
        } else if estimated(name, 12.) > r.w - 10. {
            tr(short, en)
        } else {
            tr(name, en)
        };
        centered(
            p,
            label,
            r,
            if r.w < 58. { 11. } else { 12. },
            if active { BLUE } else { SUB },
        )
    }
    if (w >= 1150. || (530. ..940.).contains(&w)) && tab(d) != 6 {
        p.rounded(w - 294., center - 3., 6., 6., 3., MINT);
        text(
            p,
            &format!("{}  {}", s(&d["now"]), tr("PC 기록", "local")),
            Area::new(w - 281., center - 16., 129., 32.),
            12.,
            false,
            SUB,
        )
    }
    rule(p, y - 55., w);
    if tab(d) == 6 {
        text(
            p,
            tr(
                "이 PC   /   2초마다 갱신   ·   측정할 수 없는 값은 —로 표시",
                "This PC   /   Every 2 seconds   ·   — unavailable",
            ),
            Area::new(17., y - 43., w - 28., 31.),
            12.,
            true,
            MINT,
        );
    }
    for item in controls(d, w, details) {
        let r = item.area;
        let hover = r.contains(mouse.0, mouse.1);
        let icon = matches!(item.label, "↻" | "×");
        if item.filter {
            p.rounded(r.x, r.y, r.w, r.h, 6., if hover { BLUE } else { EDGE });
            p.rounded(r.x + 1., r.y + 1., r.w - 2., r.h - 2., 5., PANEL);
            text(
                p,
                item.label,
                Area::new(r.x + 7., r.y, r.w - 24., r.h),
                12.,
                true,
                INK,
            );
            let x = r.x + r.w - 11.;
            p.line(x - 3., r.y + 14., x, r.y + 17., 1.4, SUB);
            p.line(x, r.y + 17., x + 3., r.y + 14., 1.4, SUB);
        } else {
            let chip = item.action.contains(':');
            if item.active || hover || chip {
                p.rounded(
                    r.x,
                    r.y,
                    r.w,
                    r.h,
                    6.,
                    if item.active {
                        ACTIVE
                    } else if hover {
                        TRACK
                    } else {
                        INSET
                    },
                );
            }
            let tone = if item.active || item.action == "reset" {
                BLUE
            } else if hover {
                INK
            } else {
                SUB
            };
            centered(p, item.label, r, if icon { 18. } else { 12. }, tone);
        }
    }
}

fn kpi(p: &Painter, w: f32, y: f32, h: f32, d: &Value) {
    let a = &d["totals"];
    let n = |k: usize| compact(s(&a[k]));
    let data = [
        (
            tr("총 토큰", "Total tokens"),
            n(0),
            format!(
                "{} {} · {} {}",
                tr("입력", "In"),
                n(1),
                tr("출력", "Out"),
                n(2)
            ),
        ),
        (
            tr("캐시 적중률", "Cache hits"),
            n(3),
            format!("{} {}", tr("캐시 읽기", "Read"), n(6)),
        ),
        (
            tr("호출 기록", "Calls"),
            n(4),
            format!("{} {}", tr("토큰 보고", "With tokens"), n(11)),
        ),
        (
            tr("사용한 연결", "Providers"),
            d["providers"]
                .as_u64()
                .map_or_else(|| "—".into(), |n| n.to_string()),
            format!("{} {}", tr("모델", "Models"), d["models"]),
        ),
        (
            tr("비용 합계", "Total cost"),
            n(5),
            format!("{} {}", tr("가격 정보", "Priced"), n(10)),
        ),
        (
            tr("실패", "Failed"),
            n(8),
            format!("{} {}", tr("비용 추산", "Estimates"), n(9)),
        ),
    ];
    panel(p, Area::new(16., y, w - 32., h));
    let cols = if w < 660. { 3 } else { 6 };
    let cw = (w - 32.) / cols as f32;
    let inset = if cw >= 179. { 16. } else { 10. };
    let rh = if cols == 3 { h / 2. } else { h };
    for (i, (label, value, sub)) in data.iter().enumerate() {
        let x = 16. + (i % cols) as f32 * cw;
        let y = y + (i / cols) as f32 * rh;
        if !i.is_multiple_of(cols) {
            p.rect(x, y + 8., 1., rh - 16., EDGE)
        }
        let title_y = if rh > 84. {
            10.
        } else if rh > 55. {
            4.
        } else {
            0.
        };
        let size = if rh < 44. {
            15.
        } else if cw < 152. || value.len() > 9 {
            17.
        } else {
            22.
        };
        text(
            p,
            label,
            Area::new(x + inset, y + title_y, cw - inset - 4., 19.),
            11.8,
            true,
            SUB,
        );
        text(
            p,
            value,
            Area::new(
                x + inset,
                y + title_y + 18.,
                cw - inset - 4.,
                (rh - 20.).min(32.),
            ),
            size,
            true,
            if i == 0 { BLUE } else { INK },
        );
        if rh > 84. {
            text(
                p,
                sub,
                Area::new(x + inset, y + 59., cw - inset - 4., 24.),
                11.8,
                false,
                SUB,
            )
        }
    }
}
fn meter(p: &Painter, v: &Preview, d: &Value) {
    let (w, h) = (v.width, v.height);
    let start = body_y(w) + 6.;
    let rows = [
        ("시스템 CPU", "%"),
        ("DayDream CPU", "%"),
        ("사용 가능 RAM", "MiB"),
        ("DayDream 전용 메모리", "MiB"),
        ("GPU 최대 엔진", "%"),
        ("사용 VRAM", "MiB"),
        ("예상 여유 VRAM", "MiB"),
        ("참여 CLI 전용 메모리", "MiB"),
        ("활동 중인 작업", "/ 16"),
        ("참여 CLI", "개"),
    ];
    let cw = (w - 43.) / 2.;
    let rh = ((h - start - 50.) / 5.).min(130.);
    for (i, (label, unit)) in rows.into_iter().enumerate() {
        let x = 16. + (i % 2) as f32 * (cw + 11.);
        let y = start + (i / 2) as f32 * rh;
        let num = d["metrics"][i].as_u64();
        let tone = if i % 2 == 0 { BLUE } else { MINT };
        panel(p, Area::new(x, y, cw, rh - 7.));
        text(
            p,
            label,
            Area::new(x + 14., y + 1., cw - 24., rh * 0.4),
            11.5,
            true,
            SUB,
        );
        let val = num.map_or_else(|| "—".into(), |n| format!("{n} {unit}"));
        text(
            p,
            &val,
            Area::new(x + 14., y + rh * 0.34, cw - 24., rh * 0.37),
            if rh < 82. { 14. } else { 21. },
            true,
            if num.is_some() { tone } else { SUB },
        );
        if rh > 63. && matches!(unit, "%" | "/ 16") {
            p.rounded(x + 14., y + rh - 20., cw - 28., 4., 2., EDGE);
            if let Some(n) = num.filter(|n| *n > 0) {
                let max = if unit == "%" { 100. } else { 16. };
                p.rounded(
                    x + 14.,
                    y + rh - 20.,
                    (cw - 28.) * (n as f32 / max).min(1.),
                    4.,
                    2.,
                    tone,
                )
            }
        }
    }
}
pub(super) fn draw(o: &Overlay, p: &Painter, v: &Preview, d: &Value) {
    let (w, h) = (v.width, v.height);
    p.rect(0., 0., w, h, SURFACE);
    if w < 355. || h < 448. {
        text(
            p,
            "창을 넓히면 사용량 그래프가 표시됩니다.",
            Area::new(16., 25., w - 29., 50.),
            12.,
            true,
            SUB,
        );
        return;
    }
    header(p, w, d, o.cursor, o.usage_details);
    let cursor = o.pinned.unwrap_or(o.cursor);
    let tip = if tab(d) == 6 {
        meter(p, v, d);
        tr(
            "이 창과 서비스의 앱 지표   ·   연결된 CLI 프로세스만 별도 표시",
            "App usage includes this window and the service. Connected CLIs are shown separately.",
        )
        .into()
    } else if tab(d) == 5 {
        let detail = breakdown(p, v, d, cursor, o.offset);
        if detail.is_empty() {
            tr(
                "제공사별 사용량   ·   세부 정보에서 과거 평균과 실패 건수를 확인하세요",
                "Open Details for averages and failures by provider.",
            )
            .into()
        } else {
            detail
        }
    } else if tab(d) == 1 {
        timeline(p, v, d, cursor, o.offset)
    } else if tab(d) == 0 {
        overview(p, v, d, cursor)
    } else {
        breakdown(p, v, d, cursor, o.offset)
    };
    rule(p, h - 37., w);
    let left = if w >= 830. && tab(d) != 6 {
        let caption = format!(
            "{}   ·   {} {}",
            s(&d["range"]),
            s(&d["totals"][4]),
            tr("회", "calls")
        );
        text(
            p,
            &caption,
            Area::new(17., h - 37., 267., 37.),
            11.8,
            false,
            SUB,
        );
        292.
    } else {
        17.
    };
    let hint = if tab(d) == 0 {
        tr(
            "계정 선택으로 한도 확인   ·   점을 클릭해 고정   ·   ← → 보기 전환",
            "Select an account for limits   ·   Click to pin   ·   ← → switch tabs",
        )
    } else {
        tr(
            "셀을 클릭해 고정   ·   ← → 보기 전환   ·   비용에는 추산액이 포함될 수 있습니다",
            "Click a cell to pin   ·   ← → switch tabs   ·   Costs can include estimates",
        )
    };
    let label = if tip.is_empty() { hint } else { &tip };
    let x = if w >= 830. {
        (w - 18. - estimated(label, 12.) - 8.).max(left)
    } else {
        left
    };
    text(
        p,
        label,
        Area::new(x, h - 37., w - x - 17., 37.),
        12.,
        false,
        if tip.is_empty() { SUB } else { MINT },
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn toolbar_targets_match_at_all_breakpoints() {
        for w in [355., 520., 659., 800., 939., 940., 1160., 1540.] {
            for key in ["timeline", "heat", "overview", "resources"] {
                let data = serde_json::json!({"tab":key});
                let items = controls(&data, w, false);
                for control in &items {
                    let r = control.area;
                    assert!(r.x >= 0. && r.x + r.w <= w);
                    assert_eq!(
                        action(&data, w, 730., (r.x + r.w / 2., r.y + 6.)),
                        Some(control.action)
                    );
                }
            }
        }
        assert_eq!(compact("—"), "—");
        assert_eq!(compact("2360000"), "2.36M");
        assert_eq!(compact("$ 0.00013"), "$ 0.00013");
    }
    #[test]
    fn tabs_hit_the_visible_control_at_both_sizes() {
        let r = serde_json::json!([0, 0, 0, 0, 0, 0, 0, false, "run"]);
        let t = serde_json::json!({"tab":"timeline","intervals":[[],r,r]});
        for (w, h) in [(520., 490.), (1020., 464.)] {
            let y = table_top(w, h) + 70.;
            assert_eq!(interval_at(&t, w, h, (35., y), 0), None);
            assert_eq!(interval_at(&t, w, h, (35., y + 48.), 0), Some(1));
            assert_eq!(interval_at(&t, w, h, (35., y + 48.), 1), Some(2));
            assert_eq!(interval_at(&t, w, h, (35., y + 96.), 0), None);
        }
        let d = serde_json::json!({"tab":"overview"});
        for w in [520., 1020.] {
            for (i, t) in TABS.iter().enumerate() {
                let r = tab_rect(w, i);
                assert_eq!(action(&d, w, 680., (r.x + r.w / 2., r.y + 12.)), Some(t.0));
            }
        }
        assert_eq!(cycle(&d, false), "resources");
        assert_eq!(cycle(&d, true), "timeline");
        assert!(parse("{}").is_none());
    }
}
