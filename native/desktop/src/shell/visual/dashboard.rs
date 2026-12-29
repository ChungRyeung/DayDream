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
const SURFACE: u32 = 0x1f2022;
const PANEL: u32 = 0x232427;
const EDGE: u32 = 0x36373c;
const INK: u32 = 0xe9eaed;
const SUB: u32 = 0xa7abb4;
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
fn tab_rect(w: f32, i: usize) -> Area {
    let (x, y) = if w > 720. { (166., 16.) } else { (12., 51.) };
    let col = ((w - x - 12.) / 7.).clamp(1., 104.);
    Area::new(x + i as f32 * col, y, col - 2., 28.)
}
pub(super) fn cycle(d: &Value, right: bool) -> &'static str {
    TABS[(tab(d) + if right { 1 } else { 6 }) % 7].0
}
pub(super) fn interval_at(d: &Value, w: f32, h: f32, p: Point, offset: usize) -> Option<usize> {
    if tab(d) != 1 || p.0 < 23. || p.0 >= w - 23. {
        return None;
    }
    let y = p.1 - body_y(w) - 162.;
    let n = interval_limit(h);
    if !(0. ..48. * n as f32).contains(&y) {
        return None;
    }
    let row = offset.min(max_offset(d, h)) + (y / 48.) as usize;
    d["intervals"][row][8].as_str().map(|_| row)
}
pub(super) fn action(d: &Value, w: f32, p: Point) -> Option<&'static str> {
    for (i, (key, _)) in TABS.iter().enumerate() {
        if tab_rect(w, i).contains(p.0, p.1) {
            return Some(key);
        }
    }
    if tab(d) == 0 && (body_y(w) + 252. ..body_y(w) + 292.).contains(&p.1) {
        return Some(if p.0 < w / 2. { "5h" } else { "7d" });
    }
    None
}
fn body_y(w: f32) -> f32 {
    if w > 720. { 109. } else { 139. }
}
fn row_limit(h: f32) -> usize {
    ((h - 341.) / 33.).max(1.) as usize
}
pub(super) fn max_offset(d: &Value, h: f32) -> usize {
    let n = match tab(d) {
        4 => list(&d["table"]).len(),
        1 => {
            return list(&d["intervals"])
                .len()
                .saturating_sub(interval_limit(h));
        }
        2 | 5 => list(&d["series"]).len(),
        _ => 0,
    };
    n.saturating_sub(row_limit(h))
}
fn text(p: &Painter, t: &str, r: Area, size: f32, bold: bool, col: u32) {
    if r.w > 1. && r.h > 1. {
        p.text(t, r.x, r.y, r.w, r.h, size, bold, false, col)
    }
}
fn panel(p: &Painter, r: Area) {
    p.rounded(r.x, r.y, r.w, r.h, 11., EDGE);
    p.rounded(r.x + 1., r.y + 1., r.w - 2., r.h - 2., 10., PANEL);
}
fn rule(p: &Painter, y: f32, w: f32) {
    p.rect(0., y, w, 1., EDGE)
}
fn header(p: &Painter, w: f32, d: &Value, mouse: Point) {
    let y = body_y(w);
    text(
        p,
        "▥   사용량 대시보드",
        Area::new(18., 4., 166., 44.),
        15.,
        true,
        INK,
    );
    for (i, (_, name)) in TABS.iter().enumerate() {
        let r = tab_rect(w, i);
        let active = i == tab(d);
        let over = r.contains(mouse.0, mouse.1);
        p.rounded(
            r.x,
            r.y,
            r.w,
            r.h,
            6.,
            if active {
                0x303848
            } else if over {
                0x323438
            } else {
                0x17181a
            },
        );
        let label = if r.w < 82. {
            [
                "진행률",
                "타임라인",
                "매트릭스",
                "히트맵",
                "상세",
                "배정",
                "PC",
            ][i]
        } else {
            name
        };
        text(
            p,
            label,
            Area::new(r.x + 7., r.y, r.w - 8., r.h),
            11.8,
            true,
            if active { BLUE } else { SUB },
        )
    }
    if (w > 1060. || w <= 720.) && d["tab"] != "resources" {
        text(
            p,
            &format!("●   {}  PC 기록", s(&d["now"])),
            Area::new(w - 147., 8., 140., 37.),
            11.5,
            true,
            MINT,
        )
    }
    rule(p, y - 51., w);
    if d["tab"] == "resources" {
        text(
            p,
            "●   이 PC   /   2초마다 갱신   ·   측정할 수 없는 값은 —로 표시",
            Area::new(17., y - 42., w - 28., 33.),
            12.,
            true,
            MINT,
        );
        return;
    }
    let mut x = 16.;
    for (k, alt) in [
        ("scope", "전체 기록"),
        ("provider", "전체 연결"),
        ("model", "전체 모델"),
        ("role", "전체 역할"),
    ] {
        let t = match s(&d[k]) {
            "*" | "all" => alt,
            "native" => "네이티브",
            "legacy" => "이전 기록",
            "project" => "작업 폴더",
            "run" => "현재 실행",
            a => a,
        };
        let width = (t.chars().count() as f32 * 10. + 26.).clamp(75., 158.);
        if x + width > w - 10. {
            break;
        }
        p.rounded(x, y - 39., width, 28., 6., 0x2c2d31);
        text(
            p,
            t,
            Area::new(x + 9., y - 39., width - 13., 28.),
            12.,
            false,
            INK,
        );
        x += width + 6.;
    }
    if x < w - 188. {
        text(
            p,
            s(&d["range"]),
            Area::new(w - 177., y - 39., 170., 28.),
            11.5,
            false,
            SUB,
        )
    }
}
fn kpi(p: &Painter, w: f32, y: f32, d: &Value) {
    let a = &d["totals"];
    let data = [
        ("총 토큰", s(&a[0]).to_string()),
        ("캐시 적중률", s(&a[3]).into()),
        ("호출 기록", s(&a[4]).into()),
        (
            "연결 / 모델",
            format!("{} / {}", d["providers"], d["models"]),
        ),
        ("비용 합계", s(&a[5]).into()),
        ("실패", s(&a[8]).into()),
    ];
    panel(p, Area::new(16., y, w - 32., 75.));
    let n = if w < 650. { 4 } else { 6 };
    let cw = (w - 32.) / n as f32;
    for (i, (label, value)) in data.iter().enumerate().take(n) {
        let x = 16. + i as f32 * cw;
        if i > 0 {
            p.rect(x, y + 12., 1., 51., EDGE)
        }
        text(
            p,
            label,
            Area::new(x + 13., y + 7., cw - 15., 21.),
            11.8,
            true,
            SUB,
        );
        text(
            p,
            value,
            Area::new(x + 13., y + 29., cw - 15., 34.),
            if value.len() >= 9 { 14. } else { 20. },
            true,
            if i == 0 { BLUE } else { INK },
        )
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
    header(p, w, d, o.cursor);
    let cursor = o.pinned.unwrap_or(o.cursor);
    let tip = if tab(d) == 6 {
        meter(p, v, d);
        "이 창과 서비스의 앱 지표   ·   연결된 CLI 프로세스만 별도 표시".into()
    } else if tab(d) == 5 {
        let detail = breakdown(p, v, d, cursor, o.offset);
        if detail.is_empty() {
            "제공사별 사용량   ·   오른쪽에서 과거 평균과 실패 건수를 확인하세요".into()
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
    rule(p, h - 41., w);
    let hint = if tab(d) == 0 {
        "한도 조회에서 제공사 선택   ·   점을 클릭해 고정   ·   ← → 보기 전환"
    } else {
        "셀을 클릭해 고정   ·   ← → 보기 전환   ·   비용에는 추산액이 포함될 수 있습니다"
    };
    text(
        p,
        if tip.is_empty() { hint } else { &tip },
        Area::new(17., h - 41., w - 35., 41.),
        12.,
        true,
        if tip.is_empty() { SUB } else { MINT },
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn tabs_hit_the_visible_control_at_both_sizes() {
        let r = serde_json::json!([0, 0, 0, 0, 0, 0, 0, false, "run"]);
        let t = serde_json::json!({"tab":"timeline","intervals":[[],r,r]});
        for w in [520., 1020.] {
            let y = body_y(w) + 163.;
            assert_eq!(interval_at(&t, w, 490., (35., y), 0), None);
            assert_eq!(interval_at(&t, w, 490., (35., y + 48.), 0), Some(1));
            assert_eq!(interval_at(&t, w, 490., (35., y + 48.), 1), Some(2));
            assert_eq!(interval_at(&t, w, 490., (35., y + 96.), 0), None);
        }
        let d = serde_json::json!({"tab":"overview"});
        for w in [520., 1020.] {
            for (i, t) in TABS.iter().enumerate() {
                let r = tab_rect(w, i);
                assert_eq!(action(&d, w, (r.x + r.w / 2., r.y + 12.)), Some(t.0));
            }
        }
        assert_eq!(cycle(&d, false), "resources");
        assert_eq!(cycle(&d, true), "timeline");
        assert!(parse("{}").is_none());
    }
}
